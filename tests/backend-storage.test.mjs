import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSqliteD1, MIGRATION_TABLE } from '../backend/legacy/node/backend/sqlite-d1.mjs';
import { importD1Database } from '../backend/legacy/node/backend/import-d1.mjs';
import { bootstrapSqliteAdmin } from '../backend/legacy/node/backend/bootstrap-admin.mjs';
import { verifyPassword } from '../backend/legacy/node/server/account-service.js';

const migrationsDirectory = fileURLToPath(new URL('../backend/legacy/node/drizzle/', import.meta.url));
function directory(t) { const path = mkdtempSync(join(tmpdir(), 'analyst-node-storage-')); t.after(() => rmSync(path, { recursive: true, force: true })); return path; }
const userSql = "INSERT INTO account_users(id,email,name,password_hash,role,created_at,updated_at) VALUES(?1,?2,'Test','hash','student',1,1)";

test('fresh storage applies tracked migrations, enforces FKs, uses WAL and preserves rows after reopen', async t => {
  const path = join(directory(t), 'database.sqlite');
  let db = openSqliteD1({ databasePath: path });
  assert.equal(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${MIGRATION_TABLE}`).get().n, 4);
  assert.equal(db.sqlite.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(db.sqlite.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.sqlite.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  await db.prepare(userSql).bind('one', 'one@example.test').run();
  await assert.rejects(db.prepare('INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(?, ?,0,1,2)').bind('x', 'missing').run(), /FOREIGN KEY/);
  await db.close(); db = openSqliteD1({ databasePath: path });
  assert.equal((await db.prepare('SELECT email FROM account_users WHERE id=?').bind('one').first('email')), 'one@example.test');
  await db.close();
});
test('untracked nonempty databases and changed migration checksums are refused without erasing data', async t => {
  const root = directory(t), old = join(root, 'old.sqlite');
  let raw = new DatabaseSync(old); raw.exec('CREATE TABLE preserved(value INTEGER); INSERT INTO preserved VALUES(42);'); raw.close();
  assert.throws(() => openSqliteD1({ databasePath: old }), error => error.code === 'UNTRACKED_DATABASE');
  raw = new DatabaseSync(old); assert.equal(raw.prepare('SELECT value FROM preserved').get().value, 42); assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name=?").get(MIGRATION_TABLE).n, 0); raw.close();
  const path = join(root, 'tracked.sqlite'); const db = openSqliteD1({ databasePath: path }); await db.prepare(userSql).bind('one', 'one@example.test').run(); await db.close();
  const altered = join(root, 'migrations'); const { mkdirSync } = await import('node:fs'); mkdirSync(altered);
  for (const name of readdirSync(migrationsDirectory).filter(name => name.endsWith('.sql'))) writeFileSync(join(altered, name), readFileSync(join(migrationsDirectory, name)));
  const changed = join(altered, '0002_accounts.sql'); writeFileSync(changed, readFileSync(changed, 'utf8') + '\n-- changed after application\n');
  assert.throws(() => openSqliteD1({ databasePath: path, migrationsDirectory: altered }), error => error.code === 'MIGRATION_MISMATCH');
  raw = new DatabaseSync(path); assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM account_users').get().n, 1); raw.close();
});
test('failed migrations and multi-statement batches roll back atomically; prepared cache stores no stale query results', async t => {
  const root = directory(t), broken = join(root, 'broken'); const { mkdirSync } = await import('node:fs'); mkdirSync(broken);
  writeFileSync(join(broken, '0000_broken.sql'), 'CREATE TABLE partial(id INTEGER); INSERT INTO missing VALUES(1);');
  const failed = join(root, 'failed.sqlite'); assert.throws(() => openSqliteD1({ databasePath: failed, migrationsDirectory: broken }));
  const raw = new DatabaseSync(failed); assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get().n, 0); raw.close();
  const db = openSqliteD1({ databasePath: ':memory:', statementCacheSize: 3 }); t.after(() => db.close());
  await assert.rejects(db.batch([db.prepare(userSql).bind('one', 'same@example.test'), db.prepare(userSql).bind('two', 'same@example.test')]), /UNIQUE/);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM account_users').first()).n, 0);
  const results = await db.batch([db.prepare(userSql).bind('one', 'one@example.test'), db.prepare('SELECT email FROM account_users')]);
  assert.equal(results[0].meta.changes, 1); assert.equal(results[1].results[0].email, 'one@example.test');
  await db.prepare("UPDATE account_users SET role='teacher' WHERE id=?").bind('one').run();
  assert.equal((await db.prepare('SELECT role FROM account_users WHERE id=?').bind('one').first()).role, 'teacher');
  for (let index = 0; index < 10; index++) await db.prepare('SELECT ' + index + ' AS n').first(); assert.equal(db.cacheSize, 3);
  const other = openSqliteD1({ databasePath: ':memory:' }); t.after(() => other.close());
  await assert.rejects(db.batch([other.prepare('SELECT 1')]), /этого адаптера/);
});
test('explicit D1 import includes committed WAL data, preserves the source and refuses existing destinations', async t => {
  const root = directory(t), source = join(root, 'd1.sqlite'), target = join(root, 'node.sqlite');
  const writer = new DatabaseSync(source); t.after(() => writer.close()); writer.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  for (const name of readdirSync(migrationsDirectory).filter(name => name.endsWith('.sql')).sort()) writer.exec(readFileSync(join(migrationsDirectory, name), 'utf8'));
  writer.prepare(userSql).run('one', 'saved@example.test');
  writer.exec("INSERT INTO interview_sessions(id,config_json,state_json,candidate_hash,observer_hash,created_at,expires_at,report_expires_at,updated_at,owner_user_id) VALUES('saved','{}','{\"source\":\"preserved answer\"}','c','o',1,2,3,1,'one')");
  assert.ok(existsSync(source + '-wal'));
  assert.deepEqual(importD1Database({ sourcePath: source, databasePath: target }), { imported: true });
  assert.equal(writer.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name=?").get(MIGRATION_TABLE).n, 0, 'source is never marked or migrated');
  const db = openSqliteD1({ databasePath: target }); t.after(() => db.close());
  assert.equal((await db.prepare("SELECT state_json FROM interview_sessions WHERE id='saved'").first()).state_json, '{"source":"preserved answer"}');
  assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM ${MIGRATION_TABLE}`).first()).n, 4);
  assert.throws(() => importD1Database({ sourcePath: source, databasePath: target }), error => error.code === 'DESTINATION_EXISTS');
  assert.equal(writer.prepare('SELECT COUNT(*) AS n FROM account_users').get().n, 1);
});
test('D1 import rejects an older schema and leaves no partial destination', t => {
  const root = directory(t), source = join(root, 'old.sqlite'), target = join(root, 'new.sqlite');
  const raw = new DatabaseSync(source); raw.exec('CREATE TABLE unfinished(id INTEGER);'); raw.close();
  assert.throws(() => importD1Database({ sourcePath: source, databasePath: target }), error => error.code === 'SOURCE_SCHEMA');
  assert.equal(existsSync(target), false);
});
test('native bootstrap shares the password hash and never replaces an existing administrator', async t => {
  const databasePath = join(directory(t), 'admin.sqlite'), password = 'Test-only native password123!';
  await bootstrapSqliteAdmin({ databasePath, email: 'admin@example.test', name: 'Admin', password });
  await assert.rejects(bootstrapSqliteAdmin({ databasePath, email: 'other@example.test', name: 'Other', password }), /уже создан/);
  const db = openSqliteD1({ databasePath }); t.after(() => db.close());
  const admin = await db.prepare('SELECT * FROM account_users').first(); assert.equal(admin.role, 'admin'); assert.equal(admin.email, 'admin@example.test');
  assert.equal(await verifyPassword(password, admin.password_hash), true); assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM account_users').first()).n, 1);
});

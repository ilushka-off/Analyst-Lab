import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { handleAccountRequest } from '../backend/legacy/node/server/account-api.js';
import { ACCOUNT_COOKIE, ACCOUNT_SESSION_TTL, AccountError, getAccount, hashAccountToken, hashPassword, requireSameOrigin, verifyPassword } from '../backend/legacy/node/server/account-service.js';
import { buildBootstrapSql } from '../backend/legacy/node/scripts/bootstrap-admin.mjs';

const NOW = 1796467200000, origin = 'https://labs.example.test', password = 'Test-only password 123!';
// Same serialized SQLite/D1 adapter used by the interview API tests.
function fixture(base = origin) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../backend/legacy/node/drizzle/0002_accounts.sql', import.meta.url), 'utf8'));
  let transaction = Promise.resolve();
  const DB = {
    prepare(sql) {
      const make = params => ({
        bind(...values) { return make(values); },
        async first() { return sqlite.prepare(sql).get(...params) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...params) }; },
        async run() { const meta = sqlite.prepare(sql).run(...params); return { success: true, meta: { changes: Number(meta.changes) } }; },
      });
      return make([]);
    },
    async batch(statements) {
      const run = transaction.then(async () => {
        sqlite.exec('BEGIN');
        try { const values = []; for (const statement of statements) values.push(await statement.run()); sqlite.exec('COMMIT'); return values; }
        catch (error) { sqlite.exec('ROLLBACK'); throw error; }
      });
      transaction = run.catch(() => {}); return run;
    },
  };
  async function call(path, { method = 'GET', data, cookie, now = NOW, headers = {}, body } = {}) {
    const request = new Request(base + '/api/account' + path, { method, headers: { ...(method === 'GET' ? {} : { Origin: base }), ...(cookie ? { Cookie: cookie } : {}), ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body !== undefined ? { body } : data === undefined ? {} : { body: JSON.stringify(data) }) });
    const response = await handleAccountRequest(request, { DB }, { now });
    const value = await response.json();
    return { status: response.status, headers: response.headers, value, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  return { sqlite, DB, call, close: () => sqlite.close() };
}
async function register(f, email = 'student@example.test', name = 'Студент') {
  const result = await f.call('/register', { method: 'POST', data: { email, name, password } });
  assert.equal(result.status, 201, JSON.stringify(result.value)); return result;
}
function seedRole(f, account, role) { f.sqlite.prepare('UPDATE account_users SET role=? WHERE id=?').run(role, account.value.user.id); }

test('scrypt uses pinned OWASP parameters, random salts and constant-length verification', async () => {
  const one = await hashPassword(password), two = await hashPassword(password);
  assert.match(one, /^scrypt\$16384\$8\$5\$[a-f0-9]{32}\$[a-f0-9]{64}$/);
  assert.notEqual(one, two); assert.equal(await verifyPassword(password, one), true);
  assert.equal(await verifyPassword('Wrong password 123!', one), false);
  assert.equal(await verifyPassword(password, 'scrypt$1$1$1$bad'), false);
  await assert.rejects(hashPassword('short'), error => error instanceof AccountError && error.status === 400);
});
test('registration is student-only, normalizes identity, stores no raw session token and sets a host-only secure cookie', async t => {
  const f = fixture(); t.after(f.close);
  const result = await register(f, '  STUDENT@EXAMPLE.TEST ', '  Студент  ');
  assert.deepEqual(Object.keys(result.value.user).sort(), ['email','id','name','role']);
  assert.equal(result.value.user.email, 'student@example.test'); assert.equal(result.value.user.name, 'Студент'); assert.equal(result.value.user.role, 'student');
  const cookie = result.headers.get('set-cookie');
  for (const flag of ['Path=/','HttpOnly','SameSite=Lax','Secure','Max-Age=604800']) assert.ok(cookie.includes(flag));
  assert.ok(!/Domain=/i.test(cookie)); assert.match(result.cookie, /^analyst_session=[A-Za-z0-9_-]{43}$/);
  const session = f.sqlite.prepare('SELECT * FROM account_sessions').get(), user = f.sqlite.prepare('SELECT * FROM account_users').get();
  assert.match(session.token_hash, /^[a-f0-9]{64}$/); assert.equal(session.expires_at, NOW + ACCOUNT_SESSION_TTL);
  assert.ok(!JSON.stringify(session).includes(result.cookie.split('=')[1])); assert.ok(!JSON.stringify(result.value).includes('password'));
  assert.ok(!JSON.stringify(user).includes(password)); assert.match(user.password_hash, /^scrypt\$/);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM account_users WHERE role='admin'").get().n, 0, 'public first registration never bootstraps admin');
  assert.equal(result.headers.get('cache-control'), 'private, no-store'); assert.equal(result.headers.get('access-control-allow-origin'), null);
});
test('one cookie authenticates both labs and learning, fails closed at exact expiry and rejects ambiguous cookies', async t => {
  const f = fixture(); t.after(f.close); const account = await register(f);
  for (const path of ['/learning.html', '/interview.html', '/api/learning/me']) {
    const user = await getAccount(new Request(origin + path, { headers: { Cookie: account.cookie } }), { DB: f.DB }, { now: NOW });
    assert.deepEqual(user, account.value.user);
  }
  assert.equal((await f.call('/me', { cookie: account.cookie, now: NOW + ACCOUNT_SESSION_TTL })).value.user, null);
  assert.equal((await f.call('/me', { cookie: account.cookie + '; ' + account.cookie })).value.user, null);
  assert.equal((await f.call('/me', { cookie: ACCOUNT_COOKIE + '=' + 'A'.repeat(43) })).value.user, null);
  assert.equal((await f.call('/me')).value.user, null);
});
test('login rotates the current session, wrong and absent accounts share an error, logout revokes the cookie', async t => {
  const f = fixture(); t.after(f.close); const account = await register(f);
  const wrong = await f.call('/login', { method: 'POST', data: { email: 'student@example.test', password: 'wrong password' } });
  const absent = await f.call('/login', { method: 'POST', data: { email: 'absent@example.test', password: 'wrong password' } });
  assert.equal(wrong.status, 401); assert.deepEqual(absent.value, wrong.value);
  const logged = await f.call('/login', { method: 'POST', cookie: account.cookie, data: { email: 'STUDENT@example.test', password } });
  assert.equal(logged.status, 200); assert.notEqual(logged.cookie, account.cookie);
  assert.equal((await f.call('/me', { cookie: account.cookie })).value.user, null);
  assert.deepEqual((await f.call('/me', { cookie: logged.cookie })).value.user, account.value.user);
  const logout = await f.call('/logout', { method: 'POST', cookie: logged.cookie });
  assert.equal(logout.status, 200); assert.equal(logout.value.user, null); assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await f.call('/me', { cookie: logged.cookie })).value.user, null);
});
test('unsafe cookie endpoints require exact origin and fail before any state mutation', async t => {
  const f = fixture(); t.after(f.close); const account = await register(f);
  for (const bad of ['', 'null', 'https://attacker.example', 'https://labs.example.test:9443']) {
    assert.equal((await f.call('/logout', { method: 'POST', cookie: account.cookie, headers: { Origin: bad } })).status, 403);
  }
  assert.equal((await f.call('/logout', { method: 'POST', cookie: account.cookie, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await f.call('/me', { cookie: account.cookie })).value.user.id, account.value.user.id);
  assert.throws(() => requireSameOrigin(new Request(origin + '/logout', { method: 'POST' })), error => error.status === 403);
});
test('invalid registration, escalation fields, unsupported media and oversized bodies are rejected', async t => {
  const f = fixture(); t.after(f.close);
  for (const change of [{ role: 'admin' }, { name: '' }, { name: 'a'.repeat(101) }, { password: 'short' }, { password: 'x'.repeat(129) }, { email: 'invalid' }]) {
    assert.equal((await f.call('/register', { method: 'POST', data: { email: 'test@example.test', name: 'Test', password, ...change } })).status, 400);
  }
  assert.equal((await f.call('/register', { method: 'POST', body: 'x', headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await f.call('/register', { method: 'POST', body: 'x'.repeat(9000), headers: { 'Content-Type': 'application/json' } })).status, 413);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM account_users').get().n, 0);
});
test('concurrent registrations of one normalized email leave exactly one account and one session', async t => {
  const f = fixture(); t.after(f.close);
  const results = await Promise.all(['One@example.test', ' one@EXAMPLE.test '].map(email => f.call('/register', { method: 'POST', data: { email, name: 'One', password } })));
  assert.deepEqual(results.map(result => result.status).sort(), [201,409]);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM account_users').get().n, 1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM account_sessions').get().n, 1);
});
test('students and teachers cannot list users or assign themselves another role', async t => {
  const f = fixture(); t.after(f.close); const student = await register(f); const teacher = await register(f, 'teacher@example.test'); seedRole(f, teacher, 'teacher');
  assert.equal((await f.call('/users')).status, 401);
  for (const account of [student, teacher]) {
    assert.equal((await f.call('/users', { cookie: account.cookie })).status, 403);
    assert.equal((await f.call('/users/' + account.value.user.id, { method: 'PATCH', cookie: account.cookie, data: { role: 'admin' } })).status, 403);
  }
});
test('an admin sees public fields and role changes revoke all target sessions while preserving other accounts', async t => {
  const f = fixture(); t.after(f.close); const admin = await register(f, 'admin@example.test'); seedRole(f, admin, 'admin'); const student = await register(f);
  const second = await f.call('/login', { method: 'POST', data: { email: student.value.user.email, password } });
  const users = await f.call('/users', { cookie: admin.cookie }); assert.equal(users.status, 200); assert.equal(users.value.users.length, 2);
  assert.ok(users.value.users.every(user => Object.keys(user).sort().join(',') === 'email,id,name,role'));
  const changed = await f.call('/users/' + student.value.user.id, { method: 'PATCH', cookie: admin.cookie, data: { role: 'teacher' } });
  assert.equal(changed.status, 200); assert.equal(changed.value.user.role, 'teacher');
  for (const cookie of [student.cookie, second.cookie]) assert.equal((await f.call('/me', { cookie })).value.user, null);
  assert.equal((await f.call('/me', { cookie: admin.cookie })).value.user.role, 'admin');
  const relogin = await f.call('/login', { method: 'POST', data: { email: student.value.user.email, password } }); assert.equal(relogin.value.user.role, 'teacher');
});
test('last admin removal is atomic and blocked, same role is harmless, and racing demotions retain an admin', async t => {
  const f = fixture(); t.after(f.close); const admin = await register(f, 'admin@example.test'); seedRole(f, admin, 'admin');
  const path = '/users/' + admin.value.user.id;
  assert.equal((await f.call(path, { method: 'PATCH', cookie: admin.cookie, data: { role: 'student' } })).status, 409);
  assert.equal((await f.call(path, { method: 'PATCH', cookie: admin.cookie, data: { role: 'admin' } })).status, 200);
  assert.equal((await f.call('/me', { cookie: admin.cookie })).value.user.role, 'admin');
  const other = await register(f, 'other@example.test'); seedRole(f, other, 'admin');
  const results = await Promise.all([[admin, other], [other, admin]].map(([actor, target]) => f.call('/users/' + target.value.user.id, { method: 'PATCH', cookie: actor.cookie, data: { role: 'student' } })));
  assert.equal(results.filter(result => result.status === 200).length, 1);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM account_users WHERE role='admin'").get().n, 1);
});
test('role changes during password verification cannot issue a stale session', async t => {
  const f = fixture(); t.after(f.close); const student = await register(f);
  const prepare = f.DB.prepare;
  f.DB.prepare = function(sql) {
    if (sql.startsWith('INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) SELECT')) f.sqlite.prepare('UPDATE account_users SET auth_version=auth_version+1,role=? WHERE id=?').run('teacher', student.value.user.id);
    return prepare(sql);
  };
  const result = await f.call('/login', { method: 'POST', data: { email: student.value.user.email, password } });
  assert.equal(result.status, 409); assert.equal(result.headers.get('set-cookie'), null);
  assert.equal((await f.call('/me', { cookie: student.cookie })).value.user, null, 'user_version immediately revokes older sessions even before cleanup');
});
test('rate limits use atomic bounded counters and expire without weakening the password work factor', async t => {
  const f = fixture(); t.after(f.close);
  const key = 'login-email:' + await hashAccountToken('absent@example.test');
  f.sqlite.prepare('INSERT INTO account_rate_limits(id,hits,expires_at) VALUES(?,10,?)').run(key, NOW + 900000);
  assert.equal((await f.call('/login', { method: 'POST', data: { email: 'absent@example.test', password } })).status, 429);
  assert.equal((await f.call('/login', { method: 'POST', now: NOW + 900001, data: { email: 'absent@example.test', password } })).status, 401);
  const ipKey = 'login-ip:' + await hashAccountToken('local');
  f.sqlite.prepare('UPDATE account_rate_limits SET hits=29,expires_at=? WHERE id=?').run(NOW + 900000, ipKey);
  const results = await Promise.all(['a@example.test','b@example.test'].map(email => f.call('/login', { method: 'POST', data: { email, password } })));
  assert.deepEqual(results.map(result => result.status).sort(), [401,429]); assert.equal(f.sqlite.prepare('SELECT hits FROM account_rate_limits WHERE id=?').get(ipKey).hits, 30);
});
test('localhost cookies stay HttpOnly without the HTTPS-only Secure flag and reads use primary D1 consistency', async t => {
  const f = fixture('http://localhost:8791'); t.after(f.close); const user = await register(f);
  assert.ok(!user.headers.get('set-cookie').includes('; Secure')); assert.ok(user.headers.get('set-cookie').includes('HttpOnly'));
  let selected;
  const DB = { withSession(mode) { selected = mode; return f.DB; } };
  assert.equal((await getAccount(new Request('http://localhost:8791/learning.html', { headers: { Cookie: user.cookie } }), { DB }, { now: NOW })).id, user.value.user.id);
  assert.equal(selected, 'first-primary');
});
test('bootstrap creates the first admin only, never overwrites an existing user and safely quotes text', async t => {
  const f = fixture(); t.after(f.close);
  const sql = await buildBootstrapSql({ email: 'bootstrap@example.test', name: "O'Neil", password }, NOW);
  assert.ok(!sql.includes(password)); f.sqlite.exec(sql);
  assert.equal(f.sqlite.prepare('SELECT name,role FROM account_users').get().name, "O'Neil");
  f.sqlite.exec(sql);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM account_users').get().n, 1);
  const login = await f.call('/login', { method: 'POST', data: { email: 'bootstrap@example.test', password } });
  assert.equal(login.value.user.role, 'admin');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM account_sessions').get().n, 1);
});

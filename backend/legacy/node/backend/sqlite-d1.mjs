import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_DATABASE_PATH = fileURLToPath(new URL('../.local/data/analyst.sqlite', import.meta.url));
export const DEFAULT_MIGRATIONS_DIRECTORY = fileURLToPath(new URL('../drizzle/', import.meta.url));
export const MIGRATION_TABLE = 'backend_migrations';
const batchOperation = Symbol('sqlite batch operation'), batchOwner = Symbol('sqlite batch owner');

export class StorageError extends Error {
  constructor(code, message) { super(message); this.name = 'StorageError'; this.code = code; }
}
export function readMigrations(directory = DEFAULT_MIGRATIONS_DIRECTORY) {
  const names = readdirSync(directory).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
  if (!names.length || names.some((name, index) => Number(name.slice(0, 4)) !== index)) throw new StorageError('MIGRATION_SEQUENCE', 'Нарушена последовательность миграций.');
  return names.map(name => {
    const sql = readFileSync(resolve(directory, name), 'utf8');
    if (!sql.trim()) throw new StorageError('EMPTY_MIGRATION', 'Файл миграции пуст.');
    return { name, sql, hash: createHash('sha256').update(sql).digest('hex') };
  });
}
export function sqliteSchema(database) {
  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>? ORDER BY name").all(MIGRATION_TABLE);
  return Object.fromEntries(tables.map(({ name }) => {
    const identifier = '"' + name.replaceAll('"', '""') + '"';
    const columns = database.prepare('PRAGMA table_info(' + identifier + ')').all().map(row => ({ name: row.name, type: row.type, notnull: row.notnull, default: row.dflt_value, pk: row.pk })).sort((a, b) => a.name.localeCompare(b.name));
    const indexes = database.prepare('PRAGMA index_list(' + identifier + ')').all().filter(row => row.origin !== 'pk').map(row => ({ name: row.name, unique: row.unique, partial: row.partial, columns: database.prepare('PRAGMA index_info("' + row.name.replaceAll('"', '""') + '")').all().map(column => column.name) })).sort((a, b) => a.name.localeCompare(b.name));
    const foreignKeys = database.prepare('PRAGMA foreign_key_list(' + identifier + ')').all().map(row => ({ table: row.table, from: row.from, to: row.to, on_update: row.on_update, on_delete: row.on_delete })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return [name, { columns, indexes, foreignKeys }];
  }));
}
export function initializeMigrationLedger(database, migrations, { imported = false, now = Date.now() } = {}) {
  const existing = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name);
  const tracked = existing.includes(MIGRATION_TABLE);
  if (!tracked && existing.length && !imported) throw new StorageError('UNTRACKED_DATABASE', 'Непустая база не имеет истории Node API. Используйте явный импорт D1 в отдельный файл.');
  database.exec('BEGIN IMMEDIATE');
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS ${MIGRATION_TABLE}(name TEXT PRIMARY KEY NOT NULL,hash TEXT NOT NULL,applied_at INTEGER NOT NULL)`);
    const applied = database.prepare(`SELECT name,hash FROM ${MIGRATION_TABLE} ORDER BY name`).all();
    if (applied.length > migrations.length || applied.some((row, index) => row.name !== migrations[index]?.name || row.hash !== migrations[index]?.hash)) throw new StorageError('MIGRATION_MISMATCH', 'История миграций не совпадает с текущими файлами. База не изменена.');
    for (const migration of migrations.slice(applied.length)) {
      if (!imported) database.exec(migration.sql);
      database.prepare(`INSERT INTO ${MIGRATION_TABLE}(name,hash,applied_at) VALUES(?,?,?)`).run(migration.name, migration.hash, now);
    }
    database.exec('COMMIT');
  } catch (error) { database.exec('ROLLBACK'); throw error; }
}
export function openSqliteD1({ databasePath = DEFAULT_DATABASE_PATH, migrationsDirectory = DEFAULT_MIGRATIONS_DIRECTORY, statementCacheSize = 100 } = {}) {
  if (!Number.isInteger(statementCacheSize) || statementCacheSize < 0 || statementCacheSize > 100) throw new StorageError('CACHE_SIZE', 'Допустимо от 0 до 100 подготовленных запросов.');
  const migrations = readMigrations(migrationsDirectory);
  const path = databasePath === ':memory:' ? databasePath : resolve(databasePath);
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(path);
  try {
    database.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    initializeMigrationLedger(database, migrations);
    if (path !== ':memory:') chmodSync(path, 0o600);
    database.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
  } catch (error) { database.close(); throw error; }
  const cache = new Map(); let transaction = Promise.resolve(), closed = false, closing = false;
  function compiled(sql) {
    if (closed) throw new StorageError('DATABASE_CLOSED', 'Хранилище закрыто.');
    if (cache.has(sql)) { const statement = cache.get(sql); cache.delete(sql); cache.set(sql, statement); return statement; }
    const statement = database.prepare(sql);
    if (statementCacheSize) { cache.set(sql, statement); if (cache.size > statementCacheSize) cache.delete(cache.keys().next().value); }
    return statement;
  }
  const api = {
    sqlite: database,
    prepare(sql) {
      if (closing || closed) throw new StorageError('DATABASE_CLOSED', 'Хранилище закрыто.');
      if (typeof sql !== 'string' || !sql.trim()) throw new TypeError('Ожидается SQL-запрос.');
      const make = params => ({
        [batchOwner]: api,
        bind(...values) { return make([...values]); },
        async first(column) { const row = compiled(sql).get(...params) ?? null; return column === undefined ? row : row?.[column] ?? null; },
        async all() { return { success: true, results: compiled(sql).all(...params), meta: {} }; },
        async run() { const meta = compiled(sql).run(...params); return { success: true, results: [], meta: { changes: Number(meta.changes), last_row_id: Number(meta.lastInsertRowid) } }; },
        [batchOperation]() {
          const before = database.prepare('SELECT total_changes() AS n').get().n;
          const results = compiled(sql).all(...params);
          const after = database.prepare('SELECT total_changes() AS n,last_insert_rowid() AS id').get();
          return { success: true, results, meta: { changes: Number(after.n - before), last_row_id: Number(after.id) } };
        },
      });
      return make([]);
    },
    batch(statements) {
      if (closing || closed) return Promise.reject(new StorageError('DATABASE_CLOSED', 'Хранилище закрыто.'));
      if (!Array.isArray(statements) || statements.some(statement => typeof statement?.[batchOperation] !== 'function' || statement[batchOwner] !== api)) return Promise.reject(new TypeError('Ожидаются подготовленные запросы этого адаптера.'));
      const operation = transaction.then(() => {
        database.exec('BEGIN IMMEDIATE');
        try { const results = statements.map(statement => statement[batchOperation]()); database.exec('COMMIT'); return results; }
        catch (error) { database.exec('ROLLBACK'); throw error; }
      });
      transaction = operation.catch(() => {}); return operation;
    },
    withSession(mode) { if (mode && mode !== 'first-primary' && mode !== 'first-unconstrained') throw new TypeError('Неподдерживаемый режим сессии SQLite.'); return api; },
    get cacheSize() { return cache.size; },
    async close() { if (closed) return; closing = true; await transaction; cache.clear(); database.close(); closed = true; },
  };
  return api;
}

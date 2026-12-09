import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeMigrationLedger, readMigrations, sqliteSchema, StorageError, DEFAULT_MIGRATIONS_DIRECTORY } from './sqlite-d1.mjs';

function checkIntegrity(database) {
  const integrity = database.prepare('PRAGMA integrity_check').all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok' || database.prepare('PRAGMA foreign_key_check').all().length) throw new StorageError('INVALID_SOURCE', 'Проверка целостности или внешних ключей источника не пройдена.');
}
export function importD1Database({ sourcePath, databasePath, migrationsDirectory = DEFAULT_MIGRATIONS_DIRECTORY } = {}) {
  if (!sourcePath || !databasePath) throw new StorageError('IMPORT_ARGUMENTS', 'Укажите исходную D1 SQLite и новый файл базы Node API.');
  const source = realpathSync(resolve(sourcePath)), destination = resolve(databasePath);
  if (source === destination || existsSync(destination)) throw new StorageError('DESTINATION_EXISTS', 'Целевая база уже существует. Импорт не перезаписывает файлы.');
  const migrations = readMigrations(migrationsDirectory);
  const expectedDatabase = new DatabaseSync(':memory:');
  let expected;
  try { expectedDatabase.exec('PRAGMA foreign_keys=ON'); for (const migration of migrations) expectedDatabase.exec(migration.sql); expected = sqliteSchema(expectedDatabase); }
  finally { expectedDatabase.close(); }
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  const temporaryDirectory = mkdtempSync(join(dirname(destination), '.analyst-import-'));
  const temporary = join(temporaryDirectory, 'database.sqlite');
  let original, copy;
  try {
    original = new DatabaseSync(source, { readOnly: true });
    original.exec('PRAGMA busy_timeout=5000');
    // SQLite takes a consistent snapshot, including committed WAL content, without touching the source.
    original.prepare('VACUUM INTO ?').run(temporary);
    original.close(); original = null; chmodSync(temporary, 0o600);
    copy = new DatabaseSync(temporary);
    copy.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE;');
    checkIntegrity(copy);
    const actual = sqliteSchema(copy);
    for (const [table, definition] of Object.entries(expected)) if (JSON.stringify(actual[table]) !== JSON.stringify(definition)) throw new StorageError('SOURCE_SCHEMA', 'Схема источника не соответствует текущим миграциям. Сначала обновите D1.');
    if (copy.prepare("SELECT COUNT(*) AS n FROM account_users WHERE role NOT IN ('student','teacher','admin')").get().n) throw new StorageError('SOURCE_SCHEMA', 'Источник содержит неизвестную роль.');
    initializeMigrationLedger(copy, migrations, { imported: true });
    checkIntegrity(copy); copy.close(); copy = null;
    // link() is atomic and refuses an existing destination, including a concurrent import.
    linkSync(temporary, destination); unlinkSync(temporary);
    return { imported: true };
  } finally { original?.close(); copy?.close(); rmSync(temporaryDirectory, { recursive: true, force: true }); }
}
function argumentsMap(argv) {
  const args = new Map();
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index];
    if (key === '--help') args.set(key, true);
    else if (['--source','--database'].includes(key) && argv[index + 1] && !argv[index + 1].startsWith('--')) args.set(key, argv[++index]);
    else throw new Error('Используйте --source PATH --database NEW_PATH; файлы не перезаписываются.');
  }
  return args;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = argumentsMap(process.argv.slice(2));
    if (args.has('--help')) process.stdout.write('Импорт текущей D1 SQLite в новый файл Node API:\nnode backend/import-d1.mjs --source SOURCE.sqlite --database NEW.sqlite\nСначала примените миграции0000–0003 к D1. Источник и существующие цели не изменяются.\n');
    else { importD1Database({ sourcePath: args.get('--source'), databasePath: args.get('--database') }); process.stdout.write('База импортирована. Исходный файл сохранён.\n'); }
  } catch (error) { process.stderr.write(error instanceof StorageError ? error.message + '\n' : 'Импорт не выполнен. Проверьте источник, схему и доступ к новому файлу.\n'); process.exitCode = 1; }
}

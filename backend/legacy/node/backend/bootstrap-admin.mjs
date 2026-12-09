import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBootstrapSql } from '../scripts/bootstrap-admin.mjs';
import { openSqliteD1, DEFAULT_DATABASE_PATH } from './sqlite-d1.mjs';

export async function bootstrapSqliteAdmin({ databasePath = DEFAULT_DATABASE_PATH, migrationsDirectory, email, name, password } = {}) {
  const sql = await buildBootstrapSql({ email, name, password });
  const DB = openSqliteD1({ databasePath, ...(migrationsDirectory ? { migrationsDirectory } : {}) });
  try {
    DB.sqlite.exec('BEGIN IMMEDIATE');
    try {
      DB.sqlite.exec(sql);
      const created = DB.sqlite.prepare('SELECT changes() AS created').get().created;
      if (created !== 1) throw new Error('Первый администратор уже создан. Новые роли назначаются в аккаунте администратора.');
      DB.sqlite.exec('COMMIT');
    } catch (error) { DB.sqlite.exec('ROLLBACK'); throw error; }
  } finally { await DB.close(); }
}
function argumentsMap(argv) {
  const args = new Map(), options = new Set(['--database','--email','--name']);
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index];
    if (['--help','--stdin-json'].includes(key)) args.set(key, true);
    else if (options.has(key) && argv[index + 1] && !argv[index + 1].startsWith('--')) args.set(key, argv[++index]);
    else throw new Error('Некорректный аргумент. Используйте --help; пароль не принимается аргументом команды.');
  }
  return args;
}
async function credentials(args) {
  if (args.has('--stdin-json')) {
    if (process.stdin.isTTY) throw new Error('Передайте JSON через стандартный ввод.');
    let input = '';
    for await (const chunk of process.stdin) { input += chunk; if (Buffer.byteLength(input) > 4096) throw new Error('Слишком большие входные данные.'); }
    let value; try { value = JSON.parse(input); } catch { throw new Error('Ожидается JSON с email, name, password.'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['email','name','password'].includes(key))) throw new Error('Ожидается JSON с email, name, password.');
    return value;
  }
  if (!process.stdin.isTTY || !args.get('--email') || !args.get('--name')) throw new Error('Укажите --email и --name в терминале либо передайте --stdin-json.');
  const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const terminal = createInterface({ input: process.stdin, output, terminal: true });
  try {
    process.stdout.write('Пароль первого администратора (12–128 символов): ');
    const password = await terminal.question('');
    process.stdout.write('\nПовторите пароль: ');
    const confirmation = await terminal.question(''); process.stdout.write('\n');
    if (password !== confirmation) throw new Error('Пароли не совпадают.');
    return { email: args.get('--email'), name: args.get('--name'), password };
  } finally { terminal.close(); output.end(); }
}
async function main() {
  const args = argumentsMap(process.argv.slice(2));
  if (args.has('--help')) { process.stdout.write('Первый администратор Node API:\nnode backend/bootstrap-admin.mjs --email EMAIL --name NAME [--database PATH]\nПароль вводится скрыто; для автоматизации --stdin-json (email,name,password через stdin).\nСуществующие аккаунты не перезаписываются.\n'); return; }
  const input = await credentials(args);
  try { await bootstrapSqliteAdmin({ databasePath: args.get('--database') || process.env.DATABASE_PATH || DEFAULT_DATABASE_PATH, ...input }); }
  finally { input.password = undefined; }
  process.stdout.write('Первый администратор Node API создан. Войдите с указанной почтой и паролем.\n');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { process.stderr.write(error.code === 'UNTRACKED_DATABASE' ? error.message + '\n' : 'Администратор не создан. Проверьте ввод, базу и отсутствие существующего администратора.\n'); process.exitCode = 1; });

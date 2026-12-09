import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hashPassword, normalizeEmail, normalizeName } from '../server/account-service.js';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const sqlText = value => "'" + String(value).replaceAll("'", "''") + "'";
export async function buildBootstrapSql({ email, name, password }, now = Date.now()) {
  email = normalizeEmail(email); name = normalizeName(name);
  const hash = await hashPassword(password);
  return `INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at)
SELECT ${sqlText(crypto.randomUUID())},${sqlText(email)},${sqlText(name)},${sqlText(hash)},'admin',0,${now},${now}
WHERE NOT EXISTS(SELECT 1 FROM account_users WHERE role='admin');
SELECT changes() AS created;\n`;
}
async function hiddenPassword(prompt, terminal) {
  process.stdout.write(prompt);
  const value = await terminal.question('');
  process.stdout.write('\n');
  return value;
}
async function input(args) {
  if (args.has('--stdin-json')) {
    if (process.stdin.isTTY) throw new Error('Для --stdin-json передайте JSON через стандартный ввод.');
    let text = '';
    for await (const chunk of process.stdin) { text += chunk; if (Buffer.byteLength(text) > 4096) throw new Error('Входные данные слишком большие.'); }
    let value; try { value = JSON.parse(text); } catch { throw new Error('Ожидается JSON с email, name, password.'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['email','name','password'].includes(key))) throw new Error('Ожидается JSON с email, name, password.');
    return value;
  }
  if (!process.stdin.isTTY || !args.get('--email') || !args.get('--name')) throw new Error('Укажите --email и --name в терминале либо передайте --stdin-json. Пароль не принимается аргументом команды.');
  const muted = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const terminal = createInterface({ input: process.stdin, output: muted, terminal: true });
  try {
    const password = await hiddenPassword('Пароль первого администратора (12–128 символов): ', terminal);
    const confirmation = await hiddenPassword('Повторите пароль: ', terminal);
    if (password !== confirmation) throw new Error('Пароли не совпадают.');
    return { email: args.get('--email'), name: args.get('--name'), password };
  } finally { terminal.close(); muted.end(); }
}
function argumentsMap(argv) {
  const values = new Map(), switches = new Set(['--local', '--stdin-json', '--help']);
  const options = new Set(['--email','--name','--persist-to','--config']);
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index];
    if (switches.has(key)) values.set(key, true);
    else if (options.has(key) && argv[index + 1] && !argv[index + 1].startsWith('--')) values.set(key, argv[++index]);
    else throw new Error('Неизвестный или неполный аргумент. Используйте --help; пароль передавайте скрытым вводом.');
  }
  return values;
}
async function main() {
  const args = argumentsMap(process.argv.slice(2));
  if (args.has('--help')) { process.stdout.write('Создание первого администратора только в локальной D1:\nnode scripts/bootstrap-admin.mjs --local --email EMAIL --name NAME [--persist-to PATH] [--config PATH]\nДля автоматизации: --local --stdin-json (email,name,password через stdin).\nСуществующие пользователи и администраторы не перезаписываются.\n'); return; }
  if (!args.has('--local')) throw new Error('Требуется --local. Для удалённой базы используйте отдельно проверяемую процедуру развёртывания.');
  const credentials = await input(args);
  const sql = await buildBootstrapSql(credentials);
  credentials.password = undefined;
  const directory = await mkdtemp(join(tmpdir(), 'analyst-admin-'));
  const path = join(directory, 'bootstrap.sql');
  try {
    await writeFile(path, sql, { mode: 0o600 });
    const command = ['--import', join(root, 'scripts/sites-env.mjs'), join(root, 'node_modules/wrangler/bin/wrangler.js'), 'd1', 'execute', 'DB', '--local', '--config', resolve(root, args.get('--config') || 'dist/server/wrangler.json'), '--persist-to', resolve(root, args.get('--persist-to') || '.wrangler/state'), '--file', path, '--json'];
    let result;
    try { const { stdout } = await exec(process.execPath, command, { cwd: root, maxBuffer: 1024 * 1024 }); result = JSON.parse(stdout); }
    catch { throw new Error('Администратор не создан. Проверьте локальную конфигурацию D1, миграцию 0002 и отсутствие аккаунта с этой почтой.'); }
    const rows = (Array.isArray(result) ? result : [result]).flatMap(item => item.results || []);
    if (!rows.some(row => row.created === 1)) throw new Error('Первый администратор уже создан. Новые роли назначаются в аккаунте администратора.');
    process.stdout.write('Первый администратор создан в выбранной локальной базе. Войдите с указанной почтой и паролем.\n');
  } finally { await rm(directory, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });

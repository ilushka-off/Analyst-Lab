export const ACCOUNT_COOKIE = 'analyst_session';
export const ACCOUNT_SESSION_TTL = 7 * 86400000;
export const ACCOUNT_ROLES = new Set(['student', 'teacher', 'admin']);
const encoder = new TextEncoder();
const PASSWORD_PARAMETERS = { N: 16384, r: 8, p: 5, dkLen: 32, maxmem: 32 * 1024 * 1024 };
const PASSWORD_PREFIX = 'scrypt$16384$8$5$';
// A missing account still incurs the real password work, without a usable account credential.
export const DUMMY_PASSWORD_HASH = PASSWORD_PREFIX + '00'.repeat(16) + '$' + '00'.repeat(32);
let passwordQueue = Promise.resolve(), passwordJobs = 0;

export class AccountError extends Error {
  constructor(status, message) { super(message); this.name = 'AccountError'; this.status = status; }
}
export function requireSameOrigin(request) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
  if (request.headers.get('origin') !== new URL(request.url).origin || request.headers.get('sec-fetch-site') === 'cross-site') {
    throw new AccountError(403, 'Запрос должен быть отправлен с этой страницы Analyst Lab.');
  }
}
export function accountDatabase(env) {
  if (!env?.DB) throw new AccountError(503, 'База аккаунтов недоступна.');
  return typeof env.DB.withSession === 'function' ? env.DB.withSession('first-primary') : env.DB;
}
export function normalizeEmail(value) {
  if (typeof value !== 'string') throw new AccountError(400, 'Укажите электронную почту.');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@\x00-\x1f]+@[^\s@\x00-\x1f]+\.[^\s@\x00-\x1f]+$/.test(email)) throw new AccountError(400, 'Укажите корректную электронную почту.');
  return email;
}
export function normalizeName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100 || /[\x00-\x1f]/.test(value)) throw new AccountError(400, 'Имя должно содержать от 1 до 100 символов.');
  return value.trim();
}
export function validatePassword(value, { registration = true } = {}) {
  if (typeof value !== 'string' || !value.isWellFormed() || value.length < (registration ? 12 : 1) || value.length > 128 || encoder.encode(value).length > 512) throw new AccountError(400, registration ? 'Пароль должен содержать от 12 до 128 символов.' : 'Укажите пароль длиной до 128 символов.');
  return value;
}
function hex(bytes) { return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join(''); }
function unhex(value) { return Uint8Array.from(value.match(/../g), pair => Number.parseInt(pair, 16)); }
async function derivePassword(password, salt) {
  // One memory-hard job at a time bounds memory per Worker isolate under concurrent requests.
  if (passwordJobs >= 8) throw new AccountError(429, 'Слишком много попыток входа. Повторите позже.');
  passwordJobs++;
  const work = passwordQueue.then(async () => {
    const bytes = encoder.encode(password);
    try { const { scryptAsync } = await import('@noble/hashes/scrypt.js'); return await scryptAsync(bytes, salt, PASSWORD_PARAMETERS); }
    finally { bytes.fill(0); }
  });
  passwordQueue = work.then(() => {}, () => {});
  try { return await work; } finally { passwordJobs--; }
}
export async function hashPassword(password) {
  validatePassword(password);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const derived = await derivePassword(password, salt);
  try { return PASSWORD_PREFIX + hex(salt) + '$' + hex(derived); }
  finally { derived.fill(0); salt.fill(0); }
}
export async function verifyPassword(password, stored) {
  validatePassword(password, { registration: false });
  if (typeof stored !== 'string' || !/^scrypt\$16384\$8\$5\$[a-f0-9]{32}\$[a-f0-9]{64}$/.test(stored)) return false;
  const parts = stored.split('$'), expected = unhex(parts[5]);
  const actual = await derivePassword(password, unhex(parts[4]));
  try {
    let different = actual.length ^ expected.length;
    for (let index = 0; index < actual.length; index++) different |= actual[index] ^ expected[index];
    return different === 0;
  } finally { actual.fill(0); expected.fill(0); }
}
export async function hashAccountToken(value) { return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))); }
export function accountToken(request) {
  const matches = (request.headers.get('cookie') || '').split(';').map(part => part.trim()).filter(part => part.startsWith(ACCOUNT_COOKIE + '='));
  if (matches.length !== 1) return null;
  const token = matches[0].slice(ACCOUNT_COOKIE.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}
export function publicAccount(row) { return row ? { id: row.id, email: row.email, name: row.name, role: row.role } : null; }
export async function getAccount(request, env, { now = Date.now() } = {}) {
  const token = accountToken(request);
  if (!token) return null;
  const row = await accountDatabase(env).prepare('SELECT u.id,u.email,u.name,u.role FROM account_sessions s JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version WHERE s.token_hash=?1 AND s.expires_at>?2').bind(await hashAccountToken(token), now).first();
  return publicAccount(row);
}
export async function newAccountSession(userId, userVersion, now) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...raw)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return { token, tokenHash: await hashAccountToken(token), userId, userVersion, createdAt: now, expiresAt: now + ACCOUNT_SESSION_TTL };
}
export function sessionCookie(request, session = null) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return ACCOUNT_COOKIE + '=' + (session?.token || '') + '; Path=/; HttpOnly; SameSite=Lax' + secure
    + (session ? '; Max-Age=' + Math.floor(ACCOUNT_SESSION_TTL / 1000) : '; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
}

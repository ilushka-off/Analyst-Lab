import { AccountError, ACCOUNT_COOKIE, ACCOUNT_ROLES, DUMMY_PASSWORD_HASH, accountDatabase, accountToken, getAccount, hashAccountToken, hashPassword, newAccountSession, normalizeEmail, normalizeName, publicAccount, requireSameOrigin, sessionCookie, validatePassword, verifyPassword } from './account-service.js';
import { securityClientIp } from './security-context.js';

const MAX_BODY_BYTES = 8192;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const response = (value, status = 200, headers = {}) => Response.json(value, { status, headers: {
  'Cache-Control': 'private, no-store', Vary: 'Cookie', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers,
} });
async function readJson(request, allowed) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) throw new AccountError(415, 'Передавайте JSON.');
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) throw new AccountError(413, 'Слишком большой запрос.');
  if (!request.body) throw new AccountError(400, 'Пустой запрос.');
  const reader = request.body.getReader(), chunks = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) { await reader.cancel(); throw new AccountError(413, 'Слишком большой запрос.'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new AccountError(400, 'Не удалось прочитать JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new AccountError(400, 'Запрос содержит неподдерживаемые поля.');
  return value;
}
async function rateLimit(db, scope, value, max, window, now) {
  const id = scope + ':' + await hashAccountToken(value);
  const result = await db.prepare(`INSERT INTO account_rate_limits(id,hits,expires_at) VALUES(?1,1,?2)
    ON CONFLICT(id) DO UPDATE SET hits=CASE WHEN account_rate_limits.expires_at<=?3 THEN 1 ELSE account_rate_limits.hits+1 END,
    expires_at=CASE WHEN account_rate_limits.expires_at<=?3 THEN excluded.expires_at ELSE account_rate_limits.expires_at END
    WHERE account_rate_limits.expires_at<=?3 OR account_rate_limits.hits<?4`).bind(id, now + window, now, max).run();
  if (!result.meta?.changes) throw new AccountError(429, 'Слишком много попыток. Повторите позже.');
}
async function cleanup(db, now) {
  await db.batch([
    db.prepare('DELETE FROM account_sessions WHERE token_hash IN (SELECT token_hash FROM account_sessions WHERE expires_at<=?1 LIMIT 100)').bind(now),
    db.prepare('DELETE FROM account_rate_limits WHERE id IN (SELECT id FROM account_rate_limits WHERE expires_at<=?1 LIMIT 100)').bind(now),
  ]);
}
async function sessionInsert(db, user, session) {
  const result = await db.prepare('INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM account_users WHERE id=?2 AND auth_version=?3)').bind(session.tokenHash, user.id, user.auth_version, session.createdAt, session.expiresAt).run();
  if (!result.meta?.changes) throw new AccountError(409, 'Права аккаунта изменились. Войдите ещё раз.');
}
async function requireAdmin(request, env, now) {
  const user = await getAccount(request, env, { now });
  if (!user) throw new AccountError(401, 'Войдите в аккаунт.');
  if (user.role !== 'admin') throw new AccountError(403, 'Управлять пользователями может только администратор.');
  return user;
}

const LAB_HTML_ROUTES = new Set(['/', '/index.html', '/interview', '/interview.html', '/sql', '/sql.html', '/api', '/api.html', '/lab', '/lab.html']);
export function labLoginLocation(originalUri) {
  let target = '/interview';
  if (typeof originalUri === 'string' && originalUri.length > 0 && new TextEncoder().encode(originalUri).length <= 4096
    && !/[\u0000-\u001f\u007f\\]/.test(originalUri) && !originalUri.includes('#')) {
    try {
      const decoded = decodeURIComponent(originalUri);
      const path = originalUri.split('?', 1)[0];
      if (LAB_HTML_ROUTES.has(path) && !/[\u0000-\u001f\u007f\\]/.test(decoded)) target = originalUri;
    } catch { /* An invalid URL cannot become a login return destination. */ }
  }
  return '/learning?' + new URLSearchParams({ returnTo: target });
}

export async function handleAccountRequest(request, env, { now = Date.now() } = {}) {
  try {
    requireSameOrigin(request);
    const path = new URL(request.url).pathname.replace(/\/$/, '');
    const db = accountDatabase(env);
    if (path === '/api/account/lab-access' && request.method === 'GET') {
      const user = await getAccount(request, env, { now });
      return new Response(null, { status: user ? 204 : 401, headers: {
        'Cache-Control': 'private, no-store', Vary: 'Cookie', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        ...(!user ? { 'X-Lab-Login': labLoginLocation(request.headers.get('x-original-uri')) } : {}),
      } });
    }
    if (path === '/api/account/me' && request.method === 'GET') {
      const user = await getAccount(request, env, { now });
      return response({ user }, 200, !user && request.headers.get('cookie')?.includes(ACCOUNT_COOKIE + '=') ? { 'Set-Cookie': sessionCookie(request) } : {});
    }
    if (path === '/api/account/register' && request.method === 'POST') {
      const input = await readJson(request, ['email', 'password', 'name']);
      const email = normalizeEmail(input.email), name = normalizeName(input.name), password = validatePassword(input.password);
      await cleanup(db, now);
      await rateLimit(db, 'register-ip', securityClientIp(request, env, 'local'), 10, 3600000, now);
      const passwordHash = await hashPassword(password);
      const user = { id: crypto.randomUUID(), email, name, role: 'student', auth_version: 0 };
      const session = await newAccountSession(user.id, 0, now);
      try {
        await db.batch([
          db.prepare("INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(?1,?2,?3,?4,'student',0,?5,?5)").bind(user.id, email, name, passwordHash, now),
          db.prepare('INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(?1,?2,0,?3,?4)').bind(session.tokenHash, user.id, now, session.expiresAt),
        ]);
      } catch (error) {
        if (/UNIQUE constraint failed: account_users\.email/i.test(String(error.message))) throw new AccountError(409, 'Аккаунт с этой почтой уже существует.');
        throw error;
      }
      const previous = accountToken(request);
      if (previous) await db.prepare('DELETE FROM account_sessions WHERE token_hash=?1').bind(await hashAccountToken(previous)).run();
      return response({ user: publicAccount(user) }, 201, { 'Set-Cookie': sessionCookie(request, session) });
    }
    if (path === '/api/account/login' && request.method === 'POST') {
      const input = await readJson(request, ['email', 'password']);
      const email = normalizeEmail(input.email), password = validatePassword(input.password, { registration: false });
      await cleanup(db, now);
      await rateLimit(db, 'login-ip', securityClientIp(request, env, 'local'), 30, 900000, now);
      await rateLimit(db, 'login-email', email, 10, 900000, now);
      const user = await db.prepare('SELECT * FROM account_users WHERE email=?1').bind(email).first();
      const verified = await verifyPassword(password, user?.password_hash || DUMMY_PASSWORD_HASH);
      if (!user || !verified) throw new AccountError(401, 'Неверная почта или пароль.');
      const session = await newAccountSession(user.id, user.auth_version, now);
      await sessionInsert(db, user, session);
      const previous = accountToken(request);
      if (previous) await db.prepare('DELETE FROM account_sessions WHERE token_hash=?1').bind(await hashAccountToken(previous)).run();
      return response({ user: publicAccount(user) }, 200, { 'Set-Cookie': sessionCookie(request, session) });
    }
    if (path === '/api/account/logout' && request.method === 'POST') {
      const token = accountToken(request);
      if (token) await db.prepare('DELETE FROM account_sessions WHERE token_hash=?1').bind(await hashAccountToken(token)).run();
      return response({ user: null }, 200, { 'Set-Cookie': sessionCookie(request) });
    }
    if (path === '/api/account/users' && request.method === 'GET') {
      await requireAdmin(request, env, now);
      const result = await db.prepare('SELECT id,email,name,role FROM account_users ORDER BY email,id').all();
      return response({ users: (result.results || []).map(publicAccount) });
    }
    const match = path.match(/^\/api\/account\/users\/([^/]+)$/);
    if (match && request.method === 'PATCH') {
      if (!UUID.test(match[1])) throw new AccountError(404, 'Пользователь не найден.');
      const actor = await requireAdmin(request, env, now);
      const input = await readJson(request, ['role']);
      if (!ACCOUNT_ROLES.has(input.role)) throw new AccountError(400, 'Выберите роль student, teacher или admin.');
      await rateLimit(db, 'roles-admin', actor.id, 30, 60000, now);
      const target = await db.prepare('SELECT * FROM account_users WHERE id=?1').bind(match[1]).first();
      if (!target) throw new AccountError(404, 'Пользователь не найден.');
      if (target.role === input.role) return response({ user: publicAccount(target) });
      const actorTokenHash = await hashAccountToken(accountToken(request));
      // Both the last-admin invariant and the actor's current authority are checked in the write itself.
      const results = await db.batch([
        db.prepare(`UPDATE account_users SET role=?1,auth_version=auth_version+1,updated_at=?2 WHERE id=?3 AND auth_version=?4
          AND (role!='admin' OR ?1='admin' OR (SELECT COUNT(*) FROM account_users WHERE role='admin')>1)
          AND EXISTS(SELECT 1 FROM account_sessions s JOIN account_users a ON a.id=s.user_id AND a.auth_version=s.user_version WHERE s.token_hash=?5 AND s.expires_at>?2 AND a.role='admin')`).bind(input.role, now, target.id, target.auth_version, actorTokenHash),
        db.prepare('DELETE FROM account_sessions WHERE user_id=?1 AND EXISTS(SELECT 1 FROM account_users WHERE id=?1 AND auth_version=?2 AND role=?3)').bind(target.id, target.auth_version + 1, input.role),
      ]);
      if (!results[0].meta?.changes) {
        await requireAdmin(request, env, now);
        throw new AccountError(409, 'Роль не изменена: нельзя снять последнего администратора или права уже изменились. Обновите список.');
      }
      const changed = await db.prepare('SELECT id,email,name,role FROM account_users WHERE id=?1').bind(target.id).first();
      return response({ user: publicAccount(changed) }, 200, actor.id === target.id ? { 'Set-Cookie': sessionCookie(request) } : {});
    }
    return response({ error: 'Страница не найдена.' }, 404);
  } catch (error) {
    const status = error instanceof AccountError ? error.status : 500;
    return response({ error: error instanceof AccountError ? error.message : 'Не удалось выполнить действие с аккаунтом.' }, status, status === 429 ? { 'Retry-After': '60' } : {});
  }
}

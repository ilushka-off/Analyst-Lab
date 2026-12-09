import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ACCOUNT_COOKIE, ACCOUNT_SESSION_TTL, DUMMY_PASSWORD_HASH } from '../../backend/legacy/node/server/account-service.js';

/** A real DB account/session with no usable password; never a production auth bypass. */
export function seedShareActor(sqlite, { now = Date.now(), role = 'teacher' } = {}) {
  const id = randomUUID(), token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  sqlite.prepare('INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,0,?6,?6)').run(id, id + '@fixture.example.test', 'Sharing fixture', DUMMY_PASSWORD_HASH, role, now);
  sqlite.prepare('INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(?1,?2,0,?3,?4)').run(tokenHash, id, now, now + ACCOUNT_SESSION_TTL);
  return { id, role, tokenHash, cookie: ACCOUNT_COOKIE + '=' + token };
}

export function isObserverCapability(sqlite, table, token) {
  if (!['interview_sessions','live_rooms'].includes(table) || typeof token !== 'string') return false;
  return !!sqlite.prepare('SELECT 1 AS found FROM ' + table + ' WHERE observer_hash=?1 LIMIT 1').get(createHash('sha256').update(token).digest('hex'));
}

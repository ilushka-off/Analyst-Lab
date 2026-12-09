import assert from 'node:assert/strict';
import test from 'node:test';
import { handleAccountRequest, labLoginLocation } from '../backend/legacy/node/server/account-api.js';
import { ACCOUNT_COOKIE, newAccountSession } from '../backend/legacy/node/server/account-service.js';
import { openSqliteD1 } from '../backend/legacy/node/backend/sqlite-d1.mjs';

const origin = 'http://localhost:8080', NOW = 1796467200000;
const routes = ['/', '/index.html', '/interview', '/interview.html', '/sql', '/sql.html', '/api', '/api.html', '/lab', '/lab.html'];
const target = location => new URL(location, origin).searchParams.get('returnTo');
function call(DB, { cookie, originalUri, now = NOW } = {}) {
  const headers = { ...(cookie ? { Cookie: cookie } : {}), ...(originalUri === undefined ? {} : { 'X-Original-URI': originalUri }) };
  return handleAccountRequest(new Request(origin + '/api/account/lab-access', { headers }), { DB }, { now });
}

test('unauthenticated lab access is a private empty401 with a safe login location and exact room query', async t => {
  const DB = openSqliteD1({ databasePath: ':memory:' }); t.after(() => DB.close());
  for (const route of routes) {
    const originalUri = route + '?room=room-id&domain=booking&extra=a%2Bb%20c';
    const response = await call(DB, { originalUri });
    assert.equal(response.status, 401); assert.equal(await response.text(), '');
    assert.equal(response.headers.get('cache-control'), 'private, no-store'); assert.equal(response.headers.get('vary'), 'Cookie');
    assert.equal(response.headers.get('set-cookie'), null); assert.equal(new URL(response.headers.get('x-lab-login'), origin).pathname, '/learning');
    assert.equal(target(response.headers.get('x-lab-login')), originalUri);
  }
});
test('lab access accepts every account role, never exposes identity, and checks session expiry/version on every request', async t => {
  const DB = openSqliteD1({ databasePath: ':memory:' }); t.after(() => DB.close());
  for (const role of ['student','teacher','admin']) {
    const id = crypto.randomUUID();
    await DB.prepare('INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,0,?6,?6)').bind(id, role + '@example.test', role, 'test hash', role, NOW).run();
    const session = await newAccountSession(id, 0, NOW);
    await DB.prepare('INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(?1,?2,0,?3,?4)').bind(session.tokenHash, id, NOW, session.expiresAt).run();
    const cookie = ACCOUNT_COOKIE + '=' + session.token;
    const allowed = await call(DB, { cookie, originalUri: '/interview?room=one' });
    assert.equal(allowed.status, 204); assert.equal(await allowed.text(), ''); assert.equal(allowed.headers.get('x-lab-login'), null);
    assert.equal(allowed.headers.get('cache-control'), 'private, no-store'); assert.ok(!JSON.stringify([...allowed.headers]).includes(role + '@example.test'));
    const expired = await call(DB, { cookie, now: session.expiresAt, originalUri: '/lab?lab=debug' }); assert.equal(expired.status, 401);
    await DB.prepare('UPDATE account_users SET auth_version=auth_version+1 WHERE id=?1').bind(id).run();
    const revoked = await call(DB, { cookie, originalUri: '/sql' }); assert.equal(revoked.status, 401); assert.equal(target(revoked.headers.get('x-lab-login')), '/sql');
  }
  const bearerOnly = await handleAccountRequest(new Request(origin + '/api/account/lab-access', { headers: { Authorization: 'Bearer ' + 'A'.repeat(43) } }), { DB }, { now: NOW });
  assert.equal(bearerOnly.status, 401, 'guest bearer links cannot bypass the new HTML login requirement');
});
test('login return URI rejects open redirects, controls, backslashes, fragments and non-HTML destinations', () => {
  const invalid = [undefined, null, '', '//attacker.example', 'https://attacker.example', 'javascript:alert(1)', '/api/account/users', '/learning', '/interview/other', '/interview#access=secret', '/sql\\attacker', '/sql?x=\\attacker', '/lab?x=%5C', '/api?x=%00', '/interview?x=%0d%0aLocation%3Aevil', '/%69nterview', '/sql?x=%ZZ', ' /interview', '/lab?x=' + '界'.repeat(1500), '/interview?' + 'a'.repeat(4096)];
  for (const original of invalid) assert.equal(target(labLoginLocation(original)), '/interview', String(original).slice(0, 100));
  assert.equal(target(labLoginLocation('/interview?x=' + String.fromCharCode(10))), '/interview');
  const longest = '/lab?x=' + 'a'.repeat(4096 - '/lab?x='.length);
  assert.equal(target(labLoginLocation(longest)), longest);
  assert.equal(target(labLoginLocation(longest + 'a')), '/interview');
});

import { seedShareActor, isObserverCapability } from './helpers/share-actor.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { request as httpRequest } from 'node:http';
import { startApiServer, verifiedClientIp, parseTrustedProxies, normalizePublicOrigin, writeFetchResponse, MAX_REQUEST_BYTES, MAX_LEGACY_ROOM_REQUEST_BYTES } from '../backend/legacy/node/backend/server.mjs';

const publicOrigin = 'http://localhost:8080', password = 'Test-only http password123!';
async function server(t, options = {}) {
  const api = await startApiServer({ databasePath: ':memory:', publicOrigin, port: 0, ...options });
  t.after(() => api.close());
  const base = 'http://127.0.0.1:' + api.server.address().port;
  async function call(path, { method = 'GET', data, cookie, headers = {}, body } = {}) {
    if (method === 'POST' && ['/api/interviews','/api/live/rooms'].includes(path) && cookie === undefined) cookie = seedShareActor(api.DB.sqlite).cookie;
    const bearer = String(headers.Authorization || headers.authorization || '').match(/^Bearer (.+)$/)?.[1];
    const table = path.startsWith('/api/interviews') ? 'interview_sessions' : path.startsWith('/api/live/rooms') ? 'live_rooms' : null;
    if (cookie === undefined && table && isObserverCapability(api.DB.sqlite, table, bearer)) cookie = seedShareActor(api.DB.sqlite).cookie;
    const response = await fetch(base + path, { method, headers: { ...(method === 'GET' || method === 'HEAD' ? {} : { Origin: publicOrigin }), ...(data === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers }, ...(body !== undefined ? { body } : data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { status: response.status, headers: response.headers, value: method === 'HEAD' ? null : await response.json(), cookie: response.headers.getSetCookie()[0]?.split(';')[0] };
  }
  return { api, base, call };
}

test('native HTTP serves only API/health, fixes the public origin and shares cookie auth with learning', async t => {
  const { call, api, base } = await server(t);
  assert.deepEqual((await call('/healthz')).value, { ok: true }); assert.equal((await call('/healthz', { method: 'HEAD' })).status, 200);
  for (const path of ['/', '/interview.html','/api','/api/accounting','/api/live/room']) assert.equal((await call(path)).status, 404);
  const registered = await call('/api/account/register', { method: 'POST', data: { email: 'http@example.test', name: 'HTTP', password }, headers: { Host: 'attacker.example', 'X-Forwarded-Host': 'attacker.example', 'X-Forwarded-Proto': 'https' } });
  assert.equal(registered.status, 201); assert.equal(registered.value.user.role, 'student'); assert.ok(!registered.headers.get('set-cookie').includes('Secure'));
  assert.equal((await call('/api/account/me', { cookie: registered.cookie })).value.user.id, registered.value.user.id);
  assert.equal((await call('/api/learning', { cookie: registered.cookie })).status, 200);
  assert.equal((await call('/api/account/logout', { method: 'POST', cookie: registered.cookie, headers: { Origin: base } })).status, 403, 'direct backend browser origin cannot impersonate the public origin');
  assert.equal((await call('/api/account/logout', { method: 'POST', cookie: registered.cookie, headers: { Origin: 'https://attacker.example' } })).status, 403);
  const loggedOut = await call('/api/account/logout', { method: 'POST', cookie: registered.cookie }); assert.equal(loggedOut.status, 200);
  assert.equal((await call('/api/account/me', { cookie: registered.cookie })).value.user, null);
  assert.equal(api.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM account_users').get().n, 1);
});
test('all four Fetch namespaces operate behind the native adapter and retain independent bearer roles', async t => {
  const { call } = await server(t);
  const config = { title: 'HTTP interview', domainId: 'bookstore', stages: [{ id: 'one', lab: 'requirements', title: 'Requirements', description: 'Describe a checkout.', minutes: 1, level: 'middle' }] };
  const created = await call('/api/interviews', { method: 'POST', data: { config, ttlSeconds: 300 } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const candidate = await call('/api/interviews/' + created.value.id, { headers: { Authorization: 'Bearer ' + created.value.candidateToken } });
  assert.equal(candidate.status, 200); assert.equal(candidate.value.role, 'candidate'); assert.equal(candidate.value.rubrics, undefined);
  const observer = await call('/api/interviews/' + created.value.id, { headers: { Authorization: 'Bearer ' + created.value.observerToken } }); assert.equal(observer.value.role, 'observer'); assert.ok(observer.value.rubrics);
  const live = await call('/api/live/rooms', { method: 'POST', data: { lab: 'er', taskPayload: { version: 1, kind: 'task', task: { id: 'http-task', title: 'HTTP ER', description: 'Describe books', duration: 10, domainId: 'bookstore' } }, ttlSeconds: 300 } });
  assert.equal(live.status, 201, JSON.stringify(live.value));
  const read = await call('/api/live/rooms/' + live.value.id, { headers: { Authorization: 'Bearer ' + live.value.candidateToken } }); assert.equal(read.status, 200);
});
test('spoofed forwarding/Cloudflare headers cannot split direct-client rate buckets', async t => {
  const { api, call } = await server(t);
  for (const value of ['1','2']) await call('/api/account/login', { method: 'POST', data: { email: 'absent@example.test', password }, headers: { 'CF-Connecting-IP': '198.51.100.' + value, 'X-Forwarded-For': '203.0.113.' + value, Forwarded: 'for=192.0.2.' + value } });
  assert.equal(api.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM account_rate_limits WHERE id LIKE 'login-ip:%'").get().n, 1);
});
test('exact trusted proxies accept one IP only; default and nonmatching peers never trust XFF', () => {
  assert.equal(verifiedClientIp('::ffff:127.0.0.1', '203.0.113.1'), '127.0.0.1');
  assert.equal(verifiedClientIp('127.0.0.1', '203.0.113.1', 'loopback'), '203.0.113.1');
  assert.equal(verifiedClientIp('172.28.91.2', '203.0.113.2', '172.28.91.2'), '203.0.113.2');
  assert.equal(verifiedClientIp('172.28.91.3', '203.0.113.2', '172.28.91.2'), '172.28.91.3');
  assert.equal(verifiedClientIp('203.0.113.1', '192.0.2.1', 'loopback'), '203.0.113.1');
  assert.throws(() => verifiedClientIp('127.0.0.1', '198.51.100.1,192.0.2.1', 'loopback'), error => error.status === 400);
  assert.throws(() => parseTrustedProxies('true')); assert.throws(() => parseTrustedProxies('172.28.91.0/29')); assert.throws(() => normalizePublicOrigin('https://user:pass@example.test'));
});
test('native body limits reject declared/chunked oversized uploads and preserve the separate legacy limit', async t => {
  const { base } = await server(t, { requestTimeoutMs: 2000 });
  async function raw({ chunked = false, path = '/api/account/register', bytes = MAX_REQUEST_BYTES + 1 } = {}) {
    return new Promise((resolveResponse, reject) => {
      const req = httpRequest(base + path, { method: 'POST', agent: false, headers: { Origin: publicOrigin, 'Content-Type': 'application/json', ...(chunked ? {} : { 'Content-Length': bytes }) } }, res => { let text = ''; res.setEncoding('utf8'); res.on('data', chunk => text += chunk); res.on('end', () => resolveResponse({ status: res.statusCode, text })); res.on('error', reject); });
      req.on('error', reject);
      req.setTimeout(5000, () => req.destroy(new Error('HTTP response timeout')));
      // A declared oversized request must be rejected from its headers. Sending a
      // large body here races a legitimate early connection-close with write EPIPE.
      if (chunked) req.end('x'.repeat(bytes)); else req.end();
    });
  }
  for (const result of [await raw(), await raw({ chunked: true }), await raw({ path: '/api/live/rooms', bytes: MAX_LEGACY_ROOM_REQUEST_BYTES + 1 })]) {
    assert.equal(result.status, 413); assert.match(JSON.parse(result.text).error, /большой запрос/);
  }
});
test('native HTTP closes a stalled body with an explicit timeout response', async t => {
  const { base } = await server(t, { requestTimeoutMs: 100 });
  const result = await new Promise((resolveResponse, reject) => {
    const req = httpRequest(base + '/api/account/register', { method: 'POST', agent: false, headers: { Origin: publicOrigin, 'Content-Type': 'application/json', 'Content-Length': 100 } }, res => { let text = ''; res.setEncoding('utf8'); res.on('data', chunk => text += chunk); res.on('end', () => resolveResponse({ status: res.statusCode, text })); res.on('error', reject); });
    req.on('error', reject); req.setTimeout(5000, () => req.destroy(new Error('HTTP response timeout'))); req.write('{');
  });
  assert.equal(result.status, 408); assert.match(JSON.parse(result.text).error, /время/);
});
test('a valid legacy SQL answer larger than 650 KB survives PUT and observer GET unchanged', async t => {
  const { call } = await server(t);
  const created = await call('/api/live/rooms', { method: 'POST', data: {
    lab: 'sql', ttlSeconds: 300, taskPayload: { version: 1, kind: 'sql-task', dataset: 'bookstore-v1', dialect: 'sqlite', task: { id: 'large-sql', title: 'Large SQL answer', description: 'Preserve the query and its run result.', minutes: 20, exerciseId: null } },
  } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const sql = '/*' + '界'.repeat(99980) + '*/ SELECT 1;';
  const runSql = '/*' + 'x'.repeat(79980) + '*/ SELECT 1;';
  const values = Array.from({ length: 100 }, () => ['x'.repeat(1500), 'y'.repeat(1500)]);
  const state = { snapshot: { ...created.value.taskPayload, kind: 'sql-answer', answer: { sql, notes: '界'.repeat(4000), startedAt: Date.now(), finishedAt: null } }, extra: { lastRun: { kind: 'query', sql: runSql, status: 'success', results: [{ columns: ['first','second'], values, rowCount: 100, truncated: false }], finishedAt: Date.now() } } };
  const data = { baseRevision: 0, mutationId: crypto.randomUUID(), state };
  const bytes = Buffer.byteLength(JSON.stringify(data));
  assert.ok(bytes > MAX_REQUEST_BYTES, 'the regression must cross the former transport limit');
  assert.ok(bytes < MAX_LEGACY_ROOM_REQUEST_BYTES);
  const saved = await call('/api/live/rooms/' + created.value.id, { method: 'PUT', headers: { Authorization: 'Bearer ' + created.value.candidateToken }, data });
  assert.equal(saved.status, 200, JSON.stringify(saved.value));
  const observed = await call('/api/live/rooms/' + created.value.id, { headers: { Authorization: 'Bearer ' + created.value.observerToken } });
  assert.equal(observed.status, 200); assert.equal(observed.value.revision, 1);
  assert.deepEqual(observed.value.state, state);
});
test('a processing timeout does not commit delayed registration work after abort', async t => {
  const { api, call } = await server(t, { handlerTimeoutMs: 1 });
  const result = await call('/api/account/register', { method: 'POST', data: { email: 'late@example.test', name: 'Late', password } }); assert.equal(result.status, 504);
  // Shutdown waits for in-flight KDF work; the request-scoped DB rejects its delayed write.
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(api.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM account_users').get().n, 0);
});
test('Set-Cookie response values remain separate and API caching validators are removed', async () => {
  const headers = new Headers({ ETag: 'private', 'Cache-Control': 'public,max-age=100' }); headers.append('Set-Cookie', 'one=1; Path=/'); headers.append('Set-Cookie', 'two=2; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  const stored = new Map(), res = { setHeader: (name, value) => stored.set(name.toLowerCase(), value), removeHeader: name => stored.delete(name.toLowerCase()), end() {} };
  await writeFetchResponse(res, new Response(null, { headers }), 'HEAD');
  assert.deepEqual(stored.get('set-cookie'), ['one=1; Path=/', 'two=2; Expires=Thu, 01 Jan 1970 00:00:00 GMT']); assert.equal(stored.get('cache-control'), 'private, no-store'); assert.equal(stored.has('etag'), false);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { handleAccountRequest } from '../backend/legacy/node/server/account-api.js';
import { handleLearningRequest } from '../backend/legacy/node/server/learning-api.js';
import { handleInterviewRequest } from '../backend/legacy/node/server/interview-api.js';
import { handleLiveRequest } from '../backend/legacy/node/server/live-room-api.js';
import { DUMMY_PASSWORD_HASH, hashAccountToken } from '../backend/legacy/node/server/account-service.js';
import { securityClientIp } from '../backend/legacy/node/server/security-context.js';

const NOW = 1796467200000, ORIGIN = 'http://localhost:8080';
function fixture() {
  const sqlite = new DatabaseSync(':memory:'); sqlite.exec('PRAGMA foreign_keys=ON');
  for (const file of readdirSync(new URL('../backend/legacy/node/drizzle/', import.meta.url)).filter(file => file.endsWith('.sql')).sort()) sqlite.exec(readFileSync(new URL('../backend/legacy/node/drizzle/' + file, import.meta.url), 'utf8'));
  let transaction = Promise.resolve(), beforeBatch = null;
  const DB = {
    prepare(sql) {
      const make = params => ({
        bind(...values) { return make(values); },
        async first() { return sqlite.prepare(sql).get(...params) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...params) }; },
        async run() { const meta = sqlite.prepare(sql).run(...params); return { success: true, meta: { changes: Number(meta.changes) } }; },
      }); return make([]);
    },
    async batch(statements) {
      if (beforeBatch) { const hook = beforeBatch; beforeBatch = null; await hook(); }
      const work = transaction.then(async () => { sqlite.exec('BEGIN'); try { const values = []; for (const statement of statements) values.push(await statement.run()); sqlite.exec('COMMIT'); return values; } catch (error) { sqlite.exec('ROLLBACK'); throw error; } });
      transaction = work.catch(() => {}); return work;
    },
  };
  async function user(role = 'student') {
    const id = crypto.randomUUID(), token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    sqlite.prepare('INSERT INTO account_users(id,email,password_hash,name,role,auth_version,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?)').run(id, id + '@example.test', DUMMY_PASSWORD_HASH, 'Security QA', role, NOW, NOW);
    sqlite.prepare('INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(?,?,0,?,?)').run(await hashAccountToken(token), id, NOW, NOW + 86400000);
    return { id, cookie: 'analyst_session=' + token };
  }
  async function call(path, { method = 'GET', actor, token, data, headers = {}, env = {}, now = NOW } = {}) {
    const request = new Request(ORIGIN + path, { method, headers: { ...(!['GET', 'HEAD'].includes(method) ? { Origin: ORIGIN } : {}), ...(actor ? { Cookie: actor.cookie } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const handler = path.startsWith('/api/account') ? handleAccountRequest : path.startsWith('/api/learning') ? handleLearningRequest : path.startsWith('/api/live') ? handleLiveRequest : handleInterviewRequest;
    const response = await handler(request, { DB, ...env }, { now }); return { status: response.status, headers: response.headers, value: await response.json() };
  }
  function revoke(actor) { sqlite.prepare('UPDATE account_users SET role=?,auth_version=auth_version+1 WHERE id=?').run('student', actor.id); sqlite.prepare('DELETE FROM account_sessions WHERE user_id=?').run(actor.id); }
  return { sqlite, DB, call, user, revoke, beforeBatch: hook => { beforeBatch = hook; }, close: () => sqlite.close() };
}
const lesson = () => ({ title: "SQL '); DROP TABLE account_users; --", body: '<img src=x onerror=alert(1)>', videoUrl: '', published: true, homework: [{ title: 'Условие', description: 'Проверьте границы авторизации.', lab: 'debug', domainId: 'booking', level: 'middle', minutes: 3 }] });
const config = () => ({ title: 'Security QA interview', domainId: 'booking', stages: [{ id: 'one', title: 'Условие', description: 'Проверка доступа.', lab: 'debug', level: 'middle', minutes: 3 }] });
const liveTask = { version: 1, kind: 'task', task: { id: 'security-qa', title: 'Security QA', description: 'Проверьте схему.', duration: 3, domainId: 'bookstore' } };

test('verified runtime IP takes precedence over client forwarding headers and fails closed on malformed adapter context', () => {
  const request = new Request(ORIGIN, { headers: { 'CF-Connecting-IP': '198.51.100.1', 'X-Forwarded-For': '203.0.113.1' } });
  assert.equal(securityClientIp(request, { SECURITY_CLIENT_IP: '127.0.0.1' }), '127.0.0.1');
  assert.equal(securityClientIp(request, { SECURITY_CLIENT_IP: '' }), 'local-or-proxy');
  assert.equal(securityClientIp(request, { SECURITY_CLIENT_IP: null }), 'local-or-proxy');
  assert.equal(securityClientIp(request, {}), '198.51.100.1', 'legacy Worker retains its Cloudflare-provided identity');
});

test('spoofing CF and XFF cannot reset the trusted-IP login or teacher room-creation quotas', async t => {
  const f = fixture(); t.after(f.close); const env = { SECURITY_CLIENT_IP: '127.0.0.1' }; const teacher = await f.user('teacher');
  const ipKey = 'login-ip:' + await hashAccountToken('127.0.0.1');
  f.sqlite.prepare('INSERT INTO account_rate_limits(id,hits,expires_at) VALUES(?,30,?)').run(ipKey, NOW + 900000);
  for (const ip of ['198.51.100.7', '203.0.113.9']) {
    const headers = { 'CF-Connecting-IP': ip, 'X-Forwarded-For': ip };
    const login = await f.call('/api/account/login', { method: 'POST', data: { email: 'absent@example.test', password: 'test-password' }, env, headers });
    assert.equal(login.status, 429);
  }
  const day = Math.floor(NOW / 86400000);
  for (const [prefix, path, data] of [['', '/api/live/rooms', { lab: 'er', taskPayload: liveTask }], ['interview:', '/api/interviews', { config: config() }]]) {
    const key = await hashAccountToken(prefix + day + ':127.0.0.1');
    f.sqlite.prepare('INSERT INTO live_room_limits(id,hits,expires_at) VALUES(?,60,?)').run(key, NOW + 86400000);
    const created = await f.call(path, { method: 'POST', actor: teacher, data, env, headers: { 'CF-Connecting-IP': 'different-address' } });
    assert.equal(created.status, 429, path);
  }
});

test('prepared lesson text remains inert data and private API replies cannot be shared-cache hits', async t => {
  const f = fixture(); t.after(f.close); const teacher = await f.user('teacher');
  const created = await f.call('/api/learning/lessons', { method: 'POST', actor: teacher, data: lesson() });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const loaded = await f.call('/api/learning', { actor: teacher });
  assert.equal(loaded.value.lessons[0].title, lesson().title); assert.equal(loaded.value.lessons[0].body, lesson().body);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM account_users').get().n, 1);
  const room = await f.call('/api/interviews', { method: 'POST', actor: teacher, data: { config: config() } });
  const responses = [created, loaded, room, await f.call('/api/account/me', { actor: teacher }), await f.call('/api/interviews/' + room.value.id, { token: room.value.candidateToken })];
  for (const response of responses) {
    assert.match(response.headers.get('cache-control'), /private.*no-store/);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  }
});

test('a teacher session revoked before the lesson transaction cannot create curriculum', async t => {
  const f = fixture(); t.after(f.close); const teacher = await f.user('teacher');
  f.beforeBatch(() => f.revoke(teacher));
  const result = await f.call('/api/learning/lessons', { method: 'POST', actor: teacher, data: lesson() });
  assert.ok([401, 403, 409].includes(result.status), JSON.stringify(result));
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM learning_lessons').get().n, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM learning_homework').get().n, 0);
});

test('revoked owner and teacher sessions cannot mutate or disclose an owned interview at commit', async t => {
  const f = fixture(); t.after(f.close); const teacher = await f.user('teacher'), student = await f.user();
  const created = await f.call('/api/learning/lessons', { method: 'POST', actor: teacher, data: lesson() });
  assert.equal(created.status, 201);
  const homeworkId = created.value.lesson.homework[0].id;
  const run = await f.call('/api/learning/homework/' + homeworkId + '/start', { method: 'POST', actor: student, data: {} }); assert.equal(run.status, 201);
  const before = await f.call('/api/interviews/' + run.value.id, { actor: student });
  for (const [actor, action, fields] of [[student, 'start', { stageId: 'work' }], [teacher, 'assessment', { assessment: { stages: {}, summary: 'revoked assessment' } }]]) {
    f.beforeBatch(() => f.revoke(actor));
    const result = await f.call('/api/interviews/' + run.value.id, { method: 'PUT', actor, data: { action, ...fields, revision: before.value.revision, mutationId: crypto.randomUUID() } });
    assert.ok([401, 403].includes(result.status), JSON.stringify(result));
    for (const key of ['state', 'assessment', 'materials', 'rubrics']) assert.equal(result.value[key], undefined);
  }
  const stored = f.sqlite.prepare('SELECT state_json,assessment_json,revision FROM interview_sessions WHERE id=?').get(run.value.id);
  assert.equal(stored.revision, before.value.revision);
  assert.equal(JSON.parse(stored.state_json).stages.work.startedAt, null);
  assert.equal(stored.assessment_json, '{}');
});

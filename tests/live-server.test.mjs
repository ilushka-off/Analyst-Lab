import { seedShareActor, isObserverCapability } from './helpers/share-actor.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { handleLiveRequest, normalizeTask, normalizeState, ROOM_LIFETIME, DEFAULT_ROOM_TTL_SECONDS, MIN_ROOM_TTL_SECONDS, MAX_ROOM_TTL_SECONDS } from '../backend/legacy/node/server/live-room-api.js';
import { validatePayload } from '../frontend/src/codec.js';
import { validateApiPayload } from '../frontend/src/api-share.js';
import { validateSqlPayload } from '../frontend/src/sql-share.js';

const NOW = 1796467200000;
const origin = 'https://labs.example.test';
function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../backend/legacy/node/drizzle/', import.meta.url)).filter(file => file.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(`../backend/legacy/node/drizzle/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(sql) {
      const make = params => ({
        bind(...values) { return make(values); },
        async first() { return sqlite.prepare(sql).get(...params) ?? null; },
        async run() { const meta = sqlite.prepare(sql).run(...params); return { success: true, meta: { changes: Number(meta.changes) } }; },
      });
      return make([]);
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try { const values = []; for (const stmt of statements) values.push(await stmt.run()); sqlite.exec('COMMIT'); return values; }
      catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  };
  async function call(path, { method = 'GET', token, data, now = NOW, headers = {} } = {}) {
    const needsStaff = (method === 'POST' && path === '') || isObserverCapability(sqlite, 'live_rooms', token);
    const creator = needsStaff ? seedShareActor(sqlite, { now }) : null;
    const request = new Request(origin + '/api/live/rooms' + path, { method, headers: { ...(creator ? { Origin: origin, Cookie: creator.cookie } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const response = await handleLiveRequest(request, { DB }, { now });
    return { status: response.status, headers: response.headers, value: await response.json() };
  }
  return { sqlite, DB, call, close: () => sqlite.close() };
}
function task(lab) {
  const common = { id: 'existing-task', title: 'Пробное интервью', description: 'Покажите решение задачи.', ...(lab === 'er' ? { duration: 20 } : { minutes: 20, exerciseId: null }) };
  return lab === 'er' ? { version: 1, kind: 'task', task: { ...common, domainId: 'bookstore' } }
    : lab === 'api' ? { version: 1, kind: 'api-task', task: { ...common, domainId: 'booking' } }
      : { version: 1, kind: 'sql-task', task: common, dataset: 'bookstore-v1', domain: 'bookstore', dialect: 'postgres' };
}
function state(room, content = 'first') {
  const answer = { notes: 'Комментарий', startedAt: NOW, finishedAt: null,
    ...(room.lab === 'er' ? { code: content, positions: { book: { x: 10, y: 20 } } } : room.lab === 'api' ? { source: content, format: 'yaml' } : { sql: content }) };
  return { snapshot: { ...room.taskPayload, kind: room.lab === 'er' ? 'answer' : room.lab + '-answer', answer }, extra: null };
}
async function create(f, lab = 'er', taskPayload = task(lab)) {
  const response = await f.call('', { method: 'POST', data: { lab, taskPayload } });
  assert.equal(response.status, 201, JSON.stringify(response.value)); return response.value;
}
const put = (f, room, value, baseRevision = 0, mutationId = crypto.randomUUID()) => f.call('/' + room.id, { method: 'PUT', token: room.candidateToken, data: { baseRevision, mutationId, state: value } });

test('creation drops teacher solution, separates roles and stores only capability hashes', async t => {
  const f = fixture(); t.after(f.close);
  const original = { ...task('er'), answer: { code: 'teacher secret' }, candidateToken: 'injected' };
  const room = await create(f, 'er', original);
  assert.notEqual(room.taskPayload.task.id, original.task.id);
  assert.equal(room.taskPayload.answer, undefined);
  assert.notEqual(room.candidateToken, room.observerToken);
  for (const token of [room.candidateToken, room.observerToken]) assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const row = f.sqlite.prepare('SELECT * FROM live_rooms WHERE id = ?').get(room.id);
  assert.equal(row.state_json, null);
  assert.match(row.candidate_hash, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(row).includes(room.candidateToken));
  const read = await f.call('/' + room.id, { token: room.observerToken });
  assert.equal(read.value.role, 'observer');
  assert.equal(read.value.candidateToken, undefined);
  assert.equal(read.value.candidate_hash, undefined);
  assert.match(read.headers.get('cache-control'), /no-store/);
});

test('all three lab snapshots cross the API and retain their established codecs', async t => {
  const f = fixture(); t.after(f.close);
  const validators = { er: validatePayload, sql: validateSqlPayload, api: validateApiPayload };
  for (const lab of ['er', 'sql', 'api']) {
    const room = await create(f, lab), value = state(room, 'Unicode: привет\n<script>never execute</script>');
    assert.equal((await put(f, room, value)).status, 200);
    const watched = await f.call('/' + room.id, { token: room.observerToken });
    assert.equal(watched.value.revision, 1);
    assert.deepEqual(validators[lab](watched.value.state.snapshot), validators[lab](value.snapshot));
    const delta = await f.call('/' + room.id + '?since=1', { token: room.observerToken });
    assert.equal(Object.hasOwn(delta.value, 'state'), false);
    assert.equal(delta.value.role, 'observer');
  }
});

test('observer and unrelated capabilities cannot write or read another room', async t => {
  const f = fixture(); t.after(f.close);
  const room = await create(f), other = await create(f);
  assert.equal((await f.call('/' + room.id)).status, 401);
  assert.equal((await f.call('/' + room.id, { token: other.candidateToken })).status, 403);
  const response = await f.call('/' + room.id, { method: 'PUT', token: room.observerToken, data: { baseRevision: 0, mutationId: crypto.randomUUID(), state: state(room) } });
  assert.equal(response.status, 403);
  assert.equal((await f.call('/' + room.id, { token: room.candidateToken })).value.revision, 0);
});

test('optimistic concurrency prevents stale overwrite and retries are idempotent', async t => {
  const f = fixture(); t.after(f.close);
  const room = await create(f), mutationId = crypto.randomUUID();
  assert.equal((await put(f, room, state(room, 'newest'), 0, mutationId)).value.revision, 1);
  assert.equal((await put(f, room, state(room, 'newest'), 0, mutationId)).value.revision, 1);
  const stale = await put(f, room, state(room, 'stale'), 0);
  assert.equal(stale.status, 409);
  assert.equal(stale.value.state.snapshot.answer.code, 'newest');
  const raced = await Promise.all([put(f, room, state(room, 'tab A'), 1), put(f, room, state(room, 'tab B'), 1)]);
  assert.deepEqual(raced.map(r => r.status).sort(), [200, 409]);
  assert.equal((await f.call('/' + room.id, { token: room.observerToken })).value.revision, 2);
});

test('room task and dialect are immutable; invalid content never replaces saved state', async t => {
  const f = fixture(); t.after(f.close);
  const room = await create(f, 'sql'), value = state(room, 'SELECT 1;');
  value.snapshot.dialect = 'sqlite';
  assert.equal((await put(f, room, value)).status, 400);
  value.snapshot.dialect = 'postgres'; value.snapshot.answer.sql = 'x'.repeat(100001);
  assert.equal((await put(f, room, value)).status, 400);
  value.snapshot.answer.sql = 'SELECT 1;'; value.snapshot.answer.finishedAt = NOW - 1;
  assert.equal((await put(f, room, value)).status, 400);
  assert.equal((await f.call('/' + room.id, { token: room.observerToken })).value.state, null);
});

test('SQL results, truncation and DML metadata are transferred without executing SQL', async t => {
  const f = fixture(); t.after(f.close);
  const room = await create(f, 'sql'), value = state(room, 'SELECT title FROM book;');
  value.extra = { lastRun: { kind: 'query', sql: 'SELECT title FROM book;', sqlTruncated: false, status: 'success', modified: 0, results: [{ columns: ['title', 'price'], values: [['Книга', 200], [null, 100]], rowCount: 123, truncated: true }], durationMs: 42, finishedAt: NOW + 100 } };
  assert.equal((await put(f, room, value)).status, 200);
  const read = await f.call('/' + room.id, { token: room.observerToken });
  assert.deepEqual(read.value.state.extra, value.extra);
  const malformed = structuredClone(value); malformed.extra.lastRun.results[0].values[0].push('extra column');
  assert.equal((await put(f, room, malformed, 1)).status, 400);
  const huge = structuredClone(value); huge.extra.lastRun.results[0].values[0][0] = 'x'.repeat(2001);
  assert.equal((await put(f, room, huge, 1)).status, 400);
});

test('presence does not change document revision; expiry closes links', async t => {
  const f = fixture(); t.after(f.close);
  const room = await create(f);
  await f.call('/' + room.id + '/presence', { method: 'POST', token: room.observerToken, data: {}, now: NOW + 1000 });
  await f.call('/' + room.id + '/presence', { method: 'POST', token: room.candidateToken, data: {}, now: NOW + 2000 });
  const current = await f.call('/' + room.id, { token: room.candidateToken, now: NOW + 3000 });
  assert.equal(current.value.revision, 0);
  assert.deepEqual(current.value.presence, { observerAt: NOW + 1000, candidateAt: NOW + 2000 });
  assert.equal((await f.call('/' + room.id, { token: room.observerToken, now: NOW + ROOM_LIFETIME + 1 })).status, 410);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM live_rooms').get().n, 0);
});

test('room TTL uses server creation time, defaults to three hours and accepts custom durations', async t => {
  const f = fixture(); t.after(f.close);
  const defaultRoom = await create(f);
  assert.equal(DEFAULT_ROOM_TTL_SECONDS, 3 * 60 * 60);
  assert.equal(defaultRoom.expiresAt - defaultRoom.createdAt, DEFAULT_ROOM_TTL_SECONDS * 1000);
  for (const ttlSeconds of [MIN_ROOM_TTL_SECONDS, 30 * 60, 60 * 60, 77 * 60, 24 * 60 * 60, MAX_ROOM_TTL_SECONDS]) {
    const response = await f.call('', { method: 'POST', data: { lab: 'api', taskPayload: task('api'), ttlSeconds } });
    assert.equal(response.status, 201);
    const room = response.value;
    assert.equal(room.createdAt, NOW);
    assert.equal(room.expiresAt, NOW + ttlSeconds * 1000);
    // Neither document changes, reset timer, nor heartbeats extend a capability.
    const reset = state(room); reset.snapshot.answer.startedAt = null;
    assert.equal((await put(f, room, reset)).status, 200);
    await f.call('/' + room.id + '/presence', { method: 'POST', token: room.candidateToken, data: {}, now: room.expiresAt - 1 });
    const current = await f.call('/' + room.id, { token: room.observerToken, now: room.expiresAt - 1 });
    assert.equal(current.status, 200);
    assert.equal(current.value.expiresAt, room.expiresAt);
    assert.equal(f.sqlite.prepare('SELECT expires_at FROM live_rooms WHERE id=?').get(room.id).expires_at, room.expiresAt);
  }
});

test('invalid TTL is rejected before storing a room or consuming creation quota', async t => {
  const f = fixture(); t.after(f.close);
  for (const ttlSeconds of [null, true, '3600', 0, -1, 299, 300.5, 604801, Number.MAX_SAFE_INTEGER, {}, []]) {
    const response = await f.call('', { method: 'POST', data: { lab: 'er', taskPayload: task('er'), ttlSeconds } });
    assert.equal(response.status, 400, JSON.stringify(ttlSeconds));
    assert.match(response.value.error, /Срок действия/);
  }
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM live_rooms').get().n, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM live_room_limits').get().n, 0);
});

test('both capabilities lose read, write and presence access exactly at their TTL boundary', async t => {
  const f = fixture(); t.after(f.close);
  const cases = [
    { role: 'candidate', method: 'GET', suffix: '' },
    { role: 'observer', method: 'GET', suffix: '' },
    { role: 'candidate', method: 'PUT', suffix: '' },
    { role: 'candidate', method: 'POST', suffix: '/presence' },
    { role: 'observer', method: 'POST', suffix: '/presence' },
  ];
  for (const { role, method, suffix } of cases) {
    const created = await f.call('', { method: 'POST', data: { lab: 'er', taskPayload: task('er'), ttlSeconds: 300 } });
    const room = created.value;
    assert.equal((await f.call('/' + room.id, { token: room[role + 'Token'], now: room.expiresAt - 1 })).status, 200);
    const data = method === 'POST' ? {} : method === 'PUT' ? { baseRevision: 0, mutationId: crypto.randomUUID(), state: state(room) } : undefined;
    const expired = await f.call('/' + room.id + suffix, { method, token: room[role + 'Token'], data, now: room.expiresAt });
    assert.equal(expired.status, 410, role + ' ' + method);
    assert.match(expired.value.error, /Срок ссылки истёк/);
    assert.equal(expired.value.state, undefined);
    assert.equal((await f.call('/' + room.id, { token: room.observerToken, now: room.expiresAt + 1 })).status, 404);
  }
});

test('request origin, payload limits and creation quotas are enforced', async t => {
  const f = fixture(); t.after(f.close);
  assert.equal((await f.call('', { method: 'POST', data: { lab: 'er', taskPayload: task('er') }, headers: { Origin: 'https://unrelated.test' } })).status, 403);
  const room = await create(f);
  assert.equal((await f.call('/' + room.id, { method: 'PUT', token: room.candidateToken, data: { oversized: 'x'.repeat(1050001) } })).status, 413);
  f.sqlite.prepare('UPDATE live_room_limits SET hits=60').run();
  assert.equal((await f.call('', { method: 'POST', data: { lab: 'er', taskPayload: task('er') } })).status, 429);
  assert.equal(normalizeTask('er', task('er')).kind, 'task');
  assert.throws(() => normalizeState('er', { snapshot: { ...state(room).snapshot, answer: { code: '', notes: '', startedAt: null, finishedAt: NOW } }, extra: null }, room.taskPayload), /времени/);
});

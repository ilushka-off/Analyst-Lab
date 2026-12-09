import assert from 'node:assert/strict';
import test from 'node:test';
import { LiveSession } from '../frontend/src/live-session.js';
import { validatePayload } from '../frontend/src/codec.js';
import { validateSqlPayload } from '../frontend/src/sql-share.js';
import { validateApiPayload } from '../frontend/src/api-share.js';

const ID = '60ce2afa-ef1f-463a-81eb-12c05a0a0123';
const CANDIDATE = 'candidate-token-abcdefghijklmnopqrstuvwxyz';
const OBSERVER = 'observer-token-abcdefghijklmnopqrstuvwxyz';
const task = { version: 1, kind: 'task', task: { id: 'room-task', title: 'Книги', description: 'Опишите книги и заказы.', duration: 20, domainId: 'bookstore' } };
const state = code => ({ snapshot: { ...task, kind: 'answer', answer: { code, notes: '', startedAt: null, finishedAt: null, positions: {} } }, extra: null });
const clone = value => JSON.parse(JSON.stringify(value));
const reply = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const memoryStorage = (values = new Map()) => ({
  getItem: key => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, value),
  removeItem: key => values.delete(key),
  key: index => [...values.keys()][index] ?? null,
  get length() { return values.size; },
});

function environment(t, { role = 'candidate', hintedRole = role, initialState = null, revision = 0, storage } = {}) {
  const originals = new Map();
  const setGlobal = (key, value) => { originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }); };
  const values = storage || new Map();
  const redirects = [];
  setGlobal('location', { replace: url => redirects.push(url), origin: 'https://interview.example', hash: `#live=${ID}.${hintedRole}.${role === 'candidate' ? CANDIDATE : OBSERVER}` });
  setGlobal('localStorage', memoryStorage(values));
  setGlobal('sessionStorage', memoryStorage());
  setGlobal('confirm', () => true);
  const server = { revision, state: initialState, puts: [], requests: [], mutations: new Map(), failure: null, putGate: null };
  const envelope = () => ({ id: ID, lab: 'er', role, taskPayload: clone(task), revision: server.revision, state: server.state && clone(server.state), createdAt: Date.now() - 1000, expiresAt: Date.now() + 86400000 * 7, serverNow: Date.now(), presence: { candidateAt: Date.now(), observerAt: Date.now() } });
  setGlobal('fetch', async (path, options = {}) => {
    if (path === '/api/account/me') return reply({ user: { id: 'qa-teacher', role: 'teacher' } });
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    server.requests.push({ path, method, body, authorization: options.headers?.Authorization });
    if (method === 'POST' && path === '/api/live/rooms') {
      if (server.createGate) await server.createGate;
      const createdAt = Date.now();
      return reply({ ...envelope(), createdAt, expiresAt: createdAt + body.ttlSeconds * 1000, taskPayload: body.taskPayload, candidateToken: CANDIDATE, observerToken: OBSERVER });
    }
    if (method === 'POST' && path.endsWith('/presence')) return reply({ serverNow: Date.now(), presence: envelope().presence });
    if (method === 'GET') {
      if (server.failure === 'get-offline') throw new TypeError('Network unavailable');
      const result = envelope();
      if (new URL(path, location.origin).searchParams.get('since') === String(server.revision)) delete result.state;
      return reply(result);
    }
    assert.equal(method, 'PUT');
    server.puts.push(body);
    if (server.putGate) await server.putGate;
    if (server.failure === 'offline') throw new TypeError('Network unavailable');
    if (server.failure === 'expired') return reply({ error: 'expired', serverNow: Date.now() }, 410);
    if (server.mutations.has(body.mutationId)) return reply({ revision: server.mutations.get(body.mutationId), serverNow: Date.now() });
    if (body.baseRevision !== server.revision) return reply({ ...envelope(), error: 'conflict' }, 409);
    server.state = clone(body.state); server.revision++;
    server.mutations.set(body.mutationId, server.revision);
    if (server.failure === 'lost-ack') { server.failure = null; throw new TypeError('Reply lost after commit'); }
    return reply({ revision: server.revision, serverNow: Date.now() });
  });
  let current = state('initial');
  const events = { load: [], remote: [], modes: [] }, sessions = [];
  const create = () => {
    const session = new LiveSession({ permissionCheck:async()=>({role:'teacher'}), requestFetch:(...args)=>globalThis.fetch(...args),
      lab: 'er', getTask: () => task, getState: () => current,
      onLoad: value => { events.load.push(value); if (value.state) current = clone(value.state); },
      onRemote: value => { events.remote.push(value); if (value.state) current = clone(value.state); },
      onMode: value => events.modes.push(value),
    });
    sessions.push(session); return session;
  };
  t.after(() => {
    for (const session of sessions) session.destroy();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  });
  return { server, values, events, create, redirects, setGlobal, setState: value => { current = value; }, getState: () => current, envelope };
}

async function connected(env) {
  const session = env.create();
  assert.equal(await session.connectFromUrl(), true);
  session.ready(); session._pause();
  return session;
}

test('ordinary links are untouched; malformed live links stay active and read-only', async t => {
  const env = environment(t);
  location.hash = '#task=ordinary';
  const ordinary = env.create();
  assert.equal(await ordinary.connectFromUrl(), false);
  assert.equal(ordinary.active, false);
  location.hash = '#live=broken';
  const malformed = env.create();
  assert.equal(await malformed.connectFromUrl(), true);
  assert.equal(malformed.active, true);
  assert.equal(malformed.writable, false);
  assert.equal(env.server.requests.length, 0);
});

test('serverNow rounds fractional clock offsets to timestamps accepted by all three codecs', t => {
  const env = environment(t), session = env.create();
  for (const offset of [0.5, -0.5, 1200.25, -2400.75]) {
    session._clockOffset = offset;
    const now = session.serverNow();
    assert.ok(Number.isInteger(now));
    const er = state('Table books { id int [pk] }').snapshot;
    er.answer.startedAt = now;
    er.answer.finishedAt = now + 5000;
    assert.doesNotThrow(() => validatePayload(er));
    const sharedTask = { ...task.task, minutes: 20, exerciseId: null };
    assert.doesNotThrow(() => validateSqlPayload({ version: 1, kind: 'sql-answer', dataset: 'bookstore-v1', dialect: 'postgres', task: sharedTask, answer: { sql: 'SELECT 1;', notes: '', startedAt: now, finishedAt: now + 5000 } }));
    assert.doesNotThrow(() => validateApiPayload({ version: 1, kind: 'api-answer', task: sharedTask, answer: { source: 'openapi: 3.1.0', format: 'yaml', notes: '', startedAt: now, finishedAt: now + 5000 } }));
  }
});

test('the server role overrides URL wording and an observer never queues writes', async t => {
  const env = environment(t, { role: 'observer', hintedRole: 'candidate' });
  const session = await connected(env);
  assert.equal(session.role, 'observer');
  assert.equal(session.writable, false);
  assert.equal(env.events.load[0].role, 'observer');
  assert.equal(env.server.requests[0].authorization, `Bearer ${OBSERVER}`);
  session.changed(); await session.flush();
  assert.equal(env.server.puts.length, 0);
});

test('creation sends a task without an answer and leaves the creator in ordinary mode', async t => {
  const env = environment(t), session = env.create();
  session.getTask = () => state('SECRET CANDIDATE CODE').snapshot;
  session._ready = true;
  session._ui = { error: { textContent: '' } };
  session._render = () => {};
  session._showLinks = () => {};
  await session._create();
  const creation = env.server.requests.find(item => item.method === 'POST');
  assert.equal(creation.path, '/api/live/rooms');
  assert.equal(creation.body.taskPayload.kind, 'task');
  assert.equal(creation.body.taskPayload.answer, undefined);
  assert.equal(creation.body.ttlSeconds, 10800);
  assert.ok(!JSON.stringify(creation.body).includes('SECRET'));
  assert.equal(creation.authorization, undefined);
  assert.equal(session.active, false);
  assert.equal(new URL(session._created.candidate).origin, location.origin);
  assert.match(new URL(session._created.observer).hash, /\.observer\./);
});

test('observer polling does not reapply unchanged state and applies a higher revision once', async t => {
  const env = environment(t, { role: 'observer', initialState: state('v1'), revision: 1 });
  const session = await connected(env);
  await session._poll();
  assert.equal(env.events.remote.length, 0);
  env.server.state = state('v2'); env.server.revision++;
  await session._poll(); await session._poll();
  assert.equal(env.events.remote.length, 1);
  assert.equal(env.events.remote[0].state.snapshot.answer.code, 'v2');
});

test('candidate changes coalesce before sending and are persisted before the request', async t => {
  const env = environment(t), session = await connected(env);
  env.setState(state('a')); session.changed();
  env.setState(state('ab')); session.changed();
  assert.equal(env.values.size, 1);
  assert.equal(session._queue.length, 1);
  assert.equal(await session.flush(), true);
  assert.equal(env.server.puts.length, 1);
  assert.equal(env.server.state.snapshot.answer.code, 'ab');
  assert.equal(env.values.size, 0);
});

test('single-flight delivery retains the latest following change and advances its base revision', async t => {
  const env = environment(t), session = await connected(env);
  let release;
  env.server.putGate = new Promise(resolve => { release = resolve; });
  env.setState(state('a')); session.changed();
  const first = session.flush();
  await Promise.resolve();
  env.setState(state('ab')); session.changed();
  env.setState(state('abc')); session.changed();
  const second = session.flush();
  assert.equal(env.server.puts.length, 1);
  assert.equal(session._queue.length, 2);
  release();
  assert.equal(await first, true); assert.equal(await second, true);
  assert.equal(env.server.puts.length, 2);
  assert.equal(env.server.puts[1].baseRevision, 1);
  assert.equal(env.server.puts[1].state.snapshot.answer.code, 'abc');
  assert.notEqual(env.server.puts[0].mutationId, env.server.puts[1].mutationId);
});

test('offline editing remains writable and retry reuses an immutable mutation id/body', async t => {
  const env = environment(t), session = await connected(env);
  env.server.failure = 'offline';
  env.setState(state('offline first')); session.changed();
  assert.equal(await session.flush(), false);
  assert.equal(session.writable, true);
  const firstRequest = clone(env.server.puts[0]);
  env.setState(state('offline latest')); session.changed();
  env.server.failure = null;
  assert.equal(await session.flush(), true);
  assert.deepEqual(env.server.puts[1], firstRequest);
  assert.equal(env.server.state.snapshot.answer.code, 'offline latest');
});

test('a lost acknowledgement is retried idempotently after reload, without a false conflict', async t => {
  const env = environment(t), session = await connected(env);
  env.server.failure = 'lost-ack';
  env.setState(state('committed')); session.changed();
  assert.equal(await session.flush(), false);
  assert.equal(env.server.revision, 1);
  session.destroy();
  const resumed = await connected(env);
  assert.equal(resumed.writable, true);
  assert.equal(resumed._queue.length, 0);
  assert.equal(env.server.revision, 1);
  assert.equal(env.server.puts[0].mutationId, env.server.puts[1].mutationId);
  assert.equal(env.events.load.at(-1).state.snapshot.answer.code, 'committed');
});

test('matching pending drafts resume locally and are delivered after readiness', async t => {
  const env = environment(t), session = await connected(env);
  env.setState(state('saved offline')); session.changed();
  session.destroy();
  const resumed = env.create();
  await resumed.connectFromUrl();
  assert.equal(env.events.load.at(-1).state.snapshot.answer.code, 'saved offline');
  assert.equal(env.server.puts.length, 0);
  resumed.ready(); resumed._pause();
  assert.equal(await resumed.flush(), true);
  assert.equal(env.server.state.snapshot.answer.code, 'saved offline');
});

test('409 preserves the local draft, freezes editing and requires explicit overwrite', async t => {
  const env = environment(t), session = await connected(env);
  env.setState(state('my draft')); session.changed();
  env.server.state = state('other tab'); env.server.revision = 1;
  assert.equal(await session.flush(), false);
  assert.equal(session.writable, false);
  assert.equal(env.events.remote.length, 0);
  assert.equal(session._queue[0].state.snapshot.answer.code, 'my draft');
  assert.equal(env.server.state.snapshot.answer.code, 'other tab');
  await session._keepDraft();
  assert.equal(session.writable, true);
  assert.equal(env.server.state.snapshot.answer.code, 'my draft');
  assert.equal(env.server.puts.at(-1).baseRevision, 1);
  assert.equal(env.events.remote.at(-1).state.snapshot.answer.code, 'my draft');
});

test('server-version recovery asks before discarding the pending draft', async t => {
  const env = environment(t), session = await connected(env);
  env.setState(state('my draft')); session.changed();
  env.server.state = state('server draft'); env.server.revision = 1;
  await session.flush();
  globalThis.confirm = () => false;
  await session._useServer();
  assert.equal(session._queue.length, 1);
  assert.equal(session.writable, false);
  globalThis.confirm = () => true;
  await session._useServer();
  assert.equal(session._queue.length, 0);
  assert.equal(session.writable, true);
  assert.equal(env.getState().snapshot.answer.code, 'server draft');
  assert.equal(env.server.puts.length, 1);
});

test('expiry blocks writes without deleting the pending draft', async t => {
  const env = environment(t), session = await connected(env);
  env.setState(state('keep this')); session.changed();
  env.server.failure = 'expired';
  assert.equal(await session.flush(), false);
  assert.equal(session.writable, false);
  assert.match(session._blocked, /Срок действия ссылки истёк/);
  assert.equal(session._queue.length, 1);
  assert.equal(env.values.size, 1);
});

test('a stale response cannot load a destroyed session', async t => {
  const env = environment(t), session = env.create();
  const fetchNow = globalThis.fetch;
  let release;
  globalThis.fetch = async (...args) => { await new Promise(resolve => { release = resolve; }); return fetchNow(...args); };
  const connecting = session.connectFromUrl();
  session.destroy(); release();
  assert.equal(await connecting, true);
  assert.equal(env.events.load.length, 0);
});

test('an oversized or non-JSON local state cannot replace the last valid queued draft', async t => {
  const env = environment(t), session = await connected(env);
  env.setState(state('valid')); session.changed();
  const huge = state('large'); huge.extra = { text: 'я'.repeat(500001) };
  env.setState(huge); session.changed();
  assert.match(session._localError, /большое/);
  assert.equal(session._queue[0].state.snapshot.answer.code, 'valid');
  const bad = state('bad'); bad.extra = { number: Infinity };
  env.setState(bad); session.changed();
  assert.match(session._localError, /JSON/);
  assert.equal(session._queue[0].state.snapshot.answer.code, 'valid');
  assert.equal(await session.flush(), false, 'sending an older valid draft must not claim the rejected current state is delivered');
});

test('a clean candidate tab cannot delete another tab’s pending outbox', async t => {
  const env = environment(t), first = await connected(env);
  env.setState(state('tab A pending')); first.changed();
  const firstKey = first._key(), firstStored = env.values.get(firstKey);
  globalThis.sessionStorage = memoryStorage();
  const second = await connected(env);
  assert.notEqual(first._senderId, second._senderId);
  assert.equal(second._queue.length, 0, 'an active writer is not adopted by a new tab');
  second._persist(); second.destroy();
  assert.equal(env.values.get(firstKey), firstStored);
  globalThis.sessionStorage = memoryStorage(new Map([['interview-live-tab:v1', first._senderId]]));
  first.destroy();
  const resumed = await connected(env);
  assert.equal(resumed._queue[0].state.snapshot.answer.code, 'tab A pending');
});

test('two dirty tabs keep separate queues, and reopening can recover an explicitly closed writer', async t => {
  const env = environment(t), first = await connected(env);
  env.setState(state('tab A pending')); first.changed();
  globalThis.sessionStorage = memoryStorage();
  const second = await connected(env);
  env.setState(state('tab B pending')); second.changed();
  assert.notEqual(first._key(), second._key());
  assert.equal(JSON.parse(env.values.get(first._key())).queue[0].state.snapshot.answer.code, 'tab A pending');
  assert.equal(JSON.parse(env.values.get(second._key())).queue[0].state.snapshot.answer.code, 'tab B pending');
  first.destroy();
  globalThis.sessionStorage = memoryStorage();
  const reopened = await connected(env);
  assert.equal(reopened._queue[0].state.snapshot.answer.code, 'tab A pending');
  assert.ok(env.values.has(first._key()), 'the original closed writer is retained');
  assert.ok(env.values.has(second._key()), 'the active second writer is untouched');
});

test('a duplicated tab with copied sessionStorage cannot erase or overwrite its original writer', async t => {
  const env = environment(t), original = await connected(env);
  // Both documents initially inherit the same tab identity, as Duplicate Tab does.
  const duplicate = await connected(env);
  assert.equal(original._senderId, duplicate._senderId);
  env.setState(state('original pending')); original.changed();
  const originalKey = original._key(), saved = env.values.get(originalKey);
  duplicate._persist();
  assert.equal(env.values.get(originalKey), saved, 'clean duplicate must not erase the original queue');
  env.setState(state('duplicate pending')); duplicate.changed();
  assert.notEqual(duplicate._key(), originalKey, 'a colliding writer adopts its own identity');
  assert.equal(env.values.get(originalKey), saved);
  assert.equal(JSON.parse(env.values.get(duplicate._key())).queue[0].state.snapshot.answer.code, 'duplicate pending');
});

test('active room links never fall back to another room’s last-created links', async t => {
  const env = environment(t), session = await connected(env);
  const otherId = 'c019733e-b48b-4faf-941b-c1b161073084';
  const other = { roomId: otherId, candidate: `https://interview.example/#live=${otherId}.candidate.${CANDIDATE}`, observer: `https://interview.example/#live=${otherId}.observer.${OBSERVER}`, expiresAt: Date.now() + 86400000 };
  localStorage.setItem('interview-live-links:v1:er:last', otherId);
  localStorage.setItem(`interview-live-links:v1:er:${otherId}`, JSON.stringify(other));
  session._created = other;
  session._ui = { error: { textContent: '' }, links: { hidden: false }, dialog: { showModal() {} } };
  session._showLinks = () => {};
  session._render = () => {};
  await session._openDialog();
  assert.equal(session._created.roomId, ID);
  assert.equal(session._created.observer, undefined, 'an observer token for another room must not appear');
  assert.ok(session._created.candidate.includes(ID));
});

function creationUI(session, selected = '10800', minutes = '180') {
  session._ready = true;
  session._ui = {
    error: { textContent: '' }, launch: {}, create: {}, intro: {}, bar: {},
    ttlFields: {}, ttlSelect: { value: selected }, ttlCustom: {}, ttlMinutes: { value: minutes },
  };
  session._showLinks = () => {};
  return session._ui;
}

test('room TTL defaults to three hours and accepts the exact five-minute/seven-day bounds', async t => {
  const env = environment(t), session = env.create();
  const defaultRoom = await session.createRoom();
  assert.equal(env.server.requests.at(-1).body.ttlSeconds, 10800);
  assert.equal(defaultRoom.expiresAt - defaultRoom.createdAt, 10800000);
  for (const ttl of [300, 1800, 3600, 86400, 604800]) {
    const room = await session.createRoom(ttl);
    assert.equal(env.server.requests.at(-1).body.ttlSeconds, ttl);
    assert.equal(room.expiresAt - room.createdAt, ttl * 1000);
  }
});

test('invalid TTL seconds never issue a creation request', async t => {
  const env = environment(t), session = env.create();
  for (const invalid of [null, 0, 299, 604801, 300.5, '10800', Infinity, NaN]) {
    await assert.rejects(() => session.createRoom(invalid), /от 5 минут до 7 дней/);
  }
  assert.equal(env.server.requests.length, 0);
});

test('custom TTL minutes are validated before sending and are independent of task duration', async t => {
  const env = environment(t), session = env.create(), ui = creationUI(session, 'custom', '17');
  await session._createFromForm();
  assert.equal(env.server.requests.at(-1).body.ttlSeconds, 1020);
  assert.equal(env.server.requests.at(-1).body.taskPayload.task.duration, 20);
  const createdExpiry = session._created.expiresAt;
  for (const invalid of ['', ' ', '4', '10081', '5.5', 'not a number']) {
    ui.ttlMinutes.value = invalid;
    await session._createFromForm();
    assert.match(ui.error.textContent, /целое число минут/);
  }
  assert.equal(env.server.requests.length, 1);
  assert.equal(session._created.expiresAt, createdExpiry);
  for (const minutes of ['5', '10080']) {
    ui.ttlMinutes.value = minutes;
    assert.equal(session._selectedTtlSeconds(), Number(minutes) * 60);
  }
});

test('TTL controls are disabled during creation and changing a selection does not renew existing links', async t => {
  const env = environment(t), session = env.create(), ui = creationUI(session);
  const previous = { roomId: ID, expiresAt: Date.now() + 123456 };
  session._created = previous;
  ui.ttlSelect.value = 'custom'; ui.ttlMinutes.value = '45';
  session._render();
  assert.equal(ui.ttlCustom.hidden, false);
  assert.equal(ui.ttlMinutes.disabled, false);
  assert.equal(session._created, previous);
  let release;
  env.server.createGate = new Promise(resolve => { release = resolve; });
  const creating = session._createFromForm();
  assert.equal(ui.ttlSelect.disabled, true);
  assert.equal(ui.ttlMinutes.disabled, true);
  assert.equal(ui.create.disabled, true);
  release(); await creating;
  assert.equal(env.server.requests.at(-1).body.ttlSeconds, 2700);
  assert.equal(ui.ttlSelect.disabled, false);
  assert.equal(ui.ttlMinutes.disabled, false);
  session._active = true;
  // Only test the creation controls; the active status bar has separate coverage.
  session._ui = { ...ui, leave: {}, role: {}, status: {}, note: {}, peer: { dataset: {} }, recovery: {}, keep: {}, server: {}, retry: {}, bar: { dataset: {} } };
  session._render();
  assert.equal(ui.ttlFields.hidden, true);
  assert.equal(ui.ttlSelect.disabled, true);
});


for (const status of [401, 403]) {
  test(`observer ${status} clears private state and cancels stale responses${status === 401 ? ' during reconnect' : ''}`, async t => {
    const env = environment(t, { role: 'observer', initialState: state('PRIVATE ANSWER'), revision: 1 });
    const session = await connected(env);
    env.setGlobal('document', { body: { hidden: false }, querySelector: () => null });
    session._created = { observer: 'private-link' };
    session._conflict = { state: state('PRIVATE CONFLICT'), revision: 1 };
    session._queue = [{ state: state('PRIVATE QUEUED') }];
    const generation = session._generation;
    let lateSignal;
    let release;
    if (status === 401) {
      let calls = 0;
      globalThis.fetch = async (_path, options) => {
        if (++calls === 1) {
          lateSignal = options.signal;
          await new Promise(resolve => { release = resolve; });
          return reply({ ...env.envelope(), revision: 2, state: state('LATE PRIVATE ANSWER') });
        }
        return reply({ error: 'Account changed' }, status);
      };
      const late = session._poll();
      await Promise.resolve();
      // connectFromUrl resets _role to null before the rejected request.
      await session.connectFromUrl();
      assert.equal(lateSignal.aborted, true);
      release();
      await late;
    } else {
      globalThis.fetch = async () => reply({ error: 'Account changed' }, status);
      await session._poll();
    }
    assert.equal(session._destroyed, true);
    assert.ok(session._generation > generation);
    assert.equal(session._room, null);
    assert.equal(session._conflict, null);
    assert.deepEqual(session._queue, []);
    assert.equal(session._created, null);
    assert.equal(session._token, null);
    assert.equal(session.active, false);
    assert.equal(session.writable, false);
    assert.equal(document.body.hidden, true);
    assert.deepEqual(env.redirects, ['/learning?notice=account-changed']);
    assert.equal(env.events.remote.length, 0);
    assert.equal(env.events.load.length, 1);
    session.ready();
    assert.equal(await session.connectFromUrl(), false);
    assert.equal(session._room, null);
  });
}


test('a candidate with misleading observer URL wording retains its outbox on auth denial', async t => {
  const env = environment(t, { role: 'candidate', hintedRole: 'observer' });
  const session = await connected(env);
  env.setState(state('OWN UNSENT ANSWER')); session.changed();
  session._block({ status: 401, message: 'Expired capability' });
  assert.equal(session.role, 'candidate');
  assert.equal(session._queue.length, 1);
  assert.equal(session._queue[0].state.snapshot.answer.code, 'OWN UNSENT ANSWER');
  assert.equal(session._destroyed, undefined);
  assert.equal(env.values.size, 1);
  assert.deepEqual(env.redirects, []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { EmbeddedSession } from '../frontend/src/embedded-session.js';
import { buildExercise } from '../frontend/src/assessment-catalog.js';

const NOW = 1796467200000;
function sessionHarness(t, { constructor = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const modes = [], messages = [], listeners = new Map();
  let state;
  const options = { lab: 'api', getState: () => state,
    onLoad: value => { state = value.state; }, onRemote: value => { state = value.state; },
    onMode: mode => modes.push(mode) };
  let bridge;
  if (constructor) {
    const previous = new Map();
    const set = (key, value) => {
      previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    };
    set('document', { documentElement: { classList: { add() {} } }, head: { append() {} }, createElement: () => ({}) });
    set('location', { origin: 'https://interview.example' });
    set('parent', { postMessage: value => messages.push(value) });
    set('addEventListener', (type, listener) => listeners.set(type, listener));
    t.after(() => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
      }
    });
    bridge = new EmbeddedSession(options);
  } else {
    bridge = Object.assign(Object.create(EmbeddedSession.prototype), options, {
      _configured: false, _ready: false, role: 'observer', writable: false, _resolve() {},
    });
  }
  t.after(() => { clearTimeout(bridge._deadlineTimer); clearTimeout(bridge._debounce); });
  const exercise = buildExercise('api', 'bookstore', 'middle');
  const payload = { lab: 'api', stageId: 'one', taskId: 'room-one', title: exercise.title, description: exercise.description,
    domainId: 'bookstore', exerciseId: exercise.id, level: 'middle', minutes: 1,
    startedAt: NOW, finishedAt: null, deadlineAt: NOW + 60000, serverNow: NOW,
    readOnly: false, role: 'candidate', attempt: 2, artifact: null };
  return { bridge, payload, modes, messages, state: () => state,
    command: data => listeners.get('message')({ origin: location.origin, source: parent, data }) };
}

test('unchanged mode heartbeats refresh the server clock and expiry without repainting editor controls', async t => {
  const { bridge, payload, modes } = sessionHarness(t);
  await bridge.configure(payload);
  assert.equal(modes.length, 1);
  for (let second = 1; second <= 5; second++) {
    t.mock.timers.tick(1000);
    bridge.updateMode({ ...payload, serverNow: NOW + second * 1000 });
  }
  assert.equal(modes.length, 1, 'ordinary one-second heartbeats must not repaint identical permissions');
  bridge.updateMode({ ...payload, serverNow: NOW + 10000 });
  assert.equal(bridge.serverNow(), NOW + 10000, 'a clock correction is accepted even when no UI callback is needed');
  assert.equal(modes.length, 1);
  t.mock.timers.tick(49999); assert.equal(bridge.writable, true);
  t.mock.timers.tick(1); assert.equal(bridge.writable, false);
  assert.deepEqual(modes.map(mode => mode.writable), [true, false]);
  bridge.updateMode({ ...payload, serverNow: NOW + 60000 });
  t.mock.timers.tick(60000);
  assert.equal(modes.length, 2, 'expired heartbeats do not repeatedly report the same lock');
});

test('an extended deadline cancels the previous expiry and reports the new effective mode', async t => {
  const { bridge, payload, modes, state } = sessionHarness(t);
  await bridge.configure(payload);
  state().snapshot.answer.source = 'unsent input';
  const original = state();
  t.mock.timers.tick(30000);
  bridge.updateMode({ ...payload, serverNow: NOW + 30000, deadlineAt: NOW + 120000 });
  assert.equal(modes.length, 2, 'a changed deadline is a meaningful mode update');
  t.mock.timers.tick(30000);
  assert.equal(bridge.writable, true, 'the original deadline timer was cancelled');
  assert.equal(modes.length, 2);
  t.mock.timers.tick(59999); assert.equal(bridge.writable, true);
  t.mock.timers.tick(1); assert.equal(bridge.writable, false);
  assert.deepEqual(modes.map(mode => mode.writable), [true, true, false]);
  assert.strictEqual(state(), original); assert.equal(state().snapshot.answer.source, 'unsent input');
});

test('clock correction locks immediately and extension, explicit readonly and role retain server authority', async t => {
  const { bridge, payload, modes } = sessionHarness(t);
  await bridge.configure(payload);
  bridge.updateMode({ ...payload, serverNow: NOW + 61000 });
  assert.equal(bridge.writable, false); assert.equal(modes.at(-1).writable, false);
  const expiredCount = modes.length;
  t.mock.timers.tick(1000); assert.equal(modes.length, expiredCount);
  const extended = { ...payload, serverNow: NOW + 62000, deadlineAt: NOW + 120000 };
  bridge.updateMode(extended); assert.equal(bridge.writable, true);
  bridge.updateMode({ ...extended, readOnly: true }); assert.equal(bridge.writable, false);
  const lockedCount = modes.length;
  bridge.updateMode({ ...extended, readOnly: true }); assert.equal(modes.length, lockedCount);
  bridge.updateMode({ ...extended, role: 'observer' });
  assert.equal(bridge.role, 'observer'); assert.equal(bridge.writable, false);
  assert.equal(modes.length, lockedCount + 1, 'role changes are delivered even when both modes are readonly');
  bridge.updateMode({ ...extended, stageId: 'stale-stage', role: 'candidate' });
  bridge.updateMode({ ...extended, attempt: 1, role: 'candidate' });
  assert.equal(bridge.role, 'observer'); assert.equal(modes.length, lockedCount + 1);
  bridge.updateMode(extended); assert.equal(bridge.writable, true);
  bridge.updateMode({ ...extended, finishedAt: NOW + 62000 }); assert.equal(bridge.writable, false);
});

test('ready initializes controls and snapshot locks still notify and capture the latest input', async t => {
  const { bridge, payload, modes, messages, state, command } = sessionHarness(t, { constructor: true });
  await bridge.configure(payload);
  const configuredCount = modes.length;
  bridge.ready();
  assert.equal(modes.length, configuredCount + 1, 'ready forces initial control setup after the laboratory finishes loading');
  assert.equal(modes.at(-1).writable, true);
  state().snapshot.answer.source = 'latest typed input';
  await command({ type: 'interview:command', command: 'snapshot', lock: true, requestId: 'capture-one' });
  assert.equal(bridge.writable, false); assert.equal(modes.at(-1).writable, false);
  const snapshot = messages.find(message => message.type === 'lab:snapshot');
  assert.equal(snapshot.requestId, 'capture-one');
  assert.equal(snapshot.artifact.snapshot.answer.source, 'latest typed input');
  const lockedCount = modes.length;
  await command({ type: 'interview:command', command: 'snapshot', lock: true, requestId: 'capture-two' });
  assert.equal(modes.length, lockedCount + 1, 'an explicit snapshot lock retains its notification even if already locked');
  t.mock.timers.tick(60000);
  assert.equal(modes.length, lockedCount + 1, 'the old expiry cannot duplicate a snapshot lock notification');
});

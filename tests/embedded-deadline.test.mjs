import test from 'node:test';
import assert from 'node:assert/strict';
import { EmbeddedSession } from '../frontend/src/embedded-session.js';
import { buildExercise } from '../frontend/src/assessment-catalog.js';

const NOW = 1796467200000;
function bridgeHarness(lab) {
  let state, loads = 0, remote = 0;
  const modes = [];
  const bridge = Object.assign(Object.create(EmbeddedSession.prototype), {
    lab, _configured: false, _ready: true, role: 'observer', writable: false,
    getState: () => state,
    onLoad: value => { state = value.state; loads++; },
    onRemote: value => { state = value.state; remote++; },
    onMode: mode => modes.push(mode), _resolve() {},
  });
  const exercise = buildExercise(lab, 'bookstore', 'middle');
  const payload = { lab, stageId: 'one', taskId: 'room-one', title: exercise.title, description: exercise.description,
    domainId: 'bookstore', exerciseId: exercise.id, level: 'middle', minutes: 1,
    startedAt: NOW, finishedAt: null, deadlineAt: NOW + 60000, serverNow: NOW,
    readOnly: false, role: 'candidate', attempt: 2, artifact: null };
  return { bridge, payload, modes, read: () => state, counts: () => ({ loads, remote }) };
}

for (const lab of ['er', 'sql', 'api']) test(`${lab}: exact deadline locks locally and extension unlocks without reloading unsent input`, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const { bridge, payload, modes, read, counts } = bridgeHarness(lab);
  await bridge.configure(payload);
  t.after(() => clearTimeout(bridge._deadlineTimer));
  assert.equal(bridge.writable, true);
  const field = { er: 'code', sql: 'sql', api: 'source' }[lab];
  const latest = read(); latest.snapshot.answer[field] = 'last input before deadline';
  t.mock.timers.tick(59999); assert.equal(bridge.writable, true);
  t.mock.timers.tick(1); assert.equal(bridge.writable, false); assert.equal(modes.at(-1).writable, false);
  assert.strictEqual(read(), latest, 'locking must not replay an older server document');
  bridge.updateMode({ ...payload, serverNow: NOW + 60000, deadlineAt: NOW + 120000 });
  assert.equal(bridge.writable, true); assert.equal(bridge.deadlineAt, NOW + 120000);
  assert.strictEqual(read(), latest); assert.equal(read().snapshot.answer[field], 'last input before deadline');
  assert.deepEqual(counts(), { loads: 1, remote: 0 });
  t.mock.timers.tick(60000); assert.equal(bridge.writable, false);
});

test('embedded mode obeys server clock offset, role, attempt identity and explicit readonly', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW - 300000 });
  const { bridge, payload } = bridgeHarness('api');
  await bridge.configure(payload); t.after(() => clearTimeout(bridge._deadlineTimer));
  assert.equal(bridge.serverNow(), NOW);
  t.mock.timers.tick(60000); assert.equal(bridge.writable, false);
  bridge.updateMode({ ...payload, serverNow: NOW + 60000, deadlineAt: NOW + 180000, role: 'observer' });
  assert.equal(bridge.writable, false, 'a time grant never gives an observer edit access');
  bridge.updateMode({ ...payload, serverNow: NOW + 60000, deadlineAt: NOW + 180000, attempt: 1 });
  assert.equal(bridge.role, 'observer', 'stale mode from another attempt is ignored');
  bridge.updateMode({ ...payload, serverNow: NOW + 60000, deadlineAt: NOW + 180000, readOnly: true });
  assert.equal(bridge.writable, false);
  bridge.updateMode({ ...payload, serverNow: NOW + 60000, deadlineAt: NOW + 180000 });
  assert.equal(bridge.writable, true);
  bridge.updateMode({ ...payload, serverNow: NOW + 60000, deadlineAt: NOW + 180000, finishedAt: NOW + 50000 });
  assert.equal(bridge.writable, false);
});

test('snapshot after expiry retains the final input even though regular delayed sends are blocked', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const messages = [];
  const previousParent = globalThis.parent, previousLocation = globalThis.location;
  globalThis.parent = { postMessage: value => messages.push(value) }; globalThis.location = { origin: 'http://localhost:8790' };
  t.after(() => { globalThis.parent = previousParent; globalThis.location = previousLocation; });
  const { bridge, payload, read } = bridgeHarness('api');
  await bridge.configure(payload); t.after(() => clearTimeout(bridge._deadlineTimer));
  t.mock.timers.tick(59950);
  read().snapshot.answer.source = 'final edit'; bridge.changed();
  t.mock.timers.tick(120);
  assert.equal(bridge.writable, false); assert.equal(messages.length, 0);
  bridge._send(true, 'expiry-capture');
  assert.equal(messages[0].type, 'lab:snapshot'); assert.equal(messages[0].artifact.snapshot.answer.source, 'final edit');
  assert.equal(messages[0].requestId, 'expiry-capture');
});

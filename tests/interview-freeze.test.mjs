import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Exercise the real action controllers with a deliberately unresponsive iframe.
// This models a pending input debounce: only the iframe contains the final text.
const source = readFileSync(new URL('../frontend/src/interview-app.js', import.meta.url), 'utf8');
function section(start, end) { return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))); }
function harness({ expiry = false } = {}) {
  const calls = { reconfigure: 0, mode: 0, mutations: 0 };
  const nodes = new Map();
  const context = {
    selectedStageId: 'one', actionBusy: false, conflictBlocked: false, framePaused: false, frameSignature: 'current',
    timeoutCapture: null, snapshotResolve: null, uncapturedConflict: false, assessmentDirty: false, pending: new Map(), room: { state: { stages: { one: { attempt: 2, version: 7 } } } },
    currentStage: () => ({ id: 'one' }), currentState: () => ({ attempt: 2, version: 7 }),
    renderStage() {}, isObserver: () => false, waitingForTime: () => expiry, freezeTimedEditor: async () => false,
    canWrite: () => true, captureFrame: async () => { throw new Error('snapshot timeout'); },
    configureFrame: () => calls.reconfigure++, updateFrameMode: () => calls.mode++,
    draftVersion: () => 7, persistPending() {}, flushPending: async () => {},
    client: { mutate: async () => calls.mutations++, now: () => 1000 },
    restorableArtifact: () => ({ source: 'old version' }), openHistory: {},
    safely: fn => fn,
    $: id => { if (!nodes.has(id)) nodes.set(id, { addEventListener(_type, fn) { this.handler = fn; } }); return nodes.get(id); },
  };
  return { calls, context: vm.createContext(context), nodes };
}
for (const expiry of [false, true]) for (const action of ['switch', 'finish']) test(`${action}: ${expiry ? 'failed deadline capture' : 'snapshot timeout'} leaves the final iframe text and baseline intact`, async () => {
  const { context, calls } = harness({ expiry });
  const code = action === 'switch' ? section('async function switchStage(id) {', 'function resetSignatures()') : section('async function stageAction(action) {', 'for (const [id, action]');
  vm.runInContext(code, context);
  await assert.rejects(action === 'switch' ? context.switchStage('two') : context.stageAction('finish'), /snapshot timeout|Редактор не передал/);
  assert.equal(calls.reconfigure, 0, 'a failed snapshot must never replay stale server/pending text');
  assert.equal(calls.mutations, 0, 'the requested transition was not sent');
  assert.equal(calls.mode, 1, 'release only the temporary action lock');
  assert.equal(context.selectedStageId, 'one'); assert.equal(context.actionBusy, false); assert.equal(context.framePaused, false);
});
test('history restore snapshot timeout preserves the current document instead of replacing it in finally', async () => {
  const { context, calls, nodes } = harness();
  vm.runInContext(section("$('confirmRestoreHistory').addEventListener", '\nfunction artifactText'), context);
  await assert.rejects(nodes.get('confirmRestoreHistory').handler(), /snapshot timeout/);
  assert.equal(calls.reconfigure, 0); assert.equal(calls.mutations, 0); assert.equal(calls.mode, 1);
  assert.equal(context.actionBusy, false); assert.equal(nodes.get('confirmRestoreHistory').disabled, false);
});

test('a version conflict freezes and captures the last unsent tail with its original baseline', async () => {
  const { context, calls } = harness();
  Object.assign(context, {
    frameReady: true, snapshotResolve: null, saveRunning: false, draftTimer: null,
    frameDocument: { payload: { role: 'candidate', stageId: 'one', attempt: 2 } },
    pending: new Map([['one', { artifact: { source: 'first input' }, attempt: 2, version: 7 }]]),
    captureFrame: async () => ({ source: 'first input plus unsent tail' }),
    hasWritablePending: () => false, refreshSaveStatus() {}, connection() {}, showError() {},
    client: { mutate: async () => { throw new Error('Решение изменилось в другой вкладке.'); } },
  });
  vm.runInContext(section('async function captureConflictDraft() {', 'async function switchStage(id) {'), context);
  await assert.rejects(context.performFlush(), /другой вкладке/);
  assert.equal(context.pending.get('one').artifact.source, 'first input plus unsent tail');
  assert.equal(context.pending.get('one').version, 7);
  assert.equal(context.conflictBlocked, true);
  assert.equal(calls.reconfigure, 0); assert.ok(calls.mode >= 1);
});

test('snapshot replies from the configured attempt remain capturable after a server attempt conflict', () => {
  const { context } = harness();
  const frameWindow = {}, captured = [];
  Object.assign(context, {
    location: { origin: 'http://localhost:8790' },
    snapshotResolve: { id: 'capture', stageId: 'one', attempt: 2, resolve: artifact => captured.push(artifact) },
    currentState: () => ({ attempt: 3 }),
    $: () => ({ contentWindow: frameWindow }),
    addEventListener(_type, callback) { this.listener = callback; },
  });
  // Avoid relying on global `this` binding of a function supplied to the VM.
  context.addEventListener = (_type, callback) => { context.listener = callback; };
  vm.runInContext(section("addEventListener('message', event => {", 'function flushPending()'), context);
  context.listener({ origin: 'http://localhost:8790', source: frameWindow, data: { type: 'lab:snapshot', requestId: 'capture', stageId: 'one', attempt: 2, artifact: { source: 'final local attempt 2' } } });
  assert.equal(captured.length, 1); assert.equal(captured[0].source, 'final local attempt 2');
  context.listener({ origin: 'http://localhost:8790', source: frameWindow, data: { type: 'lab:snapshot', requestId: 'capture', stageId: 'other', attempt: 2, artifact: { source: 'wrong stage' } } });
  assert.equal(captured.length, 1);
});

test('a candidate keeps the local stage during a remote current-stage update; observer following remains supported', () => {
  const { context } = harness();
  const room = {
    config: { title: 'Interview', domainId: 'booking', stages: [{ id: 'one' }, { id: 'two' }] },
    state: { currentStageId: 'two', everStarted: true, stages: { one: {}, two: {} } },
    role: 'candidate', expiresAt: 10000,
  };
  Object.assign(context, {
    room, following: true, choicesDirty: false, client: { now: () => 1000 },
    DOMAINS: [{ id: 'booking', title: 'Booking' }], document: {},
    date: () => '', renderStageList() {}, renderQA() {}, renderHistory() {}, renderAssessment() {}, showFrame() {},
    hasWritablePending: () => false, renderStage() {}, submissionPanel: { update() {} },
  });
  vm.runInContext(section('function renderRoom(next, source) {', 'function renderStage()'), context);
  context.renderRoom(room, 'conflict'); assert.equal(context.selectedStageId, 'one');
  context.isObserver = () => true;
  context.renderRoom({ ...room, role: 'observer' }, 'poll'); assert.equal(context.selectedStageId, 'two');
});

for (const action of ['switch', 'finish', 'restore']) test(`${action}: a failed conflict capture after the initial snapshot keeps the iframe intact`, async () => {
  const { context, calls, nodes } = harness();
  context.captureFrame = async () => ({ source: 'initially captured text' });
  context.flushPending = async () => {
    // The failed save raced with one more edit, then the conflict snapshot timed out.
    context.conflictBlocked = true; context.uncapturedConflict = true;
    throw new Error('conflict capture failed');
  };
  if (action === 'restore') vm.runInContext(section("$('confirmRestoreHistory').addEventListener", '\nfunction artifactText'), context);
  else vm.runInContext(action === 'switch' ? section('async function switchStage(id) {', 'function resetSignatures()') : section('async function stageAction(action) {', 'for (const [id, action]'), context);
  await assert.rejects(action === 'switch' ? context.switchStage('two') : action === 'finish' ? context.stageAction('finish') : nodes.get('confirmRestoreHistory').handler(), /conflict capture failed/);
  assert.equal(calls.reconfigure, 0, 'a successful first snapshot cannot justify replaying a document after the later conflict capture failed');
  assert.equal(context.pending.get('one').artifact.source, 'initially captured text');
  assert.equal(context.uncapturedConflict, true); assert.equal(calls.mode, 1);
});

for (const failure of ['capture', 'save']) test(`homework submission: ${failure} failure never submits or refreshes over the local editor`, async () => {
  const { context, calls } = harness();
  Object.assign(context, {
    room: { id: 'work', accountBound: true, role: 'candidate', accountUserId: 'owner', revision: 3, state: { stages: { one: { attempt: 2, version: 7, artifact: { source: 'old server answer' } } } } },
    frameDocument: { payload: { attempt: 2 } },
    submissionMutation: { send: async () => { calls.mutations++; } }, verifyWorkspaceIdentity: async () => {},
    client: { queue: Promise.resolve(), refresh: async () => { calls.reconfigure++; } },
    captureFrame: failure === 'capture' ? async () => { throw new Error('snapshot timeout'); } : async () => ({ source: 'last unsent edit' }),
    flushPending: async () => { if (failure === 'save') throw new Error('offline save'); },
  });
  vm.runInContext(section('async function submitAccountWork(', 'async function stageAction('), context);
  await assert.rejects(context.submitAccountWork({ expectedVersion: 0, comment: 'retain note' }), /snapshot timeout|offline save/);
  assert.equal(calls.mutations, 0); assert.equal(calls.reconfigure, 0);
  assert.equal(context.actionBusy, false); assert.equal(context.framePaused, false);
  if (failure === 'capture') assert.equal(context.uncapturedConflict, true);
  else assert.equal(context.pending.get('one').artifact.source, 'last unsent edit');
});

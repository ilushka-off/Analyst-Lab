import test from 'node:test';
import assert from 'node:assert/strict';
import { candidateSaveState, stageTiming, restorableArtifact } from '../frontend/src/candidate-workspace.js';
import { stageDeadline, stageTimeExpired } from '../frontend/src/stage-time.js';

const assignment = { id: 'one', lab: 'api', exerciseId: 'booking-middle', description: 'Создать бронь' };
const room = () => ({ role: 'candidate', readOnly: false, config: { domainId: 'booking', stages: [{ ...assignment }] }, state: { stages: { one: { startedAt: 5000, finishedAt: null, attempt: 2 } } } });
const history = () => ({ stageId: 'one', snapshot: { domainId: 'booking', task: { ...assignment }, stage: { artifact: { snapshot: { answer: { source: 'old answer', startedAt: 1000, finishedAt: 2000 } }, extra: { format: 'yaml' } } } } });

test('save indicator distinguishes acknowledgements, pending delivery, offline, failure and conflict', () => {
  assert.equal(candidateSaveState().state, 'saved');
  assert.equal(candidateSaveState({ pending: 1 }).state, 'saving');
  assert.equal(candidateSaveState({ saving: true }).state, 'saving');
  assert.equal(candidateSaveState({ online: false, pending: 1 }).label, 'Нет соединения');
  assert.equal(candidateSaveState({ error: true, pending: 1 }).state, 'error');
  assert.equal(candidateSaveState({ conflict: true, online: false }).state, 'conflict');
});
test('two minute warning uses supplied server time and stops for finished or unstarted attempts', () => {
  const stage = { minutes: 3 }, state = { startedAt: 1000, finishedAt: null };
  assert.equal(stageTiming(stage, state, 60999).warning, false);
  assert.equal(stageTiming(stage, state, 61000).warning, true);
  assert.equal(stageTiming(stage, state, 181000).warning, false);
  assert.equal(stageTiming(stage, { ...state, finishedAt: 90000 }, 100000).warning, false);
  assert.equal(stageTiming(stage, { startedAt: null }, 100000).warning, false);
  assert.equal(stageTiming(stage, { startedAt: 0 }, 61000).warning, true);
  assert.equal(stageTiming(stage, { ...state, finishedAt: 31000 }, 100000).elapsed, 30);
});
test('restoring same assignment clones content and keeps the current attempt clocks', () => {
  const version = history(), restored = restorableArtifact(version, room(), 'one');
  assert.equal(restored.snapshot.answer.source, 'old answer');
  assert.equal(restored.snapshot.answer.startedAt, 5000);
  assert.equal(restored.snapshot.answer.finishedAt, null);
  assert.equal(version.snapshot.stage.artifact.snapshot.answer.finishedAt, 2000);
  restored.snapshot.answer.source = 'changed';
  assert.equal(version.snapshot.stage.artifact.snapshot.answer.source, 'old answer');
});
test('history restore rejects observer, expiry, inactive attempt, other stage/domain/task and empty artifacts', () => {
  for (const mutate of [
    value => value.role = 'observer', value => value.readOnly = true,
    value => value.state.stages.one.startedAt = null, value => value.state.stages.one.finishedAt = 9000,
    value => value.config.domainId = 'bookstore', value => value.config.stages[0].exerciseId = 'other',
    value => value.config.stages[0].description = 'Changed assignment', value => value.config.stages[0].lab = 'er',
  ]) { const value = room(); mutate(value); assert.equal(restorableArtifact(history(), value, 'one'), null); }
  assert.equal(restorableArtifact(history(), room(), 'two'), null);
  assert.equal(restorableArtifact(null, room(), 'one'), null);
  const empty = history(); empty.snapshot.stage.artifact = null;
  assert.equal(restorableArtifact(empty, room(), 'one'), null);
});

test('deadline is inclusive, supports old sessions, and extension preserves elapsed attempt time', () => {
  const task = { minutes: 1 }, state = { startedAt: 1000, finishedAt: null };
  assert.equal(stageDeadline(task, state), 61000);
  assert.equal(stageTimeExpired(task, state, 60999), false);
  assert.equal(stageTimeExpired(task, state, 61000), true);
  const extended = { ...state, deadlineAt: 181000 };
  assert.equal(stageTiming(task, extended, 61000).remaining, 120);
  assert.equal(stageTiming(task, extended, 61000).elapsed, 60);
  assert.equal(stageTimeExpired(task, extended, 61000), false);
  assert.equal(stageDeadline(task, { startedAt: null }), null);
  const value = room(); value.config.stages[0].minutes = 1;
  assert.equal(restorableArtifact(history(), value, 'one', 65000), null);
});

test('acknowledgements and time grants preserve an active iframe with a stable conflict baseline', async () => {
  const { CandidateFrameState } = await import('../frontend/src/candidate-workspace.js');
  const frame = new CandidateFrameState();
  const configured = { stageId: 'one', taskId: 'room-one', domainId: 'booking', lab: 'api', exerciseId: 'booking-middle', attempt: 2, startedAt: 5000, finishedAt: null, role: 'candidate', deadlineAt: 65000, artifact: { source: 'acknowledged document' } };
  frame.configured(configured, 7);
  assert.equal(frame.preserves({ ...configured, artifact: { source: 'stale server text' } }), true, 'a poll must not replace the iframe while its input debounce is pending');
  assert.equal(frame.preserves({ ...configured, deadlineAt: 125000, readOnly: false }), true, 'an extension changes the mode, never the document');
  assert.equal(frame.baseline('one', 2, 99), 7, 'a remote document version cannot silently become the baseline of unseen input');
  frame.acknowledged('one', 2, 8);
  assert.equal(frame.baseline('one', 2, 99), 8);
  frame.acknowledged('one', 1, 100);
  assert.equal(frame.baseline('one', 2, 99), 8, 'an acknowledgement from another attempt is ignored');
  for (const change of [{ role: 'observer' }, { attempt: 3 }, { stageId: 'two' }, { startedAt: 6000 }, { finishedAt: 8000 }]) assert.equal(frame.preserves({ ...configured, ...change }), false);
  frame.clear(); assert.equal(frame.preserves(configured), false); assert.equal(frame.baseline('one', 2, 99), 99);
});

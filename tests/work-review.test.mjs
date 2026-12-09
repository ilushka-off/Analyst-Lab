import test from 'node:test';
import assert from 'node:assert/strict';
import { ReviewMutation, snapshotUrl, reviewStatusTitle, reviewIsLocked } from '../frontend/src/work-review-state.js';
import { SubmissionClient } from '../frontend/src/submission-client.js';

const run = 'deadbeef-1111-2222-3333-0123456789ab';
const submission = 'deadbeef-1111-2222-3333-0123456789ac';
const room = () => ({ id: run, role: 'candidate', accountBound: true, accountUserId: 'owner', revision: 3, readOnly: true, serverNow: 2000, config: { stages: [] }, state: { stages: {} } });

test('review completion stays separate from a timed stage finish and snapshot URLs require scoped UUIDs', () => {
  assert.equal(reviewIsLocked({ status: 'submitted' }), true);
  assert.equal(reviewIsLocked({ status: 'accepted' }), true);
  assert.equal(reviewIsLocked({ status: 'changes_requested' }), false);
  assert.equal(reviewStatusTitle({ status: 'changes_requested' }), 'На доработке');
  assert.equal(snapshotUrl(run, submission), `/interview?room=${run}&account=1&submission=${submission}`);
  assert.throws(() => snapshotUrl('../private', submission), /адрес/);
});

test('an uncertain submission is never retried automatically; an explicit retry reuses its exact idempotency key', async () => {
  const calls = []; let fail = true, ids = 0;
  const mutation = new ReviewMutation(async (path, options) => { calls.push(structuredClone({ path, ...options })); if (fail) throw new TypeError('offline'); return { saved: true }; }, () => 'key-' + (++ids));
  const fields = { expectedVersion: 2, comment: 'Do not lose this draft' };
  await assert.rejects(mutation.send('/submit', fields), /offline/);
  assert.equal(calls.length, 1);
  fields.comment = 'Edited draft';
  fail = false;
  await mutation.send('/submit', { expectedVersion: 2, comment: 'Do not lose this draft' });
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(ids, 1);
  await mutation.send('/submit', fields);
  assert.equal(ids, 2);
});

test('CAS conflicts remain visible and refreshed manual intent gets a fresh mutation key', async () => {
  const calls = []; let ids = 0;
  const mutation = new ReviewMutation(async (_path, options) => { calls.push(options.body); throw Object.assign(new Error('conflict'), { status: 409 }); }, () => 'key-' + (++ids));
  await assert.rejects(mutation.send('/review', { expectedVersion: 1, text: 'Keep feedback' }), { status: 409 });
  assert.equal(calls.length, 1);
  await assert.rejects(mutation.send('/review', { expectedVersion: 2, text: 'Keep feedback' }), { status: 409 });
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].mutationId, calls[1].mutationId);
  assert.equal(calls[1].text, 'Keep feedback');
});

test('a submitted-version client only reads the immutable endpoint and never sends presence, stage changes or current-work refreshes', async () => {
  const calls = [], updates = [];
  const client = new SubmissionClient({ id: run, submissionId: submission, read: async path => { calls.push(path); return { submission: { id: submission, number: 1, submittedAt: 1234 }, session: room() }; }, onUpdate: value => updates.push(value) });
  await client.load(); await client.poll(); await client.refresh(); client.presence(); client.schedule();
  assert.equal(calls.length, 3);
  assert.ok(calls.every(path => path === `/api/learning/works/${run}/submissions/${submission}`));
  assert.equal(client.now(), 1234);
  assert.equal(client.room.snapshot, true);
  assert.equal(client.closed, true);
  await assert.rejects(client.mutate('current-stage'), /только для чтения/);
  await assert.rejects(client.getHistory('current-history'), /текущую работу/);
  assert.equal(calls.length, 3);
  assert.equal(updates.length, 3);
});

test('a mutable or mismatched server document cannot replace a submitted snapshot', async () => {
  const client = new SubmissionClient({ id: run, submissionId: submission, read: async () => ({ submission: { id: submission }, session: { ...room(), readOnly: false } }) });
  await assert.rejects(client.load(), /другую сданную версию/);
  assert.equal(client.room, null);
});

test('delayed polling cannot retarget typed feedback from submission A to a new submission B', async () => {
  const { ReviewDraftContext } = await import('../frontend/src/work-review-state.js');
  const context = new ReviewDraftContext();
  const a = { latestSubmissionId: 'A', version: 3 };
  const b = { latestSubmissionId: 'B', version: 6 };
  context.observe(a); context.markDirty();
  // The user is still typing feedback about A when an asynchronous read sees B.
  await Promise.resolve(); context.observe(b);
  assert.equal(context.stale, true);
  assert.deepEqual(context.base, { submissionId: 'A', expectedVersion: 3 });
  assert.throws(() => context.intent(), /актуальную сданную версию/);
  context.confirm(b); // Only an explicit refresh/re-read authorizes the new target.
  assert.deepEqual(context.intent(), { submissionId: 'B', expectedVersion: 6 });
  context.observe({ ...b, version: 7 });
  assert.equal(context.stale, true, 'typing context keeps its CAS version too');
});

test('a new submitted version also requires acknowledgement before a text-free accept decision', async () => {
  const { ReviewDraftContext } = await import('../frontend/src/work-review-state.js');
  const context = new ReviewDraftContext();
  context.observe({ latestSubmissionId: 'A', version: 1 });
  context.observe({ latestSubmissionId: 'A', version: 2 });
  assert.equal(context.stale, false);
  context.observe({ latestSubmissionId: 'B', version: 3 });
  assert.equal(context.stale, true);
  context.confirm({ latestSubmissionId: 'B', version: 3 });
  context.invalidate(); assert.throws(() => context.intent(), /проверки изменилось/);
  context.acknowledge({ latestSubmissionId: 'B', version: 4 });
  assert.equal(context.stale, false);
});

test('refreshing a submitted viewer after an account switch clears its previous private document', async () => {
  let actor = 'teacher', invalidations = 0;
  const client = new SubmissionClient({ id: run, submissionId: submission, onIdentityChange: () => { invalidations++; }, read: async () => ({ submission: { id: submission, number: 1, submittedAt: 1234 }, session: { ...room(), role: 'observer', accountUserId: actor, assessment: { notes: 'teacher private note' } } }) });
  await client.load(); assert.equal(client.room.assessment.notes, 'teacher private note');
  actor = 'admin';
  await assert.rejects(client.refresh(), /Учётная запись изменилась/);
  assert.equal(invalidations, 1);
  assert.equal(client.room, null);
  assert.equal(client.identityInvalidated, true);
});

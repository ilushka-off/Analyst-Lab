import test from 'node:test';
import assert from 'node:assert/strict';
import { InterviewOutbox } from '../frontend/src/interview-outbox.js';
import { readInterviewLink } from '../frontend/src/interview-client.js';
import { stageTiming } from '../frontend/src/candidate-workspace.js';
class Storage {
  constructor() { this.data = new Map(); }
  get length() { return this.data.size; }
  key(index) { return [...this.data.keys()][index] ?? null; }
  getItem(key) { return this.data.get(key) ?? null; }
  setItem(key, value) { this.data.set(key, value); }
  removeItem(key) { this.data.delete(key); }
}
const id = '7a208daf-3900-4986-b812-a7a34b94b408', user = '11c3431a-0c71-41fa-8a33-2f4adaff69f1', other = 'a0be7dd8-e65c-4877-88ac-1bc76025b058';
test('account links carry an id and mode without exposing a capability', () => {
  assert.deepEqual(readInterviewLink('https://example.test/interview?room=' + id + '&account=1'), { id, account: true });
  assert.throws(() => readInterviewLink('https://example.test/interview?room=' + id));
  assert.throws(() => readInterviewLink('https://example.test/interview?room=bad&account=1'));
});
test('account outbox survives reload within local retention and cannot recover for another user or guest', () => {
  const storage = new Storage(), session = new Storage(); let now = 1800000000000;
  const make = () => new InterviewOutbox({ roomId: id, storage, session, now: () => now });
  const room = { id, role: 'candidate', accountBound: true, accountUserId: user, expiresAt: null, state: { stages: { work: {} } } };
  const first = make(); first.recover(room); first.persist([['work', { attempt: 1, version: 3, artifact: { source: 'my draft' } }]], null, { accountUserId: user, closed: true });
  assert.deepEqual(make().recover({ ...room, accountUserId: other }), []);
  session.setItem(first.pointerKey, first.ownerId);
  assert.deepEqual(make().recover({ ...room, accountBound: false, expiresAt: now + 60000 }), []);
  session.setItem(first.pointerKey, first.ownerId);
  now += 86400000;
  assert.equal(make().recover(room)[0][1].artifact.source, 'my draft');
  session.setItem(first.pointerKey, first.ownerId);
  now += 31 * 86400000;
  assert.deepEqual(make().recover(room), []);
});
test('untimed practice has no deadline or warning while assigned tasks still expire', () => {
  const state = { startedAt: 1000, finishedAt: null, deadlineAt: null };
  assert.equal(stageTiming({ minutes: 1, untimed: true }, state, 99999999).expired, false);
  assert.equal(stageTiming({ minutes: 1, untimed: true }, state, 99999999).warning, false);
  assert.equal(stageTiming({ minutes: 1 }, state, 61000).expired, true);
});

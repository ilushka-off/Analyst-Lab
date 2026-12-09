import test from 'node:test';
import assert from 'node:assert/strict';
import { InterviewOutbox, OUTBOX_PREFIX, OUTBOX_SESSION_PREFIX } from '../frontend/src/interview-outbox.js';

class Storage {
  constructor(items = []) { this.items = new Map(items); }
  get length() { return this.items.size; }
  key(index) { return [...this.items.keys()][index] ?? null; }
  getItem(key) { return this.items.get(key) ?? null; }
  setItem(key, value) { this.items.set(key, String(value)); }
  removeItem(key) { this.items.delete(key); }
  clone() { return new Storage(this.items); }
}
const ROOM = '96e739fc-7a95-45ab-a58d-d116ca48ebce';
const OTHER = '0b572b50-09a3-4f90-b509-bc88e7bd8e44';
const stageId = 'stage-one';
const now = 1_800_000_000_000, expiresAt = now + 3_600_000;
const room = { id: ROOM, role: 'candidate', expiresAt, state: { stages: { [stageId]: { attempt: 1, version: 4 } } } };
const draft = (text = 'SELECT 1;') => new Map([[stageId, { artifact: { source: text }, attempt: 1, version: 4, savedAt: now }]]);
const make = (storage, session, id, roomId = ROOM) => new InterviewOutbox({ roomId, storage, session, createId: () => id, now: () => now });

test('duplicate tabs get independent writer keys even with cloned sessionStorage', () => {
  const storage = new Storage(), sessionA = new Storage();
  const a = make(storage, sessionA, 'document-a');
  a.recover(room); a.persist(draft('A offline'), expiresAt);
  const sessionB = sessionA.clone(), b = make(storage, sessionB, 'document-b');
  assert.notEqual(a.key, b.key);
  assert.equal(b.recover(room)[0][1].artifact.source, 'A offline');
  b.persist(draft('B independent'), expiresAt);
  assert.equal(JSON.parse(storage.getItem(a.key)).items[0][1].artifact.source, 'A offline');
  assert.equal(JSON.parse(storage.getItem(b.key)).items[0][1].artifact.source, 'B independent');
  b.persist(new Map(), expiresAt);
  assert.equal(storage.getItem(b.key), null);
  assert.ok(storage.getItem(a.key));
});

test('a clean duplicate cannot delete another document pending queue', () => {
  const storage = new Storage(), session = new Storage();
  const a = make(storage, session, 'document-a'); a.recover(room); a.persist(draft(), expiresAt);
  const b = make(storage, session.clone(), 'document-b');
  b.persist(new Map(), expiresAt);
  assert.ok(storage.getItem(a.key));
});

test('reload offers an explicit independent copy and a second reload preserves it', () => {
  const storage = new Storage(), session = new Storage();
  const a = make(storage, session, 'document-a'); a.recover(room); a.persist(draft('unsent'), expiresAt, { closed: true });
  const b = make(storage, session, 'document-b');
  assert.equal(b.recover(room)[0][1].artifact.source, 'unsent');
  assert.equal(b.lastRecovery.fromActiveDocument, false);
  assert.equal(session.getItem(OUTBOX_SESSION_PREFIX + ROOM), 'document-b');
  const c = make(storage, session, 'document-c');
  assert.equal(c.recover(room)[0][1].artifact.source, 'unsent');
  assert.ok(storage.getItem(a.key)); assert.ok(storage.getItem(b.key));
  assert.deepEqual(c.recover(room), []);
});

test('acknowledged or explicitly discarded own queue does not reappear after reload', () => {
  const storage = new Storage(), session = new Storage();
  const a = make(storage, session, 'document-a'); a.recover(room); a.persist(draft(), expiresAt);
  const b = make(storage, session, 'document-b'); b.recover(room); b.persist(new Map(), expiresAt);
  const c = make(storage, session, 'document-c');
  assert.deepEqual(c.recover(room), []);
  assert.ok(storage.getItem(a.key), 'source remains isolated, but is no longer the recovery pointer');
});

test('records are isolated by room and observers never recover candidate drafts', () => {
  const storage = new Storage(), session = new Storage();
  const a = make(storage, session, 'document-a'); a.recover(room); a.persist(draft(), expiresAt);
  const other = make(storage, session, 'document-other', OTHER);
  assert.deepEqual(other.recover({ ...room, id: OTHER }), []);
  const observer = make(storage, session.clone(), 'observer');
  assert.deepEqual(observer.recover({ ...room, role: 'observer' }), []);
  assert.ok(storage.getItem(a.key));
});

test('expired records are pruned and never recovered; unrelated keys remain', () => {
  const storage = new Storage(), session = new Storage();
  const a = make(storage, session, 'document-a'); a.recover(room); a.persist(draft(), now - 1);
  storage.setItem('unrelated', JSON.stringify({ expiresAt: now - 1 }));
  const b = make(storage, session, 'document-b');
  assert.deepEqual(b.recover(room), []);
  assert.equal(storage.getItem(a.key), null);
  assert.ok(storage.getItem('unrelated'));
});

test('legacy v2 recovery is copied, never claimed or erased', () => {
  const storage = new Storage(), session = new Storage(); session.setItem('analyst-interview-tab:v2', 'old-tab');
  const key = 'analyst-interview-outbox:v2:' + ROOM + ':old-tab';
  storage.setItem(key, JSON.stringify({ expiresAt, savedAt: now, items: [...draft()] }));
  const box = make(storage, session, 'document-new');
  assert.equal(box.recover(room).length, 1);
  assert.equal(box.lastRecovery.legacy, true);
  box.persist(new Map(), expiresAt);
  assert.ok(storage.getItem(key));
  assert.deepEqual(make(storage, session, 'document-next').recover(room), []);
});

test('invalid stages or metadata are skipped while other recoverable stages survive', () => {
  const storage = new Storage(), session = new Storage();
  const a = make(storage, session, 'document-a'); a.recover(room); a.persist(draft(), expiresAt);
  const record = JSON.parse(storage.getItem(a.key));
  record.items.push(['unknown-stage', { artifact: { source: 'wrong task' }, attempt: 1 }]);
  record.items.push(['bad-stage', { artifact: [], attempt: 0 }]);
  storage.setItem(a.key, JSON.stringify(record));
  assert.equal(make(storage, session, 'document-b').recover(room).length, 1);
});

test('fresh writes reject incomplete metadata instead of silently clearing a draft', () => {
  const storage = new Storage(), session = new Storage();
  const box = make(storage, session, 'document-a'); box.recover(room); box.persist(draft('safe'), expiresAt);
  assert.throws(() => box.persist(new Map([[stageId, { artifact: { source: 'bad' }, attempt: 0 }]]), expiresAt));
  assert.equal(JSON.parse(storage.getItem(box.key)).items[0][1].artifact.source, 'safe');
  assert.throws(() => box.persist(draft('x'.repeat(250001)), expiresAt));
});

test('a quota failure preserves the source and recovery pointer for a later attempt', () => {
  const storage = new Storage(), session = new Storage();
  const a = make(storage, session, 'document-a'); a.recover(room); a.persist(draft(), expiresAt);
  const b = make(storage, session, 'document-b');
  const realSet = storage.setItem.bind(storage); storage.setItem = () => { throw new Error('QuotaExceeded'); };
  assert.throws(() => b.recover(room), /QuotaExceeded/);
  assert.equal(session.getItem(OUTBOX_SESSION_PREFIX + ROOM), 'document-a');
  assert.ok(storage.getItem(a.key));
  storage.setItem = realSet;
  assert.equal(b.recover(room).length, 1);
});

test('pruning is bounded and does not erase live entries', () => {
  const storage = new Storage(), session = new Storage(), box = make(storage, session, 'document-a');
  for (let i = 0; i < 250; i++) storage.setItem(OUTBOX_PREFIX + ROOM + ':expired-' + i, JSON.stringify({ expiresAt: now - 1 }));
  storage.setItem(OUTBOX_PREFIX + ROOM + ':live', JSON.stringify({ expiresAt }));
  assert.equal(box.pruneExpired(15), 15);
  assert.equal(storage.length, 236);
  assert.equal(box.pruneExpired(1000), 200);
  assert.ok(storage.getItem(OUTBOX_PREFIX + ROOM + ':live'));
});

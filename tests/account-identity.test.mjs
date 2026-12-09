const apiRequest=(path,options={})=>bearerApiRequest(path,{...options,transport:(...args)=>globalThis.fetch(...args)});
import assert from 'node:assert/strict';
import test from 'node:test';
import { InterviewClient, apiRequest as bearerApiRequest } from '../frontend/src/interview-client.js';

const ID = 'deadbeef-1111-2222-3333-0123456789ab';
const OWNER = '11c3431a-0c71-41fa-8a33-2f4adaff69f1';
const OTHER = 'a0be7dd8-e65c-4877-88ac-1bc76025b058';
const NOW = 1796467200000;
const observerData = () => ({ id: ID, revision: 1, role: 'observer', accountBound: true, accountUserId: OWNER, serverNow: NOW,
  expiresAt: null, reportExpiresAt: null, readOnly: false,
  config: { stages: [{ id: 'one', lab: 'debug' }] },
  state: { stages: { one: { attempt: 1, version: 1, artifact: { source: 'owned answer' }, startedAt: NOW, finishedAt: null } } },
  assessment: { summary: 'private assessment' }, rubrics: { one: { answer: 'private rubric' } }, materials: { one: { hints: ['private interviewer guidance'] } },
});
function harness(t, initial = observerData()) {
  const updates = [], changed = [], statuses = [];
  const client = new InterviewClient({ request: apiRequest, id: ID, onUpdate: (value, source) => updates.push({ value, source }), onStatus: (value, error) => statuses.push({ value, error }), onIdentityChange: (...args) => changed.push(args) });
  client.accept(initial, 'load'); t.after(() => client.close());
  return { client, updates, changed, statuses };
}

test('candidate responses cannot retain or introduce cached private interviewer objects', t => {
  const candidate = { ...observerData(), role: 'candidate' };
  const { client } = harness(t, candidate);
  for (const key of ['assessment', 'rubrics', 'materials']) assert.equal(Object.hasOwn(client.room, key), false, key);
  client.accept({ ...candidate, revision: 2, assessment: { summary: 'unexpected private data' } }, 'poll');
  for (const key of ['assessment', 'rubrics', 'materials']) assert.equal(Object.hasOwn(client.room, key), false, key);
});

test('changing the cookie identity or interview role closes the existing account workspace before accepting new data', t => {
  for (const change of [{ accountUserId: OTHER }, { role: 'candidate' }]) {
    const { client, updates, changed } = harness(t);
    assert.throws(() => client.accept({ ...observerData(), ...change, revision: 2 }, 'poll'));
    assert.equal(client.closed, true); assert.equal(changed.length, 1);
    assert.equal(updates.length, 1, 'a new account must not receive the old workspace or its draft callback');
    for (const key of ['assessment', 'rubrics', 'materials']) assert.equal(client.room?.[key], undefined);
  }
});

for (const status of [401, 403]) test(`account poll ${status} clears identity instead of publishing a fake expired report`, async t => {
  const { client, updates, changed } = harness(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'Access changed' }, { status }));
  await client.poll();
  assert.equal(client.closed, true); assert.equal(changed.length, 1);
  assert.equal(updates.length, 1, 'private report cannot remain on screen through the legacy expired callback');
  for (const key of ['assessment', 'rubrics', 'materials']) assert.equal(client.room?.[key], undefined);
});

test('account mutation authorization failure closes without retrying or claiming that the draft was saved', async t => {
  const { client, changed, statuses } = harness(t, { ...observerData(), role: 'candidate' });
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return Response.json({ error: 'Sign in again' }, { status: 401 }); });
  await assert.rejects(client.mutate('save', { stageId: 'one', expectedStageVersion: 1, artifact: { source: 'unsent owned draft' } }));
  assert.equal(requests, 1); assert.equal(changed.length, 1); assert.equal(client.closed, true);
  assert.ok(!statuses.some(item => item.value === 'Сохранено'));
});

test('reloading a cached account page after logout clears identity on a direct load failure', async t => {
  const { client, changed } = harness(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'Sign in again' }, { status: 401 }));
  await assert.rejects(client.load());
  assert.equal(client.closed, true); assert.equal(changed.length, 1);
  for (const key of ['assessment', 'rubrics', 'materials']) assert.equal(client.room?.[key], undefined);
});

test('a successful response for another cookie identity is never retried as an uncertain network failure', async t => {
  const { client, changed } = harness(t);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return Response.json({ ...observerData(), revision: 2, accountUserId: OTHER }); });
  await assert.rejects(client.mutate('assessment', { assessment: { summary: 'old account notes' } }));
  assert.equal(client.closed, true); assert.equal(changed.length, 1);
  assert.equal(requests, 1, 'identity changes cannot replay a write under a new cookie');
});

for (const status of [401, 403]) for (const operation of ['load', 'poll', 'mutate', 'getHistory']) test(`legacy observer ${operation} ${status} removes the private workspace after logout or role loss`, async t => {
  const legacy = { ...observerData(), expiresAt: NOW + 10800000, reportExpiresAt: NOW + 86400000 };
  delete legacy.accountBound; delete legacy.accountUserId;
  const { client, updates, changed, statuses } = harness(t, legacy);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return Response.json({ error: 'Staff account required' }, { status }); });
  if (operation === 'poll') await client.poll();
  else if (operation === 'mutate') await assert.rejects(client.mutate('assessment', { assessment: { summary: 'staff draft' } }));
  else if (operation === 'getHistory') await assert.rejects(client.getHistory('history-id'));
  else await assert.rejects(client.load());
  assert.equal(requests, 1); assert.equal(client.closed, true); assert.equal(changed.length, 1);
  assert.equal(client.room, null, 'the cached private DTO must be discarded');
  assert.equal(updates.length, 1, 'do not publish old rubrics and assessment as a legacy expired report');
  assert.ok(!statuses.some(item => item.value === 'Сохранено'));
});

test('a late successful observer poll cannot republish private data after identity was invalidated', async t => {
  const legacy = { ...observerData(), expiresAt: NOW + 10800000 };
  delete legacy.accountBound; delete legacy.accountUserId;
  const { client, updates, changed } = harness(t, legacy);
  let release;
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => { release = resolve; }));
  const poll = client.poll();
  client.invalidateIdentity();
  release(Response.json({ ...legacy, revision: 2 })); await poll;
  assert.equal(client.room, null); assert.equal(client.closed, true); assert.equal(changed.length, 1);
  assert.equal(updates.length, 1, 'a successful response sent before logout must not restore the old private report');
});

const apiRequest=(path,options={})=>bearerApiRequest(path,{...options,transport:(...args)=>globalThis.fetch(...args)});
import assert from 'node:assert/strict';
import test from 'node:test';
import { InterviewClient, InterviewApiError, apiRequest as bearerApiRequest, readInterviewLink } from '../frontend/src/interview-client.js';

const id = 'deadbeef-1111-2222-3333-0123456789ab';
const token = 'A'.repeat(43);
const NOW = 1796467200000;
const clone = value => structuredClone(value);
function room(overrides = {}) {
  return { id, role: 'candidate', revision: 1, serverNow: NOW, expiresAt: NOW + 10800000, reportExpiresAt: NOW + 86400000,
    readOnly: false, expired: false, config: { title: 'Interview', domainId: 'bookstore', stages: [{ id: 'one', lab: 'sequence' }] },
    state: { currentStageId: 'one', everStarted: true, stages: { one: { version: 1, attempt: 1, startedAt: NOW, finishedAt: null, artifact: { source: 'original' } } }, questions: [], hints: [], conditions: [] },
    ...overrides };
}
function client(t, data = room()) {
  const updates = [], statuses = [];
  const value = new InterviewClient({ request: apiRequest, id, token, onUpdate: (next, source) => updates.push({ room: next, source }), onStatus: (message, error) => statuses.push({ message, error }) });
  value.accept(clone(data), 'load'); t.after(() => value.close());
  return { value, updates, statuses };
}
const json = (data, status = 200) => Response.json(data, { status });

test('deadline rejection updates server time without retrying a late document or declaring it saved', async t => {
  const { value, updates, statuses } = client(t); let requests = 0;
  const expired = room({ serverNow: NOW + 60000 }); expired.state.stages.one.deadlineAt = NOW + 60000;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return json({ ...expired, code: 'STAGE_TIME_EXPIRED', error: 'Время задания вышло' }, 423); });
  await assert.rejects(value.mutate('save', { stageId: 'one', artifact: { source: 'unsent' } }), error => error.status === 423);
  assert.equal(requests, 1); assert.equal(updates.at(-1).source, 'time-expired');
  assert.equal(value.room.state.stages.one.artifact.source, 'original');
  assert.ok(Math.abs(value.now() - (NOW + 60000)) < 500);
  assert.ok(!statuses.some(entry => entry.message === 'Сохранено'));
});

test('capability links read tokens only from fragments and reject partial links', () => {
  const parsed = readInterviewLink(`https://labs.test/interview.html?room=${id}#access=${token}`);
  assert.deepEqual(parsed, { id, token });
  assert.equal(readInterviewLink('https://labs.test/interview.html#builder'), null);
  assert.throws(() => readInterviewLink(`https://labs.test/interview.html?room=${id}&access=${token}`), /неполная/);
  assert.throws(() => readInterviewLink(`https://labs.test/interview.html?room=invalid#access=${token}`), /неполная/);
});

test('API requests keep capability in Authorization and preserve structured HTTP errors', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    calls.push({ path, options }); return json({ error: 'Версия изменилась', revision: 4, state: {} }, 409);
  });
  await assert.rejects(apiRequest('/api/interviews/' + id, { token, method: 'PUT', body: { action: 'save' } }), error => {
    assert.ok(error instanceof InterviewApiError); assert.equal(error.status, 409); assert.equal(error.body.revision, 4); return true;
  });
  assert.equal(calls[0].options.headers.Authorization, 'Bearer ' + token);
  assert.equal(calls[0].options.cache, 'no-store'); assert.equal(calls[0].options.credentials, 'same-origin');
  assert.equal(calls[0].path.includes(token), false);
  assert.deepEqual(JSON.parse(calls[0].options.body), { action: 'save' });
});

test('API rejects HTML/error pages and oversized responses', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>Unavailable</html>', { status: 503 }));
  await assert.rejects(apiRequest('/api/interviews'), /неподдерживаемый ответ/);
  globalThis.fetch.mock.mockImplementation(async () => new Response('x'.repeat(4000001)));
  await assert.rejects(apiRequest('/api/interviews'), /размер/);
});

test('request timeout aborts network work without claiming that a draft was saved', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted = false;
  t.mock.method(globalThis, 'fetch', (_path, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => { aborted = true; reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
  }));
  const request = apiRequest('/api/interviews/' + id);
  const assertion = assert.rejects(request, error => { assert.match(error.message, /вовремя/); assert.doesNotMatch(error.message, /сохранен|сохранён|сохранены/); return true; });
  t.mock.timers.tick(15000); await assertion; assert.equal(aborted, true);
});

test('a signal cancelled before the request reaches fetch remains cancelled', async t => {
  const controller = new AbortController(); controller.abort();
  t.mock.method(globalThis, 'fetch', async (_path, options) => {
    assert.equal(options.signal.aborted, true);
    throw new DOMException('Aborted', 'AbortError');
  });
  await assert.rejects(apiRequest('/api/interviews', { signal: controller.signal }), /вовремя/);
});

test('network failures use a neutral connection error', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed'); });
  await assert.rejects(apiRequest('/api/interviews/' + id), error => {
    assert.match(error.message, /соединения/); assert.doesNotMatch(error.message, /сохранен|сохранён|сохранены/); return true;
  });
});

test('metadata-only polls retain artifacts, old replies cannot roll back current state, server clock uses milliseconds', t => {
  const { value, updates } = client(t);
  const artifact = value.room.state.stages.one.artifact;
  value.accept({ id, role: 'candidate', revision: 1, serverNow: NOW + 1000, presence: { observerAt: NOW } }, 'poll');
  assert.deepEqual(value.room.state.stages.one.artifact, artifact);
  assert.ok(Math.abs(value.now() - (NOW + 1000)) < 500);
  value.accept(room({ revision: 0 }), 'poll'); assert.equal(updates.length, 2);
  assert.throws(() => value.accept({ id: crypto.randomUUID(), role: 'candidate', revision: 2 }, 'poll'), /не соответствует/);
});

test('CAS retry after unrelated interviewer update preserves mutation ID and expected stage version', async t => {
  const { value } = client(t), calls = [];
  const latest = room({ revision: 2 }); latest.state.hints.push({ id: 'hint', stageId: 'one', text: 'Уточните', createdAt: NOW });
  t.mock.method(globalThis, 'fetch', async (_path, options) => {
    const body = JSON.parse(options.body); calls.push(body);
    if (calls.length === 1) return json({ error: 'Conflict', ...latest }, 409);
    const saved = clone(latest); saved.revision = 3; saved.state.stages.one.version = 2; saved.state.stages.one.artifact = body.artifact;
    return json(saved);
  });
  const saved = await value.mutate('save', { stageId: 'one', artifact: { source: 'edited' }, expectedAttempt: 1, expectedStageVersion: 1 });
  assert.equal(saved.revision, 3); assert.equal(calls.length, 2);
  assert.equal(calls[0].revision, 1); assert.equal(calls[1].revision, 2);
  assert.equal(calls[0].mutationId, calls[1].mutationId);
  assert.equal(calls[1].expectedStageVersion, 1); assert.equal(calls[1].expectedAttempt, 1);
});

test('a same-attempt stage version conflict stops retry even if artifact text is unchanged', async t => {
  const { value } = client(t); let requests = 0;
  const changed = room({ revision: 2 }); changed.state.stages.one.version = 2;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return json({ error: 'Stage changed', ...changed }, 409); });
  await assert.rejects(value.mutate('save', { stageId: 'one', artifact: { source: 'stale edit' }, expectedAttempt: 1, expectedStageVersion: 1 }), /другой вкладке/);
  assert.equal(requests, 1); assert.equal(value.room.state.stages.one.version, 2); assert.equal(value.busy, 0);
});

test('a queued edit retains its explicit baseline when a newer poll arrives before execution', async t => {
  const { value } = client(t); let requests = 0;
  const changed = room({ revision: 7 }); changed.state.stages.one.version = 3; changed.state.stages.one.artifact = { source: 'other tab' };
  t.mock.method(globalThis, 'fetch', async (_path, options) => {
    requests++; const body = JSON.parse(options.body);
    assert.equal(body.expectedStageVersion, 1); assert.equal(body.revision, 7);
    return json({ error: 'Stage changed', ...changed }, 409);
  });
  const saving = value.mutate('save', { stageId: 'one', artifact: { source: 'queued old edit' }, expectedAttempt: 1, expectedStageVersion: 1 });
  value.accept(changed, 'poll');
  await assert.rejects(saving, /другой вкладке/); assert.equal(requests, 1);
});

test('reset attempt conflict cannot be rebased into the new attempt', async t => {
  const { value } = client(t); let requests = 0;
  const changed = room({ revision: 8 }); changed.state.stages.one.attempt = 2; changed.state.stages.one.version = 9;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return json({ error: 'Attempt changed', ...changed }, 409); });
  await assert.rejects(value.mutate('finish', { stageId: 'one', artifact: { source: 'old attempt' }, expectedAttempt: 1, expectedStageVersion: 1 }), /другой вкладке/);
  assert.equal(requests, 1); assert.equal(value.room.state.stages.one.attempt, 2);
});

test('uncertain network response retries the same mutation instead of duplicating an action', async t => {
  const { value } = client(t), calls = [];
  t.mock.method(globalThis, 'fetch', async (_path, options) => {
    const body = JSON.parse(options.body); calls.push(body);
    if (calls.length === 1) throw new TypeError('connection lost after commit');
    const saved = room({ revision: 2, duplicate: true }); saved.state.questions = [{ id: 'one-question', text: body.text }];
    return json(saved);
  });
  const saved = await value.mutate('question', { stageId: 'one', text: 'Какой срок?' });
  assert.equal(calls.length, 2); assert.equal(calls[0].mutationId, calls[1].mutationId); assert.equal(saved.state.questions.length, 1);
});

test('assessment saves exclude client baseline metadata from wire data and allow first empty assessment', async t => {
  const { value } = client(t, room({ role: 'observer', assessment: {} })); let sent;
  t.mock.method(globalThis, 'fetch', async (_path, options) => {
    sent = JSON.parse(options.body); return json(room({ role: 'observer', revision: 2, assessment: sent.assessment }));
  });
  const assessment = { stages: { one: { scores: { criterion: 2 }, evidence: {}, notes: 'Note' } }, summary: '' };
  await value.mutate('assessment', { assessment, assessmentBaseline: {}, assessmentConfigBaseline: clone(value.room.config) });
  assert.equal(Object.hasOwn(sent, 'assessmentBaseline'), false); assert.equal(Object.hasOwn(sent, 'assessmentConfigBaseline'), false); assert.deepEqual(sent.assessment, assessment);
});

test('assessment conflict never overwrites another interviewer notes on automatic retry', async t => {
  const baseline = { stages: {}, summary: '' };
  const { value } = client(t, room({ role: 'observer', assessment: baseline })); let requests = 0;
  const changed = room({ role: 'observer', revision: 2, assessment: { stages: {}, summary: 'Other reviewer' } });
  t.mock.method(globalThis, 'fetch', async () => { requests++; return json({ error: 'Conflict', ...changed }, 409); });
  const local = { stages: {}, summary: 'Local note' };
  await assert.rejects(value.mutate('assessment', { assessment: local, assessmentBaseline: baseline }), /Оценка изменена/);
  assert.equal(requests, 1); assert.equal(value.room.assessment.summary, 'Other reviewer'); assert.equal(local.summary, 'Local note');
});

test('an unsaved assessment for an old assignment is rejected before sending after a domain change', async t => {
  const { value } = client(t, room({ role: 'observer', assessment: {} })); let requests = 0;
  const baseline = clone(value.room.config);
  const changed = room({ role: 'observer', revision: 2, assessment: {} }); changed.config.domainId = 'booking';
  value.accept(changed, 'poll');
  t.mock.method(globalThis, 'fetch', async () => { requests++; return json(changed); });
  await assert.rejects(value.mutate('assessment', { assessment: { stages: {}, summary: 'Grade for old task' }, assessmentBaseline: {}, assessmentConfigBaseline: baseline }), /Задания собеседования изменились/);
  assert.equal(requests, 0); assert.equal(value.busy, 0);
});

test('assessment CAS retry cannot retarget an unsaved grade to a newly selected task', async t => {
  const { value } = client(t, room({ role: 'observer', assessment: {} })); let requests = 0;
  const baseline = clone(value.room.config);
  const changed = room({ role: 'observer', revision: 2, assessment: {} }); changed.config.stages[0].exerciseId = 'sequence-bookstore-senior';
  t.mock.method(globalThis, 'fetch', async () => { requests++; return json({ error: 'Conflict', ...changed }, 409); });
  await assert.rejects(value.mutate('assessment', { assessment: { stages: {}, summary: 'Old task grade' }, assessmentBaseline: {}, assessmentConfigBaseline: baseline }), /Задания собеседования изменились/);
  assert.equal(requests, 1); assert.equal(value.room.config.stages[0].exerciseId, 'sequence-bookstore-senior');
});

test('expired observer can retrieve report history while candidate expiry closes editing', async t => {
  const observer = client(t, room({ role: 'observer', revision: 3, expired: true, readOnly: true, assessment: {} }));
  t.mock.method(globalThis, 'fetch', async path => {
    if (path.includes('/history/')) return json({ id: 'history-id', stageId: 'one', snapshot: { stage: { artifact: { source: 'final' } } } });
    return json({ error: 'Срок ссылки истёк.' }, 410);
  });
  const history = await observer.value.getHistory('history-id'); assert.equal(history.snapshot.stage.artifact.source, 'final'); assert.equal(observer.value.room.readOnly, true);
  const candidate = client(t); await candidate.value.poll();
  assert.equal(candidate.value.closed, true); assert.equal(candidate.updates.at(-1).room.expired, true); assert.equal(candidate.updates.at(-1).room.readOnly, true);
  await assert.rejects(candidate.value.mutate('question', { text: 'late' }), /завершён/);
});

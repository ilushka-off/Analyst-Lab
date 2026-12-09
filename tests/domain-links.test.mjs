import assert from 'node:assert/strict';
import test from 'node:test';
import { DOMAINS } from '../frontend/src/domains.js';
import { validatePayload, encodePayload, decodePayload, taskStorageKey } from '../frontend/src/codec.js';
import { validateApiPayload, encodeApiPayload, decodeApiPayload, apiTaskStorageKey } from '../frontend/src/api-share.js';
import { getApiExercise, getDefaultApiTask, API_EXERCISES } from '../frontend/src/api-data.js';

const plainToken = payload => 'j.' + Buffer.from(JSON.stringify(payload)).toString('base64url');
const erAnswer = { code: 'Table draft { id uuid [pk] }', notes: 'Моя модель', startedAt: 1796460000000, finishedAt: null, positions: {} };
const apiAnswer = { source: 'openapi: 3.1.0\ninfo: { title: Draft, version: 1.0.0 }\npaths: {}\n', format: 'yaml', notes: 'Мой контракт', startedAt: 1796460000000, finishedAt: null };

test('every domain survives ER task/answer roundtrips without carrying a solution in tasks', async () => {
  for (const domain of DOMAINS) {
    const task = { id: `${domain.id}-20min-v1`, ...domain.erTask, domainId: domain.id };
    const answer = { version: 1, kind: 'answer', task, answer: erAnswer };
    assert.deepEqual(await decodePayload(await encodePayload(answer)), answer);
    const prompt = await decodePayload(await encodePayload({ ...answer, kind: 'task', solution: 'SECRET', task: { ...task, source: 'SECRET' } }));
    assert.deepEqual(prompt, { version: 1, kind: 'task', task });
  }
});

test('legacy ER snapshots normalize to bookstore and retain their original attempt time', async () => {
  const task = { id: 'bookstore-20min-v1', ...DOMAINS.find(domain => domain.id === 'bookstore').erTask };
  const oldDraft = { version: 1, kind: 'answer', task, answer: erAnswer };
  const restored = await decodePayload(plainToken(oldDraft));
  const expected = validatePayload({ version: 1, kind: 'task', task: { ...task, domainId: 'bookstore' } });
  assert.deepEqual(restored.task, expected.task);
  assert.equal(restored.answer.startedAt, erAnswer.startedAt);
  assert.equal(taskStorageKey(restored.task), 'erlab:attempt:bookstore:bookstore-20min-v1');
});

test('ER draft namespaces and exact-match checks distinguish domains even for reused task IDs', () => {
  const base = { id: 'reused-task', title: 'Одинаковое название', description: 'Одинаковое условие', duration: 20 };
  const stored = new Map();
  for (const [index, domain] of DOMAINS.entries()) {
    const task = { ...base, domainId: domain.id };
    const payload = validatePayload({ version: 1, kind: 'answer', task, answer: { ...erAnswer, startedAt: erAnswer.startedAt + index * 1000 } });
    stored.set(taskStorageKey(task), payload);
  }
  assert.equal(stored.size, 5);
  for (const [index, domain] of DOMAINS.entries()) {
    const task = { ...base, domainId: domain.id };
    const restored = stored.get(taskStorageKey(task));
    assert.deepEqual(restored.task, validatePayload({ version: 1, kind: 'task', task }).task);
    assert.equal(restored.answer.startedAt, erAnswer.startedAt + index * 1000);
  }
  assert.notDeepEqual(stored.get(taskStorageKey({ ...base, domainId: 'booking' })).task,
    stored.get(taskStorageKey({ ...base, domainId: 'delivery' })).task);
});

test('API canonical tasks are stable per domain and exclude profile from the visible five', async () => {
  assert.deepEqual(API_EXERCISES.map(exercise => exercise.id), DOMAINS.map(domain => domain.id));
  for (const domain of DOMAINS) {
    const task = getDefaultApiTask(domain.id);
    assert.equal(task.id, `api-${domain.id}-v1`);
    assert.equal(task.domainId, domain.id);
    assert.equal(task.exerciseId, domain.id);
    const payload = { version: 1, kind: 'api-answer', task, answer: apiAnswer };
    assert.deepEqual(await decodeApiPayload(await encodeApiPayload(payload)), payload);
    assert.deepEqual(await decodeApiPayload(await encodeApiPayload({ ...payload, kind: 'api-task' })), { version: 1, kind: 'api-task', task });
  }
});

test('legacy API bookstore, booking, and profile links/drafts keep matching normalized task metadata', async () => {
  for (const [exerciseId, domainId] of [['bookstore', 'bookstore'], ['booking', 'booking'], ['profile', 'bookstore']]) {
    const modernTask = getDefaultApiTask(domainId, exerciseId);
    const { domainId: omitted, ...oldTask } = modernTask;
    const legacy = { version: 1, kind: 'api-answer', task: oldTask, answer: apiAnswer };
    const restored = await decodeApiPayload(plainToken(legacy));
    assert.deepEqual(restored.task, modernTask);
    assert.equal(restored.answer.startedAt, apiAnswer.startedAt);
    assert.equal(apiTaskStorageKey(restored.task), `apilab:v1:${domainId}:api-${exerciseId}-v1`);
  }
  assert.equal(getApiExercise('profile', 'bookstore').minutes, 15);
  assert.equal(getApiExercise('profile', 'delivery'), undefined);
});

test('custom API tasks retain their chosen domain but foreign canonical exercise IDs become custom', () => {
  const base = { ...getDefaultApiTask('delivery'), id: 'custom-task', title: 'Моё задание', description: 'Собственное условие' };
  const custom = validateApiPayload({ version: 1, kind: 'api-task', task: { ...base, exerciseId: null } });
  assert.equal(custom.task.domainId, 'delivery');
  for (const exerciseId of ['learning', 'bookstore', 'profile']) {
    const result = validateApiPayload({ version: 1, kind: 'api-task', task: { ...base, exerciseId } });
    assert.equal(result.task.exerciseId, null);
    assert.equal(result.task.domainId, 'delivery');
    assert.equal(getApiExercise(exerciseId, 'delivery'), undefined);
  }
});

test('API draft namespace separates domains while preserving each timer and contract', () => {
  const base = { id: 'reused-task', title: 'Задание', description: 'Условие', minutes: 20, exerciseId: null };
  const drafts = new Map();
  for (const [index, domain] of DOMAINS.entries()) {
    const task = { ...base, domainId: domain.id };
    const answer = { ...apiAnswer, source: `${apiAnswer.source}# ${domain.id}`, startedAt: apiAnswer.startedAt + index * 1000 };
    drafts.set(apiTaskStorageKey(task), validateApiPayload({ version: 1, kind: 'api-answer', task, answer }));
  }
  assert.equal(drafts.size, 5);
  for (const [index, domain] of DOMAINS.entries()) {
    const task = { ...base, domainId: domain.id };
    const restored = drafts.get(apiTaskStorageKey(task));
    assert.deepEqual(restored.task, validateApiPayload({ version: 1, kind: 'api-task', task }).task);
    assert.equal(restored.answer.startedAt, apiAnswer.startedAt + index * 1000);
    assert.ok(restored.answer.source.endsWith(`# ${domain.id}`));
  }
});

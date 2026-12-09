import { apiRequest } from '../frontend/src/interview-client.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { getCustomerScenario } from '../frontend/src/p2-labs.js';
import { normalizeCustomerData, inspectP2Document } from '../frontend/src/p2-engines.js';
import { appendNeuralTurn, customerModelHistory, normalizeNeuralTranscript } from '../frontend/src/customer-transcript.js';
import { installCustomerChatBridge } from '../frontend/src/customer-chat.js';

const scenarioId = getCustomerScenario('bookstore', 'middle').id;
const context = { domainId: 'bookstore', grade: 'middle' };
const reply = answer => ({ provider: 'ollama', model: 'test-local-model', scenarioId, answer });
const empty = () => normalizeCustomerData(null, 'bookstore', 'middle');

test('generated customer answers survive serialization verbatim and never become canned facts', () => {
  const first = appendNeuralTurn(empty(), reply('Нестандартный ответ модели: перенос ПВЗ обсуждаем отдельно.\n<em>Текст</em>'), { ...context, question: 'Уточните особый случай.' });
  const result = normalizeCustomerData(JSON.parse(JSON.stringify(first)), 'bookstore', 'middle');
  assert.deepEqual(result, first);
  assert.equal(result.turns[0].answer, reply('Нестандартный ответ модели: перенос ПВЗ обсуждаем отдельно.\n<em>Текст</em>').answer);
  assert.equal(result.turns[0].provider, 'ollama');
  assert.deepEqual(inspectP2Document('# Подтверждённые факты\nQ1\n## Открытые вопросы\n## Критерии приёмки', 'customer', {}, result).citations, ['Q1']);
});

test('legacy customer transcripts remain exact when read and keep their origin after a neural follow-up', () => {
  const scenario = getCustomerScenario('bookstore', 'middle');
  const old = normalizeCustomerData({ scenarioId, turns: [{ question: 'Первый вопрос', topicId: scenario.topics[0].id }] }, 'bookstore', 'middle');
  const snapshot = structuredClone(old);
  assert.deepEqual(normalizeCustomerData(JSON.parse(JSON.stringify(old)), 'bookstore', 'middle'), snapshot);
  const next = appendNeuralTurn(old, reply('Продолжение от модели.'), { ...context, question: 'А что с этим исключением?' });
  assert.equal(next.turns[0].answer, snapshot.turns[0].answer);
  assert.equal(next.turns[0].provider, 'scenario');
  assert.equal(next.turns[1].provider, 'ollama');
  assert.deepEqual(old, snapshot);
});

test('a response for another scenario or provider cannot overwrite the current conversation', () => {
  const current = empty(), snapshot = structuredClone(current);
  for (const bad of [{ ...reply('Ответ'), scenarioId: 'other' }, { ...reply('Ответ'), provider: 'remote' }, reply('')]) {
    assert.throws(() => appendNeuralTurn(current, bad, { ...context, question: 'Вопрос?' }), /не соответствует/);
    assert.deepEqual(current, snapshot);
  }
});

test('the model window is limited by both history count and UTF-8 bytes without deleting saved turns', () => {
  const current = { turns: Array.from({ length: 40 }, (_, i) => ({ question: 'Вопрос ' + i + 'я'.repeat(700), answer: 'Ответ ' + i + 'я'.repeat(1500) })) };
  const snapshot = structuredClone(current), history = customerModelHistory(current);
  assert.ok(history.length <= 12 && history.length > 0);
  assert.ok(new TextEncoder().encode(JSON.stringify(history)).length <= 22000);
  assert.equal(history.at(-1).question, current.turns.at(-1).question);
  assert.deepEqual(current, snapshot);
});

test('oversized conversations and answers are rejected before replacing the saved draft', () => {
  assert.throws(() => appendNeuralTurn(empty(), reply('я'.repeat(3001)), { ...context, question: 'Вопрос' }), /длину/);
  const raw = { schemaVersion: 2, mode: 'llm', scenarioId, turns: Array.from({ length: 40 }, (_, i) => ({ question: 'Вопрос ' + i, answer: 'я'.repeat(3000) })) };
  assert.throws(() => normalizeNeuralTranscript(raw, 'bookstore', 'middle'), /слишком большой/);
  raw.turns.push(raw.turns[0]);
  assert.throws(() => normalizeNeuralTranscript(raw, 'bookstore', 'middle'), /40/);
});

function bridgeFixture(t, { writable = true } = {}) {
  const names = ['location', 'addEventListener', 'fetch'];
  const originals = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  t.after(() => { for (const [name, descriptor] of originals) descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name]; });
  const calls = [], messages = [], handlers = [];
  globalThis.location = { origin: 'http://localhost:8084' };
  globalThis.addEventListener = (_type, callback) => handlers.push(callback);
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify(reply('Генерированный ответ.')), { status: 200 }); };
  const source = { postMessage: (data, origin) => messages.push({ data, origin }) }, frame = { contentWindow: source };
  const state = { room: 'room-one', stageId: 'stage-one', attempt: 1, lab: 'customer', role: 'candidate', writable, domainId: 'bookstore', exerciseId: scenarioId, token: 'test-parent-only-secret' };
  installCustomerChatBridge(frame, () => ({ ...state }), (path,options)=>apiRequest(path,{...options,transport:(...args)=>globalThis.fetch(...args)}));
  const event = { origin: location.origin, source, data: { type: 'lab:customer-request', requestId: 'request-one', stageId: 'stage-one', attempt: 1, body: { domainId: 'forged', exerciseId: 'forged', message: 'Вопрос?', history: [] } } };
  return { calls, messages, state, event, receive: handlers[0] };
}

test('the parent bridge authenticates the fixed room and keeps its Bearer out of iframe messages', async t => {
  const f = bridgeFixture(t);
  await f.receive({ ...f.event, origin: 'http://other.test' });
  await f.receive({ ...f.event, source: {} });
  assert.equal(f.calls.length, 0);
  await f.receive(f.event);
  assert.equal(f.calls.length, 1);
  const body = JSON.parse(f.calls[0].options.body);
  assert.equal(body.domainId, 'bookstore'); assert.equal(body.exerciseId, scenarioId); assert.equal(body.room, 'room-one');
  assert.equal(f.calls[0].options.headers.Authorization, 'Bearer test-parent-only-secret');
  assert.equal(f.messages[0].data.reply.answer, 'Генерированный ответ.');
  assert.equal(JSON.stringify(f.messages).includes('test-parent-only-secret'), false);
});

test('the bridge blocks observer, old-attempt and late responses without exposing model text', async t => {
  const f = bridgeFixture(t, { writable: false });
  await f.receive(f.event); assert.equal(f.calls.length, 0); assert.equal(f.messages.at(-1).data.error.status, 423);
  f.state.writable = true;
  await f.receive({ ...f.event, data: { ...f.event.data, attempt: 2 } }); assert.equal(f.calls.length, 0);
  globalThis.fetch = async () => { f.state.writable = false; return new Response(JSON.stringify(reply('Этот поздний ответ нельзя показать.')), { status: 200 }); };
  await f.receive(f.event);
  assert.equal(f.messages.at(-1).data.error.status, 423);
  assert.equal(JSON.stringify(f.messages).includes('Этот поздний ответ'), false);
});

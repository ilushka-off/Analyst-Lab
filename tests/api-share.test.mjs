import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { encodeApiPayload, decodeApiPayload, validateApiPayload } from '../frontend/src/api-share.js';
import { API_STARTER, API_EXERCISES, DEFAULT_API_TASK, API_HELP_EXAMPLE } from '../frontend/src/api-data.js';

const task = {
  id: 'api-interview_1',
  title: 'Контракт магазина 📚',
  description: 'Опишите каталог и оформление заказа.\nПредусмотрите ошибки.',
  minutes: 20,
  exerciseId: 'bookstore',
  domainId: 'bookstore',
};
const answerPayload = {
  version: 1,
  kind: 'api-answer',
  task,
  answer: {
    source: API_STARTER.replace('Новый API', 'Книги 📚'),
    format: 'yaml',
    notes: 'Цена определяется сервером.\nКомментарий кандидата.',
    startedAt: 1796460000000,
    finishedAt: 1796461200000,
  },
};
const tokenOf = (value, prefix = 'j.') => prefix + Buffer.from(value).toString('base64url');

test('API task links preserve Unicode briefs and never include teacher source or solutions', async () => {
  const cyclicAnswer = {};
  cyclicAnswer.self = cyclicAnswer;
  const payload = {
    ...answerPayload,
    kind: 'api-task',
    answer: cyclicAnswer,
    solution: 'TOP_SECRET',
    source: 'TEACHER_SOURCE_SECRET',
    starterYaml: 'STARTER_SECRET',
    task: { ...task, source: 'TASK_SOURCE_SECRET', solution: 'TASK_SOLUTION_SECRET', starterYaml: 'TASK_STARTER_SECRET' },
  };
  const normalized = await decodeApiPayload(await encodeApiPayload(payload));
  assert.deepEqual(normalized, { version: 1, kind: 'api-task', task });
  assert.equal(Object.hasOwn(normalized, 'answer'), false);
  assert.equal(JSON.stringify(normalized).includes('SECRET'), false);
});

test('YAML and JSON snapshots round-trip the exact source, comments, and times', async () => {
  for (const format of ['yaml', 'json']) {
    const source = format === 'yaml' ? answerPayload.answer.source
      : JSON.stringify({ openapi: '3.1.0', info: { title: 'Книги 📚', version: '1.0.0' }, paths: {} }, null, 2);
    const payload = { ...answerPayload, answer: { ...answerPayload.answer, format, source } };
    const token = await encodeApiPayload(payload);
    assert.match(token, /^[jz]\.[A-Za-z0-9_-]+$/);
    assert.deepEqual(await decodeApiPayload(token), payload);
  }
});

test('answer normalization removes unknown fields at every level', async () => {
  const noisy = {
    ...answerPayload,
    solution: 'TOP_SECRET',
    dataset: 'UNSUPPORTED_DATABASE_SECRET',
    task: { ...task, solution: 'TASK_SECRET', starterYaml: 'HIDDEN_STARTER_SECRET' },
    answer: { ...answerPayload.answer, renderedHtml: 'HTML_SECRET', solution: 'ANSWER_SECRET', positions: { ignored: true } },
  };
  const normalized = await decodeApiPayload(await encodeApiPayload(noisy));
  assert.deepEqual(normalized, answerPayload);
  assert.equal(JSON.stringify(normalized).includes('SECRET'), false);
});

test('omitted optional fields normalize to YAML, empty notes, and null times', () => {
  const normalized = validateApiPayload({
    version: 1,
    kind: 'api-answer',
    task: { ...task, exerciseId: undefined },
    answer: { source: '' },
  });
  assert.equal(normalized.task.exerciseId, null);
  assert.deepEqual(normalized.answer, { source: '', format: 'yaml', notes: '', startedAt: null, finishedAt: null });
});

test('snapshot transport allows incomplete contracts without treating them as executable code', async () => {
  const payload = { ...answerPayload, answer: { ...answerPayload.answer, source: 'paths:\n  /unfinished:\n    get:', format: 'yaml' } };
  assert.equal((await decodeApiPayload(await encodeApiPayload(payload))).answer.source, payload.answer.source);
});

test('malformed, oversized, and inconsistent API payloads are rejected', () => {
  const invalids = [
    null, [], {}, new Date(),
    { ...answerPayload, version: 2 },
    { ...answerPayload, kind: 'answer' },
    ...['unknown', 'profile', '', null, {}, 1].map(domainId => ({ ...answerPayload, task: { ...task, domainId } })),
    { ...answerPayload, task: [] },
    { ...answerPayload, task: { ...task, id: '../unsafe' } },
    { ...answerPayload, task: { ...task, id: 'x'.repeat(121) } },
    { ...answerPayload, task: { ...task, title: ' ' } },
    { ...answerPayload, task: { ...task, title: 'x'.repeat(101) } },
    { ...answerPayload, task: { ...task, description: 'x'.repeat(6001) } },
    ...[0, 181, 20.5, '20', null].map(minutes => ({ ...answerPayload, task: { ...task, minutes } })),
    ...['', '../unsafe', 'x'.repeat(101), 20, {}].map(exerciseId => ({ ...answerPayload, task: { ...task, exerciseId } })),
    { ...answerPayload, answer: null },
    { ...answerPayload, answer: { ...answerPayload.answer, source: 12 } },
    { ...answerPayload, answer: { ...answerPayload.answer, source: 'x'.repeat(100001) } },
    { ...answerPayload, answer: { ...answerPayload.answer, notes: 'x'.repeat(4001) } },
    ...['YAML', 'xml', '', null, {}].map(format => ({ ...answerPayload, answer: { ...answerPayload.answer, format } })),
    ...[Infinity, NaN, -1, 0, '100', 1.5].map(startedAt => ({ ...answerPayload, answer: { ...answerPayload.answer, startedAt } })),
    { ...answerPayload, answer: { ...answerPayload.answer, finishedAt: 1796450000000 } },
    { ...answerPayload, answer: { ...answerPayload.answer, finishedAt: Number.MAX_SAFE_INTEGER } },
  ];
  for (const invalid of invalids) assert.throws(() => validateApiPayload(invalid));
});

test('plain JSON fallback works when optional browser gzip compression is unavailable', async () => {
  const original = globalThis.CompressionStream;
  try {
    globalThis.CompressionStream = undefined;
    const token = await encodeApiPayload(answerPayload);
    assert.ok(token.startsWith('j.'));
    assert.deepEqual(await decodeApiPayload(token), answerPayload);
  } finally { globalThis.CompressionStream = original; }
});

test('API decoder rejects corrupt UTF-8, tokens, JSON, and gzip expansion past the quota', async () => {
  for (const invalid of ['', 'x.aaa', 'j.====', 'j.a', 'z.garbage', 'j.' + 'x'.repeat(200001)]) {
    await assert.rejects(() => decodeApiPayload(invalid));
  }
  await assert.rejects(() => decodeApiPayload(tokenOf(new Uint8Array([0xff]))), /повреждён/);
  await assert.rejects(() => decodeApiPayload(tokenOf('{"version":2}')), /версия/);
  const zipped = tokenOf(gzipSync(Buffer.from(JSON.stringify(answerPayload))), 'z.');
  assert.deepEqual(await decodeApiPayload(zipped), answerPayload);
  await assert.rejects(() => decodeApiPayload(tokenOf(gzipSync(Buffer.alloc(600000, 'a')), 'z.')), /предел распаковки/);
});

test('public exercises and defaults are shareable without their starters or checklists', async () => {
  assert.deepEqual(API_EXERCISES.map(exercise => [exercise.id, exercise.minutes]),
    [['bookstore', 20], ['booking', 20], ['delivery', 20], ['learning', 20], ['warehouse', 20]]);
  for (const exercise of API_EXERCISES) {
    const payload = {
      version: 1, kind: 'api-task',
      task: { ...exercise, id: `task-${exercise.id}`, exerciseId: exercise.id },
    };
    const decoded = await decodeApiPayload(await encodeApiPayload(payload));
    assert.equal(decoded.task.exerciseId, exercise.id);
    assert.equal(Object.hasOwn(decoded.task, 'starterYaml'), false);
    assert.equal(Object.hasOwn(decoded.task, 'checklist'), false);
  }
  assert.deepEqual(validateApiPayload({ version: 1, kind: 'api-task', task: DEFAULT_API_TASK }).task, DEFAULT_API_TASK);
  assert.match(API_STARTER, /paths: \{\}/);
  assert.match(API_HELP_EXAMPLE, /\/tasks:/);
  assert.match(API_HELP_EXAMPLE, /\$ref: '#\/components\/schemas\/Task'/);
});

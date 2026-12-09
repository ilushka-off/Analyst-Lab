import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { encodeSqlPayload, decodeSqlPayload, validateSqlPayload } from '../frontend/src/sql-share.js';

const task = {
  id: 'bookstore-query_1', title: 'Выручка магазина 📚',
  description: 'Посчитайте стоимость заказов.\nУчтите отменённые заказы.', minutes: 20,
  exerciseId: 'order-totals'
};
const payload = {
  version: 1, kind: 'sql-answer', dataset: 'bookstore-v1', task,
  answer: {
    sql: "SELECT 'Книги 📚' AS title;\n-- пояснение",
    notes: 'Цена сохранена в позиции заказа.',
    startedAt: 1796460000000, finishedAt: 1796461200000
  }
};
const expected = validateSqlPayload(payload);
assert.equal(expected.dialect, 'sqlite');
const encoded = await encodeSqlPayload(payload);
assert.match(encoded, /^[jz]\.[A-Za-z0-9_-]+$/);
assert.deepEqual(await decodeSqlPayload(encoded), expected);

const postgresPayload = {
  ...payload,
  dialect: 'postgres',
  answer: {...payload.answer, sql: "SELECT 'Книги 📚'::text AS title;"}
};
const postgresAnswer = await decodeSqlPayload(await encodeSqlPayload(postgresPayload));
assert.deepEqual(postgresAnswer, validateSqlPayload(postgresPayload));
assert.equal(postgresAnswer.dialect, 'postgres');
assert.equal(postgresAnswer.answer.sql, postgresPayload.answer.sql);
const postgresTask = await decodeSqlPayload(await encodeSqlPayload({...postgresPayload, kind: 'sql-task'}));
assert.equal(postgresTask.dialect, 'postgres');
assert.equal(Object.hasOwn(postgresTask, 'answer'), false);

// Every unspecified field is removed, including DB snapshots and query results.
const noisy = {
  ...payload,
  db: 'DB_SECRET', solution: 'TOP_LEVEL_SECRET',
  task: {...task, solution: 'TASK_SECRET', sql: 'TASK_SQL_SECRET'},
  answer: {...payload.answer, results: 'RESULT_SECRET', database: 'DATABASE_SECRET'}
};
const cleanAnswer = await decodeSqlPayload(await encodeSqlPayload(noisy));
assert.deepEqual(cleanAnswer, expected);
assert.equal(JSON.stringify(cleanAnswer).includes('SECRET'), false);

const cyclicAnswer = {}; cyclicAnswer.answer = cyclicAnswer;
const cleanTask = await decodeSqlPayload(await encodeSqlPayload({...noisy, kind: 'sql-task', answer: cyclicAnswer}));
assert.deepEqual(cleanTask, {version: 1, kind: 'sql-task', dataset: 'bookstore-v1', domain: 'bookstore', dialect: 'sqlite', task});
assert.equal(Object.hasOwn(cleanTask, 'answer'), false);

const withDefaults = validateSqlPayload({version: 1, kind: 'sql-answer', dataset: 'bookstore-v1', task: {...task, exerciseId: undefined}, answer: {sql: ''}});
assert.equal(withDefaults.task.exerciseId, null);
assert.equal(withDefaults.dialect, 'sqlite');
assert.deepEqual(withDefaults.answer, {sql: '', notes: '', startedAt: null, finishedAt: null});

const originalCompression = globalThis.CompressionStream;
try {
  globalThis.CompressionStream = undefined;
  const plain = await encodeSqlPayload(payload);
  assert.ok(plain.startsWith('j.'));
  assert.deepEqual(await decodeSqlPayload(plain), expected);
} finally { globalThis.CompressionStream = originalCompression; }

const invalids = [
  null, [], {}, {...payload, version: 2}, {...payload, kind: 'answer'},
  {...payload, dataset: 'arbitrary-database'},
  ...['postgresql', 'mysql', 'SQLite', '', null, 1, {}].map(dialect => ({...payload, dialect})),
  {...payload, task: []}, {...payload, task: {...task, id: '../unsafe'}},
  {...payload, task: {...task, title: ''}},
  {...payload, task: {...task, description: 'x'.repeat(6001)}},
  {...payload, task: {...task, minutes: 0}},
  {...payload, task: {...task, minutes: 181}},
  {...payload, task: {...task, minutes: '20'}},
  {...payload, task: {...task, minutes: 20.5}},
  {...payload, task: {...task, exerciseId: 12}},
  {...payload, task: {...task, exerciseId: '../drop'}},
  {...payload, task: {...task, exerciseId: 'x'.repeat(101)}},
  {...payload, answer: null},
  {...payload, answer: {...payload.answer, sql: 1}},
  {...payload, answer: {...payload.answer, sql: 'x'.repeat(100001)}},
  {...payload, answer: {...payload.answer, notes: 'x'.repeat(4001)}},
  {...payload, answer: {...payload.answer, startedAt: Infinity}},
  {...payload, answer: {...payload.answer, startedAt: -1}},
  {...payload, answer: {...payload.answer, startedAt: '100'}},
  {...payload, answer: {...payload.answer, finishedAt: 1796450000000}},
  {...payload, answer: {...payload.answer, finishedAt: Number.MAX_SAFE_INTEGER}}
];
for (const invalid of invalids) assert.throws(() => validateSqlPayload(invalid));

const tokenOf = (value, prefix = 'j.') => prefix + Buffer.from(value).toString('base64url');
// Old wire-format links omit dialect, including already gzip-compressed links below.
const legacyPlain = await decodeSqlPayload(tokenOf(JSON.stringify(payload)));
assert.equal(legacyPlain.dialect, 'sqlite');
assert.deepEqual(legacyPlain, expected);
for (const invalid of ['', 'x.aaa', 'j.====', 'j.a', 'z.garbage', 'j.' + 'x'.repeat(200001)]) {
  await assert.rejects(() => decodeSqlPayload(invalid));
}
await assert.rejects(() => decodeSqlPayload(tokenOf(new Uint8Array([0xff]))), /повреждён/);
await assert.rejects(() => decodeSqlPayload(tokenOf('{"version":2}')), /версия/);
const gzipPayload = tokenOf(gzipSync(Buffer.from(JSON.stringify(payload))), 'z.');
assert.deepEqual(await decodeSqlPayload(gzipPayload), expected);
await assert.rejects(() => decodeSqlPayload(tokenOf(gzipSync(Buffer.alloc(600000, 'a')), 'z.')), /предел распаковки/);

console.log('sql-share: PostgreSQL roundtrip, legacy SQLite default, dialect validation, isolation and gzip quota passed');

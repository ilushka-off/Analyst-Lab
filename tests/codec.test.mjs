import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {encodePayload, decodePayload, validatePayload} from '../frontend/src/codec.js';

const task = {id: 'bookstore_123', title: 'Книжный магазин 📚', description: 'Книги, склад, ПВЗ и заказ.\nСпроектируйте связи.', duration: 20};
const payload = {
  version: 1,
  kind: 'answer',
  task,
  answer: {
    code: 'Table книги {\n  id uuid [pk]\n}\n// 💡 идеи',
    notes: 'Один заказ — один склад.',
    startedAt: 1796460000000,
    finishedAt: 1796461200000,
    positions: {'книги': {x: -120.5, y: 200}}
  }
};
const normalized = validatePayload(payload);
const encoded = await encodePayload(payload);
assert.match(encoded, /^[jz]\.[A-Za-z0-9_-]+$/);
assert.deepEqual(await decodePayload(encoded), normalized);

const taskPayload = {...payload, kind: 'task', solution: 'SECRET', task: {...task, code: 'SECRET'}};
const taskRoundtrip = await decodePayload(await encodePayload(taskPayload));
assert.deepEqual(Object.keys(taskRoundtrip).sort(), ['kind', 'task', 'version']);
assert.deepEqual(taskRoundtrip.task, {...task, domainId: 'bookstore'});
assert.equal(JSON.stringify(taskRoundtrip).includes('SECRET'), false);
assert.equal(taskRoundtrip.answer, undefined);
// Even an invalid or cyclic answer cannot leak into a task link.
const cyclic = {}; cyclic.answer = cyclic;
assert.deepEqual(validatePayload({version: 1, kind: 'task', task, answer: cyclic}), {version: 1, kind: 'task', task: {...task, domainId: 'bookstore'}});

const compression = globalThis.CompressionStream;
try {
  globalThis.CompressionStream = undefined;
  const plain = await encodePayload(payload);
  assert.ok(plain.startsWith('j.'));
  assert.deepEqual(await decodePayload(plain), normalized);
} finally { globalThis.CompressionStream = compression; }

const minimal = validatePayload({version: 1, kind: 'answer', task, answer: {code: ''}});
assert.deepEqual(minimal.answer, {code: '', notes: '', startedAt: null, finishedAt: null, positions: {}});
const positionsWithPrototypeKey = JSON.parse('{"__proto__":{"x":1,"y":2},"constructor":{"x":3,"y":4}}');
const hostileNames = validatePayload({...payload, answer: {...payload.answer, positions: positionsWithPrototypeKey}});
assert.equal(Object.getPrototypeOf(hostileNames.answer.positions), Object.prototype);
assert.equal(Object.prototype.x, undefined);
assert.deepEqual(Object.getOwnPropertyDescriptor(hostileNames.answer.positions, '__proto__').value, {x: 1, y: 2});
assert.deepEqual((await decodePayload(await encodePayload(hostileNames))).answer.positions, positionsWithPrototypeKey);

const invalidPayloads = [
  null, [], {}, {...payload, version: 2}, {...payload, kind: 'solution'},
  ...['unknown', 'profile', '', null, {}, 1].map(domainId => ({...payload, task: {...task, domainId}})),
  {...payload, task: {...task, id: '../oops'}},
  {...payload, task: {...task, id: 'a'.repeat(121)}},
  {...payload, task: {...task, title: ' '}},
  {...payload, task: {...task, description: 'a'.repeat(6001)}},
  {...payload, task: {...task, duration: '20'}},
  {...payload, task: {...task, duration: 1.5}},
  {...payload, task: {...task, duration: 0}},
  {...payload, task: {...task, duration: 181}},
  {...payload, answer: []},
  {...payload, answer: {...payload.answer, code: 10}},
  {...payload, answer: {...payload.answer, code: 'a'.repeat(100001)}},
  {...payload, answer: {...payload.answer, notes: 'a'.repeat(4001)}},
  {...payload, answer: {...payload.answer, startedAt: NaN}},
  {...payload, answer: {...payload.answer, startedAt: -1}},
  {...payload, answer: {...payload.answer, startedAt: '1796460000000'}},
  {...payload, answer: {...payload.answer, finishedAt: 1796450000000}},
  {...payload, answer: {...payload.answer, finishedAt: Number.MAX_SAFE_INTEGER}},
  {...payload, answer: {...payload.answer, positions: {book: {x: Infinity, y: 1}}}},
  {...payload, answer: {...payload.answer, positions: {book: {x: 10001, y: 1}}}},
  {...payload, answer: {...payload.answer, positions: {book: {x: '1', y: 1}}}},
  {...payload, answer: {...payload.answer, positions: Object.fromEntries(Array.from({length: 101}, (_, i) => [`t${i}`, {x: 0, y: 0}]))}}
];
for (const invalid of invalidPayloads) assert.throws(() => validatePayload(invalid));

for (const token of ['', 'x.aaa', 'j.====', 'j.a', 'z.garbage', 'j.' + 'a'.repeat(200001)]) {
  await assert.rejects(() => decodePayload(token));
}
const asToken = (bytes, prefix = 'j.') => prefix + Buffer.from(bytes).toString('base64url');
await assert.rejects(() => decodePayload(asToken(Uint8Array.from([0xff, 0xff]))), /повреждён/);
await assert.rejects(() => decodePayload(asToken('{"version":2}')), /версия/);

// A tiny gzip stream that expands over the quota must fail during streaming.
const bomb = asToken(gzipSync(Buffer.alloc(600000, 'a')), 'z.');
assert.ok(bomb.length < 2000);
await assert.rejects(() => decodePayload(bomb), /предел распаковки/);
const validGzip = asToken(gzipSync(Buffer.from(JSON.stringify(payload))), 'z.');
assert.deepEqual(await decodePayload(validGzip), normalized);

const decompression = globalThis.DecompressionStream;
try {
  globalThis.DecompressionStream = undefined;
  await assert.rejects(() => decodePayload(validGzip), /браузер/);
} finally { globalThis.DecompressionStream = decompression; }

console.log('codec: Cyrillic roundtrip, leak prevention, fallback, validation, prototype keys and gzip quota passed');

import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogUploadFromFile, MAX_CATALOG_UPLOAD_BYTES } from '../frontend/src/catalog-import.js';
const file = (name, value) => { const bytes = new TextEncoder().encode(value); return { name, size: bytes.length, arrayBuffer: async () => bytes.buffer }; };

test('import preserves UTF-8 bytes and uses supported file extension', async () => {
  for (const [name, format] of [['Задания.JSON', 'json'], ['Школа.xlsx', 'xlsx'], ['Области.CSV', 'csv']]) {
    const result = await catalogUploadFromFile(file(name, 'Платёж\nВозврат'));
    assert.equal(result.format, format); assert.equal(result.fileName, name);
    assert.equal(Buffer.from(result.content, 'base64').toString('utf8'), 'Платёж\nВозврат');
  }
});
test('import rejects unsupported, empty, oversized and incompletely read files', async () => {
  await assert.rejects(catalogUploadFromFile(null), /Выберите файл/);
  await assert.rejects(catalogUploadFromFile(file('legacy.xls', 'x')), /XLS не поддерживается/);
  await assert.rejects(catalogUploadFromFile(file('blank.json', '')), /непустой/);
  await assert.rejects(catalogUploadFromFile({ ...file('big.json', 'a'), size: MAX_CATALOG_UPLOAD_BYTES + 1 }), /450 КБ/);
  await assert.rejects(catalogUploadFromFile({ ...file('lost.csv', 'a'), size: 2 }), /полностью прочитать/);
});
test('import encodes large permitted uploads without exceeding argument bounds', async () => {
  const result = await catalogUploadFromFile(file('bounded.json', 'x'.repeat(MAX_CATALOG_UPLOAD_BYTES)));
  assert.equal(Buffer.from(result.content, 'base64').byteLength, MAX_CATALOG_UPLOAD_BYTES);
});

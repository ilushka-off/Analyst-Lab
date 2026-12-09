import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSqlLiveExtra, SQL_LIVE_MAX_BYTES } from '../frontend/src/sql-live.js';

test('SQL execution snapshots preserve scalar types, duplicate columns, DML counts and errors', () => {
  const extra = normalizeSqlLiveExtra({ lastRun: {
    kind: 'query', sql: 'SELECT value, value FROM sample;', status: 'success',
    results: [{ columns: ['value', 'value'], values: [[null, '001'], [12.5, false], ['9007199254740993', true]], truncated: false }],
    durationMs: 1.75, finishedAt: 1800000000000, modified: 3,
    privateDatabase: 'must not be replicated'
  } });
  const roundTrip = JSON.parse(JSON.stringify(extra));
  assert.deepEqual(roundTrip.lastRun.results[0], {
    columns: ['value', 'value'], values: [[null, '001'], [12.5, false], ['9007199254740993', true]], rowCount: 3, truncated: false
  });
  assert.equal(roundTrip.lastRun.durationMs, 1.75);
  assert.equal(roundTrip.lastRun.modified, 3);
  assert.equal(Object.hasOwn(roundTrip.lastRun, 'privateDatabase'), false);
  const error = normalizeSqlLiveExtra({ lastRun: { kind: 'check', sql: 'SELECT absent;', status: 'error', results: [], error: 'no such column: absent', finishedAt: 1800000000001 } });
  assert.equal(error.lastRun.error, 'no such column: absent');
  assert.deepEqual(error.lastRun.results, []);
});

test('large Unicode results are bounded as serialized UTF-8 while retaining honest truncation metadata', () => {
  const columns = Array.from({ length: 64 }, (_, index) => `column_${index}_` + '🟣'.repeat(160));
  const longCell = '\u0000😀'.repeat(1200);
  const values = Array.from({ length: 150 }, () => columns.map(() => longCell));
  const raw = { lastRun: {
    kind: 'preview', sql: '\u0001'.repeat(50000), status: 'success',
    results: Array.from({ length: 4 }, () => ({ columns, values, truncated: false })),
    error: 'Ошибка '.repeat(1000)
  } };
  const extra = normalizeSqlLiveExtra(raw);
  const serialized = JSON.stringify(extra);
  assert.ok(new TextEncoder().encode(serialized).length <= SQL_LIVE_MAX_BYTES);
  assert.ok(extra.lastRun.results.length > 0 && extra.lastRun.results.length <= 3);
  assert.equal(extra.lastRun.sqlTruncated, true);
  assert.ok(extra.lastRun.sql.length <= 20000);
  for (const result of extra.lastRun.results) {
    assert.ok(result.values.length <= 100);
    assert.ok(result.columns.length <= 40);
    assert.equal(result.rowCount, 150);
    assert.equal(result.truncated, true);
    for (const row of result.values) {
      assert.equal(row.length, result.columns.length);
      for (const cell of row) if (typeof cell === 'string') assert.ok(cell.length <= 2000);
    }
  }
  assert.equal(raw.lastRun.sql.length, 50000);
  assert.equal(values.length, 150);
  assert.equal(columns.length, 64);
  assert.deepEqual(normalizeSqlLiveExtra(JSON.parse(serialized)), extra);
});

test('non-JSON result values become explicit display values and never corrupt the snapshot JSON', () => {
  const extra = normalizeSqlLiveExtra({ lastRun: {
    status: 'success', kind: 'query', sql: 'SELECT sample;',
    results: [{ columns: ['blob', 'integer', 'infinity', 'missing'], values: [[new Uint8Array([0, 255]), 9007199254740993n, Infinity, undefined]] }]
  } });
  assert.deepEqual(JSON.parse(JSON.stringify(extra)).lastRun.results[0].values[0], ['[BLOB · 2 байт]', '9007199254740993', 'Infinity', null]);
  assert.equal(extra.lastRun.results[0].truncated, true);
  assert.deepEqual(normalizeSqlLiveExtra(null), {});
  assert.deepEqual(normalizeSqlLiveExtra({ lastRun: { status: 'unknown' } }), {});
});

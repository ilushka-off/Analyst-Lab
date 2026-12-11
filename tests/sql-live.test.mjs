import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSqlLiveExtra, buildSqlInterviewArtifact, SQL_LIVE_MAX_BYTES, SQL_INTERVIEW_MAX_BYTES } from '../frontend/src/sql-live.js';
import { validateSqlPayload } from '../frontend/src/sql-share.js';
import { readFile } from 'node:fs/promises';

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

const utf8Bytes = value => new TextEncoder().encode(JSON.stringify(value)).length;
function sqlAnswer(sql = 'SELECT * FROM books;', notes = 'Пояснение к решению 🟣') {
  return validateSqlPayload({ version: 1, kind: 'sql-answer', dataset: 'bookstore-v1', dialect: 'postgres',
    task: { id: 'room-stage', title: 'Книги', description: 'Выберите книги.', minutes: 20, exerciseId: null, level: 'middle' },
    answer: { sql, notes, startedAt: 1800000000000, finishedAt: null } });
}
const smallRun = () => ({ lastRun: { kind: 'query', sql: 'SELECT 1;', status: 'success',
  results: [{ columns: ['value'], values: [[1]], truncated: false }], modified: 0, finishedAt: 1800000001000 } });
function answerFillingArtifact(extra, targetBytes) {
  const snapshot = sqlAnswer('');
  const padding = targetBytes - utf8Bytes({ snapshot, extra });
  assert.ok(padding >= 0);
  snapshot.answer.sql = '漢'.repeat(Math.floor(padding / 3)) + 'x'.repeat(padding % 3);
  return validateSqlPayload(snapshot);
}

test('small interview results preserve the exact permitted SQL answer and existing normalized display', () => {
  const snapshot = sqlAnswer(), extra = smallRun();
  const before = JSON.stringify({ snapshot, extra });
  const artifact = buildSqlInterviewArtifact(snapshot, extra);
  assert.strictEqual(artifact.snapshot, snapshot);
  assert.deepEqual(artifact.extra, normalizeSqlLiveExtra(extra));
  assert.deepEqual(artifact.snapshot, validateSqlPayload(snapshot));
  assert.equal(artifact.extra.lastRun.displayTruncated, undefined);
  assert.equal(JSON.stringify({ snapshot, extra }), before, 'packing never edits the answer or query results');
});

test('a 100 by 40 SQL result fits the entire interview artifact while classic live keeps its larger budget', () => {
  const snapshot = sqlAnswer('SELECT "Книги 🟣" FROM books;', 'Заметки: кириллица и emoji 😀');
  const extra = { lastRun: { kind: 'query', sql: snapshot.answer.sql, status: 'success', results: [{
    columns: Array.from({ length: 40 }, (_, index) => 'колонка_' + index),
    values: Array.from({ length: 100 }, () => Array(40).fill('Я😀'.repeat(650))), truncated: false
  }] } };
  const original = JSON.stringify({ snapshot, extra });
  const classic = normalizeSqlLiveExtra(extra), artifact = buildSqlInterviewArtifact(snapshot, extra);
  assert.ok(utf8Bytes(classic) > SQL_INTERVIEW_MAX_BYTES);
  assert.ok(utf8Bytes(classic) <= SQL_LIVE_MAX_BYTES);
  assert.ok(utf8Bytes(artifact) <= SQL_INTERVIEW_MAX_BYTES);
  assert.strictEqual(artifact.snapshot, snapshot);
  assert.equal(artifact.snapshot.answer.sql, snapshot.answer.sql);
  assert.equal(artifact.snapshot.answer.notes, snapshot.answer.notes);
  assert.equal(artifact.extra.lastRun.displayTruncated, true);
  assert.ok(artifact.extra.lastRun.results.length > 0);
  for (const result of artifact.extra.lastRun.results) {
    assert.equal(result.rowCount, 100); assert.equal(result.truncated, true);
    for (const row of result.values) for (const cell of row) assert.equal(cell.isWellFormed(), true);
  }
  assert.deepEqual(normalizeSqlLiveExtra(artifact.extra), artifact.extra, 'observer normalization preserves the warning and is idempotent');
  assert.equal(JSON.stringify({ snapshot, extra }), original);
});

test('the exact UTF-8 artifact boundary retains small results without an unnecessary truncation warning', () => {
  const extra = normalizeSqlLiveExtra(smallRun());
  const snapshot = answerFillingArtifact(extra, SQL_INTERVIEW_MAX_BYTES);
  const artifact = buildSqlInterviewArtifact(snapshot, extra);
  assert.equal(utf8Bytes(artifact), SQL_INTERVIEW_MAX_BYTES);
  assert.strictEqual(artifact.snapshot, snapshot);
  assert.deepEqual(artifact.extra, extra);
  assert.equal(artifact.extra.lastRun.displayTruncated, undefined);
  assert.ok(snapshot.answer.sql.length < 100000, 'the boundary input remains within the actual SQL DTO character limit');
});

test('no spare room bytes omit optional run display without cutting source, notes or task', () => {
  const snapshot = answerFillingArtifact({}, SQL_INTERVIEW_MAX_BYTES);
  const artifact = buildSqlInterviewArtifact(snapshot, smallRun());
  assert.equal(utf8Bytes(artifact), SQL_INTERVIEW_MAX_BYTES);
  assert.strictEqual(artifact.snapshot, snapshot);
  assert.deepEqual(artifact.extra, {});
  assert.deepEqual(artifact.snapshot, validateSqlPayload(snapshot));
});

test('an answer exceeding the room limit stays oversized for explicit rejection instead of silent source truncation', () => {
  const snapshot = answerFillingArtifact({}, SQL_INTERVIEW_MAX_BYTES + 1);
  const original = JSON.stringify(snapshot);
  const artifact = buildSqlInterviewArtifact(snapshot, smallRun());
  assert.ok(utf8Bytes(artifact) > SQL_INTERVIEW_MAX_BYTES);
  assert.strictEqual(artifact.snapshot, snapshot);
  assert.equal(JSON.stringify(snapshot), original);
  assert.deepEqual(artifact.snapshot, validateSqlPayload(snapshot));
});

test('tight room budgets shorten duplicated last-run text and expose the warning while preserving the original answer', () => {
  const snapshot = answerFillingArtifact({}, SQL_INTERVIEW_MAX_BYTES - 250);
  const extra = { lastRun: { kind: 'query', sql: 'Ж😀'.repeat(5000), status: 'error', results: [],
    error: 'Ошибка '.repeat(1000), durationMs: 1200, finishedAt: 1800000001000 } };
  const artifact = buildSqlInterviewArtifact(snapshot, extra);
  assert.ok(utf8Bytes(artifact) <= SQL_INTERVIEW_MAX_BYTES);
  assert.strictEqual(artifact.snapshot, snapshot);
  assert.equal(artifact.extra.lastRun.displayTruncated, true);
  assert.equal(artifact.extra.lastRun.sqlTruncated, true);
  assert.equal(artifact.extra.lastRun.sql, '');
  assert.deepEqual(normalizeSqlLiveExtra(artifact.extra), artifact.extra);
  assert.equal(extra.lastRun.sql, 'Ж😀'.repeat(5000));
});

test('SQL app budgets only embedded interview state and updates the visible warning only when it changes', async () => {
  const source = await readFile(new URL('../frontend/src/sql-app.js', import.meta.url), 'utf8');
  assert.match(source, /getState: liveState,/);
  const body = source.slice(source.indexOf('function liveState() {'), source.indexOf('function liveBlocked() {'));
  const snapshot = answerFillingArtifact({}, SQL_INTERVIEW_MAX_BYTES), run = smallRun().lastRun;
  let packed = 0, captions = 0;
  const make = embedded => Function('payload', 'lastRun', 'isInterviewEmbed', 'buildSqlInterviewArtifact', 'renderRunCaption',
    'let transmissionTruncated = false; ' + body + '; return liveState;')(
    () => snapshot, run, () => embedded,
    (...args) => { packed++; return buildSqlInterviewArtifact(...args); }, () => captions++);
  const classic = make(false);
  assert.deepEqual(classic(), { snapshot, extra: { lastRun: run } });
  assert.equal(packed, 0); assert.equal(captions, 0);
  const embedded = make(true);
  assert.deepEqual(embedded(), { snapshot, extra: {} });
  assert.equal(packed, 1); assert.equal(captions, 1);
  embedded(); assert.equal(captions, 1, 'repeated captures do not trigger another caption render or save');
  assert.match(source, /transmissionTruncated \|\| lastRun\.displayTruncated/);
  assert.match(source, /Исходный SQL и заметки не сокращаются/);
});

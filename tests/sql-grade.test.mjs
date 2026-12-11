import test from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { compareResults } from '../frontend/src/sql-grade.js';

const result = (values, columns = ['value'], truncated = false) => ({ columns, values, truncated });
const passes = (a, b, options) => assert.equal(compareResults(a, b, options).passed, true);
const fails = (a, b, options) => assert.equal(compareResults(a, b, options).passed, false);

passes(result([[0.1 + 0.2]]), result([[0.3]]));
passes(result([[1e12 + 1000]]), result([[1e12]]));
fails(result([[1e12 + 100000]]), result([[1e12]]));
fails(result([[0]]), result([[1e-12]]));
fails(result([[Infinity]]), result([[Infinity]]));
fails(result([[NaN]]), result([[NaN]]));

const ordered = result([[1, 'a'], [2, 'b']], ['id', 'label']);
const reversed = result([[2, 'b'], [1, 'a']], ['id', 'label']);
fails(reversed, ordered);
passes(reversed, ordered, { ordered: false });
const mismatch = compareResults(result([[1, 'wrong']], ['id', 'label']), result([[1, 'REFERENCE_SECRET']], ['id', 'label']));
assert.match(mismatch.message, /строка 1, столбец 2/);
assert.equal(mismatch.message.includes('REFERENCE_SECRET'), false);

passes(result([[1], [1], [2]]), result([[1], [2], [1]]), { ordered: false });
fails(result([[1], [1], [2]]), result([[1], [2], [2]]), { ordered: false });
fails(result([[1], [1]]), result([[1]]), { ordered: false });
// First actual row matches both reference rows. The second matches only the first.
passes(result([[1 + 0.9e-8], [1]]), result([[1], [1 + 1.8e-8]]), { ordered: false });

passes(result([[null]]), result([[null]]));
fails(result([[null]]), result([[0]]));
fails(result([[null]]), result([['']]));
fails(result([[0]]), result([['']]));
fails(result([[1]]), result([['1']]));
fails(result([['a ']]), result([['a']]));
passes(result([[1]], [' VALUE ']), result([[1]], ['value']));
fails(result([[1]], ['wrong']), result([[1]], ['value']));
passes(result([[1]], ['total']), result([[1]], ['sum(price)']), { expectedColumns: ['total'] });
fails(result([[1]], ['value']), result([[1, 2]], ['value', 'other']));
fails(result([[1]], ['other']), result([[1]], ['value']), { ordered: false });
passes(result([]), result([]));
fails(result([[1]], ['value'], true), result([[1]]));
fails(result([[1]]), result([[1]], ['value'], true));
assert.match(compareResults(result([], ['value'], true), result([])).message, /обрезан/);

fails(null, result([]));
fails(result([]), null);
fails(result([[1, 2]], ['value']), result([[1]], ['value']));
fails(result([[1]]), result([[1]]), { expectedColumns: [] });
passes(result([[new Uint8Array([0, 255])]]), result([[new Uint8Array([0, 255])]]));
fails(result([[new Uint8Array([0, 255])]]), result([[new Uint8Array([0, 254])]]));

console.log('sql-grade: relative floats, ordered/multiset matching, duplicate counts, aliases, nulls and truncation passed');


test('column diagnostics show the actual output name while value diagnostics confirm matching headers', () => {
  const expected = result([[1, 'ok']], ['service_id', 'title']);
  for (const [columns, actualName] of [[['id', 'title'], 'id'], [['title', 'service_id'], 'title']]) {
    const verdict = compareResults(result([[1, 'ok']], columns), expected);
    assert.equal(verdict.passed, false);
    assert.match(verdict.message, /Столбец 1/);
    assert.ok(verdict.message.includes(`получено имя «${actualName}»`));
    assert.ok(verdict.message.includes('ожидается «service_id»'));
    assert.match(verdict.message, /псевдоним AS.*порядок столбцов/);
    assert.doesNotMatch(verdict.message, /Имена и порядок столбцов верны/);
  }
  const unordered = compareResults(result([[2, 'wrong']], expected.columns), expected, { ordered: false });
  assert.equal(unordered.passed, false);
  assert.match(unordered.message, /Имена и порядок столбцов верны/);
  assert.match(unordered.message, /значения, фильтры WHERE/);
  assert.equal(unordered.message.includes('ok'), false, 'reference cell values remain private');
});

test('column labels stay bounded without truncating the names used for comparison', () => {
  const prefix = 'alias_'.repeat(100);
  const actual = result([[1]], [prefix + 'actual']);
  const expected = result([[1]], [prefix + 'expected']);
  const verdict = compareResults(actual, expected);
  assert.equal(verdict.passed, false, 'different suffixes must not compare equal after a shared displayed prefix');
  assert.ok(verdict.message.length < 500);
  assert.match(verdict.message, /…/);
  const unicode = compareResults(result([[1]], ['🟣'.repeat(5000)]), result([[1]], ['service_id']));
  assert.equal(unicode.passed, false);
  assert.ok(unicode.message.length < 500);
  assert.equal(unicode.message.isWellFormed(), true, 'ellipsis must not split a surrogate pair');
  const wrongValue = compareResults(result([[2]], expected.columns), expected);
  assert.equal(wrongValue.passed, false);
  assert.ok(wrongValue.message.length < 500);
  assert.match(wrongValue.message, /Имена и порядок столбцов верны/);
});

for (const dialect of ['sqlite', 'postgres']) test(`${dialect}: booking price filter regression distinguishes incorrect values from a valid service_id alias`, async () => {
  const { getSqlDataset } = await import('../frontend/src/sql-domains.js');
  const dataset = getSqlDataset('booking');
  const exercise = dataset.exercises.find(item => item.id === 'service-price-list');
  let database, postgres;
  try {
    let check;
    if (dialect === 'sqlite') {
      const { default: initSqlJs } = await import('../node_modules/sql.js/dist/sql-wasm.js');
      const SQL = await initSqlJs({ locateFile: filename => fileURLToPath(new URL('../node_modules/sql.js/dist/' + filename, import.meta.url)) });
      database = new SQL.Database(); database.run(dataset.seedSql); database.run('PRAGMA query_only = ON;');
      check = async source => ({ actual: database.exec(source)[0], expected: database.exec(exercise.solutionSql)[0] });
    } else {
      const { PostgresRuntime } = await import('../frontend/src/pg-worker.js');
      postgres = new PostgresRuntime(); await postgres.init(dataset.seedPostgresSql);
      check = source => postgres.check(source, exercise.solutionSql);
    }
    const source = 'SELECT id AS service_id, title, base_price FROM service WHERE base_price >= 2500 ORDER BY base_price ASC, id ASC';
    const { actual, expected } = await check(source);
    const options = { ordered: exercise.ordered, expectedColumns: exercise.expectedColumns };
    assert.deepEqual(actual.columns, ['service_id', 'title', 'base_price']);
    assert.equal(actual.values.length, expected.values.length, 'the regression has matching row counts and headers');
    const verdict = compareResults(actual, expected, options);
    assert.equal(verdict.passed, false);
    assert.match(verdict.message, /Имена и порядок столбцов верны/);
    assert.match(verdict.message, /несовпадение значений: строка 1, столбец 1/);
    assert.match(verdict.message, /фильтры WHERE/);
    assert.doesNotMatch(verdict.message, /ожидается|псевдоним AS/i);
    assert.equal(verdict.message.includes(expected.values[0][1]), false, 'do not reveal a reference row value');
    const correct = await check(source.replace('>= 2500', '<= 2500'));
    assert.equal(compareResults(correct.actual, correct.expected, options).passed, true);
    const uppercaseAlias = await check(source.replace('>= 2500', '<= 2500').replace('AS service_id', 'AS "SERVICE_ID"'));
    assert.equal(compareResults(uppercaseAlias.actual, uppercaseAlias.expected, options).passed, true);
  } finally { database?.close(); await postgres?.close(); }
});

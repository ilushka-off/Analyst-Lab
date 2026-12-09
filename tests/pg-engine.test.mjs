import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import initSqlJs from '../node_modules/sql.js/dist/sql-wasm.js';
import { PostgresRuntime } from '../frontend/src/pg-worker.js';
import { SEED_SQL, SEED_POSTGRES_SQL, EXERCISES } from '../frontend/src/sql-data.js';
import { compareResults } from '../frontend/src/sql-grade.js';

const runtime = new PostgresRuntime();
let sqlite;
before(async () => {
  await runtime.init(SEED_POSTGRES_SQL);
  const directory = fileURLToPath(new URL('../node_modules/sql.js/dist/', import.meta.url));
  const SQL = await initSqlJs({ locateFile: filename => directory + filename });
  sqlite = new SQL.Database();
  sqlite.run(SEED_SQL);
}, { timeout: 60000 });
after(async () => { sqlite?.close(); await runtime.close(); });

test('all six PostgreSQL exercise solutions match the unchanged SQLite dataset', async () => {
  for (const exercise of EXERCISES) {
    const output = await runtime.check(exercise.solutionSql, exercise.solutionSql);
    const baseline = sqlite.exec(exercise.solutionSql)[0];
    const expected = { columns: baseline.columns, values: baseline.values, truncated: false };
    const compared = compareResults(output.actual, expected, { ordered: exercise.ordered, expectedColumns: exercise.expectedColumns });
    assert.equal(compared.passed, true, `${exercise.id}: ${compared.message}`);
  }
});

test('real PostgreSQL supports ILIKE, casts, DATE_TRUNC, DISTINCT ON, FILTER and arrays', async () => {
  const output = await runtime.run(`
    SELECT 'book' ILIKE 'BOOK' AS matched,
           '42'::integer AS casted,
           DATE_TRUNC('month', TIMESTAMP '2026-03-19 10:00:00')::date AS month,
           ARRAY[1,2,3] AS ids;
    SELECT DISTINCT ON (warehouse_id) warehouse_id, id
    FROM orders ORDER BY warehouse_id, id;
    SELECT COUNT(*) FILTER (WHERE status='completed') AS done FROM orders;
  `);
  assert.deepEqual(output.results[0].columns, ['matched','casted','month','ids']);
  assert.equal(output.results[0].values[0][0], true);
  assert.equal(output.results[0].values[0][1], 42);
  assert.equal(output.results[0].values[0][2], '2026-03-01');
  assert.equal(output.results[0].values[0][3], '[1,2,3]');
  assert.equal(output.results[1].values.length, 3);
  const baseline = sqlite.exec("SELECT COUNT(*) FROM orders WHERE status='completed';")[0].values[0][0];
  assert.equal(output.results[2].values[0][0], baseline);
  assert.equal(output.modified, 0);
});

test('PostgreSQL calendar values preserve server text without JavaScript timezone conversion', async () => {
  const sql = `SELECT DATE_TRUNC('month', TIMESTAMP '2026-03-19 10:15:00')::date AS month,
                     TIMESTAMP '2026-03-19 10:15:00' AS moment,
                     TIMESTAMPTZ '2026-03-19 10:15:00+03' AS absolute_moment,
                     created_at AS original_created_at
              FROM orders WHERE id=101;`;
  const expected = ['2026-03-01', '2026-03-19 10:15:00', '2026-03-19 07:15:00+00', '2026-03-01 10:00:00'];
  const output = await runtime.run(sql);
  assert.deepEqual(output.results[0].values[0], expected);
  const checked = await runtime.check(sql, sql);
  assert.deepEqual(checked.actual.values[0], expected);
  assert.deepEqual(checked.expected.values[0], expected);
});

test('PostgreSQL preserves duplicate column names and literal semicolons', async () => {
  const output = await runtime.run("SELECT 1 AS value, 2 AS value, 'one;two' AS literal;");
  assert.deepEqual(output.results[0].columns, ['value','value','literal']);
  assert.deepEqual(output.results[0].values[0], [1,2,'one;two']);
  const limited = await runtime.run('SELECT generate_series(1,1000) AS n;', 7);
  assert.equal(limited.results[0].values.length, 7);
  assert.equal(limited.results[0].truncated, true);
});

test('PostgreSQL write counts do not double-count cumulative affectedRows and grading stays pristine', async () => {
  const baseline = (await runtime.run('SELECT current_price FROM book WHERE id=1;')).results[0].values[0][0];
  const changed = await runtime.run('UPDATE book SET current_price=current_price+1 WHERE id IN (1,2); UPDATE book SET current_price=current_price+1 WHERE id=3; SELECT COUNT(*) AS n FROM book;');
  assert.equal(changed.modified, 3);
  const checked = await runtime.check('SELECT current_price FROM book WHERE id=1;', `SELECT ${baseline}::numeric AS current_price;`);
  assert.equal(checked.actual.values[0][0], baseline);
  assert.equal(checked.expected.values[0][0], baseline);
  const sandbox = await runtime.run('SELECT current_price FROM book WHERE id=1;');
  assert.equal(sandbox.results[0].values[0][0], baseline + 1);
  await runtime.run('UPDATE book SET current_price=current_price-1 WHERE id IN (1,2,3);');
});

test('PostgreSQL self-check rejects writes and multiple statements and recovers after errors', async () => {
  await assert.rejects(runtime.check('SELECT 1; SELECT 2;', 'SELECT 1;'), { code: 'CHECK_SINGLE_STATEMENT' });
  await assert.rejects(runtime.check('DELETE FROM stock RETURNING book_id;', 'SELECT 1;'), /read-only transaction/i);
  await assert.rejects(runtime.run('SELECT missing_column FROM book;'), /does not exist/i);
  const healthy = await runtime.check('SELECT COUNT(*) AS n FROM book;', 'SELECT 12 AS n;');
  assert.equal(healthy.actual.values[0][0], 12);
  await assert.rejects(runtime.run('-- just a comment'), { code: 'EMPTY_SQL' });
});

test('SqlEngine selects the PostgreSQL module worker and PostgreSQL seed explicitly', async () => {
  const { SqlEngine } = await import('../frontend/src/sql-engine.js');
  const originalWorker = globalThis.Worker;
  let selectedURL, selectedOptions, sentSeed;
  globalThis.Worker = class {
    constructor(url, options) { selectedURL=String(url); selectedOptions=options; }
    postMessage(message) { sentSeed=message.seed; queueMicrotask(() => this.onmessage?.({data:{id:message.id,ok:true,result:{ready:true}}})); }
    terminate() {}
  };
  const engine = new SqlEngine({ dialect: 'postgres' });
  try {
    await engine.init();
    assert.match(selectedURL, /pg-worker\.js$/);
    assert.equal(selectedOptions.type, 'module');
    assert.equal(sentSeed, SEED_POSTGRES_SQL);
  } finally { engine.destroy(); globalThis.Worker = originalWorker; }
});

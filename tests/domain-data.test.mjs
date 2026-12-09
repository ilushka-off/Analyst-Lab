import assert from 'node:assert/strict';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { DOMAINS, getDomain, isDomainId } from '../frontend/src/domains.js';
import { SQL_DATASETS, getSqlDataset } from '../frontend/src/sql-domains.js';
import { DATASET_VERSION, TABLES, SEED_SQL, SEED_POSTGRES_SQL, EXERCISES } from '../frontend/src/sql-data.js';
import { parseOpenApi } from '../frontend/src/api-spec.js';
import { parseSchema } from '../frontend/src/schema.js';
import { PostgresRuntime } from '../frontend/src/pg-worker.js';
import { compareResults } from '../frontend/src/sql-grade.js';

const SQL = await initSqlJs();
const newDatasets = SQL_DATASETS.filter(item => item.domainId !== 'bookstore');
const scalar = (db, query) => db.exec(query)[0].values[0][0];
const rows = (db, query) => db.exec(query)[0]?.values || [];
function withSQLite(data, action) {
  const db = new SQL.Database();
  try { db.run(data.seedSql); return action(db); } finally { db.close(); }
}

test('five domain catalog and SQL lookup share exact IDs and defaults', () => {
  const ids = ['bookstore', 'booking', 'delivery', 'learning', 'warehouse'];
  assert.deepEqual(DOMAINS.map(item => item.id), ids);
  assert.deepEqual(SQL_DATASETS.map(item => item.domainId), ids);
  assert.equal(getDomain(), getDomain('bookstore'));
  assert.equal(getSqlDataset(), getSqlDataset('bookstore-v1'));
  assert.equal(getDomain('unknown'), undefined);
  assert.equal(getSqlDataset('unknown-v1'), undefined);
  assert.equal(isDomainId(null), false);
  for (const domain of DOMAINS) {
    assert.equal(isDomainId(domain.id), true);
    assert.equal(getSqlDataset(domain.id), getSqlDataset(domain.datasetId));
    assert.equal(getSqlDataset(domain.id).id, domain.datasetId);
    assert.equal(domain.erTask.duration, 20);
    assert.equal(domain.apiExercise.id, domain.id);
    assert.equal(domain.apiExercise.minutes, 20);
    assert.ok(domain.rules.length >= 3);
    assert.ok(domain.entities.length >= 5 && domain.entities.length <= 6);
  }
});

test('bookstore keeps original schema, data and exercise content plus the existing ER brief', () => {
  const book = getSqlDataset('bookstore');
  assert.equal(book.id, DATASET_VERSION);
  assert.equal(book.tables, TABLES);
  assert.equal(book.seedSql, SEED_SQL);
  assert.equal(book.seedPostgresSql, SEED_POSTGRES_SQL);
  for (const exercise of EXERCISES) assert.deepEqual(book.exercises.find(item => item.id === exercise.id), exercise);
  assert.equal(getDomain('bookstore').erTask.title, 'Интернет-магазин книг');
  assert.equal(getDomain('bookstore').erTask.description, 'Спроектируйте ER-модель магазина: книги, склады, пункты выдачи и заказы.\n\nОдна книга может храниться на нескольких складах. Заказ содержит одну или несколько книг, полностью собирается на одном складе и выдаётся в одном ПВЗ. Учтите количество и цену покупки.\n\nПокупатели, оплата, возвраты и перевозка — за рамками задания.');
});

test('all ER/API starters are empty valid workspaces, not solutions', () => {
  for (const domain of DOMAINS) {
    const er = parseSchema(domain.erStarter);
    assert.deepEqual(er.errors, [], domain.id);
    assert.equal(er.tables.length, 0, domain.id);
    assert.equal(er.refs.length, 0, domain.id);
    const api = parseOpenApi(domain.apiExercise.starterYaml);
    assert.deepEqual(api.errors, [], domain.id);
    assert.equal(api.operations.length, 0, domain.id);
    assert.deepEqual(api.spec.paths, {}, domain.id);
    assert.equal(Object.hasOwn(domain.apiExercise, 'solutionSql'), false);
  }
});

const signatures = {
  'booking/available-slots': { columns: [0, 3, 4], values: [[4, '2026-03-18 10:00:00', 3500], [8, '2026-03-18 11:00:00', 2500], [10, '2026-03-18 12:00:00', 3000]] },
  'booking/client-totals': { columns: [0, 2, 3], values: [[1, 2, 5800], [2, 2, 3100], [3, 1, 2300], [4, 1, 1900], [5, 0, 0], [6, 0, 0], [7, 1, 1800]] },
  'booking/services-without-completions': { columns: [0], values: [[4], [5]] },
  'booking/specialist-ranking': { columns: [0, 1, 3], values: [[1, 1, 3], [2, 2, 2], [2, 3, 2]] },
  'delivery/available-menu': { columns: [0, 3], values: [[4, 650], [5, 790]] },
  'delivery/restaurant-revenue': { columns: [0, 2, 3], values: [[1, 2, 2550], [2, 1, 940], [3, 1, 920], [4, 0, 0]] },
  'delivery/undelivered-dishes': { columns: [0], values: [[3], [5], [9], [10]] },
  'delivery/latest-courier-order': { columns: [0, 2, 3], values: [[1, 101, '2026-03-01 12:00:00'], [2, 106, '2026-03-06 17:00:00'], [3, 107, '2026-03-07 18:00:00'], [4, null, null]] },
  'learning/published-courses': { columns: [0, 2], values: [[1, 4900], [3, 5900], [2, 7900]] },
  'learning/enrollment-progress': { columns: [0, 3, 4], values: [[101, 3, 3], [102, 3, 1], [103, 3, 0], [104, 3, 2], [106, 3, 0], [107, 2, 2]] },
  'learning/students-without-courses': { columns: [0], values: [[4], [6], [7]] },
  'learning/course-progress-ranking': { columns: [0, 1, 3], values: [[1, 1, 4], [2, 2, 2], [2, 3, 2]] },
  'warehouse/reorder-list': { columns: [0, 2, 4, 5], values: [[1, 1, 4, 5], [1, 3, 0, 2], [1, 5, 0, 20], [2, 1, 0, 3], [2, 2, 6, 8], [2, 7, 0, 1]] },
  'warehouse/posted-receipt-totals': { columns: [0, 3, 4], values: [[101, 30, 74000], [102, 15, 82000], [104, 300, 17500], [106, 5, 43700], [108, 35, 30250]] },
  'warehouse/products-without-receipts': { columns: [0], values: [[7], [8]] },
  'warehouse/supplier-ranking': { columns: [0, 1, 3], values: [[1, 2, 125700], [2, 1, 104250], [3, 3, 17500], [4, 4, 0]] },
};

for (const data of newDatasets) {
  test(`${data.domainId}: SQLite seed matches public types, row counts, PK and every simple/composite FK`, () => withSQLite(data, db => {
    assert.ok(data.tables.length >= 5 && data.tables.length <= 6);
    assert.deepEqual(rows(db, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").flat(), data.tables.map(table => table.name).sort());
    assert.equal(scalar(db, 'PRAGMA foreign_keys'), 1);
    assert.deepEqual(rows(db, 'PRAGMA foreign_key_check'), []);
    for (const table of data.tables) {
      assert.equal(scalar(db, `SELECT COUNT(*) FROM "${table.name}"`), table.rowCount, table.name);
      const actual = rows(db, `PRAGMA table_info("${table.name}")`);
      assert.deepEqual(actual.map(value => [value[1], value[2], !!value[3]]), table.columns.map(value => [value.name, value.type, !value.nullable]));
      assert.deepEqual(actual.filter(value => value[5]).sort((a, b) => a[5] - b[5]).map(value => value[1]), table.columns.filter(value => value.pk).map(value => value.name));
      const expectedFKs = table.columns.filter(value => value.fk).map(value => `${value.name}>${value.fk}`);
      for (const fk of table.foreignKeys || []) fk.columns.forEach((column, i) => expectedFKs.push(`${column}>${fk.references.table}.${fk.references.columns[i]}`));
      assert.deepEqual(rows(db, `PRAGMA foreign_key_list("${table.name}")`).map(value => `${value[3]}>${value[2]}.${value[4]}`).sort(), expectedFKs.sort());
    }
    assert.ok(data.exercises.length >= 5);
    assert.equal(new Set(data.exercises.map(item => item.id)).size, data.exercises.length);
    assert.equal(data.freeSql, '');
    assert.equal(db.exec(data.freeSql).length, 0);
    for (const exercise of data.exercises) {
      const output = db.exec(exercise.solutionSql);
      assert.equal(output.length, 1, exercise.id);
      assert.deepEqual(output[0].columns, exercise.expectedColumns, exercise.id);
      const expected = signatures[`${data.domainId}/${exercise.id}`];
      if (expected) assert.deepEqual(output[0].values.map(row => expected.columns.map(index => row[index])), expected.values, exercise.id);
    }
  }));
}

const invalidStatements = {
  booking: [
    "INSERT INTO reservation VALUES (999,1,6,'2026-03-17 10:00:00','confirmed',100)",
    "INSERT INTO reservation VALUES (999,999,6,'2026-03-17 10:00:00','cancelled',100)",
    "UPDATE slot SET ends_at=starts_at WHERE id=1",
    'UPDATE reservation SET agreed_price=-1 WHERE id=101',
  ],
  delivery: [
    'INSERT INTO order_item VALUES (101,4,1,1,100)',
    'INSERT INTO order_item VALUES (101,4,2,1,100)',
    'UPDATE orders SET courier_id=NULL WHERE id=101',
    'UPDATE order_item SET quantity=0 WHERE order_id=101',
    'UPDATE order_item SET unit_price=-1 WHERE order_id=101',
  ],
  learning: [
    "INSERT INTO lesson_progress VALUES (102,21,1,10,'2026-03-15 10:00:00',NULL)",
    "INSERT INTO lesson_progress VALUES (102,21,2,10,'2026-03-15 10:00:00',NULL)",
    "INSERT INTO enrollment VALUES (999,1,1,'2026-03-15 10:00:00','active')",
    "INSERT INTO lesson VALUES (99,1,'Дубликат позиции',1)",
    'UPDATE lesson_progress SET completed_at=NULL WHERE enrollment_id=101 AND lesson_id=11',
    'UPDATE lesson_progress SET percent_complete=101 WHERE enrollment_id=102 AND lesson_id=12',
  ],
  warehouse: [
    'INSERT INTO stock VALUES (1,1,10,5)',
    'UPDATE stock SET quantity=-1 WHERE warehouse_id=1 AND product_id=1',
    'UPDATE receipt_item SET quantity=0 WHERE receipt_id=101',
    'UPDATE receipt_item SET unit_cost=-1 WHERE receipt_id=101',
    'UPDATE receipt SET supplier_id=999 WHERE id=101',
  ],
};

test('SQLite enforces live-slot uniqueness, cross-restaurant/course FKs and numeric constraints', () => {
  for (const data of newDatasets) withSQLite(data, db => {
    for (const statement of invalidStatements[data.domainId]) assert.throws(() => db.run(statement), /constraint|FOREIGN KEY|UNIQUE|CHECK/i, statement);
    if (data.domainId === 'booking') {
      db.run("INSERT INTO reservation VALUES (999,1,6,'2026-03-17 10:00:00','cancelled',100)");
      assert.equal(scalar(db, "SELECT COUNT(*) FROM reservation WHERE slot_id=1"), 2);
    }
  });
});

test('native PostgreSQL seeds, types, solutions and all important constraints match SQLite', { timeout: 120000 }, async () => {
  const runtime = new PostgresRuntime();
  try {
    for (const data of newDatasets) {
      await runtime.init(data.seedPostgresSql);
      const db = new SQL.Database();
      db.run(data.seedSql);
      try {
        for (const table of data.tables) {
          const count = await runtime.run(`SELECT COUNT(*) AS n FROM "${table.name}"`);
          assert.equal(count.results[0].values[0][0], table.rowCount, `${data.domainId}.${table.name}`);
          const typeInfo = await runtime.run(`SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='${table.name}' ORDER BY ordinal_position`);
          const normalizedType = type => type.startsWith('NUMERIC') ? 'numeric' : type === 'TIMESTAMP' ? 'timestamp without time zone' : type.toLowerCase();
          assert.deepEqual(typeInfo.results[0].values, table.columns.map(column => [column.name, normalizedType(column.postgresType || column.type), column.nullable ? 'YES' : 'NO']));
        }
        for (const exercise of data.exercises) {
          const baseline = db.exec(exercise.solutionSql)[0];
          const output = await runtime.check(exercise.solutionSql, exercise.solutionSql);
          const compared = compareResults(output.actual, { ...baseline, truncated: false }, { ordered: exercise.ordered, expectedColumns: exercise.expectedColumns });
          assert.equal(compared.passed, true, `${data.domainId}/${exercise.id}: ${compared.message}`);
        }
        for (const statement of invalidStatements[data.domainId]) await assert.rejects(runtime.run(statement), /constraint|foreign key|duplicate|check/i, statement);
        if (data.domainId === 'booking') {
          await runtime.run("INSERT INTO reservation VALUES (999,1,6,'2026-03-17 10:00:00','cancelled',100)");
          const result = await runtime.run('SELECT COUNT(*) AS n FROM reservation WHERE slot_id=1');
          assert.equal(result.results[0].values[0][0], 2);
        }
      } finally { db.close(); }
    }
  } finally { await runtime.close(); }
});

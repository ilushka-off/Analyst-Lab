import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';
import { DATASET_VERSION, SEED_SQL, TABLES, EXERCISES } from '../frontend/src/sql-data.js';

const SQL = await initSqlJs({
  locateFile: filename => fileURLToPath(new URL(`../node_modules/sql.js/dist/${filename}`, import.meta.url)),
});

function withDatabase(callback) {
  const db = new SQL.Database();
  try {
    db.run(SEED_SQL);
    return callback(db);
  } finally {
    db.close();
  }
}

const rows = (db, query) => db.exec(query)[0]?.values ?? [];

test('bookstore seed matches the six-table public metadata and row counts', () => withDatabase(db => {
  assert.equal(DATASET_VERSION, 'bookstore-v1');
  assert.deepEqual(rows(db, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").flat(),
    ['book', 'order_item', 'orders', 'pickup_point', 'stock', 'warehouse']);
  for (const table of TABLES) {
    assert.equal(rows(db, `SELECT COUNT(*) FROM ${table.name}`)[0][0], table.rowCount, table.name);
    const schema = rows(db, `PRAGMA table_info(${table.name})`);
    assert.deepEqual(schema.map(column => [column[1], column[2]]),
      table.columns.map(column => [column.name, column.type]), table.name);
    assert.deepEqual(schema.filter(column => column[5] > 0).sort((a, b) => a[5] - b[5]).map(column => column[1]),
      table.columns.filter(column => column.pk).map(column => column.name), `${table.name} primary key`);
    const fks = rows(db, `PRAGMA foreign_key_list(${table.name})`);
    assert.deepEqual(fks.map(fk => `${fk[3]}>${fk[2]}.${fk[4]}`).sort(),
      table.columns.filter(column => column.fk).map(column => `${column.name}>${column.fk}`).sort(), `${table.name} foreign keys`);
  }
  assert.deepEqual(rows(db, 'PRAGMA foreign_key_check'), []);
  assert.equal(rows(db, 'PRAGMA foreign_keys')[0][0], 1);
}));

test('constraints reject broken foreign keys, duplicate stock, and invalid amounts', () => withDatabase(db => {
  assert.throws(() => db.run('INSERT INTO stock VALUES (999, 1, 1)'), /FOREIGN KEY/i);
  assert.throws(() => db.run('INSERT INTO stock VALUES (1, 1, 1)'), /UNIQUE/i);
  assert.throws(() => db.run('INSERT INTO order_item VALUES (101, 1, 1, 100)'), /UNIQUE/i);
  assert.throws(() => db.run('UPDATE stock SET quantity = -1 WHERE warehouse_id = 1 AND book_id = 1'), /CHECK/i);
  assert.throws(() => db.run('UPDATE order_item SET quantity = 0 WHERE order_id = 101 AND book_id = 1'), /CHECK/i);
  assert.throws(() => db.run('UPDATE order_item SET unit_price = -1 WHERE order_id = 101 AND book_id = 1'), /CHECK/i);
  assert.throws(() => db.run("UPDATE orders SET status = 'unknown' WHERE id = 101"), /CHECK/i);
}));

test('fixtures contain fixed dates, all statuses, zero stock, and distinct sales edge cases', () => withDatabase(db => {
  assert.deepEqual(rows(db, 'SELECT MIN(created_at), MAX(created_at) FROM orders'),
    [['2026-03-01 10:00:00', '2026-03-14 19:10:00']]);
  assert.deepEqual(rows(db, 'SELECT status, COUNT(*) FROM orders GROUP BY status ORDER BY status'),
    [['cancelled', 3], ['completed', 7], ['paid', 4]]);
  assert.equal(rows(db, 'SELECT COUNT(*) FROM stock WHERE quantity = 0')[0][0], 7);
  assert.deepEqual(rows(db, `SELECT COUNT(*), SUM(oi.quantity), SUM(oi.quantity * oi.unit_price)
    FROM order_item AS oi JOIN orders AS o ON o.id = oi.order_id
    WHERE o.status IN ('paid', 'completed')`), [[22, 41, 28030]]);
  assert.deepEqual(rows(db, `SELECT DISTINCT o.status FROM orders AS o
    JOIN order_item AS oi ON oi.order_id = o.id WHERE oi.book_id = 11`), [['cancelled']]);
  assert.equal(rows(db, 'SELECT COUNT(*) FROM order_item WHERE book_id = 12')[0][0], 0);
  assert.deepEqual(rows(db, `SELECT SUM(oi.quantity * oi.unit_price), SUM(oi.quantity * b.current_price)
    FROM order_item AS oi JOIN book AS b ON b.id = oi.book_id WHERE oi.order_id = 101`), [[4850, 5130]]);
  assert.deepEqual(rows(db, `SELECT SUM(oi.quantity), COUNT(DISTINCT oi.order_id)
    FROM order_item AS oi JOIN orders AS o ON o.id = oi.order_id
    WHERE oi.book_id = 9 AND o.status IN ('paid', 'completed')`), [[3, 1]]);
}));

const expected = {
  'affordable-books': [
    [5, 'Герой нашего времени', 490],
    [8, 'Собачье сердце', 490],
    [3, 'Евгений Онегин', 590],
    [4, 'Отцы и дети', 590],
    [11, 'Мёртвые души', 590],
  ],
  'warehouse-stock': [
    [1, 'Мастер и Маргарита', 'Склад Центр', 15],
    [4, 'Отцы и дети', 'Склад Центр', 12],
    [2, 'Преступление и наказание', 'Склад Центр', 8],
    [10, 'Обломов', 'Склад Центр', 6],
    [9, 'Двенадцать стульев', 'Склад Центр', 5],
    [7, 'Война и мир', 'Склад Центр', 2],
  ],
  'order-totals': [
    [101, 'completed', 7, 4850],
    [102, 'paid', 3, 2130],
    [103, 'completed', 8, 4900],
    [105, 'completed', 3, 1670],
    [106, 'paid', 3, 2430],
    [107, 'completed', 2, 1940],
    [109, 'completed', 4, 2260],
    [110, 'paid', 4, 3040],
    [111, 'completed', 3, 1490],
    [112, 'completed', 2, 1380],
    [113, 'paid', 2, 1940],
  ],
  'unsold-books': [[11, 'Мёртвые души'], [12, 'Человек-амфибия']],
  'popular-books': [
    [1, 'Мастер и Маргарита', 8, 4],
    [2, 'Преступление и наказание', 8, 3],
    [3, 'Евгений Онегин', 6, 3],
    [4, 'Отцы и дети', 6, 2],
    [5, 'Герой нашего времени', 3, 2],
  ],
  'sales-ranking': [
    [1, 1, 'Мастер и Маргарита', 8],
    [1, 2, 'Преступление и наказание', 8],
    [2, 3, 'Евгений Онегин', 6],
    [2, 4, 'Отцы и дети', 6],
  ],
};

test('all six exercises have unique IDs and matching regression fixtures', () => {
  assert.equal(EXERCISES.length, 6);
  assert.equal(new Set(EXERCISES.map(exercise => exercise.id)).size, 6);
  assert.deepEqual(EXERCISES.map(exercise => exercise.id).sort(), Object.keys(expected).sort());
});

for (const exercise of EXERCISES) {
  test(`solution ${exercise.id} returns the required columns, values, and order`, () => withDatabase(db => {
    const result = db.exec(exercise.solutionSql);
    assert.equal(result.length, 1, 'one result table is required');
    assert.deepEqual(result[0].columns, exercise.expectedColumns);
    assert.deepEqual(result[0].values, expected[exercise.id]);
    assert.equal(exercise.ordered, true);
  }));
}

test('ranking preserves ties at both levels instead of returning two books or skipping rank 2', () => withDatabase(db => {
  const exercise = EXERCISES.find(item => item.id === 'sales-ranking');
  const correct = rows(db, exercise.solutionSql);
  assert.deepEqual(correct.map(row => row[0]), [1, 1, 2, 2]);
  assert.equal(rows(db, exercise.solutionSql.replace('DENSE_RANK()', 'ROW_NUMBER()')).length, 2);
  assert.equal(rows(db, exercise.solutionSql.replace('DENSE_RANK()', 'RANK()')).length, 2);
}));

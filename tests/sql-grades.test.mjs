import assert from 'node:assert/strict';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { SQL_DATASETS, getSqlDataset } from '../frontend/src/sql-domains.js';
import { EXERCISES } from '../frontend/src/sql-data.js';
import { GRADE_IDS, gradeTitle } from '../frontend/src/grades.js';
import { PostgresRuntime } from '../frontend/src/pg-worker.js';
import { LEGACY_SQL_FREE, matchesSqlDraftTask, migrateSqlDraftAnswer } from '../frontend/src/sql-drafts.js';

const SQL = await initSqlJs();
const project = (result, columns) => result.values.map(row => columns.map(index => row[index]));

test('all five SQL domains cover all four grades with empty fresh editors and unique exercises', () => {
  assert.equal(SQL_DATASETS.reduce((count, data) => count + data.exercises.length, 0), 28);
  for (const data of SQL_DATASETS) {
    assert.deepEqual([...new Set(data.exercises.map(item => item.grade))].sort(), [...GRADE_IDS].sort(), data.id);
    assert.equal(new Set(data.exercises.map(item => item.id)).size, data.exercises.length, data.id);
    assert.equal(data.freeSql, '', data.id);
    for (const item of data.exercises) {
      assert.equal(item.level, gradeTitle(item.grade), item.id);
      assert.equal(item.starterSql, '', item.id);
      assert.ok(item.solutionSql && item.expectedColumns.length && item.description && item.minutes <= 20, item.id);
    }
  }
  assert.ok(EXERCISES.every(item => item.starterSql === '' && GRADE_IDS.includes(item.grade)));
});

test('every SQL exercise names the same result columns in its brief and grading contract', () => {
  for (const data of SQL_DATASETS) for (const item of data.exercises) {
    const listed = /Колонки(?: результата)?:\s*([^.]*)\./.exec(item.description);
    assert.ok(listed, `${data.domainId}/${item.id}: the brief must name result columns`);
    assert.deepEqual(listed[1].split(',').map(name => name.trim()), item.expectedColumns,
      `${data.domainId}/${item.id}: result names and order must match the checker`);
  }
});

// Expected business results are fixed independently of the SQL implementation.
const expected = {
  'sales-stock-audit': { columns: [0, 2, 3, 4, 5], values: [
    [1, 8, 6200, 21, 1], [2, 8, 5240, 28, 2], [4, 6, 3540, 12, 3], [3, 6, 3500, 21, 4],
    [7, 2, 2540, 3, 5], [9, 3, 2250, 5, 6], [6, 2, 1740, 9, 7], [5, 3, 1390, 14, 8],
    [8, 2, 980, 11, 9], [10, 1, 650, 9, 10], [11, 0, 0, 7, 11], [12, 0, 0, 0, 11],
  ] },
  'service-price-list': { columns: [0, 2], values: [[2, 1600], [4, 1900], [3, 2500]] },
  'schedule-load-audit': { columns: [0, 2, 3, 4, 5, 6], values: [
    [3, 2, 2, 100, null, 1], [1, 4, 3, 75, '2026-03-18 10:00:00', 2],
    [2, 3, 2, 66.67, '2026-03-18 11:00:00', 3], [4, 1, 0, 0, '2026-03-18 12:00:00', 4],
  ] },
  'restaurant-top-revenue-share': { columns: [0, 2, 4, 5, 6], values: [
    [1, 2, 1540, 2550, 60.39], [2, 4, 620, 940, 65.96], [3, 7, 480, 920, 52.17], [4, null, 0, 0, 0],
  ] },
  'course-completion-audit': { columns: [0, 2, 3, 4, 5], values: [
    [1, 3, 1, 0, 33.33], [2, 2, 0, 0, 0], [3, 1, 1, 0, 100], [4, 0, 0, 0, 0],
  ] },
  'replenishment-latest-cost': { columns: [0, 2, 4, 5, 6, 7], values: [
    [1, 1, 1, 106, 4900, 4900], [1, 3, 2, 106, 14500, 29000], [1, 5, 20, 104, 95, 1900],
    [2, 1, 3, 106, 4900, 14700], [2, 2, 2, 108, 1150, 2300], [2, 7, 1, null, null, null],
  ] },
};

const edgeCases = {
  bookstore: {
    sql: `INSERT INTO book VALUES (13,'Книга без остатков',NULL,9999);
      INSERT INTO orders VALUES (115,1,1,'2026-03-15 10:00:00','paid');
      INSERT INTO order_item VALUES (115,13,2,3100);
      INSERT INTO stock VALUES (3,2,5);`,
    check(results) {
      const rows = project(results['sales-stock-audit'], expected['sales-stock-audit'].columns);
      assert.equal(rows.length, 13);
      assert.deepEqual(rows.slice(0, 3), [[1, 8, 6200, 21, 1], [13, 2, 6200, 0, 1], [2, 8, 5240, 33, 2]]);
      assert.deepEqual(rows.slice(-2), [[11, 0, 0, 7, 11], [12, 0, 0, 0, 11]]);
    },
  },
  booking: {
    sql: `INSERT INTO service VALUES (6,'На границе',2500),(7,'Выше границы',2500.01),(8,'Бесплатная услуга',0);
      INSERT INTO specialist VALUES (5,'Без расписания на эту дату');
      INSERT INTO reservation VALUES
        (201,3,2,'2026-03-17 10:00:00','cancelled',2500),
        (202,3,3,'2026-03-17 11:00:00','cancelled',2500),
        (203,4,4,'2026-03-17 12:00:00','cancelled',3500);
      INSERT INTO slot VALUES
        (11,1,5,'2026-03-19 00:00:00','2026-03-19 01:00:00'),
        (12,1,5,'2026-03-17 23:00:00','2026-03-18 00:00:00');`,
    check(results) {
      assert.deepEqual(project(results['service-price-list'], [0, 2]), [[8, 0], [2, 1600], [4, 1900], [3, 2500], [6, 2500]]);
      assert.deepEqual(project(results['schedule-load-audit'], expected['schedule-load-audit'].columns), [
        ...expected['schedule-load-audit'].values, [5, 0, 0, 0, null, 4],
      ]);
    },
  },
  delivery: {
    sql: `UPDATE order_item SET unit_price=310 WHERE order_id=102 AND dish_id=6;
      UPDATE order_item SET unit_price=0 WHERE order_id=106;`,
    check(results) {
      assert.deepEqual(project(results['restaurant-top-revenue-share'], [0, 2, 4, 5, 6]), [
        [1, 2, 1540, 2550, 60.39], [2, 4, 620, 1240, 50], [2, 6, 620, 1240, 50],
        [3, 7, 0, 0, 0], [3, 8, 0, 0, 0], [4, null, 0, 0, 0],
      ]);
    },
  },
  learning: {
    sql: `DELETE FROM lesson_progress WHERE enrollment_id=101 AND lesson_id=13;
      UPDATE lesson_progress SET percent_complete=100,completed_at='2026-03-16 10:00:00' WHERE enrollment_id=104 AND lesson_id=23;
      INSERT INTO course VALUES (5,'Курс без уроков',0,'draft');
      INSERT INTO enrollment VALUES (201,1,5,'2026-03-16 10:00:00','completed');
      INSERT INTO lesson_progress VALUES
        (105,22,2,100,'2026-03-16 10:00:00','2026-03-16 10:00:00'),
        (105,23,2,100,'2026-03-16 10:00:00','2026-03-16 10:00:00');`,
    check(results) {
      assert.deepEqual(project(results['course-completion-audit'], [0, 2, 3, 4, 5]), [
        [1, 3, 0, 1, 0], [2, 2, 1, 1, 50], [3, 1, 1, 0, 100], [4, 0, 0, 0, 0], [5, 1, 0, 1, 0],
      ]);
    },
  },
  warehouse: {
    sql: `INSERT INTO receipt VALUES
        (201,1,1,'2026-03-09 10:00:00','posted'),(202,2,2,'2026-03-09 10:00:00','posted'),
        (203,1,1,'2026-03-09 11:00:00','draft'),(204,1,1,'2026-03-10 00:00:00','posted'),
        (205,1,1,'2026-03-09 12:00:00','cancelled');
      INSERT INTO receipt_item VALUES (201,1,1,4700),(202,1,1,4800),(203,1,1,1),(204,1,1,1),(205,1,1,1),(202,7,1,0);
      INSERT INTO stock VALUES (1,8,0,2);`,
    check(results) {
      assert.deepEqual(project(results['replenishment-latest-cost'], [0, 2, 4, 5, 6, 7]), [
        [1, 1, 1, 202, 4800, 4800], [1, 3, 2, 106, 14500, 29000], [1, 5, 20, 104, 95, 1900], [1, 8, 2, null, null, null],
        [2, 1, 3, 202, 4800, 14400], [2, 2, 2, 108, 1150, 2300], [2, 7, 1, 202, 0, 0],
      ]);
    },
  },
};

for (const dialect of ['sqlite', 'postgres']) {
  test(`${dialect}: all new graded reference queries satisfy expected results and business edge cases`, async () => {
    const pg = dialect === 'postgres' ? new PostgresRuntime() : null;
    try {
      for (const data of SQL_DATASETS) {
        let db;
        if (pg) await pg.init(data.seedPostgresSql);
        else { db = new SQL.Database(); db.run(data.seedSql); }
        const run = async sql => pg ? (await pg.run(sql)).results[0] : db.exec(sql)[0];
        const exercises = data.exercises.filter(item => Object.hasOwn(expected, item.id));
        try {
          for (const item of exercises) {
            const result = await run(item.solutionSql);
            assert.deepEqual(result.columns, item.expectedColumns, `${data.domainId}/${item.id}`);
            assert.deepEqual(project(result, expected[item.id].columns), expected[item.id].values, item.id);
            if (pg) {
              const checked = await pg.check(item.solutionSql, item.solutionSql);
              assert.deepEqual(checked.actual.columns, item.expectedColumns);
              assert.deepEqual(project(checked.actual, expected[item.id].columns), expected[item.id].values);
            }
          }
          await run(edgeCases[data.domainId].sql);
          const mutated = {};
          for (const item of exercises) mutated[item.id] = await run(item.solutionSql);
          edgeCases[data.domainId].check(mutated);
        } finally { db?.close(); }
      }
    } finally { await pg?.close(); }
  });
}

for (const dialect of ['sqlite', 'postgres']) {
  test(`${dialect}: progress retains active and completed enrollments on courses without lessons`, async () => {
    const data = getSqlDataset('learning');
    const item = data.exercises.find(exercise => exercise.id === 'enrollment-progress');
    const pg = dialect === 'postgres' ? new PostgresRuntime() : null;
    let db;
    try {
      if (pg) await pg.init(data.seedPostgresSql);
      else { db = new SQL.Database(); db.run(data.seedSql); }
      const run = async sql => pg ? (await pg.run(sql)).results[0] : db.exec(sql)[0];
      const baseline = [[101, 3, 3], [102, 3, 1], [103, 3, 0], [104, 3, 2], [106, 3, 0], [107, 2, 2]];
      const original = await run(item.solutionSql);
      assert.deepEqual(original.columns, item.expectedColumns);
      assert.deepEqual(project(original, [0, 3, 4]), baseline, 'the ordinary fixture keeps its independent expected answer');
      await run(`INSERT INTO course VALUES (5,'Курс без уроков',0,'draft');
        INSERT INTO enrollment VALUES
          (201,1,5,'2026-03-16 10:00:00','active'),
          (202,2,5,'2026-03-16 10:00:00','completed'),
          (203,3,5,'2026-03-16 10:00:00','cancelled');`);
      const result = await run(item.solutionSql);
      assert.deepEqual(result.columns, item.expectedColumns);
      assert.deepEqual(project(result, [0, 3, 4]), [...baseline, [201, 0, 0], [202, 0, 0]],
        'both non-cancelled enrollments survive with zero counts; cancelled is excluded');
      assert.deepEqual(result.values.filter(row => row[0] >= 201), [
        [201, 'Анна Громова', 'Курс без уроков', 0, 0],
        [202, 'Илья Морозов', 'Курс без уроков', 0, 0],
      ]);
    } finally { db?.close(); await pg?.close(); }
  });
}

for (const dialect of ['sqlite', 'postgres']) {
  test(`${dialect}: receipt totals retain empty posted documents and exclude empty drafts and cancellations`, async () => {
    const data = getSqlDataset('warehouse');
    const item = data.exercises.find(exercise => exercise.id === 'posted-receipt-totals');
    const pg = dialect === 'postgres' ? new PostgresRuntime() : null;
    let db;
    try {
      if (pg) await pg.init(data.seedPostgresSql);
      else { db = new SQL.Database(); db.run(data.seedSql); }
      const run = async sql => pg ? (await pg.run(sql)).results[0] : db.exec(sql)[0];
      const baseline = [[101, 30, 74000], [102, 15, 82000], [104, 300, 17500], [106, 5, 43700], [108, 35, 30250]];
      const original = await run(item.solutionSql);
      assert.deepEqual(original.columns, item.expectedColumns);
      assert.deepEqual(project(original, [0, 3, 4]), baseline, 'existing nonempty document totals stay unchanged');
      await run(`INSERT INTO receipt VALUES
        (201,1,1,'2026-03-16 10:00:00','posted'),
        (202,1,1,'2026-03-16 10:00:00','draft'),
        (203,1,1,'2026-03-16 10:00:00','cancelled');`);
      const result = await run(item.solutionSql);
      assert.deepEqual(result.columns, item.expectedColumns);
      assert.deepEqual(project(result, [0, 3, 4]), [...baseline, [201, 0, 0]],
        'the empty posted document has zero totals; draft and cancelled are excluded');
      assert.deepEqual(result.values.filter(row => row[0] >= 201), [[201, 'СеверТрейд', 'Основной', 0, 0]]);
    } finally { db?.close(); await pg?.close(); }
  });
}

test('migration clears only exact untouched legacy SQL starters and leaves saved user work intact', () => {
  const empty = { sql: '', notes: '', startedAt: null, finishedAt: null };
  for (const dataset of SQL_DATASETS) {
    const freeTask = { id: dataset.domainId === 'bookstore' ? 'sql-free-bookstore-v1' : `sql-free-${dataset.id}`, exerciseId: null };
    const cases = [{ task: freeTask, sql: LEGACY_SQL_FREE[dataset.domainId] }, ...dataset.exercises.filter(item => item.legacyStarterSql).map(item => ({ task: { id: item.id, exerciseId: item.id }, sql: item.legacyStarterSql }))];
    for (const item of cases) {
      const answer = { ...empty, sql: item.sql };
      const options = { dataset, task: item.task };
      assert.deepEqual(migrateSqlDraftAnswer(answer, options), empty);
      for (const work of [{ ...answer, sql: 'SELECT 42;' }, { ...answer, notes: 'Мой комментарий' }, { ...answer, startedAt: 1 }, { ...answer, startedAt: 1, finishedAt: 2 }]) {
        assert.equal(migrateSqlDraftAnswer(work, options), work);
      }
      assert.equal(migrateSqlDraftAnswer(answer, { ...options, editorVersion: 1 }), answer);
      assert.equal(migrateSqlDraftAnswer(answer, { ...options, history: [{ sql: item.sql }] }), answer);
    }
  }
  const dataset = getSqlDataset('bookstore');
  const custom = { ...empty, sql: LEGACY_SQL_FREE.bookstore };
  assert.equal(migrateSqlDraftAnswer(custom, { dataset, task: { id: 'my-custom-task', exerciseId: null } }), custom);
});

test('adding a grade retains legacy drafts but changed task text or a different explicit grade does not', () => {
  const old = { id: 'same-task', title: 'Задание', description: 'Условие', minutes: 20, exerciseId: 'sales-ranking' };
  assert.equal(matchesSqlDraftTask(old, { ...old, level: 'middle_plus' }), true);
  assert.equal(matchesSqlDraftTask({ ...old, level: 'middle_plus' }, { ...old, level: 'senior' }), false);
  assert.equal(matchesSqlDraftTask(old, { ...old, description: 'Другое условие', level: 'middle_plus' }), false);
  const free = { ...old, id: 'sql-free-bookstore-v1', exerciseId: null, description: 'Выбирайте данные, соединяйте таблицы и считайте показатели. Состав таблиц находится слева. Для практики с самопроверкой выберите одно из шести заданий.' };
  assert.equal(matchesSqlDraftTask(free, { ...free, description: free.description.replace('одно из шести заданий', 'задание из списка') }), true);
  assert.equal(matchesSqlDraftTask({ ...free, level: 'junior' }, { ...free, level: 'senior' }), true);
});

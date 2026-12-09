import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import initSqlJs from '../node_modules/sql.js/dist/sql-wasm.js';

const workerSource = await readFile(new URL('../frontend/src/sql-worker.js', import.meta.url), 'utf8');
const wasmDirectory = fileURLToPath(new URL('../node_modules/sql.js/dist/', import.meta.url));
const seed = `
CREATE TABLE teams(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE members(id INTEGER PRIMARY KEY, team_id INTEGER REFERENCES teams(id), name TEXT, score INTEGER);
INSERT INTO teams VALUES(1,'Альфа'),(2,'Бета');
INSERT INTO members VALUES(1,1,'Анна',10),(2,1,'Борис',20),(3,2,'Вера',30);
`;

async function workerHarness() {
  let serial = 0;
  const replies = new Map();
  const surface = {
    location: { href: 'https://test.invalid/sql-worker.js' },
    postMessage: reply => replies.get(reply.id)?.(reply)
  };
  const context = vm.createContext({
    self: surface, performance, Uint8Array, URL,
    initSqlJs: () => initSqlJs({ locateFile: filename => wasmDirectory + filename })
  });
  vm.runInContext(workerSource, context);
  const send = (type, payload = {}) => new Promise(resolve => {
    const id = ++serial;
    replies.set(id, message => { replies.delete(id); resolve(message); });
    surface.onmessage({ data: { id, type, ...payload } });
  });
  const init = await send('init', { seed });
  assert.equal(init.ok, true, init.error?.message);
  return {
    send,
    close() { vm.runInContext('database?.close(); database = null;', context); }
  };
}

test('real SQLite supports JOIN, CTE, windows and correctly parses semicolons in strings', async () => {
  const worker = await workerHarness();
  try {
    const reply = await worker.send('run', { sql: `
      WITH ranked AS (
        SELECT t.name AS team, m.name, ROW_NUMBER() OVER (PARTITION BY t.id ORDER BY m.score DESC) AS place
        FROM teams t JOIN members m ON m.team_id = t.id
      ) SELECT team,name FROM ranked WHERE place = 1 ORDER BY team;
      SELECT 'один;два' AS literal;
    ` });
    assert.equal(reply.ok, true, reply.error?.message);
    assert.equal(reply.result.results.length, 2);
    assert.equal(JSON.stringify(reply.result.results[0].values), JSON.stringify([['Альфа','Борис'],['Бета','Вера']]));
    assert.equal(reply.result.results[1].values[0][0], 'один;два');
    assert.equal(reply.result.modified, 0);
  } finally { worker.close(); }
});

test('writes persist, RETURNING can be truncated without losing writes, and reseeding resets changes', async () => {
  const worker = await workerHarness();
  try {
    const changed = await worker.send('run', { sql: 'UPDATE members SET score = score + 5 RETURNING id;', rowLimit: 1 });
    assert.equal(changed.ok, true, changed.error?.message);
    assert.equal(changed.result.modified, 3);
    assert.equal(changed.result.results[0].values.length, 1);
    assert.equal(changed.result.results[0].truncated, true);
    let rows = await worker.send('run', { sql: 'SELECT SUM(score) FROM members;' });
    assert.equal(rows.result.results[0].values[0][0], 75);
    await worker.send('init', { seed });
    rows = await worker.send('run', { sql: 'SELECT SUM(score) FROM members;' });
    assert.equal(rows.result.results[0].values[0][0], 60);
  } finally { worker.close(); }
});

test('result bounds and SQL errors leave the database usable', async () => {
  const worker = await workerHarness();
  try {
    const limited = await worker.send('run', { sql: 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 1000) SELECT i FROM n;', rowLimit: 8 });
    assert.equal(limited.result.results[0].values.length, 8);
    assert.equal(limited.result.results[0].truncated, true);
    const exact = await worker.send('run', { sql: 'SELECT id FROM members;', rowLimit: 3 });
    assert.equal(exact.result.results[0].truncated, false);
    const invalid = await worker.send('run', { sql: 'SELECT * FROM absent_table;' });
    assert.equal(invalid.ok, false);
    assert.match(invalid.error.message, /no such table/);
    const ten = await worker.send('run', { sql: 'SELECT 1;'.repeat(11) });
    assert.equal(ten.ok, false);
    assert.equal(ten.error.code, 'RESULT_LIMIT');
    const empty = await worker.send('run', { sql: '-- only a comment' });
    assert.equal(empty.error.code, 'EMPTY_SQL');
    const usable = await worker.send('run', { sql: 'SELECT COUNT(*) FROM members;' });
    assert.equal(usable.result.results[0].values[0][0], 3);
  } finally { worker.close(); }
});

test('self-check uses a clean read-only database and preserves sandbox changes', async () => {
  const worker = await workerHarness();
  try {
    await worker.send('run', { sql: 'DELETE FROM members WHERE id = 1;' });
    const checked = await worker.send('check', { sql: 'SELECT COUNT(*) AS n FROM members;', solutionSql: 'SELECT 3 AS n;' });
    assert.equal(checked.ok, true, checked.error?.message);
    assert.equal(checked.result.actual.values[0][0], 3);
    assert.equal(checked.result.expected.values[0][0], 3);
    const sandbox = await worker.send('run', { sql: 'SELECT COUNT(*) FROM members;' });
    assert.equal(sandbox.result.results[0].values[0][0], 2);
    const multiple = await worker.send('check', { sql: 'SELECT 1; SELECT 2;', solutionSql: 'SELECT 1;' });
    assert.equal(multiple.error.code, 'CHECK_SINGLE_STATEMENT');
    const write = await worker.send('check', { sql: 'DELETE FROM members RETURNING id;', solutionSql: 'SELECT 1;' });
    assert.equal(write.ok, false);
    assert.match(write.error.message, /readonly|read-only/i);
  } finally { worker.close(); }
});

test('engine cancellation rejects outstanding work and next run creates a fresh worker', async () => {
  const { SqlEngine } = await import('../frontend/src/sql-engine.js');
  const originalWorker = globalThis.Worker;
  const instances = [];
  class FakeWorker {
    constructor() { instances.push(this); this.terminated = false; }
    postMessage(message) {
      if (message.type === 'run' && message.sql === 'SELECT slow') return;
      queueMicrotask(() => this.onmessage?.({ data: { id: message.id, ok: true, result: message.type === 'init' ? { ready: true } : { results: [], modified: 0, elapsedMs: 1 } } }));
    }
    terminate() { this.terminated = true; }
  }
  globalThis.Worker = FakeWorker;
  const engine = new SqlEngine();
  try {
    await engine.init();
    const running = engine.run('SELECT slow');
    await new Promise(resolve => setImmediate(resolve));
    const rejected = assert.rejects(running, { code: 'CANCELLED' });
    engine.stop();
    await rejected;
    assert.equal(instances[0].terminated, true);
    await engine.run('SELECT 1');
    assert.equal(instances.length, 2);
    assert.equal(engine.status, 'ready');
    const busy = engine.run('SELECT slow');
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(engine.run('SELECT 2'), { code: 'BUSY' });
    const cancelled = assert.rejects(busy, { code: 'DESTROYED' });
    engine.destroy();
    await cancelled;
    await assert.rejects(engine.init(), { code: 'DESTROYED' });
  } finally { engine.destroy(); globalThis.Worker = originalWorker; }
});

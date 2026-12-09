/* Classic worker: sql.js exposes initSqlJs through importScripts. */
let sqlite = null;
let database = null;
let seedSQL = '';
let busy = false;

const MAX_SOURCE = 100000;
const MAX_RESULTS = 10;
const MAX_CELL = 10000;

function sqlError(message, code = 'SQL_ERROR') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateSQL(source) {
  if (typeof source !== 'string' || !source.trim()) throw sqlError('Сначала напишите SQL-запрос.', 'EMPTY_SQL');
  if (source.length > MAX_SOURCE) throw sqlError('Запрос превышает 100 000 символов.', 'SOURCE_LIMIT');
  return source;
}

function normalizeCell(value) {
  if (typeof value === 'string') return value.length > MAX_CELL ? `${value.slice(0, MAX_CELL)}… [значение сокращено]` : value;
  if (value instanceof Uint8Array) {
    const bytes = value.subarray(0, 2048);
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return `0x${hex}${value.length > bytes.length ? `… [${value.length} байт]` : ''}`;
  }
  return value;
}

function totalChanges(db) {
  return Number(db.exec('SELECT total_changes() AS changes')[0]?.values[0]?.[0] || 0);
}

function readStatement(statement, rowLimit) {
  const columns = statement.getColumnNames();
  const values = [];
  let truncated = false;
  while (statement.step()) {
    if (values.length >= rowLimit) { truncated = true; break; }
    values.push(statement.get().map(normalizeCell));
  }
  return { columns, values, truncated };
}

function runSQL(source, requestedLimit) {
  validateSQL(source);
  const rowLimit = Math.min(2000, Math.max(1, Number.isFinite(requestedLimit) ? Math.floor(requestedLimit) : 500));
  const began = performance.now();
  const before = totalChanges(database);
  const results = [];
  const iterator = database.iterateStatements(source);
  let count = 0;
  try {
    while (true) {
      const next = iterator.next();
      if (next.done) break;
      count++;
      if (next.value.getColumnNames().length && results.length >= MAX_RESULTS) {
        throw sqlError('За один запуск можно получить не более 10 наборов результатов. Предыдущие команды уже выполнены.', 'RESULT_LIMIT');
      }
      const result = readStatement(next.value, rowLimit);
      if (result.columns.length) results.push(result);
    }
    if (!count) throw sqlError('В запросе пока только комментарии. Добавьте SQL-команду.', 'EMPTY_SQL');
    return { results, elapsedMs: performance.now() - began, modified: Math.max(0, totalChanges(database) - before) };
  } catch (reason) {
    const error = reason instanceof Error ? reason : sqlError(String(reason));
    error.modified = Math.max(0, totalChanges(database) - before);
    error.elapsedMs = performance.now() - began;
    throw error;
  } finally {
    // iterateStatements owns the active Statement and frees it through return().
    iterator.return();
  }
}

function readSingle(db, source) {
  validateSQL(source);
  const iterator = db.iterateStatements(source);
  try {
    const first = iterator.next();
    if (first.done) throw sqlError('Для проверки нужен один SELECT-запрос.', 'EMPTY_SQL');
    if (!first.value.getColumnNames().length) throw sqlError('Для проверки используйте один SELECT-запрос, без изменения данных.', 'CHECK_READONLY');
    const result = readStatement(first.value, 500);
    if (!iterator.next().done) throw sqlError('Для проверки оставьте ровно одну SQL-команду. CTE можно использовать внутри запроса.', 'CHECK_SINGLE_STATEMENT');
    return result;
  } finally {
    iterator.return();
  }
}

function checkSQL(source, solutionSQL) {
  validateSQL(source);
  validateSQL(solutionSQL);
  const began = performance.now();
  const cleanDatabase = new sqlite.Database();
  try {
    cleanDatabase.run(seedSQL);
    cleanDatabase.run('PRAGMA query_only = ON;');
    const actual = readSingle(cleanDatabase, source);
    const expected = readSingle(cleanDatabase, solutionSQL);
    return { actual, expected, elapsedMs: performance.now() - began };
  } finally {
    cleanDatabase.close();
  }
}

async function initialize(source) {
  if (typeof source !== 'string') throw sqlError('Не найдены исходные данные учебной базы.', 'SEED_ERROR');
  if (!sqlite) {
    if (typeof globalThis.initSqlJs !== 'function') importScripts('./vendor/sql-wasm.js');
    sqlite = await globalThis.initSqlJs({
      locateFile: filename => new URL(`./vendor/${filename}`, self.location.href).href
    });
  }
  database?.close();
  database = new sqlite.Database();
  seedSQL = source;
  try { database.run(seedSQL); }
  catch (error) { database.close(); database = null; throw error; }
  return { ready: true };
}

self.onmessage = async event => {
  const { id, type, seed, sql, rowLimit, solutionSql } = event.data || {};
  if (!id) return;
  if (busy) {
    self.postMessage({ id, ok: false, error: { code: 'BUSY', message: 'Дождитесь завершения текущего запроса.' } });
    return;
  }
  busy = true;
  try {
    let result;
    if (type === 'init') result = await initialize(seed);
    else {
      if (!database) throw sqlError('Учебная база ещё не загружена.', 'NOT_READY');
      if (type === 'run') result = runSQL(sql, rowLimit);
      else if (type === 'check') result = checkSQL(sql, solutionSql);
      else throw sqlError('Неизвестная операция SQL-редактора.', 'UNKNOWN_OPERATION');
    }
    self.postMessage({ id, ok: true, result });
  } catch (reason) {
    self.postMessage({ id, ok: false, error: {
      code: reason?.code || 'SQL_ERROR',
      message: reason?.message || String(reason) || 'Не удалось выполнить запрос.',
      modified: reason?.modified || 0,
      elapsedMs: reason?.elapsedMs || 0
    } });
  } finally {
    busy = false;
  }
};

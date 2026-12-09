import { PGlite } from './vendor/pglite/index.js';

const MAX_SOURCE = 100000;
const MAX_CELL = 10000;
const MAX_RESULTS = 10;
const NUMERIC_TYPES = new Set([20, 21, 23, 26, 700, 701, 1700]);
// DATE and TIMESTAMP are calendar values, not JavaScript instants. Preserve
// PostgreSQL's own text representation, including its timezone for TIMESTAMPTZ.
const TEMPORAL_PARSERS = {
  1082: value => value, // DATE
  1114: value => value, // TIMESTAMP WITHOUT TIME ZONE
  1184: value => value  // TIMESTAMP WITH TIME ZONE
};

function pgError(message, code = 'SQL_ERROR') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateSQL(source) {
  if (typeof source !== 'string' || !source.trim()) throw pgError('Сначала напишите SQL-запрос.', 'EMPTY_SQL');
  if (source.length > MAX_SOURCE) throw pgError('Запрос превышает 100 000 символов.', 'SOURCE_LIMIT');
}

function normalizeCell(value, dataTypeID) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  if (value instanceof Uint8Array) {
    const bytes = value.subarray(0, 2048);
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return `0x${hex}${value.length > bytes.length ? `… [${value.length} байт]` : ''}`;
  }
  if (typeof value === 'bigint') return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : String(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'object') value = JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? String(item) : item);
  if (typeof value === 'string') {
    // Keep high-precision numeric values as strings, but normalise the small
    // integer/money values used by the exercises across equivalent expressions.
    if (NUMERIC_TYPES.has(Number(dataTypeID)) && /^-?(?:\d+)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) {
      const number = Number(value);
      const digits = value.split(/[eE]/)[0].replace(/[-.]/g, '').replace(/^0+/, '').replace(/0+$/, '');
      if (Number.isFinite(number) && Math.abs(number) <= Number.MAX_SAFE_INTEGER && digits.length <= 15) return number;
    }
    return value.length > MAX_CELL ? `${value.slice(0, MAX_CELL)}… [значение сокращено]` : value;
  }
  return String(value);
}

function normalizeResult(result, rowLimit = 500) {
  const fields = result.fields || [];
  const rows = result.rows || [];
  return {
    columns: fields.map(field => field.name),
    values: rows.slice(0, rowLimit).map(row => row.map((value, index) => normalizeCell(value, fields[index]?.dataTypeID))),
    truncated: rows.length > rowLimit
  };
}

/** Same result contract as the SQLite worker; PostgreSQL parses all SQL itself. */
export class PostgresRuntime {
  constructor() {
    this.database = null;
    this.grader = null;
  }

  async init(seed) {
    if (typeof seed !== 'string') throw pgError('Не найдены исходные данные PostgreSQL.', 'SEED_ERROR');
    await this.close();
    try {
      this.database = await PGlite.create({ parsers: TEMPORAL_PARSERS });
      await this.database.exec(seed);
      await this.database.exec("SET TIME ZONE 'UTC';");
      // Initialise the separate grading instance before reporting readiness, so
      // self-checks share the same six-second query budget as normal execution.
      this.grader = await PGlite.create({ parsers: TEMPORAL_PARSERS });
      await this.grader.exec(seed);
      await this.grader.exec("SET TIME ZONE 'UTC';");
      return { ready: true };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async run(source, requestedLimit = 500) {
    validateSQL(source);
    if (!this.database) throw pgError('PostgreSQL ещё загружается.', 'NOT_READY');
    const rowLimit = Math.min(2000, Math.max(1, Number.isFinite(requestedLimit) ? Math.floor(requestedLimit) : 500));
    const began = performance.now();
    const raw = await this.database.exec(source, { rowMode: 'array' });
    // PGlite 0.6.1 reports affectedRows cumulatively across a multi-statement exec.
    const modified = Number(raw.at(-1)?.affectedRows) || 0;
    const tabular = raw.filter(result => result.fields?.length);
    if (tabular.length > MAX_RESULTS) {
      const error = pgError('Запрос выполнен, но вернул больше 10 наборов результатов. Уменьшите число команд SELECT.', 'RESULT_LIMIT');
      error.modified = modified;
      error.elapsedMs = performance.now() - began;
      throw error;
    }
    if (!raw.some(result => result.command || result.fields?.length)) throw pgError('В запросе пока только комментарии. Добавьте SQL-команду.', 'EMPTY_SQL');
    return { results: tabular.map(result => normalizeResult(result, rowLimit)), elapsedMs: performance.now() - began, modified };
  }

  async _readSingle(source) {
    validateSQL(source);
    try {
      const shape = await this.grader.describeQuery(source);
      if (!shape.resultFields?.length) throw pgError('Для проверки используйте один SELECT-запрос, без изменения данных.', 'CHECK_READONLY');
      // Extended protocol accepts a single PostgreSQL statement, including CTEs.
      const result = await this.grader.query(source, [], { rowMode: 'array' });
      return normalizeResult(result, 500);
    } catch (error) {
      if (/multiple commands|more than one statement/i.test(error?.message || '')) throw pgError('Для проверки оставьте ровно одну SQL-команду. CTE можно использовать внутри запроса.', 'CHECK_SINGLE_STATEMENT');
      throw error;
    }
  }

  async check(source, solutionSQL) {
    validateSQL(source); validateSQL(solutionSQL);
    if (!this.grader) throw pgError('Учебная база PostgreSQL ещё загружается.', 'NOT_READY');
    const began = performance.now();
    await this.grader.exec('BEGIN READ ONLY;');
    try {
      const actual = await this._readSingle(source);
      const expected = await this._readSingle(solutionSQL);
      return { actual, expected, elapsedMs: performance.now() - began };
    } finally {
      await this.grader.exec('ROLLBACK;');
    }
  }

  async close() {
    const database = this.database, grader = this.grader;
    this.database = null; this.grader = null;
    const tasks = [database, grader].filter(db => db && !db.closed).map(db => db.close());
    await Promise.allSettled(tasks);
  }
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  const runtime = new PostgresRuntime();
  let busy = false;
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
      if (type === 'init') result = await runtime.init(seed);
      else if (type === 'run') result = await runtime.run(sql, rowLimit);
      else if (type === 'check') result = await runtime.check(sql, solutionSql);
      else throw pgError('Неизвестная операция SQL-редактора.', 'UNKNOWN_OPERATION');
      self.postMessage({ id, ok: true, result });
    } catch (error) {
      self.postMessage({ id, ok: false, error: {
        code: error?.code || 'SQL_ERROR', message: error?.message || String(error),
        modified: error?.modified || 0, elapsedMs: error?.elapsedMs || 0
      } });
    } finally {
      busy = false;
    }
  };
}

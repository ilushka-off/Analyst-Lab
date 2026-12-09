import { getSqlDataset } from './sql-domains.js';

const QUERY_TIMEOUT = 6000;
const LOAD_TIMEOUT = 20000;
const POSTGRES_LOAD_TIMEOUT = 45000;

function engineError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validSQL(sql) {
  if (typeof sql !== 'string' || !sql.trim()) throw engineError('Сначала напишите SQL-запрос.', 'EMPTY_SQL');
  if (sql.length > 100000) throw engineError('Запрос превышает 100 000 символов.', 'SOURCE_LIMIT');
}

/** Local SQLite sandbox with interruptible execution in a dedicated Worker. */
export class SqlEngine {
  constructor({ dialect = 'sqlite', dataset = 'bookstore-v1', onStatus } = {}) {
    if (!['sqlite', 'postgres'].includes(dialect)) throw engineError('Выберите диалект SQLite или PostgreSQL.', 'DIALECT');
    const requestedDataset = typeof dataset === 'string' ? dataset : dataset?.id;
    const selected = typeof requestedDataset === 'string' ? getSqlDataset(requestedDataset) : undefined;
    if (!selected) throw engineError('Учебный набор данных не поддерживается.', 'DATASET');
    this.dataset = selected;
    this.dialect = dialect;
    this.onStatus = onStatus;
    this.worker = null;
    this.ready = false;
    this.destroyed = false;
    this.sequence = 0;
    this.pending = new Map();
    this.initPromise = null;
    this.operation = null;
    this.status = 'stopped';
  }

  _status(status) {
    this.status = status;
    try { this.onStatus?.(status); } catch { /* UI listeners must not interrupt SQLite cleanup. */ }
  }

  _dispose(error, status = 'stopped') {
    const worker = this.worker;
    this.worker = null;
    this.ready = false;
    this.initPromise = null;
    this.operation = null;
    if (worker) { worker.onmessage = null; worker.onerror = null; worker.onmessageerror = null; worker.terminate(); }
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    this._status(status);
  }

  _request(type, data, timeout) {
    const worker = this.worker;
    if (!worker) return Promise.reject(engineError('SQL-движок остановлен. Повторите запуск.', 'NOT_READY'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.worker !== worker || !this.pending.has(id)) return;
        this._dispose(engineError(type === 'init'
          ? `Не удалось загрузить SQL-движок за ${Math.round(timeout / 1000)} секунд. Повторите запуск.`
          : 'Запрос остановлен: превышен лимит 6 секунд. При следующем запуске база будет восстановлена.', 'TIMEOUT'), 'error');
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { worker.postMessage({ id, type, ...data }); }
      catch (reason) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(engineError(`Не удалось передать запрос: ${reason.message || reason}`, 'WORKER_ERROR'));
      }
    });
  }

  async init() {
    if (this.destroyed) throw engineError('SQL-редактор закрыт.', 'DESTROYED');
    if (this.ready && this.worker) return this;
    if (this.initPromise) return this.initPromise;
    if (typeof Worker === 'undefined') throw engineError('Этот браузер не поддерживает Web Workers, необходимые для запуска SQL.', 'UNSUPPORTED');
    this._status('loading');
    let worker;
    try {
      // sql.js uses a classic UMD worker; PGlite is a native ES module.
      worker = this.dialect === 'postgres'
        ? new Worker(new URL('./pg-worker.js', import.meta.url), { type: 'module' })
        : new Worker(new URL('./sql-worker.js', import.meta.url));
    } catch (reason) {
      this._status('error');
      throw engineError(`Не удалось открыть SQL-движок: ${reason.message || reason}`, 'WORKER_ERROR');
    }
    this.worker = worker;
    worker.onmessage = event => {
      if (this.worker !== worker) return;
      const message = event.data || {};
      const request = this.pending.get(message.id);
      if (!request) return;
      clearTimeout(request.timer);
      this.pending.delete(message.id);
      if (message.ok) request.resolve(message.result);
      else {
        const error = engineError(message.error?.message || 'Не удалось выполнить SQL.', message.error?.code || 'SQL_ERROR');
        error.modified = message.error?.modified || 0;
        error.elapsedMs = message.error?.elapsedMs || 0;
        request.reject(error);
      }
    };
    worker.onerror = event => {
      if (this.worker !== worker) return;
      event.preventDefault?.();
      this._dispose(engineError(`Ошибка SQL-движка: ${event.message || 'не удалось загрузить базу'}. Повторите запуск.`, 'WORKER_ERROR'), 'error');
    };
    worker.onmessageerror = () => {
      if (this.worker === worker) this._dispose(engineError('Не удалось получить результат SQL. Повторите запуск.', 'WORKER_ERROR'), 'error');
    };
    const promise = this._request('init', {
      seed: this.dialect === 'postgres' ? this.dataset.seedPostgresSql : this.dataset.seedSql
    }, this.dialect === 'postgres' ? POSTGRES_LOAD_TIMEOUT : LOAD_TIMEOUT)
      .then(() => {
        if (this.worker !== worker || this.destroyed) throw engineError('Загрузка SQL-движка отменена.', 'CANCELLED');
        this.ready = true;
        this._status('ready');
        return this;
      })
      .catch(error => {
        if (this.worker === worker) this._dispose(error, 'error');
        throw error;
      })
      .finally(() => { if (this.initPromise === promise) this.initPromise = null; });
    this.initPromise = promise;
    return promise;
  }

  async _execute(type, data) {
    await this.init();
    if (this.operation) throw engineError('Уже выполняется запрос. Дождитесь результата или нажмите «Остановить».', 'BUSY');
    const operation = {};
    const worker = this.worker;
    this.operation = operation;
    this._status('running');
    try {
      const result = await this._request(type, data, QUERY_TIMEOUT);
      if (this.worker === worker) this._status('ready');
      return result;
    } catch (error) {
      if (this.worker === worker) this._status('error');
      throw error;
    } finally {
      if (this.operation === operation) this.operation = null;
    }
  }

  async run(sql, { rowLimit = 500 } = {}) {
    validSQL(sql);
    if (!Number.isFinite(rowLimit) || rowLimit < 1) throw engineError('Лимит строк должен быть положительным числом.', 'ROW_LIMIT');
    return this._execute('run', { sql, rowLimit: Math.min(2000, Math.floor(rowLimit)) });
  }

  async check(sql, solutionSql) {
    validSQL(sql); validSQL(solutionSql);
    return this._execute('check', { sql, solutionSql });
  }

  async reset() {
    if (this.destroyed) throw engineError('SQL-редактор закрыт.', 'DESTROYED');
    this._dispose(engineError('Текущий запрос отменён: база восстановлена.', 'RESET'));
    return this.init();
  }

  stop() {
    if (this.destroyed) return;
    this._dispose(engineError('Запрос остановлен. При следующем запуске база будет восстановлена.', 'CANCELLED'));
  }

  destroy() {
    this.destroyed = true;
    this._dispose(engineError('SQL-редактор закрыт.', 'DESTROYED'));
  }
}

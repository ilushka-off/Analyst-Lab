import { validatePayload } from './codec.js';
import { validateSqlPayload } from './sql-share.js';
import { validateApiPayload } from './api-share.js';
import { EmbeddedSession, isInterviewEmbed } from './embedded-session.js';
import { requireSharingPermission } from './account-permissions.js';
import { authFetch } from './auth-client.js';

const PATHS = { er: '/', sql: '/sql.html', api: '/api.html' };
const MAX_STATE = 1_000_000, MAX_TASK = 100_000, MAX_RESPONSE = 1_200_000;
const DEFAULT_TTL_SECONDS = 10800;
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const bytes = value => new TextEncoder().encode(value).length;
const uuid = () => globalThis.crypto.randomUUID();
const timer = (callback, delay) => { const id = setTimeout(callback, delay); id.unref?.(); return id; };
const time = value => typeof value === 'number' ? value : Date.parse(value);
const message = error => error?.name === 'AbortError' ? 'Сервер не ответил вовремя. Повторите подключение.'
  : error instanceof TypeError ? 'Нет связи с сервером. Проверьте соединение и повторите.'
    : String(error?.message || 'Не удалось связаться с сервером.').slice(0, 350);

function copy(value, limit = MAX_STATE) {
  const pending = [{ value, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const current = pending.pop();
    if (++count > 50000 || current.depth > 32) throw new Error('Состояние слишком сложное для онлайн-синхронизации.');
    const item = current.value;
    if (item === null || typeof item === 'string' || typeof item === 'boolean'
      || (typeof item === 'number' && Number.isFinite(item))) continue;
    if (!Array.isArray(item) && !plain(item)) throw new Error('Состояние должно содержать обычные данные JSON.');
    for (const nested of Object.values(item)) pending.push({ value: nested, depth: current.depth + 1 });
  }
  const encoded = JSON.stringify(value);
  if (bytes(encoded) > limit) throw new Error('Состояние слишком большое для онлайн-синхронизации. Сократите код или результат запроса.');
  return JSON.parse(encoded);
}

function stateCopy(value) {
  if (!plain(value) || !plain(value.snapshot) || (value.extra != null && !plain(value.extra))) {
    throw new Error('Сервер вернул неподдерживаемое состояние задания.');
  }
  return copy({ snapshot: value.snapshot, extra: value.extra ?? null });
}

function taskCopy(lab, payload) {
  if (!plain(payload)) throw new Error('Сначала выберите задание.');
  const kind = { er: 'task', sql: 'sql-task', api: 'api-task' }[lab];
  const validate = { er: validatePayload, sql: validateSqlPayload, api: validateApiPayload }[lab];
  // Existing task validators omit answers and all unknown fields before creation.
  return copy(validate({ ...payload, kind }), MAX_TASK);
}

function roomCopy(value, lab, id) {
  if (!plain(value) || value.id !== id || value.lab !== lab
    || !['candidate', 'observer'].includes(value.role)
    || !Number.isSafeInteger(value.revision) || value.revision < 0
    || !Number.isFinite(time(value.expiresAt))) throw new Error('Ответ сервера не соответствует комнате.');
  const result = {
    id, lab, role: value.role, taskPayload: taskCopy(lab, value.taskPayload), revision: value.revision,
    createdAt: value.createdAt, expiresAt: value.expiresAt,
    serverNow: value.serverNow, presence: plain(value.presence) ? value.presence : {},
  };
  if (own(value, 'state')) result.state = value.state === null ? null : stateCopy(value.state);
  return result;
}

class RequestError extends Error {
  constructor(status, data) {
    const fallback = {
      401: 'Войдите в учётную запись и проверьте ссылку. Для наблюдения нужна роль преподавателя или администратора.',
      403: 'Это действие недоступно для вашей учётной записи или ссылки.',
      404: 'Комната не найдена или срок действия ссылки истёк.',
      410: 'Срок действия ссылки истёк. Создайте новое собеседование.',
      429: 'Слишком много запросов. Повторим синхронизацию чуть позже.',
    }[status] || (status >= 500 ? 'Сервис временно недоступен.' : 'Сервер не принял изменение.');
    super([400, 413].includes(status) && typeof data?.error === 'string' ? data.error.slice(0, 350) : fallback);
    this.status = status;
    this.data = data;
  }
}

/** Shared, single-writer client. Only the server-provided role grants write access. */
export class LiveSession {
  constructor({ lab, getTask, getState, onLoad, onRemote, onMode, requestFetch = authFetch, permissionCheck = requireSharingPermission }) {
    if (isInterviewEmbed()) return new EmbeddedSession({ lab, getTask, getState, onLoad, onRemote, onMode });
    if (!own(PATHS, lab)) throw new Error('Неизвестная лаборатория.');
    this.lab = lab;
    this.requestFetch = requestFetch;
    this.permissionCheck = permissionCheck;
    this.getTask = getTask;
    this.getState = getState;
    this.onLoad = onLoad || (() => {});
    this.onRemote = onRemote || (() => {});
    this.onMode = onMode || (() => {});
    this._active = false;
    this._role = null;
    this._ready = false;
    this._blocked = '';
    this._conflict = null;
    this._offline = false;
    this._storageFailed = false;
    this._localError = '';
    this._revision = 0;
    this._generation = 0;
    this._clockOffset = 0;
    this._queue = [];
    this._controllers = new Set();
    this._listeners = [];
    this._lastCaptured = '';
    this._retryAt = 0;
    this._failures = 0;
    this._instanceId = uuid();
    this._senderId = uuid();
    try {
      const saved = globalThis.sessionStorage?.getItem('interview-live-tab:v1');
      if (typeof saved === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(saved)) this._senderId = saved;
      globalThis.sessionStorage?.setItem('interview-live-tab:v1', this._senderId);
    } catch { /* A closed outbox can still be recovered without sessionStorage. */ }
    this._mount();
    this._listen(globalThis, 'online', () => { this._retryAt = 0; this.flush(); this._schedulePoll(0); this._schedulePresence(0); });
    this._listen(globalThis, 'offline', () => { this._offline = true; this._render(); });
    this._listen(globalThis, 'pagehide', () => { this._ownerClosed = true; this._persist(); this._pause(); });
    this._listen(globalThis, 'pageshow', event => { if (event.persisted) { this._ownerClosed = false; this._persist(); this.ready(); } });
    this._listen(globalThis.document, 'visibilitychange', () => {
      if (globalThis.document?.visibilityState === 'visible') { this._schedulePoll(0); this._schedulePresence(0); }
      else this._persist();
    });
  }

  get active() { return this._active; }
  get role() { return this._role; }
  get writable() { return !this._destroyed && this._active && this._role === 'candidate' && !this._blocked && !this._conflict; }
  serverNow() { return Math.round(Date.now() + this._clockOffset); }

  _listen(target, event, handler) {
    target?.addEventListener?.(event, handler);
    this._listeners.push(() => target?.removeEventListener?.(event, handler));
  }

  _metadata() {
    if (!this._room) return null;
    const { state, ...room } = this._room;
    return room;
  }

  _mode() {
    this._render();
    try { this.onMode({ active: this.active, role: this.role, writable: this.writable, room: this._metadata(), offline: this._offline, conflict: !!this._conflict, blocked: !!this._blocked }); }
    catch (error) { console.error('Live mode callback failed', error); }
  }

  _key(owner = this._senderId) { return this._id ? `interview-live-draft:v1:${this.lab}:${this._id}:${owner}` : null; }

  _persist() {
    if (!this._id || this._role !== 'candidate') return;
    try {
      const key = this._key(), previousRaw = globalThis.localStorage?.getItem(key);
      const previous = previousRaw && bytes(previousRaw) <= MAX_STATE * 2 + 10000 ? JSON.parse(previousRaw) : null;
      if (previous?.instanceId && previous.instanceId !== this._instanceId
        && !(previous.closed && this._restoredKey === key)) {
        // "Duplicate tab" can copy sessionStorage. Never erase or replace that
        // other document's outbox, even if its tab identity was copied as well.
        if (!this._queue.length) return;
        this._senderId = uuid();
        try { globalThis.sessionStorage?.setItem('interview-live-tab:v1', this._senderId); } catch { /* The outbox remains recoverable after closing. */ }
      }
      if (!this._queue.length) globalThis.localStorage?.removeItem(this._key());
      else {
        if (!globalThis.localStorage) throw new Error('Storage unavailable');
        localStorage.setItem(this._key(), JSON.stringify({
          version: 1, lab: this.lab, roomId: this._id, taskId: this._room?.taskPayload.task.id,
          expiresAt: this._room?.expiresAt, ownerId: this._senderId, closed: !!this._ownerClosed,
          instanceId: this._instanceId, updatedAt: Date.now(), queue: this._queue,
        }));
      }
      this._storageFailed = false;
    } catch { this._storageFailed = true; }
  }

  _restore() {
    if (this._role !== 'candidate') return [];
    try {
      let raw = globalThis.localStorage?.getItem(this._key());
      this._restoredKey = raw ? this._key() : null;
      // Reopening a closed tab may have a new sessionStorage identity. Recover
      // only an explicitly closed writer, never another active candidate tab.
      if (!raw && globalThis.localStorage) {
        const prefix = this._key('');
        const candidates = [];
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (!key?.startsWith(prefix)) continue;
          try {
            const text = localStorage.getItem(key);
            if (!text || bytes(text) > MAX_STATE * 2 + 10000) continue;
            const entry = JSON.parse(text);
            if (entry.closed && !entry.claimedBy && entry.taskId === this._room.taskPayload.task.id
              && time(entry.expiresAt) > this.serverNow()) candidates.push({ key, text, entry });
          } catch { /* Ignore unrelated corrupt storage entries. */ }
        }
        candidates.sort((a, b) => (b.entry.updatedAt || 0) - (a.entry.updatedAt || 0));
        const found = candidates[0];
        if (found) {
          raw = found.text;
          this._restoredKey = found.key;
          // Retain the old writer's contents even if that tab comes back later.
          try { localStorage.setItem(found.key, JSON.stringify({ ...found.entry, claimedBy: this._senderId })); }
          catch { this._storageFailed = true; }
        }
      }
      if (!raw || bytes(raw) > MAX_STATE * 2 + 10000) return [];
      const saved = JSON.parse(raw);
      if (saved.version !== 1 || saved.lab !== this.lab || saved.roomId !== this._id
        || saved.taskId !== this._room.taskPayload.task.id || time(saved.expiresAt) <= this.serverNow()
        || !Array.isArray(saved.queue) || saved.queue.length > 2) return [];
      return saved.queue.map((item, index) => {
        if (!plain(item) || !/^[a-zA-Z0-9_-]{8,100}$/.test(item.mutationId)
          || (index === 0 && (!Number.isSafeInteger(item.baseRevision) || item.baseRevision < 0))) throw new Error('Bad draft');
        return { state: stateCopy(item.state), mutationId: item.mutationId, baseRevision: index ? null : item.baseRevision, sent: !!item.sent };
      });
    } catch { this._storageFailed = true; return []; }
  }

  async _request(path, { method = 'GET', body, token = this._token } = {}) {
    const controller = new AbortController(), started = Date.now();
    this._controllers.add(controller);
    const timeout = timer(() => controller.abort(), 9000);
    try {
      const response = await this.requestFetch(path, {
        method, cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (Number(response.headers.get('content-length')) > MAX_RESPONSE) throw new Error('Ответ сервера слишком большой.');
      const text = await response.text();
      if (bytes(text) > MAX_RESPONSE) throw new Error('Ответ сервера слишком большой.');
      let data;
      try { data = text ? JSON.parse(text) : {}; } catch { throw new Error('Сервер вернул неподдерживаемый ответ.'); }
      if (typeof data.serverNow === 'number' && Number.isFinite(data.serverNow)) this._clockOffset = data.serverNow - (started + Date.now()) / 2;
      if (!response.ok) throw new RequestError(response.status, data);
      return data;
    } finally { clearTimeout(timeout); this._controllers.delete(controller); }
  }

  /** A recognized but invalid live URL stays read-only and never becomes a local task. */
  async connectFromUrl() {
    if (this._destroyed) return false;
    const hash = globalThis.location?.hash || '';
    if (!/^#live(?:=|$)/.test(hash)) return false;
    const generation = ++this._generation;
    this._pause();
    for (const controller of this._controllers) controller.abort();
    this._sendPromise = null;
    this._pollPromise = null;
    this._active = true;
    this._role = null;
    this._blocked = 'Подключаемся к комнате…';
    this._conflict = null;
    this._mode();
    try {
      const match = /^#live=([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.(candidate|observer)\.([A-Za-z0-9_-]{16,256})$/i.exec(hash);
      if (!match) throw new Error('Ссылка на онлайн-собеседование повреждена. Попросите полную ссылку.');
      this._requestedRole = match[2].toLowerCase();
      this._id = match[1];
      this._token = match[3];
      this._endpoint = `/api/live/rooms/${encodeURIComponent(this._id)}`;
      const data = await this._request(this._endpoint);
      if (generation !== this._generation) return true;
      this._room = roomCopy(data, this.lab, this._id);
      this._role = this._room.role;
      this._requestedRole = this._role;
      this._revision = this._room.revision;
      this._blocked = '';
      this._offline = false;
      this._queue = this._restore();
      // An attempted write may already have reached the server before its reply
      // was lost. Reuse its id to distinguish that case from a real conflict.
      if (this._queue.length && this._queue[0].baseRevision !== this._revision) {
        if (this._queue[0].sent) await this._reconcileInitial(generation);
        else this._enterConflict(this._room);
      }
      if (generation !== this._generation) return true;
      const state = !this._conflict && this._queue.length ? this._queue.at(-1).state : (this._room.state ?? null);
      this._lastCaptured = state ? JSON.stringify(state) : '';
      this._applying = true;
      try { await this.onLoad({ taskPayload: copy(this._room.taskPayload, MAX_TASK), state: state && stateCopy(state), role: this._role, room: this._metadata() }); }
      finally { this._applying = false; }
      if (generation !== this._generation) return true;
      this._persist();
      this._mode();
      if (this._ready) { this._schedulePoll(0); this._schedulePresence(0); }
    } catch (error) {
      if (generation !== this._generation) return true;
      if (this._denyObserverAccess(error)) return true;
      this._blocked = message(error);
      this._retryConnection = !(error instanceof RequestError && [401, 403, 404, 410].includes(error.status));
      this._mode();
    }
    return true;
  }

  async _reconcileInitial(generation) {
    const first = this._queue[0];
    try {
      const result = await this._request(this._endpoint, { method: 'PUT', body: { baseRevision: first.baseRevision, mutationId: first.mutationId, state: first.state } });
      if (generation !== this._generation) return;
      if (!Number.isSafeInteger(result.revision) || result.revision < 0) throw new Error('Некорректная версия комнаты.');
      this._queue.shift();
      if (result.revision >= this._revision) {
        this._revision = result.revision;
        this._room.revision = result.revision;
        this._room.state = first.state;
        if (this._queue[0]) this._queue[0].baseRevision = result.revision;
      } else if (this._queue.length) this._enterConflict(this._room);
    } catch (error) {
      if (generation !== this._generation) return;
      if (error.status === 409) this._enterConflict(error.data);
      else if ([401, 403, 404, 410].includes(error.status)) throw error;
      else { this._offline = true; this._retryAt = Date.now() + 2000; }
    }
  }

  ready() {
    if (this._destroyed) return;
    this._ready = true;
    this._mount();
    this._mode();
    this._schedulePoll(0);
    this._schedulePresence(0);
  }

  /** Capture immediately; only network transmission is debounced. */
  changed() {
    if (!this.writable || this._applying) return;
    try {
      const state = stateCopy(this.getState()), signature = JSON.stringify(state);
      if (signature === this._lastCaptured) return;
      this._lastCaptured = signature;
      this._localError = '';
      this._writeRejected = false;
      const item = { state, baseRevision: this._revision, mutationId: uuid(), sent: false };
      if (!this._queue.length || !this._queue[0].sent) this._queue = [item];
      else this._queue[1] = { ...item, baseRevision: null };
      this._persist();
      clearTimeout(this._debounce);
      this._debounce = timer(() => this._drain(), 350);
      this._render();
    } catch (error) { this._localError = message(error); this._render(); }
  }

  async flush() {
    clearTimeout(this._debounce);
    if (!this.active) return true;
    return this._drain(true);
  }

  async _drain(force = false) {
    if (this._sendPromise) return this._sendPromise;
    if (!this._ready || !this.writable || this._writeRejected || (!force && Date.now() < this._retryAt)) return !this._queue.length && !this._blocked && !this._conflict && !this._localError;
    const generation = this._generation;
    this._sendPromise = (async () => {
      if (this._pollPromise) await this._pollPromise;
      while (generation === this._generation && this.writable && this._queue.length) {
        const item = this._queue[0];
        item.sent = true;
        this._persist();
        this._render();
        try {
          const result = await this._request(this._endpoint, { method: 'PUT', body: { baseRevision: item.baseRevision, mutationId: item.mutationId, state: item.state } });
          if (generation !== this._generation) return false;
          if (!Number.isSafeInteger(result.revision) || result.revision < this._revision) throw new Error('Версия комнаты изменилась. Проверяем состояние сервера.');
          this._revision = result.revision;
          this._room.revision = result.revision;
          this._room.state = item.state;
          this._queue.shift();
          if (this._queue[0]) this._queue[0].baseRevision = result.revision;
          this._offline = false;
          this._failures = 0;
          this._retryAt = 0;
          this._persist();
        } catch (error) {
          if (generation !== this._generation) return false;
          if (error.status === 409) this._enterConflict(error.data);
          else if ([401, 403, 404, 410].includes(error.status)) this._block(error);
          else if ([400, 413].includes(error.status)) {
            // A rejected request was not committed; a corrected draft can replace it.
            item.sent = false;
            if (this._queue[1]) this._queue = [{ ...this._queue[1], baseRevision: this._revision }];
            this._writeRejected = true;
            this._localError = message(error);
            this._persist();
          } else {
            this._offline = true;
            this._retryAt = Date.now() + Math.min(8000, 1000 * 2 ** Math.min(this._failures++, 3));
          }
          break;
        }
      }
      return !this._queue.length && !this._conflict && !this._blocked && !this._localError;
    })().finally(() => { if (generation === this._generation) this._sendPromise = null; this._render(); });
    return this._sendPromise;
  }

  _enterConflict(data) {
    if (!Number.isSafeInteger(data?.revision) || data.revision < 0 || !own(data, 'state')) {
      this._blocked = 'Не удалось получить конфликтующую версию. Ваш черновик сохранён; обновите страницу.';
    } else {
      this._conflict = { revision: data.revision, state: data.state === null ? null : stateCopy(data.state) };
      this._revision = data.revision;
      if (this._room) { this._room.revision = data.revision; this._room.state = this._conflict.state; }
    }
    this._persist();
    this._mode();
  }

  _denyObserverAccess(error) {
    const role = this._role || this._room?.role || this._requestedRole;
    if (![401, 403].includes(error.status) || role !== 'observer') return false;
    // A reconnect clears _role before its request, while the previous room can
    // still contain private answers. Invalidate every in-flight continuation.
    this.destroy();
    this._room = null;
    this._conflict = null;
    this._queue = [];
    this._created = null;
    this._lastCaptured = '';
    this._role = null;
    this._requestedRole = null;
    this._token = null;
    this._active = false;
    this._sendPromise = null;
    this._pollPromise = null;
    this._blocked = message(error);
    this._retryConnection = false;
    if (globalThis.document?.body) globalThis.document.body.hidden = true;
    globalThis.location?.replace?.('/learning?notice=account-changed');
    return true;
  }

  _block(error) {
    if (this._denyObserverAccess(error)) return;
    this._blocked = message(error); this._retryConnection = false; this._persist(); this._mode();
  }

  async _applyRemote(state) {
    this._applying = true;
    try {
      await this.onRemote({ state: state === null ? null : stateCopy(state), room: this._metadata() });
      this._lastCaptured = state === null ? '' : JSON.stringify(state);
    } finally { this._applying = false; }
  }

  async _poll() {
    if (!this._ready || !this.active || !this._room || this._blocked || this._sendPromise || this._pollPromise) return;
    if (this.writable && this._queue.length) { await this._drain(); return; }
    const generation = this._generation;
    this._pollPromise = (async () => {
      try {
        const response = await this._request(`${this._endpoint}?since=${this._revision}`);
        if (generation !== this._generation) return;
        const room = roomCopy(response, this.lab, this._id);
        if (room.role !== this._role) throw new Error('Права доступа изменились. Откройте ссылку заново.');
        this._room.presence = room.presence;
        this._room.serverNow = room.serverNow;
        this._offline = false;
        if (room.revision > this._revision) {
          if (!own(room, 'state')) throw new Error('Сервер не передал новую версию задания.');
          if (this._conflict || (this._role === 'candidate' && this._queue.length)) this._enterConflict(room);
          else {
            const previous = this._room;
            this._room = room;
            try { await this._applyRemote(room.state); this._revision = room.revision; }
            catch (error) { if (generation === this._generation) this._room = previous; throw error; }
          }
        }
        this._render();
      } catch (error) {
        if (generation !== this._generation) return;
        if ([401, 403, 404, 410].includes(error.status)) this._block(error);
        else { this._offline = true; this._render(); }
      }
    })().finally(() => { if (generation === this._generation) this._pollPromise = null; });
    return this._pollPromise;
  }

  _schedulePoll(delay = 1000) {
    clearTimeout(this._pollTimer);
    if (!this._ready || !this.active || !this._room || this._blocked) return;
    this._pollTimer = timer(async () => { await this._poll(); this._schedulePoll(1000); }, delay);
  }

  _schedulePresence(delay = 6000) {
    clearTimeout(this._presenceTimer);
    if (!this._ready || !this.active || !this._room || this._blocked) return;
    const generation = this._generation;
    this._presenceTimer = timer(async () => {
      try {
        const result = await this._request(`${this._endpoint}/presence`, { method: 'POST', body: {} });
        if (generation === this._generation && plain(result.presence)) { this._room.presence = result.presence; this._render(); }
      } catch (error) {
        if (generation === this._generation && [401, 403, 404, 410].includes(error.status)) this._block(error);
      }
      if (generation === this._generation) this._schedulePresence(6000);
    }, delay);
  }

  async _keepDraft() {
    if (!this._conflict || !this._queue.length || this._recovering) return;
    this._recovering = true;
    const state = this._queue.at(-1).state;
    try {
      await this._applyRemote(state);
      this._queue = [{ state, baseRevision: this._conflict.revision, mutationId: uuid(), sent: false }];
      this._conflict = null;
      this._writeRejected = false;
      this._localError = '';
      this._persist();
      this._mode();
      await this.flush();
    } catch (error) { this._localError = message(error); }
    finally { this._recovering = false; this._render(); }
  }

  async _useServer() {
    if (!this._conflict || this._recovering) return;
    if (!globalThis.confirm?.('Заменить ваш несинхронизированный черновик серверной версией? Это действие нельзя отменить.')) return;
    this._recovering = true;
    try {
      await this._applyRemote(this._conflict.state);
      this._queue = [];
      this._conflict = null;
      this._localError = '';
      this._persist();
      this._mode();
    } catch (error) { this._localError = message(error); }
    finally { this._recovering = false; this._render(); }
  }

  _pause() {
    clearTimeout(this._pollTimer); clearTimeout(this._presenceTimer); clearTimeout(this._debounce);
  }

  destroy() {
    if (this._destroyed) return;
    this._ownerClosed = true;
    this._persist(); this._pause(); this._generation++;
    this._destroyed = true; this._ready = false;
    for (const controller of this._controllers) controller.abort();
    for (const remove of this._listeners) remove();
    this._listeners = [];
  }

  _url(role, token, room = this._room) {
    const url = new URL(PATHS[this.lab], globalThis.location.origin);
    const domain = room?.taskPayload?.task?.domainId || room?.taskPayload?.domain;
    if (typeof domain === 'string') url.searchParams.set('domain', domain);
    if (this.lab === 'sql' && room?.taskPayload?.dialect) url.searchParams.set('dialect', room.taskPayload.dialect);
    if (role) { url.pathname='/live';url.searchParams.set('lab',this.lab);url.hash = `live=${room.id}.${role}.${token}`; }
    return url.href;
  }

  /** TTL is independent of task duration; the server decides the exact expiry. */
  async createRoom(ttlSeconds = DEFAULT_TTL_SECONDS) {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 300 || ttlSeconds > 604800) {
      throw new Error('Срок действия ссылки должен быть от 5 минут до 7 дней.');
    }
    await this.permissionCheck();
    const taskPayload = taskCopy(this.lab, this.getTask());
    const result = await this._request('/api/live/rooms', { method: 'POST', body: { lab: this.lab, taskPayload, ttlSeconds }, token: null });
    if (!plain(result) || result.lab !== this.lab || !/^[a-f0-9-]{36}$/i.test(result.id)
      || !/^[A-Za-z0-9_-]{16,256}$/.test(result.candidateToken)
      || !/^[A-Za-z0-9_-]{16,256}$/.test(result.observerToken)
      || !Number.isFinite(time(result.expiresAt))) throw new Error('Сервер не вернул ссылки и срок их действия.');
    return { ...result, taskPayload: taskCopy(this.lab, result.taskPayload) };
  }

  _selectedTtlSeconds() {
    const selected = this._ui.ttlSelect.value;
    if (selected !== 'custom') return Number(selected);
    const raw = this._ui.ttlMinutes.value.trim(), minutes = Number(raw);
    if (!raw || !Number.isInteger(minutes) || minutes < 5 || minutes > 10080) {
      throw new Error('Укажите целое число минут от 5 до 10 080.');
    }
    return minutes * 60;
  }

  async _createFromForm() {
    try { await this._create(this._selectedTtlSeconds()); }
    catch (error) { this._sharingError(error); }
  }

  async _create(ttlSeconds = DEFAULT_TTL_SECONDS) {
    if (!this._ready || this._creating || this.active) return;
    this._creating = true;
    this._ui.error.textContent = '';
    this._render();
    try {
      const room = await this.createRoom(ttlSeconds);
      await this.permissionCheck();
      this._created = { roomId: room.id, candidate: this._url('candidate', room.candidateToken, room), observer: this._url('observer', room.observerToken, room), expiresAt: room.expiresAt };
      try {
        localStorage.setItem(`interview-live-links:v1:${this.lab}:${room.id}`, JSON.stringify(this._created));
        localStorage.setItem(`interview-live-links:v1:${this.lab}:last`, room.id);
      } catch { /* Links remain visible and copyable. */ }
      this._showLinks();
    } catch (error) { this._sharingError(error); }
    finally { this._creating = false; this._render(); }
  }

  _showLinks() {
    const ui = this._ui;
    if (!ui || !this._created || (this.active && this._created.roomId !== this._id)) return;
    ui.links.hidden = false;
    ui.candidate.value = this._created.candidate || '';
    ui.observer.value = this._created.observer || '';
    for (const [input, available] of [[ui.candidate, this._created.candidate], [ui.observer, this._created.observer]]) {
      input.parentElement.hidden = !available;
      input.parentElement.previousElementSibling.hidden = !available;
    }
    ui.openObserver.hidden = !this._created.observer;
    if (this._created.observer) ui.openObserver.href = this._created.observer;
    const expiry = new Date(this._created.expiresAt);
    ui.expiry.textContent = Number.isFinite(expiry.getTime())
      ? `Обе ссылки действуют до ${expiry.toLocaleString('ru-RU', { timeZoneName: 'short' })}.`
      : 'Срок действия ссылок недоступен.';
  }

  async _openDialog() {
    if (!this._ui) return;
    await this.permissionCheck();
    this._ui.links.hidden = true;
    this._ui.error.textContent = '';
    if (this.active && this._created?.roomId !== this._id) this._created = null;
    if (!this._created) {
      try {
        const id = this.active ? this._id : localStorage.getItem(`interview-live-links:v1:${this.lab}:last`);
        const saved = JSON.parse(localStorage.getItem(`interview-live-links:v1:${this.lab}:${id}`));
        if (saved && saved.roomId === id && time(saved.expiresAt) > this.serverNow()
          && [saved.candidate, saved.observer].every(link => typeof link === 'string' && new URL(link).origin === location.origin && (new URL(link).pathname === PATHS[this.lab] || (new URL(link).pathname === '/live' && new URL(link).searchParams.get('lab') === this.lab)) && /^#live=/.test(new URL(link).hash))) this._created = saved;
      } catch { /* A missing/corrupt previous link does not prevent creation. */ }
    }
    if (!this._created && this.active && this.role && this._room) {
      this._created = { roomId: this._id, [this.role]: this._url(this.role, this._token), expiresAt: this._room.expiresAt };
      this._ui.error.textContent = 'Здесь доступна только ваша ссылка. Вторую ссылку хранит создатель комнаты.';
    }
    this._showLinks();
    this._ui.dialog.showModal();
  }

  async _copyLink(input) {
    try { await this.permissionCheck(); }
    catch (error) { this._sharingError(error); return false; }
    try { await navigator.clipboard.writeText(input.value); this._ui.copyStatus.textContent = 'Ссылка скопирована.'; }
    catch { input.focus(); input.select(); this._ui.copyStatus.textContent = 'Ссылка выделена. Нажмите Ctrl+C или ⌘C.'; }
  }

  _sharingError(error) {
    const text = message(error);
    if (this._ui?.error) this._ui.error.textContent = text;
    const toast = globalThis.document?.getElementById?.({ er: 'toast', sql: 'sqlToast', api: 'apiToast' }[this.lab]);
    if (toast) { toast.textContent = text; toast.hidden = false; clearTimeout(this._sharingToastTimer); this._sharingToastTimer = timer(() => { toast.hidden = true; }, 4500); }
  }

  _mount() {
    if (this._ui || !globalThis.document?.body) return;
    const actions = document.querySelector('[data-live-actions]') || document.querySelector('.top-actions');
    if (!actions) return;
    const element = (tag, className = '', text = '') => {
      const node = document.createElement(tag); node.className = className; node.textContent = text; return node;
    };
    const button = (text, className = 'button outline') => { const node = element('button', className, text); node.type = 'button'; return node; };
    if (!document.getElementById('live-styles')) {
      const link = document.createElement('link'); link.id = 'live-styles'; link.rel = 'stylesheet'; link.href = new URL('./live-session.css', import.meta.url).href; document.head.append(link);
    }
    const launch = button('Онлайн-собеседование', 'button outline live-launch'); launch.id = 'live-launch'; launch.disabled = true;
    launch.setAttribute('data-share-action', '');
    actions.append(launch);
    const bar = element('section', 'live-status-bar'); bar.id = 'live-status-bar'; bar.hidden = true;
    const line = element('div', 'live-status-main'), role = element('strong', 'live-role'), status = element('span', 'live-sync-state'), peer = element('span', 'live-presence');
    status.setAttribute('role', 'status');
    const leave = element('a', 'live-leave', 'Обычный режим'); leave.href = this._url();
    line.append(role, status, peer, leave);
    const note = element('p', 'live-mode-note');
    const recovery = element('div', 'live-recovery'), keep = button('Отправить мой черновик', 'button primary'), server = button('Загрузить серверную версию'), retry = button('Повторить подключение');
    recovery.append(keep, server); recovery.hidden = true; retry.hidden = true;
    bar.append(line, note, recovery, retry);
    document.querySelector('.topbar')?.after(bar);
    const dialog = element('dialog', 'live-dialog'); dialog.id = 'live-dialog';
    dialog.setAttribute('data-share-action', '');
    const header = element('div', 'live-dialog-header'), heading = element('h2', '', 'Онлайн-собеседование'), close = button('×', 'live-close');
    heading.id = 'live-dialog-title'; dialog.setAttribute('aria-labelledby', heading.id); close.setAttribute('aria-label', 'Закрыть'); header.append(heading, close);
    const intro = element('p', 'live-dialog-intro', 'Кандидат работает в своей вкладке, интервьюер видит код, заметки и ход задания. Для новой комнаты будет использовано текущее условие; ваш ответ в неё не попадёт.');
    const ttlFields = element('div', 'live-ttl-fields');
    const ttlLabel = element('label', 'live-field-label', 'Срок действия ссылок новой комнаты'); ttlLabel.htmlFor = 'live-ttl-select';
    const ttlSelect = element('select', 'live-ttl-select'); ttlSelect.id = 'live-ttl-select';
    for (const [value, label] of [['1800', '30 минут'], ['3600', '1 час'], ['10800', '3 часа'], ['86400', '24 часа'], ['604800', '7 дней'], ['custom', 'Свой срок']]) {
      const option = element('option', '', label); option.value = value; ttlSelect.append(option);
    }
    ttlSelect.value = String(DEFAULT_TTL_SECONDS);
    const ttlCustom = element('div', 'live-ttl-custom'); ttlCustom.hidden = true;
    const ttlCustomLabel = element('label', 'live-field-label', 'Свой срок в минутах'); ttlCustomLabel.htmlFor = 'live-ttl-minutes';
    const ttlMinutes = document.createElement('input'); ttlMinutes.id = 'live-ttl-minutes'; ttlMinutes.type = 'number'; ttlMinutes.min = '5'; ttlMinutes.max = '10080'; ttlMinutes.step = '1'; ttlMinutes.value = '180'; ttlMinutes.inputMode = 'numeric';
    ttlMinutes.setAttribute('aria-describedby', 'live-ttl-note');
    ttlCustom.append(ttlCustomLabel, ttlMinutes);
    const ttlNote = element('p', 'live-ttl-note', 'Отсчёт начинается с создания комнаты. Обе ссылки истекают одновременно. Срок действия отдельно от таймера задания. Выбор применяется только к новой комнате; уже созданные ссылки не меняются.'); ttlNote.id = 'live-ttl-note';
    ttlSelect.setAttribute('aria-describedby', ttlNote.id);
    ttlFields.append(ttlLabel, ttlSelect, ttlCustom, ttlNote);
    const create = button('Создать онлайн-комнату', 'button primary live-create'); create.id = 'live-create';
    create.setAttribute('data-share-action', '');
    const error = element('p', 'live-error'); error.setAttribute('role', 'alert');
    const links = element('div', 'live-links'); links.hidden = true;
    const makeField = (title, id) => {
      const label = element('label', 'live-field-label', title); label.htmlFor = id;
      const row = element('div', 'live-copy-row'), input = document.createElement('input'); input.id = id; input.readOnly = true; input.setAttribute('aria-label', title);
      const copyButton = button('Копировать'); row.append(input, copyButton); links.append(label, row);
      copyButton.setAttribute('data-share-action', '');
      copyButton.addEventListener('click', () => this._copyLink(input)); return input;
    };
    const candidate = makeField('Ссылка кандидату · редактирование', 'live-candidate-url');
    const observer = makeField('Ссылка интервьюеру · только просмотр', 'live-observer-url');
    const copyStatus = element('p', 'live-copy-status'); copyStatus.setAttribute('role', 'status');
    const expiry = element('p', 'live-expiry');
    const privacy = element('p', 'live-link-note', 'Кандидат открывает свою ссылку после входа. Для наблюдения по второй ссылке войдите как преподаватель или администратор.');
    const openObserver = element('a', 'button primary', 'Открыть наблюдение'); openObserver.id = 'live-open-observer'; openObserver.target = '_blank'; openObserver.rel = 'noopener noreferrer';
    links.append(copyStatus, expiry, privacy, openObserver);
    const footer = element('div', 'live-dialog-footer'), done = button('Готово'); footer.append(done);
    dialog.append(header, intro, ttlFields, create, error, links, footer); document.body.append(dialog);
    this._ui = { launch, bar, role, status, peer, leave, note, recovery, keep, server, retry, dialog, intro, ttlFields, ttlSelect, ttlCustom, ttlMinutes, create, error, links, candidate, observer, expiry, openObserver, copyStatus };
    launch.addEventListener('click', () => this._openDialog().catch(error => this._sharingError(error)));
    create.addEventListener('click', () => this._createFromForm());
    ttlSelect.addEventListener('change', () => { error.textContent = ''; this._render(); });
    close.addEventListener('click', () => dialog.close()); done.addEventListener('click', () => dialog.close());
    keep.addEventListener('click', () => this._keepDraft()); server.addEventListener('click', () => this._useServer());
    retry.addEventListener('click', () => this.connectFromUrl());
    leave.addEventListener('click', event => {
      const notice = this._storageFailed
        ? 'Черновик ещё не отправлен, а браузер не смог его сохранить. При выходе изменения могут потеряться. Всё равно перейти в обычный режим?'
        : 'Есть несинхронизированный черновик. Он останется в этом браузере для ссылки кандидата. Перейти в обычный режим?';
      if ((this._queue.length || this._conflict) && !globalThis.confirm?.(notice)) event.preventDefault();
      else this._persist();
    });
  }

  _render() {
    const ui = this._ui;
    if (!ui) return;
    ui.launch.disabled = !this._ready;
    ui.create.disabled = !this._ready || this._creating || this.active;
    ui.create.textContent = this._creating ? 'Создаём комнату…' : (this._created ? 'Создать ещё одну комнату' : 'Создать онлайн-комнату');
    if (ui.ttlFields) {
      ui.ttlFields.hidden = this.active;
      ui.ttlSelect.disabled = !this._ready || this._creating || this.active;
      ui.ttlCustom.hidden = ui.ttlSelect.value !== 'custom';
      ui.ttlMinutes.disabled = ui.ttlSelect.disabled || ui.ttlCustom.hidden;
    }
    if (ui.intro) ui.intro.textContent = this.active
      ? 'Вы находитесь в онлайн-комнате. Здесь показаны только ссылки этой комнаты. Для нового собеседования откройте обычный режим.'
      : 'Кандидат работает в своей вкладке, интервьюер видит код, заметки и ход задания. Для новой комнаты будет использовано текущее условие; ваш ответ в неё не попадёт.';
    ui.bar.hidden = !this.active;
    if (!this.active) return;
    ui.leave.href = this._url();
    ui.role.textContent = this.role === 'candidate' ? 'Кандидат' : this.role === 'observer' ? 'Наблюдение' : 'Онлайн-собеседование';
    let status, level = 'ok';
    if (this._blocked) { status = this._blocked; level = 'error'; }
    else if (this._conflict) { status = 'Есть другая версия. Ваш черновик сохранён; выберите, какую версию продолжить.'; level = 'error'; }
    else if (this._localError) { status = this._localError; level = 'error'; }
    else if (this._storageFailed) { status = 'Браузер не сохраняет черновик. Не закрывайте вкладку до синхронизации.'; level = 'error'; }
    else if (this._offline) { status = this.role === 'candidate' ? 'Нет связи. Изменения сохранены в этом браузере; повторим отправку.' : 'Нет связи. Показана последняя полученная версия.'; level = 'offline'; }
    else if (this._queue.length) { status = this._sendPromise ? 'Отправляем изменения…' : 'Изменения ждут отправки…'; level = 'pending'; }
    else status = this.role === 'observer' ? 'Просмотр в реальном времени' : 'Все изменения синхронизированы';
    ui.status.textContent = status;
    ui.bar.dataset.state = level;
    ui.note.textContent = this.role === 'candidate'
      ? 'Код, заметки и состояние задания видны интервьюеру. Таймер и редактирование включаются по кнопке «Начать задание».'
      : this.role === 'observer' ? 'Режим только для просмотра. Изменения кандидата появляются автоматически; таймер запускает кандидат.' : 'Права доступа проверяет сервер.';
    const other = this.role === 'candidate' ? 'observerAt' : 'candidateAt';
    const seen = time(this._room?.presence?.[other]);
    const online = Number.isFinite(seen) && seen > 0 && this.serverNow() - seen < 20000;
    ui.peer.textContent = this.role ? `${this.role === 'candidate' ? 'Интервьюер' : 'Кандидат'} ${online ? 'в сети' : 'не в сети'}` : '';
    ui.peer.dataset.online = String(online);
    ui.recovery.hidden = !this._conflict;
    ui.keep.disabled = this._recovering || !this._queue.length;
    ui.server.disabled = this._recovering;
    ui.retry.hidden = !this._blocked || !this._retryConnection;
  }
}

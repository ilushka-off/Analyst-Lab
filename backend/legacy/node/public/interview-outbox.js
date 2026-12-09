/**
 * One document owns one storage key. sessionStorage is only a recovery pointer:
 * Duplicate Tab copies it, so it must never be used as a writer identity.
 */
export const OUTBOX_PREFIX = 'analyst-interview-outbox:v3:';
export const OUTBOX_SESSION_PREFIX = 'analyst-interview-document:v3:';
const LEGACY_PREFIX = 'analyst-interview-outbox:v2:';
const LEGACY_SESSION_KEY = 'analyst-interview-tab:v2';
const MAX_RECORD_BYTES = 2_700_000;
const MAX_ARTIFACT_BYTES = 250_000;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const OWNER = /^[A-Za-z0-9_-]{1,100}$/;
const encoder = new TextEncoder();
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

function safeOwner(value) { return typeof value === 'string' && OWNER.test(value) ? value : null; }
function serialize(value, max) {
  const json = JSON.stringify(value);
  if (typeof json !== 'string' || encoder.encode(json).byteLength > max) throw new Error('Локальный черновик превышает допустимый размер. Скачайте решение.');
  return json;
}
function validateEntries(value, stages = null) {
  if (!Array.isArray(value) || value.length > 10) return [];
  const result = [], seen = new Set();
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [stageId, draft] = entry;
    if (typeof stageId !== 'string' || stageId.length > 100 || seen.has(stageId)
      || (stages && !Object.prototype.hasOwnProperty.call(stages, stageId)) || !plain(draft)
      || !Number.isSafeInteger(draft.attempt) || draft.attempt < 1
      || (draft.version !== undefined && (!Number.isSafeInteger(draft.version) || draft.version < 0))
      || !plain(draft.artifact)) continue;
    try {
      const artifact = JSON.parse(serialize(draft.artifact, MAX_ARTIFACT_BYTES));
      const clean = { artifact, attempt: draft.attempt };
      if (draft.version !== undefined) clean.version = draft.version;
      if (Number.isFinite(draft.savedAt)) clean.savedAt = draft.savedAt;
      result.push([stageId, clean]); seen.add(stageId);
    } catch { /* A bad entry must not prevent recovery of another stage. */ }
  }
  return result;
}

export class InterviewOutbox {
  constructor({ roomId, now = () => Date.now(), createId = () => crypto.randomUUID(), storage, session } = {}) {
    if (typeof roomId !== 'string' || !UUID.test(roomId)) throw new Error('Некорректная сессия для локального черновика.');
    this.roomId = roomId;
    this.now = now;
    // Access to browser storage can itself throw in restricted browsing modes.
    this.storage = storage === undefined ? globalThis.localStorage : storage;
    this.session = session === undefined ? globalThis.sessionStorage : session;
    if (!this.storage) throw new Error('Локальное сохранение недоступно. Скачайте решение.');
    this.ownerId = safeOwner(createId());
    if (!this.ownerId) throw new Error('Не удалось создать идентификатор черновика.');
    this.pointerKey = OUTBOX_SESSION_PREFIX + roomId;
    this.key = OUTBOX_PREFIX + roomId + ':' + this.ownerId;
    this.previousOwner = null; this.legacyOwner = null;
    try {
      this.previousOwner = safeOwner(this.session?.getItem(this.pointerKey));
      this.legacyOwner = safeOwner(this.session?.getItem(LEGACY_SESSION_KEY));
    } catch { /* Unique document storage still works; reload recovery may not. */ }
    this.recoveryRead = false;
    this.lastRecovery = null;
  }

  _pointToOwnKey() {
    // A pointer failure does not invalidate the persisted document copy.
    try { this.session?.setItem(this.pointerKey, this.ownerId); } catch { /* Reported through browser persistence limitations. */ }
  }

  _read(key, room, legacy = false) {
    if (!key || key === this.key) return null;
    const raw = this.storage.getItem(key);
    if (!raw || raw.length > MAX_RECORD_BYTES || encoder.encode(raw).byteLength > MAX_RECORD_BYTES) return null;
    let data;
    try { data = JSON.parse(raw); } catch { return null; }
    if (!plain(data) || !Number.isFinite(data.expiresAt) || data.expiresAt <= this.now()
      || (room.accountBound ? data.accountUserId !== room.accountUserId : data.accountUserId != null || data.expiresAt !== room.expiresAt)
      || (!legacy && (data.version !== 3 || data.roomId !== this.roomId))) return null;
    const items = validateEntries(data.items, room.state?.stages);
    if (!items.length) return null;
    return { items, sourceKey: key, fromActiveDocument: data.closed !== true, legacy };
  }

  /** Read once, copy into our own key, and leave the source document untouched. */
  recover(room) {
    if (this.recoveryRead) return [];
    if (!room || room.id !== this.roomId || room.role !== 'candidate' || !plain(room.state?.stages)) return [];
    this.pruneExpired();
    const previousKey = this.previousOwner ? OUTBOX_PREFIX + this.roomId + ':' + this.previousOwner : null;
    const legacyKey = !this.previousOwner && this.legacyOwner ? LEGACY_PREFIX + this.roomId + ':' + this.legacyOwner : null;
    const recovery = this._read(previousKey, room) ?? this._read(legacyKey, room, true);
    // Do not move the recovery pointer until the independent copy is durable.
    if (recovery) this.persist(recovery.items, room.expiresAt, { accountUserId: room.accountBound ? room.accountUserId : null });
    else this._pointToOwnKey();
    this.recoveryRead = true;
    this.lastRecovery = recovery ? { sourceKey: recovery.sourceKey, fromActiveDocument: recovery.fromActiveDocument, legacy: recovery.legacy } : null;
    return recovery?.items ?? [];
  }

  /** Empty queues remove only this document's entry, never a recovered source. */
  persist(pending, expiresAt, { closed = false, accountUserId = null } = {}) {
    if (accountUserId != null && !UUID.test(accountUserId)) throw new Error('Некорректная учётная запись черновика.');
    if (expiresAt === null && accountUserId) expiresAt = this.now() + 30 * 86400000;
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) throw new Error('Некорректный срок локального черновика.');
    const source = pending instanceof Map ? [...pending.entries()] : pending;
    if (!Array.isArray(source)) throw new Error('Некорректный локальный черновик.');
    const items = validateEntries(source);
    // Do not silently drop a newly produced draft with malformed metadata.
    if (items.length !== source.length) throw new Error('Не удалось сохранить часть черновика. Скачайте решение.');
    if (!items.length) {
      this.storage.removeItem(this.key);
      this._pointToOwnKey();
      return;
    }
    const data = { version: 3, roomId: this.roomId, ownerId: this.ownerId,
      expiresAt, accountUserId, savedAt: this.now(), closed: closed === true, items };
    const json = serialize(data, MAX_RECORD_BYTES);
    this.storage.setItem(this.key, json);
    this._pointToOwnKey();
  }

  /** Bounded cleanup touches only expired task records, including v2 leftovers. */
  pruneExpired(limit = 100) {
    const boundedLimit = Math.min(200, Math.max(0, Number.isInteger(limit) ? limit : 100));
    const keys = [];
    for (let index = 0; index < Math.min(this.storage.length, boundedLimit); index++) {
      const key = this.storage.key(index);
      if (typeof key === 'string' && (key.startsWith(OUTBOX_PREFIX) || key.startsWith(LEGACY_PREFIX))) keys.push(key);
    }
    let removed = 0;
    for (const key of keys) {
      try {
        const raw = this.storage.getItem(key);
        if (!raw || raw.length > MAX_RECORD_BYTES) continue;
        const data = JSON.parse(raw);
        if (plain(data) && Number.isFinite(data.expiresAt) && data.expiresAt <= this.now()) {
          this.storage.removeItem(key); removed++;
        }
      } catch { /* Unrelated or corrupt records cannot prevent room recovery. */ }
    }
    return removed;
  }
}

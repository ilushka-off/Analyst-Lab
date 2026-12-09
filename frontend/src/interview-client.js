import { authFetch, authResponseActor } from './auth-client.js';
const RESPONSE_ACTOR=Symbol('request actor');
export class InterviewApiError extends Error {
  constructor(status, body) { super(body?.error || (status >= 500 ? 'Сервис временно недоступен.' : 'Запрос не выполнен.')); this.status = status; this.body = body; }
}
export function readInterviewLink(url) {
  const parsed = new URL(url); const fragment = new URLSearchParams(parsed.hash.slice(1));
  const id = parsed.searchParams.get('room'); const token = fragment.get('access');
  if (!id) return null;
  if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) && parsed.searchParams.get('account') === '1' && !token) return { id, account: true };
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) || !/^[A-Za-z0-9_-]{43}$/.test(token || '')) throw new Error('Ссылка неполная. Откройте ссылку целиком, включая часть после #.');
  return { id, token };
}
export async function apiRequest(path, { token, method = 'GET', body, signal, timeoutMs = 15000, expectedActorId = body?.expectedActorId, transport = authFetch } = {}) {
  const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), Number.isFinite(timeoutMs) ? Math.min(30000, Math.max(1000, timeoutMs)) : 15000);
  const abort = () => controller.abort(); signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) controller.abort();
  try {
    const response = await transport(path, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, cache: 'no-store', credentials: 'same-origin', signal: controller.signal }, {expectedActorId});
    const text = await response.text(); if (new TextEncoder().encode(text).length > 4000000) throw new Error('Ответ превышает допустимый размер.');
    let data; try { data = JSON.parse(text); } catch { throw new Error('Сервер вернул неподдерживаемый ответ.'); }
    if(data&&typeof data==='object')Object.defineProperty(data,RESPONSE_ACTOR,{value:authResponseActor(response)});
    if (!response.ok) throw new InterviewApiError(response.status, data);
    return data;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Сервер не ответил вовремя. Повторите подключение.');
    if (error instanceof TypeError) throw new Error('Нет соединения с сервером. Проверьте подключение.');
    throw error;
  } finally { clearTimeout(timeout); signal?.removeEventListener('abort', abort); }
}
export class InterviewClient {
  constructor({ id, token, onUpdate, onStatus, onIdentityChange, request = apiRequest }) { this.id = id; this.token = token; this.request=request; this.onUpdate = onUpdate; this.onStatus = onStatus; this.onIdentityChange = onIdentityChange; this.room = null; this.queue = Promise.resolve(); this.closed = false; this.polling = false; this.busy = 0; this.offset = 0; }
  invalidateIdentity() { if (this.identityInvalidated) return; this.identityInvalidated = true; this.close(); this.room = null; this.onIdentityChange?.(); }
  identityDenied(error) { return [401,403].includes(error.status) && (this.room?.accountBound || this.room?.role === 'observer'); }
  now() { return Date.now() + this.offset; }
  accept(data, source) {
    if (this.identityInvalidated) throw new Error('Доступ изменился. Откройте работу из учебного раздела.');
    if (!data || data.id !== this.id || !['candidate', 'observer'].includes(data.role) || !Number.isSafeInteger(data.revision)) throw new Error('Ответ сервера не соответствует собеседованию.');
    const actor=data.accountUserId||data[RESPONSE_ACTOR];
    if(this.authActorId&&actor!==this.authActorId){this.invalidateIdentity();throw new Error('Учётная запись изменилась. Откройте работу из учебного раздела.');}
    if (this.room?.accountBound && (data.accountUserId !== this.room.accountUserId || data.role !== this.room.role)) {
      this.invalidateIdentity();
      throw new Error('Учётная запись изменилась. Откройте работу из учебного раздела.');
    }
    if (this.room && data.revision < this.room.revision) return this.room;
    if (Number.isFinite(data.serverNow)) this.offset = data.serverNow - Date.now();
    this.room = { ...this.room, ...data };
    this.authActorId=actor;
    if (this.room.role === 'candidate') for (const key of ['assessment', 'rubrics', 'materials']) delete this.room[key];
    this.onUpdate?.(this.room, source); return this.room;
  }
  async refresh(source = 'refresh') {
    if (this.identityInvalidated) throw new Error('Доступ изменился. Откройте работу из учебного раздела.');
    try { const data = await this.request('/api/interviews/' + this.id, { token: this.token }); return this.accept(data, source); }
    catch (error) { if (this.identityDenied(error)) this.invalidateIdentity(); throw error; }
  }
  async load() {
    await this.refresh('load'); this.onStatus?.('Подключено', false); this.schedule(); this.presence(); return this.room;
  }
  schedule() { clearTimeout(this.timer); if (!this.closed) this.timer = setTimeout(() => this.poll(), 1300); }
  async poll() {
    if (this.closed || this.polling) return;
    if (this.busy) { this.schedule(); return; }
    this.polling = true;
    try { const data = await this.request('/api/interviews/' + this.id + '?since=' + this.room.revision, { token: this.token }); this.accept(data, 'poll'); this.onStatus?.('Синхронизировано', false); }
    catch (error) { if (this.identityDenied(error)) { this.invalidateIdentity(); return; } if (this.closed) return; this.onStatus?.(error.message, true); if ([401,403,404,410].includes(error.status)) { this.closed = true; this.onUpdate?.({ ...this.room, readOnly: true, expired: true }, 'expired'); } }
    finally { this.polling = false; this.schedule(); }
  }
  async presence() {
    if (this.closed) return;
    try { await this.request('/api/interviews/' + this.id + '/presence', { token: this.token, method: 'POST', body: {} }); } catch (error) { if (this.identityDenied(error)) this.invalidateIdentity(); /* Main polling reports other errors. */ }
    if (!this.closed) this.presenceTimer = setTimeout(() => this.presence(), 6000);
  }
  mutate(action, fields = {}) {
    const expectedActorId=this.room?.accountUserId||this.authActorId;
    const { assessmentBaseline, assessmentConfigBaseline, ...requestFields } = fields;
    const baseAssessment = JSON.stringify(assessmentBaseline ?? this.room?.assessment ?? {});
    const baseAssessmentConfig = JSON.stringify(assessmentConfigBaseline ?? this.room?.config ?? {});
    const work = async () => {
      if (this.closed) throw new Error('Доступ к собеседованию завершён.');
      this.busy++;
      const mutationId = crypto.randomUUID(); const base = fields.stageId ? this.room.state.stages[fields.stageId] : null;
      const baseArtifact = JSON.stringify(base?.artifact ?? null); const baseAttempt = base?.attempt;
      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          if (action === 'assessment' && JSON.stringify(this.room.assessment ?? {}) !== baseAssessment) throw new Error('Оценка изменена в другой вкладке. Ваши заметки остаются в форме; скопируйте их перед обновлением страницы.');
          if (action === 'assessment' && JSON.stringify(this.room.config ?? {}) !== baseAssessmentConfig) throw new Error('Задания собеседования изменились. Оценка не сохранена: проверьте новое условие. Ваши заметки остаются в форме; скопируйте их перед обновлением страницы.');
          const body = { ...requestFields, action, mutationId, revision: this.room.revision };
          try { const data = await this.request('/api/interviews/' + this.id, { token: this.token, method: 'PUT', body,expectedActorId }); this.accept(data, 'mutation'); this.onStatus?.('Сохранено', false); return this.room; }
          catch (error) {
            if (this.closed) throw error;
            if (this.identityDenied(error)) this.invalidateIdentity();
            if (error.status === 423 && error.body?.state) this.accept(error.body, 'time-expired');
            if (error.status === 409 && error.body?.state) {
              const latest = error.body; const stage = fields.stageId ? latest.state.stages[fields.stageId] : null;
              this.accept(latest, 'conflict');
              if (stage && ['save','finish','reset','resume'].includes(action) && (stage.attempt !== baseAttempt || (Number.isSafeInteger(fields.expectedStageVersion) && stage.version !== fields.expectedStageVersion) || JSON.stringify(stage.artifact ?? null) !== baseArtifact)) throw new Error('Решение изменилось в другой вкладке. Проверьте актуальную версию и свой черновик перед восстановлением.');
              if (attempt < 3) continue;
            }
            // Retry an uncertain network response with the same idempotency key.
            if (!error.status && attempt === 0) continue;
            throw error;
          }
        }
      } finally { this.busy--; }
    };
    const next = this.queue.then(work, work); this.queue = next.catch(() => {}); return next;
  }
  async getHistory(historyId) {
    if (this.identityInvalidated) throw new Error('Доступ изменился. Откройте работу из учебного раздела.');
    try {
      const data = await this.request('/api/interviews/' + this.id + '/history/' + historyId, { token: this.token });
      if (this.identityInvalidated) throw new Error('Доступ изменился. Откройте работу из учебного раздела.');
      return data;
    } catch (error) { if (this.identityDenied(error)) this.invalidateIdentity(); throw error; }
  }
  close() { this.closed = true; clearTimeout(this.timer); clearTimeout(this.presenceTimer); }
}

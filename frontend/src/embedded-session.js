import { validatePayload } from './codec.js';
import { validateSqlPayload } from './sql-share.js';
import { validateApiPayload } from './api-share.js';
import { installRoomCatalog } from './catalog-registry.js';

export const isInterviewEmbed = () => typeof window !== 'undefined' && window.parent !== window && new URLSearchParams(location.search).get('embed') === '1';

/** A capability-free adapter: the parent owns server access and authoritative clocks. */
export class EmbeddedSession {
  constructor(options) {
    Object.assign(this, options);
    this.active = true; this.role = 'observer'; this.writable = false;
    this._ready = false; this._applying = false; this._configured = false; this._offset = 0;
    this._waiting = new Promise(resolve => { this._resolve = resolve; });
    document.documentElement.classList.add('interview-embedded');
    const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = new URL('./embedded.css',import.meta.url).href; document.head.append(css);
    addEventListener('message', async event => {
      if (event.origin !== location.origin || event.source !== parent || !event.data || typeof event.data !== 'object') return;
      try {
        if (event.data.type === 'interview:configure') await this.configure(event.data.payload);
        if (event.data.type === 'interview:mode') this.updateMode(event.data.payload);
        if (event.data.type === 'interview:command' && event.data.command === 'snapshot') {
          clearTimeout(this._debounce);
          if (event.data.lock) { this.writable = false; this._notifyMode(true); }
          this._send(true, event.data.requestId);
        }
      } catch (error) { parent.postMessage({ type: 'lab:error', message: String(error.message || error) }, location.origin); }
    });
    parent.postMessage({ type: 'lab:ready' }, location.origin);
  }
  get writable() { return this._writable === true && (this.deadlineAt == null || this.serverNow() < this.deadlineAt); }
  set writable(value) { this._writable = value === true; }
  _notifyMode(force = false) {
    const mode = { role: this.role, writable: this.writable, deadlineAt: this.deadlineAt ?? null };
    const previous = this._reportedMode;
    if (!force && previous && Object.keys(mode).every(key => mode[key] === previous[key])) return;
    this._reportedMode = mode;
    this.onMode?.({ active: true, role: mode.role, writable: mode.writable });
  }
  updateMode(p) {
    if (!this._configured || !p || p.stageId !== this._stageId || p.attempt !== this._attempt) return;
    if (Number.isFinite(p.serverNow)) this._offset = p.serverNow - Date.now();
    this.role = p.role === 'candidate' ? 'candidate' : 'observer';
    this.deadlineAt = Number.isFinite(p.deadlineAt) ? p.deadlineAt : null;
    this.writable = this.role === 'candidate' && p.readOnly === false && p.startedAt != null && p.finishedAt == null;
    clearTimeout(this._deadlineTimer);
    // Clock and expiry timers refresh on every heartbeat; unchanged editor
    // permissions do not require repainting all laboratory controls.
    this._notifyMode();
    if (this.writable && this.deadlineAt != null) {
      this._deadlineTimer = setTimeout(() => {
        this.writable = false;
        this._notifyMode();
      }, Math.max(0, this.deadlineAt - this.serverNow()));
      this._deadlineTimer.unref?.();
    }
  }
  serverNow() { return Math.floor(Date.now() + (this._offset || 0)); }
  async connectFromUrl() { await this._waiting; return true; }
  ready() { this._ready = true; this._notifyMode(true); this._send(); }
  _task(p) {
    const task = { ...(p.domainSnapshot ? { domainSnapshot: p.domainSnapshot } : {}), id: p.taskId || ('interview-' + p.stageId), title: p.title, description: p.description, domainId: p.domainId, exerciseId: p.exerciseId || null, ...(p.level ? { level: p.level } : {}) };
    if (this.lab === 'er') return validatePayload({ version: 1, kind: 'task', task: { ...task, duration: p.minutes } });
    if (this.lab === 'api') return validateApiPayload({ version: 1, kind: 'api-task', task: { ...task, minutes: p.minutes } });
    return validateSqlPayload({ version: 1, kind: 'sql-task', task: { ...task, minutes: p.minutes }, dataset: p.domainId + '-v1', dialect: p.dialect || 'postgres' });
  }
  async configure(p) {
    if (!p || p.lab !== this.lab) throw new Error('Лаборатория не совпадает с этапом.');
    this._applying = true;
    try {
      installRoomCatalog({ domainId: p.domainId, domainSnapshot: p.domainSnapshot, stages: [p] });
      const taskPayload = this._task(p);
      const old = p.artifact?.snapshot?.answer || {};
      const starter = p.exerciseId?.startsWith('custom-') ? p.exerciseSnapshot?.starter ?? p.starter ?? '' : '';
      const answer = { ...old, notes: old.notes || '', startedAt: p.startedAt || null, finishedAt: p.finishedAt || null };
      if (this.lab === 'er') { answer.code = old.code ?? starter; answer.positions = old.positions || {}; }
      if (this.lab === 'sql') answer.sql = old.sql ?? '';
      if (this.lab === 'api') { answer.source = old.source ?? starter; answer.format = old.format || (/^\s*\{/.test(answer.source) ? 'json' : 'yaml'); }
      const state = { snapshot: { ...taskPayload, kind: { er: 'answer', sql: 'sql-answer', api: 'api-answer' }[this.lab], answer }, extra: p.artifact?.extra || null };
      const wasWritable = this.writable;
      this.role = p.role === 'candidate' ? 'candidate' : 'observer';
      if (Number.isFinite(p.serverNow)) this._offset = p.serverNow - Date.now();
      this.deadlineAt = Number.isFinite(p.deadlineAt) ? p.deadlineAt : null;
      this.writable = this.role === 'candidate' && p.readOnly === false && p.startedAt != null && p.finishedAt == null;
      const changed = !this._configured || JSON.stringify(this._taskPayload) !== JSON.stringify(taskPayload)
        || (this.lab === 'sql' && wasWritable !== this.writable);
      this._taskPayload = taskPayload; this._stageId = p.stageId; this._attempt = p.attempt;
      if (changed) await this.onLoad?.({ taskPayload, state, role: this.role });
      else await this.onRemote?.({ state, taskPayload, role: this.role });
      this._configured = true;
      this.updateMode(p);
      this._last = JSON.stringify(this.getState());
      this._resolve();
    } finally { this._applying = false; }
  }
  changed() {
    if (!this._ready || this._applying || !this.writable) return;
    clearTimeout(this._debounce); this._debounce = setTimeout(() => this._send(), 120);
  }
  _send(force = false, requestId) {
    if (!this._ready || this._applying || !this._configured) return;
    const artifact = this.getState(); const serialized = JSON.stringify(artifact);
    if (!force && (!this.writable || serialized === this._last)) return;
    this._last = serialized;
    parent.postMessage({ type: force ? 'lab:snapshot' : 'lab:change', artifact, stageId: this._stageId, attempt: this._attempt, ...(requestId ? { requestId } : {}) }, location.origin);
  }
  async flush() { clearTimeout(this._debounce); this._send(true); return true; }
}

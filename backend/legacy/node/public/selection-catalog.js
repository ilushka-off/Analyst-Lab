/** Per-page public selections. A changed identity invalidates pending reads too. */
import { fetchLabExercises } from './lab-catalog-client.js';

export class SelectionCatalog {
  constructor(read = fetchLabExercises) { this.read = read; this.rows = new Map(); this.pending = new Map(); this.generation = 0; }
  key(lab, domainId, context = '') { return JSON.stringify([context, lab, domainId]); }
  has(lab, domainId, context = '') { return this.rows.has(this.key(lab, domainId, context)); }
  get(lab, domainId, level, context = '') { return (this.rows.get(this.key(lab, domainId, context)) || []).filter(item => !level || item.level === level); }
  clear() {
    this.generation++;
    for (const request of this.pending.values()) request.controller.abort();
    this.pending.clear(); this.rows.clear();
  }
  async load(labs, domainId, { room, token, refresh = false } = {}) {
    const generation = this.generation;
    await Promise.all([...new Set(labs)].map(async lab => {
      const key = this.key(lab, domainId, room || '');
      if (!refresh && this.rows.has(key)) return;
      if (!this.pending.has(key)) {
        const controller = new AbortController();
        const request = { controller };
        request.promise = this.read(lab, { domainId, room, token, signal: controller.signal }).then(items => {
          if (generation === this.generation && !controller.signal.aborted) this.rows.set(key, items);
        }).finally(() => { if (this.pending.get(key) === request) this.pending.delete(key); });
        this.pending.set(key, request);
      }
      await this.pending.get(key).promise;
    }));
    if (generation !== this.generation) throw new Error('Учётная запись изменилась. Выберите задание заново.');
  }
}

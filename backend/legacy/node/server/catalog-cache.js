/** Only deterministic catalog data belongs here. User state and authorization never do. */
export class CatalogCache {
  constructor({ maxEntries = 384, ttlMs = 600000, now = () => Date.now() } = {}) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 10000 || !Number.isFinite(ttlMs) || ttlMs <= 0) throw new TypeError('Invalid catalog cache limits.');
    this.maxEntries = maxEntries; this.ttlMs = ttlMs; this.now = now; this.entries = new Map();
  }
  get(key, build) {
    if (typeof key !== 'string' || key.length > 1024) return build();
    const now = this.now(), found = this.entries.get(key);
    if (found && found.expiresAt > now) {
      this.entries.delete(key); this.entries.set(key, found);
      return structuredClone(found.value);
    }
    if (found) this.entries.delete(key);
    const value = build();
    if (value == null) return value;
    // Independent copies prevent a caller from changing the next user's rubric.
    this.entries.set(key, { value: structuredClone(value), expiresAt: now + this.ttlMs });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    return value;
  }
  clear() { this.entries.clear(); }
}
const catalogCache = new CatalogCache();
export function cachedCatalog(namespace, args, build) {
  if (args.some(value => value != null && typeof value !== 'string')) return build();
  return catalogCache.get(JSON.stringify([namespace, ...args.map(value => [typeof value, value ?? null])]), build);
}

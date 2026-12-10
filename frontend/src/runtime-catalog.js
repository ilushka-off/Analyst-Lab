/** Browser transport for the public runtime catalog; registry itself has no DOM/network. */
import { apiRequest } from './interview-client.js';
import { loadDeploymentPolicy } from './deployment-policy.js';
import { DOMAINS } from './domains.js';
import { installRuntimeCatalog, resetCatalogRegistry, subscribeCatalog, installRoomCatalog } from './catalog-registry.js';
let epoch = 0, pending, loaded = false, context = '';
export const getActiveDomains = () => [...DOMAINS];
export const subscribeRuntimeCatalog = subscribeCatalog;
export { installRoomCatalog };
export function resetRuntimeCatalog() { epoch++; pending = undefined; loaded = false; context = ''; resetCatalogRegistry(); }
export async function refreshRuntimeCatalog({ room, token, request = apiRequest } = {}) {
  const current = ++epoch;
  const query = room ? '?' + new URLSearchParams({ room }) : '';
  const nextContext = room || '';
  const work = request('/api/catalog' + query, { token }).then(data => {
    if (current !== epoch) return false;
    installRuntimeCatalog(data); loaded = true; context = nextContext; return true;
  });
  pending = work;
  try { return await work; } finally { if (pending === work) pending = undefined; }
}
export function ensureRuntimeCatalog(options = {}) {
  if (pending) return pending;
  if (loaded && context === (options.room || '')) return Promise.resolve(true);
  return refreshRuntimeCatalog(options);
}
/** Guest frames receive their scoped catalog in the parent configure message. */
export async function bootstrapRuntimeCatalog({ request } = {}) {
  if (typeof location === 'undefined') return;
  await loadDeploymentPolicy();
  const url = new URL(location.href);
  if (url.pathname.startsWith('/guest-lab/') || url.searchParams.get('embed') === '1') return;
  const room = url.searchParams.get('room');
  const token = new URLSearchParams(url.hash.slice(1)).get('access') || undefined;
  try { await ensureRuntimeCatalog({ room, token, ...(request ? { request } : {}) }); }
  catch (error) {
    // Existing work links contain public snapshots and can still be opened when a catalog read fails.
    console.warn('Каталог лабораторий недоступен:', error.message);
  }
}

if (typeof document !== 'undefined') document.addEventListener('account:logged-out', resetRuntimeCatalog);

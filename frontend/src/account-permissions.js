import { canShareAssignments } from './role-permissions.js';
import { bootstrapAccount, acknowledgeAccount } from './auth-client.js';
export { canShareAssignments } from './role-permissions.js';

export const sharingState = { user: null, loaded: false };
let lastAutomaticCheck = 0;
let requestGeneration = 0;
function apply(user) {
  sharingState.user = user ?? null; sharingState.loaded = true;
  acknowledgeAccount(sharingState.user);
  if (typeof document === 'undefined') return;
  const allowed = canShareAssignments(user);
  document.documentElement.dataset.canShare = String(allowed);
  if (!allowed) for (const dialog of document.querySelectorAll('dialog[data-share-action]')) {
    if (dialog.open) dialog.close();
    for (const input of dialog.querySelectorAll('input[readonly]')) input.value = '';
  }
  document.dispatchEvent(new CustomEvent('sharing-permissions', { detail: { user: sharingState.user, allowed } }));
}
export async function refreshSharingPermissions({ force = false, loadAccount = bootstrapAccount } = {}) {
  const generation = ++requestGeneration;
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 5000);
  try {
    const body = await loadAccount({ force, signal: controller.signal });
    if (generation !== requestGeneration) throw new Error('Проверка прав обновилась. Повторите действие.');
    apply(body.user); return body.user ?? null;
  } catch (error) {
    if (generation === requestGeneration) {
      if ([401,403].includes(error.status)) apply(null);
      else if(typeof document!=='undefined') document.documentElement.dataset.canShare='false';
    }
    throw error;
  }
  finally { clearTimeout(timer); }
}
export async function requireSharingPermission(options) {
  const user = await refreshSharingPermissions(options);
  if (!canShareAssignments(user)) {
    const error = new Error(user ? 'Создавать задания и делиться ссылками могут собеседующий, преподаватель и администратор.' : 'Войдите как собеседующий, преподаватель или администратор, чтобы поделиться заданием.');
    error.status = user ? 403 : 401; throw error;
  }
  return user;
}
function automaticCheck() {
  if (typeof document === 'undefined' || document.visibilityState === 'hidden' || Date.now() - lastAutomaticCheck < 1000) return;
  lastAutomaticCheck = Date.now(); void refreshSharingPermissions({ force: true }).catch(() => {});
}
if (typeof document !== 'undefined') {
  document.documentElement.dataset.canShare = 'false';
  automaticCheck();
  globalThis.addEventListener?.('focus', automaticCheck);
  globalThis.addEventListener?.('pageshow', automaticCheck);
  globalThis.addEventListener?.('analyst:auth-change', () => void refreshSharingPermissions().catch(() => {}));
  document.addEventListener('visibilitychange', automaticCheck);
}

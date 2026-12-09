import { canShareAssignments } from './role-permissions.js';
export { canShareAssignments } from './role-permissions.js';

export const sharingState = { user: null, loaded: false };
let lastAutomaticCheck = 0;
let requestGeneration = 0;
function apply(user) {
  sharingState.user = user ?? null; sharingState.loaded = true;
  if (typeof document === 'undefined') return;
  const allowed = canShareAssignments(user);
  document.documentElement.dataset.canShare = String(allowed);
  if (!allowed) for (const dialog of document.querySelectorAll('dialog[data-share-action]')) {
    if (dialog.open) dialog.close();
    for (const input of dialog.querySelectorAll('input[readonly]')) input.value = '';
  }
  document.dispatchEvent(new CustomEvent('sharing-permissions', { detail: { user: sharingState.user, allowed } }));
}
export async function refreshSharingPermissions() {
  const generation = ++requestGeneration;
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch('/api/account/me', { credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error('Не удалось проверить права учётной записи.');
    const body = await response.json();
    if (generation !== requestGeneration) throw new Error('Проверка прав обновилась. Повторите действие.');
    apply(body.user); return body.user ?? null;
  } catch (error) { if (generation === requestGeneration) apply(null); throw error; }
  finally { clearTimeout(timer); }
}
export async function requireSharingPermission() {
  const user = await refreshSharingPermissions();
  if (!canShareAssignments(user)) {
    const error = new Error(user ? 'Создавать задания и делиться ссылками могут преподаватель и администратор.' : 'Войдите как преподаватель или администратор, чтобы поделиться заданием.');
    error.status = user ? 403 : 401; throw error;
  }
  return user;
}
function automaticCheck() {
  if (typeof document === 'undefined' || document.visibilityState === 'hidden' || Date.now() - lastAutomaticCheck < 1000) return;
  lastAutomaticCheck = Date.now(); void refreshSharingPermissions().catch(() => {});
}
if (typeof document !== 'undefined') {
  document.documentElement.dataset.canShare = 'false';
  automaticCheck();
  globalThis.addEventListener?.('focus', automaticCheck);
  globalThis.addEventListener?.('pageshow', automaticCheck);
  document.addEventListener('visibilitychange', automaticCheck);
}

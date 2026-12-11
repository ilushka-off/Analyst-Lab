/** Public installation capabilities. Saved documents keep all laboratory metadata. */
let policy = Object.freeze({ profile: 'full', customer: true, media: true, plantuml: true, xlsx: true }), pending;
export const deploymentPolicy = () => policy;
export const labAvailable = lab => lab !== 'customer' || policy.customer;
export const availableModules = modules => modules.filter(item => labAvailable(item.id));
export const availableProfile = stages => stages.filter(([lab]) => labAvailable(lab));
export function installDeploymentPolicy(value) {
  if (!value || typeof value !== 'object' || typeof value.registrationEnabled !== 'boolean') throw new Error('Некорректные настройки приложения.');
  if (value.deploymentProfile == null) policy = Object.freeze({ profile: 'full', customer: true, media: true, plantuml: true, xlsx: true });
  else {
    if (!['pilot', 'public'].includes(value.deploymentProfile) || value.registrationEnabled !== false || value.capabilities?.customer !== false || value.capabilities?.media !== false || (value.deploymentProfile === 'public' ? (value.capabilities?.plantuml !== false || value.capabilities?.xlsx !== false) : value.capabilities?.plantuml != null && value.capabilities.plantuml !== true)) throw new Error('Некорректные настройки возможностей приложения.');
    policy = Object.freeze({ profile: value.deploymentProfile, customer: false, media: false, plantuml: value.deploymentProfile !== 'public', xlsx: value.deploymentProfile !== 'public' });
  }
  return policy;
}
export function resetDeploymentPolicy() { policy = Object.freeze({ profile: 'full', customer: true, media: true, plantuml: true, xlsx: true }); pending = undefined; }
function renderDeploymentNotice() {
  const existing = document.getElementById('deploymentNotice');
  // Policy loads before the embedded editor adapter adds its CSS marker. The
  // parent interview already displays the installation notice above its frame.
  const embedded = new URLSearchParams(location.search || '').get('embed') === '1'
    || typeof window !== 'undefined' && window.parent !== window
    || document.documentElement?.classList?.contains('interview-embedded')
    || document.body?.classList?.contains('is-embedded');
  // Laboratory pages size their editor from the viewport. An extra body row
  // consumes that space; the long installation notice belongs to the hub.
  const noticeHost = document.body?.classList?.contains('learning-body')
    || document.body?.classList?.contains('interview-body');
  if (embedded || !noticeHost || policy.profile === 'full') { existing?.remove(); return; }
  // Never insert after a nested editor header or an arbitrary first body child.
  const header = document.querySelector('body > header');
  const main = document.querySelector('body > main');
  if (!header && !main) { existing?.remove(); return; }
  const notice = existing || document.createElement('p');
  notice.setAttribute('id', 'deploymentNotice'); notice.setAttribute('class', 'deployment-notice'); notice.setAttribute('role', 'status');
  notice.removeAttribute('style');
  notice.textContent = policy.profile === 'public' ? 'Нейросеть, загрузка учебных материалов и предпросмотр PlantUML временно недоступны. Код диаграмм можно сохранять и скачивать. Импорт заданий доступен в JSON и CSV.' : policy.profile === 'pilot' ? 'Пилот: нейросеть и загрузка учебных материалов отключены. Остальные тренировки доступны.' : 'Настройки возможностей временно недоступны. Customer Lab и визуализация PlantUML пока отключены.';
  if (header) header.after(notice); else main.before(notice);
}
export function loadDeploymentPolicy({ request = globalThis.fetch } = {}) {
  if (typeof location === 'undefined' || typeof document === 'undefined') return Promise.resolve(policy);
  if (pending) return pending;
  pending = (async () => {
    try {
      const response = await request('/api/account/config', { credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error('Настройки возможностей временно недоступны.');
      installDeploymentPolicy(await response.json());
    } catch (error) {
      policy = Object.freeze({ profile: 'unknown', customer: false, media: false, plantuml: false, xlsx: false });
      console.warn('Настройки возможностей недоступны:', error.message);
    }
    renderDeploymentNotice();
    return policy;
  })();
  return pending;
}

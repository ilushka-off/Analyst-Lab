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
    if (typeof document !== 'undefined' && policy.profile !== 'full') {
      const existing = document.getElementById('deploymentNotice');
      const notice = existing || document.createElement('p'); notice.id = 'deploymentNotice'; notice.setAttribute('role', 'status');
      notice.textContent = policy.profile === 'public' ? 'Нейросеть, загрузка учебных материалов и предпросмотр PlantUML временно недоступны. Код диаграмм можно сохранять и скачивать. Импорт заданий доступен в JSON и CSV.' : policy.profile === 'pilot' ? 'Пилот: нейросеть и загрузка учебных материалов отключены. Остальные тренировки доступны.' : 'Настройки возможностей временно недоступны. Customer Lab и визуализация PlantUML пока отключены.';
      if (!existing) { notice.style.cssText = 'margin:16px 24px;padding:12px 16px;border:1px solid #d8dfe8;border-radius:8px;line-height:1.5'; (document.querySelector('header') || document.body.firstElementChild)?.after(notice); }
    }
    return policy;
  })();
  return pending;
}

/** Public installation capabilities. Saved documents keep all laboratory metadata. */
let policy = Object.freeze({ profile: 'full', customer: true, media: true }), pending;
export const deploymentPolicy = () => policy;
export const labAvailable = lab => lab !== 'customer' || policy.customer;
export const availableModules = modules => modules.filter(item => labAvailable(item.id));
export const availableProfile = stages => stages.filter(([lab]) => labAvailable(lab));
export function installDeploymentPolicy(value) {
  if (!value || typeof value !== 'object' || typeof value.registrationEnabled !== 'boolean') throw new Error('Некорректные настройки приложения.');
  if (value.deploymentProfile == null) policy = Object.freeze({ profile: 'full', customer: true, media: true });
  else {
    if (value.deploymentProfile !== 'pilot' || value.registrationEnabled !== false || value.capabilities?.customer !== false || value.capabilities?.media !== false) throw new Error('Некорректные настройки пилота.');
    policy = Object.freeze({ profile: 'pilot', customer: false, media: false });
  }
  return policy;
}
export function resetDeploymentPolicy() { policy = Object.freeze({ profile: 'full', customer: true, media: true }); pending = undefined; }
export function loadDeploymentPolicy({ request = globalThis.fetch } = {}) {
  if (typeof location === 'undefined' || typeof document === 'undefined') return Promise.resolve(policy);
  if (pending) return pending;
  pending = (async () => {
    try {
      const response = await request('/api/account/config', { credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error('Настройки возможностей временно недоступны.');
      installDeploymentPolicy(await response.json());
    } catch (error) {
      policy = Object.freeze({ profile: 'unknown', customer: false, media: false });
      console.warn('Настройки возможностей недоступны:', error.message);
    }
    if (typeof document !== 'undefined' && policy.profile !== 'full') {
      const existing = document.getElementById('deploymentNotice');
      const notice = existing || document.createElement('p'); notice.id = 'deploymentNotice'; notice.setAttribute('role', 'status');
      notice.textContent = policy.profile === 'pilot' ? 'Пилот: нейросеть и загрузка учебных материалов отключены. Остальные тренировки доступны.' : 'Настройки возможностей временно недоступны. Customer Lab пока отключён.';
      if (!existing) { notice.style.cssText = 'margin:16px 24px;padding:12px 16px;border:1px solid #d8dfe8;border-radius:8px;line-height:1.5'; (document.querySelector('header') || document.body.firstElementChild)?.after(notice); }
    }
    return policy;
  })();
  return pending;
}

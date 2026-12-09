import { apiRequest } from './interview-client.js';
import { refreshSharingPermissions, sharingState } from './account-permissions.js';

// Account actions belong to the outer page. An embedded editor must never
// replace the account or navigate its parent while somebody is writing.
if (window.parent === window && !new URLSearchParams(location.search).has('embed')) {
  const header = document.querySelector('.topbar, .interview-header');
  if (header && !header.querySelector('[data-account-logout]')) {
    const host = document.createElement('div'); host.className = 'account-actions'; host.hidden = true;
    const button = document.createElement('button'); button.type = 'button';
    button.className = 'button outline account-logout'; button.textContent = 'Выйти';
    button.setAttribute('data-account-logout', ''); button.setAttribute('aria-label', 'Выйти из аккаунта');
    const status = document.createElement('span'); status.className = 'account-action-status'; status.setAttribute('role', 'status');
    host.append(button, status); (header.querySelector('.top-actions') || header).append(host);
    const synchronize = () => {
      host.hidden = !sharingState.user;
      button.title = sharingState.user ? 'Выйти из аккаунта: ' + (sharingState.user.name || sharingState.user.email) : '';
    };
    document.addEventListener('sharing-permissions', synchronize); synchronize();
    button.addEventListener('click', async () => {
      if (button.disabled) return;
      button.disabled = true; status.textContent = '';
      try {
        const work = [];
        document.dispatchEvent(new CustomEvent('account:before-logout', { detail: { waitUntil: promise => work.push(Promise.resolve(promise)) } }));
        await Promise.all(work);
        await apiRequest('/api/account/logout', { method: 'POST', body: {} });
        // Never clear coursework or theme storage when ending the login session.
        document.dispatchEvent(new CustomEvent('account:logged-out'));
        location.replace('/learning?notice=logged-out');
      } catch (error) {
        status.textContent = error.message || 'Не удалось выйти. Повторите попытку.';
        button.disabled = false;
      }
    });
    if (!sharingState.loaded) void refreshSharingPermissions().catch(() => {});
  }
}

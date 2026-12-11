// Keep workspace navigation separate from occasional task actions. Moving the
// existing controls preserves their listeners, permissions and disabled state.
export function compactLabHeader() {
  if (window.parent !== window || new URLSearchParams(location.search).get('embed') === '1') return;
  const header = document.querySelector('.topbar');
  if (!header || document.body.classList.contains('er-body')) return;
  const actions = header.querySelector('.top-actions');
  if (!actions || actions.querySelector('.lab-actions-menu')) return;
  const details = document.createElement('details'); details.className = 'lab-actions-menu';
  const summary = document.createElement('summary'); summary.className = 'button outline';
  summary.setAttribute('aria-label', 'Действия лаборатории'); summary.title = 'Действия лаборатории';
  const label = document.createElement('span'); label.className = 'lab-actions-label'; label.textContent = 'Действия';
  const icon = document.createElement('span'); icon.className = 'lab-actions-icon'; icon.setAttribute('aria-hidden', 'true'); icon.textContent = '⋯';
  summary.append(label, icon);
  const menu = document.createElement('div'); menu.className = 'lab-actions-content';
  menu.setAttribute('data-live-actions', ''); menu.setAttribute('data-lab-actions', '');
  const controls = Array.from(actions.children).filter(control => control.matches('button,a'));
  for (const control of controls) menu.append(control);
  // When syntax lives in the workbench, this menu can contain only sharing
  // actions. Hide the whole menu through the existing permission CSS too.
  if (controls.length && controls.every(control => control.hasAttribute('data-share-action'))) details.setAttribute('data-share-action', '');
  details.append(summary, menu); actions.append(details); header.classList.add('compact-lab-header');
  document.addEventListener('click', event => { if (!details.contains(event.target) || event.target.closest('button,a')) details.open = false; });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && details.open && !document.querySelector('dialog[open]')) { details.open = false; summary.focus(); }
  });
}

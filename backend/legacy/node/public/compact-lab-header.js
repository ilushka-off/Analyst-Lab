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
  summary.setAttribute('aria-label', 'Помощь и действия лаборатории'); summary.title = 'Помощь и действия лаборатории';
  const label = document.createElement('span'); label.className = 'lab-actions-label'; label.textContent = 'Действия';
  const icon = document.createElement('span'); icon.className = 'lab-actions-icon'; icon.setAttribute('aria-hidden', 'true'); icon.textContent = '⋯';
  summary.append(label, icon);
  const menu = document.createElement('div'); menu.className = 'lab-actions-content';
  menu.setAttribute('data-live-actions', ''); menu.setAttribute('data-lab-actions', '');
  for (const control of Array.from(actions.children)) if (control.matches('button,a')) menu.append(control);
  details.append(summary, menu); actions.append(details); header.classList.add('compact-lab-header');
  document.addEventListener('click', event => { if (!details.contains(event.target) || event.target.closest('button,a')) details.open = false; });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && details.open && !document.querySelector('dialog[open]')) { details.open = false; summary.focus(); }
  });
}

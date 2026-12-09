/* The preference belongs to this browser, independent of login and coursework. */
const theme = window.AnalystTheme;

if (theme) {
  const root = document.documentElement;
  const embedded = root.classList.contains('interview-embedded')
    || document.body.classList.contains('is-embedded')
    || new URLSearchParams(window.location.search).get('embed') === '1'
    || window.parent !== window;
  const header = document.querySelector('.topbar, .interview-header, .learning-header');
  let control = document.querySelector('[data-theme-control]');

  if (header && !control && !embedded) {
    const label = document.createElement('label');
    label.className = 'theme-control';
    label.setAttribute('data-theme-selector', '');
    const title = document.createElement('span');
    title.className = 'theme-control-label';
    title.textContent = 'Тема';
    control = document.createElement('select');
    control.setAttribute('data-theme-control', '');
    control.setAttribute('aria-label', 'Цветовая тема');
    for (const [value, text] of [['system', 'Системная'], ['light', 'Светлая'], ['dark', 'Тёмная']]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = text;
      control.append(option);
    }
    label.append(title, control);
    const actions = header.querySelector('.top-actions');
    if (actions) actions.prepend(label);
    else header.append(label);
    control.addEventListener('change', () => theme.set(control.value));
  }

  function synchronize(state) {
    if (control) control.value = state.preference;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', state.theme === 'dark' ? '#111827' : '#f7f8fc');
  }
  synchronize(theme.get());
  theme.subscribe(synchronize);
}

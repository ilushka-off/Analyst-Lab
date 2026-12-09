/** Presentation helpers shared by every page. They never persist answers or preferences. */
export function bindTabList(list) {
  const tabs = () => [...list.querySelectorAll('[role="tab"]')].filter(tab => !tab.hidden && !tab.disabled);
  const sync = () => {
    const available = tabs();
    const selected = available.find(tab => tab.getAttribute('aria-selected') === 'true') || available[0];
    for (const tab of list.querySelectorAll('[role="tab"]')) tab.tabIndex = tab === selected ? 0 : -1;
  };
  list.addEventListener('keydown', event => {
    if (event.defaultPrevented) return;
    const available = tabs(), index = available.indexOf(event.target);
    if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? available.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + available.length) % available.length;
    available[next].click(); available[next].focus(); sync();
  });
  list.addEventListener('click', () => sync());
  if (typeof MutationObserver !== 'undefined') new MutationObserver(sync).observe(list, { subtree: true, attributes: true, attributeFilter: ['hidden', 'aria-selected', 'disabled'], childList: true });
  sync();
}

/** Escape does not bubble out of an iframe. The outer CSS fullscreen fallback
 * needs an explicit same-origin keyboard listener, without consuming a child
 * dialog's Escape or changing the editor's Esc/Tab indentation behavior. */
export function bindFrameEscape(frame, canExit, onExit) {
  const documents = new WeakSet();
  const attach = () => {
    let child;
    try { child = frame.contentDocument; } catch { return; }
    if (!child || documents.has(child)) return;
    documents.add(child);
    child.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented || child.querySelector('dialog[open]')) return;
      queueMicrotask(() => {
        if (!event.defaultPrevented && !child.querySelector('dialog[open]') && canExit()) onExit();
      });
    });
  };
  frame.addEventListener('load', attach); attach();
}

export function mountPageAffordances(root = document) {
  root.querySelectorAll('[role="tablist"]').forEach(bindTabList);
  // The interview swaps between two mains. Resolve the visible destination at
  // activation so the same keyboard shortcut works in the catalog and a room.
  const skip = root.createElement('a');
  skip.className = 'skip-link'; skip.href = '#main-content'; skip.textContent = 'Перейти к содержимому';
  skip.addEventListener('click', event => {
    const main = [...root.querySelectorAll('main')].find(item => !item.hidden && !item.closest('[hidden]'));
    if (!main) return;
    event.preventDefault(); main.tabIndex = -1; main.focus(); main.scrollIntoView({ block: 'start' });
  });
  if (root.querySelector('main')) root.body.prepend(skip);
  for (const [buttonId, panelId] of [['briefToggle', 'briefPanel'], ['apiBriefToggle', 'apiBrief'], ['dbToggleBtn', 'databasePanel']]) {
    const button = root.getElementById(buttonId), panel = root.getElementById(panelId);
    if (!button || !panel) continue;
    const sync = () => button.setAttribute('aria-expanded', String(panel.classList.contains('visible')));
    if (typeof MutationObserver !== 'undefined') new MutationObserver(sync).observe(panel, { attributes: true, attributeFilter: ['class'] });
    button.addEventListener('click', () => queueMicrotask(() => {
      sync();
      if (panel.classList.contains('visible')) { panel.tabIndex = -1; panel.focus(); }
    }));
    panel.addEventListener('keydown', event => {
      if (event.key === 'Escape' && panel.classList.contains('visible')) {
        event.preventDefault(); panel.classList.remove('visible'); sync(); button.focus();
      }
    });
  }
}

if (typeof document !== 'undefined') mountPageAffordances();

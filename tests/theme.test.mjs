import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { rewriteEntryHtml } from '../frontend/build.mjs';

const source = await readFile(new URL('../frontend/src/theme-bootstrap.js', import.meta.url), 'utf8');
const controller = await readFile(new URL('../frontend/src/theme.js', import.meta.url), 'utf8');
const key = 'analyst.theme.v1';

class Element {
  constructor(tagName = 'div') { this.tagName = tagName; this.attributes = {}; this.children = []; this.style = {}; this.listeners = {}; this.className = ''; this.value = ''; this.classList = { contains: name => this.className.split(' ').includes(name) }; }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name]; }
  append(...children) { this.children.push(...children); for (const child of children) child.parentElement = this; }
  prepend(...children) { this.children.unshift(...children); for (const child of children) child.parentElement = this; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  querySelector() { return this.actions || null; }
}
function browser({ stored = null, dark = false, blocked = false, quota = false, parent = null, crossOrigin = false, noMedia = false, header = true, embedded = false } = {}) {
  const values = new Map([['sql:draft', 'SELECT 42;'], ['learning:progress', '{"lesson":7}'], ['editor:autoformat', 'false']]);
  if (stored !== null) values.set(key, stored);
  const writes = [], callbacks = new Map(), osCallbacks = [], events = [];
  const storage = {
    getItem: name => values.get(name) ?? null,
    setItem(name, value) { if (quota) throw new Error('QuotaExceeded'); writes.push([name, value]); values.set(name, value); },
    clear() { throw new Error('Theme must never clear student data'); },
    removeItem() { throw new Error('Theme must never remove student data'); }
  };
  const root = new Element('html'), meta = new Element('meta'), body = new Element('body'), bar = header ? new Element('header') : null;
  if (bar) { bar.className = 'topbar'; bar.actions = new Element(); bar.append(bar.actions); }
  if (embedded) { root.className = 'interview-embedded'; body.className = 'is-embedded'; }
  function findControl(node) { if (!node) return null; if ('data-theme-control' in node.attributes) return node; for (const child of node.children) { const result = findControl(child); if (result) return result; } return null; }
  const document = { documentElement: root, body, createElement: tag => new Element(tag), querySelector(selector) {
    if (selector === 'meta[name="theme-color"]') return meta;
    if (selector === '[data-theme-control]') return findControl(bar);
    if (selector.includes('.topbar')) return bar;
    return null;
  } };
  const media = { matches: dark, addEventListener(_, fn) { osCallbacks.push(fn); } };
  const window = {
    location: { origin: 'http://localhost:8082', search: embedded ? '?embed=1' : '' },
    matchMedia() { if (noMedia) throw new Error('Unavailable'); return media; },
    addEventListener(name, fn) { if (!callbacks.has(name)) callbacks.set(name, []); callbacks.get(name).push(fn); },
    dispatchEvent(event) { events.push(event); for (const fn of callbacks.get(event.type) || []) fn(event); }
  };
  Object.defineProperty(window, 'localStorage', { get() { if (blocked) throw new Error('SecurityError'); return storage; } });
  if (crossOrigin) {
    window.parent = { get location() { throw new Error('Cross-origin'); } };
  } else window.parent = parent || window;
  class CustomEvent { constructor(type, options) { this.type = type; this.detail = options.detail; } }
  const context = vm.createContext({ window, document, CustomEvent, URLSearchParams });
  vm.runInContext(source, context);
  const fire = (name, event = {}) => { for (const fn of callbacks.get(name) || []) fn(event); };
  return { window, root, meta, body, bar, storage, values, writes, events, fire,
    api: window.AnalystTheme,
    os(next) { media.matches = next; for (const fn of osCallbacks) fn({ matches: next }); },
    controller() { vm.runInContext(`(function () { ${controller}\n}());`, context); },
    control() { return findControl(bar); }
  };
}
function state(page) { return { ...page.api.get() }; }

test('all six entries resolve the preference synchronously before CSS, including versioned builds', async () => {
  const names = new Set(['theme-bootstrap.js', 'theme.js', 'theme.css']);
  for (const name of ['index', 'sql', 'api', 'lab', 'interview', 'learning']) {
    const html = await readFile(new URL(`../frontend/src/${name}.html`, import.meta.url), 'utf8');
    const head = html.slice(0, html.indexOf('</head>'));
    const scripts = [...head.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/g)].map(match => match[0]);
    const bootstrap = scripts.filter(tag => tag.includes('theme-bootstrap.js'));
    assert.equal(bootstrap.length, 1, name);
    assert.match(bootstrap[0], /^<script src="\.\/theme-bootstrap\.js"><\/script>$/);
    assert.ok(head.indexOf(bootstrap[0]) < head.indexOf('rel="stylesheet"'), name);
    assert.ok(head.indexOf('theme.css') > head.lastIndexOf('rel="stylesheet"'), name);
    const built = rewriteEntryHtml(html, name + '.html', names, '/assets/test-build');
    for (const asset of names) assert.ok(built.includes('/assets/test-build/' + asset), `${name}: ${asset}`);
  }
});
test('the first paint honors a saved theme before a body or controller exists', () => {
  const page = browser({ stored: 'dark', dark: false, header: false });
  assert.deepEqual(state(page), { preference: 'dark', theme: 'dark' });
  assert.equal(page.root.getAttribute('data-theme'), 'dark');
  assert.equal(page.root.getAttribute('data-theme-preference'), 'dark');
  assert.equal(page.root.style.colorScheme, 'dark');
  assert.deepEqual(page.writes, []);
});
test('new browsers follow the OS and older/restricted media APIs fall back to light', () => {
  assert.deepEqual(state(browser({ dark: true })), { preference: 'system', theme: 'dark' });
  assert.deepEqual(state(browser({ dark: true, noMedia: true })), { preference: 'system', theme: 'light' });
});
test('OS changes follow system preference and never override an explicit choice', () => {
  const page = browser();
  page.os(true);
  assert.equal(page.api.get().theme, 'dark');
  page.api.set('light');
  page.os(false); page.os(true);
  assert.deepEqual(state(page), { preference: 'light', theme: 'light' });
  page.api.set('system');
  assert.equal(page.api.get().theme, 'dark');
});
test('theme changes preserve student work, progress, and independent editor settings', () => {
  const page = browser();
  const original = [...page.values];
  for (const preference of ['dark', 'light', 'system']) page.api.set(preference);
  assert.deepEqual([...page.values].filter(([name]) => name !== key), original);
  assert.deepEqual(page.writes.map(([name]) => name), [key, key, key]);
});
test('invalid saved preferences fall back safely, and invalid API values do not change state or storage', () => {
  const page = browser({ stored: '{"theme":"dark"}', dark: true });
  assert.deepEqual(state(page), { preference: 'system', theme: 'dark' });
  for (const value of ['sepia', null, undefined, {}, true]) page.api.set(value);
  assert.deepEqual(page.writes, []);
  assert.equal(page.values.get(key), '{"theme":"dark"}');
  assert.deepEqual(state(page), { preference: 'system', theme: 'dark' });
});
test('blocked storage and quota failures keep a working theme and retain the page choice on bfcache restore', () => {
  for (const options of [{ blocked: true }, { quota: true }]) {
    const page = browser(options);
    assert.doesNotThrow(() => page.api.set('dark'));
    page.fire('pageshow', { persisted: true });
    assert.deepEqual(state(page), { preference: 'dark', theme: 'dark' });
  }
});
test('cross-tab updates use only the theme key and do not write back or restore drafts', () => {
  const page = browser();
  const original = [...page.values];
  page.fire('storage', { key: 'sql:draft', newValue: 'dark' });
  assert.equal(page.api.get().theme, 'light');
  page.fire('storage', { key, newValue: 'dark', storageArea: page.storage });
  assert.deepEqual(state(page), { preference: 'dark', theme: 'dark' });
  assert.equal(page.events.length, 1);
  assert.deepEqual(page.writes, []);
  assert.deepEqual([...page.values], original);
  page.fire('storage', { key, newValue: 'light', storageArea: {} });
  assert.equal(page.api.get().theme, 'dark');
});
test('removing the preference in another tab returns to system, while a blocked read does not break events', () => {
  const page = browser({ stored: 'dark' });
  page.fire('storage', { key, newValue: null });
  assert.deepEqual(state(page), { preference: 'system', theme: 'light' });
  const restricted = browser({ blocked: true });
  restricted.fire('storage', { key, newValue: 'dark' });
  assert.equal(restricted.api.get().theme, 'dark');
});
test('subscriptions report actual transitions, isolate listener failures, and can be removed', () => {
  const page = browser();
  let calls = 0;
  page.api.subscribe(() => { throw new Error('broken renderer'); });
  const remove = page.api.subscribe(next => { assert.ok(Object.isFrozen(next)); calls++; });
  page.api.set('light'); // preference changed even though the resolved theme stayed light.
  page.api.set('light');
  assert.equal(calls, 1);
  assert.equal(page.events[0].type, 'analyst:theme-change');
  assert.deepEqual({ ...page.events[0].detail }, { preference: 'light', theme: 'light' });
  remove(); page.api.set('dark');
  assert.equal(calls, 1);
});
test('same-origin embedded editors inherit and follow their parent even with storage disabled', () => {
  const parent = browser({ blocked: true });
  parent.api.set('dark');
  const child = browser({ parent: parent.window, blocked: true, embedded: true });
  assert.equal(child.api.get().theme, 'dark');
  parent.api.set('light');
  assert.equal(child.api.get().theme, 'light');
  child.api.set('dark');
  assert.equal(parent.api.get().theme, 'dark');
  assert.equal(child.api.get().theme, 'dark');
  child.controller();
  assert.equal(child.control(), null);
});
test('cross-origin hosts cannot read or set the page preference', () => {
  const page = browser({ crossOrigin: true, dark: true });
  assert.deepEqual(state(page), { preference: 'system', theme: 'dark' });
  assert.doesNotThrow(() => page.api.set('light'));
  assert.equal(page.api.get().theme, 'light');
});
test('bfcache restore rechecks browser/OS changes without updating any work', () => {
  const page = browser();
  page.values.set(key, 'dark');
  page.fire('pageshow', { persisted: true });
  assert.equal(page.api.get().theme, 'dark');
  assert.deepEqual(page.writes, []);
});
test('the header control is labelled, compact, idempotent and outside learning/editor forms', () => {
  const page = browser();
  page.controller(); page.controller();
  const control = page.control();
  assert.equal(control.getAttribute('aria-label'), 'Цветовая тема');
  assert.equal(control.parentElement.children[0].textContent, 'Тема');
  assert.deepEqual(control.children.map(option => [option.value, option.textContent]), [['system', 'Системная'], ['light', 'Светлая'], ['dark', 'Тёмная']]);
  assert.equal(control.value, 'system');
  assert.equal(page.bar.actions.children.length, 1);
  assert.equal(control.parentElement.parentElement.parentElement, page.bar);
  control.value = 'dark'; control.listeners.change[0]();
  assert.equal(page.api.get().theme, 'dark');
  page.api.set('light');
  assert.equal(control.value, 'light');
  assert.equal(page.meta.getAttribute('content'), '#f7f8fc');
});

test('semantic text, status, code, focus and control boundaries meet their contrast targets in both themes', async () => {
  const css = await readFile(new URL('../frontend/src/theme.css', import.meta.url), 'utf8');
  const luminance = hex => {
    const rgb = hex.slice(1).match(/../g).map(value => parseInt(value, 16) / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
  };
  const ratio = (a, b) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
  for (const theme of ['light', 'dark']) {
    const block = css.match(new RegExp(`html\\[data-theme="${theme}"\\] \\{([^}]+)\\}`))[1];
    const tokens = Object.fromEntries([...block.matchAll(/--theme-([\w-]+):\s*(#[\da-f]{6});/g)].map(match => [match[1], match[2]]));
    for (const surface of ['page', 'panel', 'panel-alt', 'input']) {
      for (const text of ['text', 'muted', 'accent']) assert.ok(ratio(tokens[text], tokens[surface]) >= 4.5, `${theme}: ${text} on ${surface}`);
      assert.ok(ratio(tokens.focus, tokens[surface]) >= 3, `${theme}: focus on ${surface}`);
    }
    assert.ok(ratio(tokens['control-border'], tokens.input) >= 3, `${theme}: input boundary`);
    assert.ok(ratio(tokens['control-border'], tokens.panel) >= 3, `${theme}: button boundary`);
    assert.ok(ratio(tokens['on-accent'], tokens.accent) >= 4.5, `${theme}: primary button`);
    for (const status of ['success', 'warning', 'danger']) assert.ok(ratio(tokens[status], tokens[status + '-bg']) >= 4.5, `${theme}: ${status}`);
    for (const text of ['text', 'muted', 'keyword', 'type', 'string', 'number']) for (const surface of ['bg', 'toolbar']) {
      assert.ok(ratio(tokens['code-' + text], tokens['code-' + surface]) >= 4.5, `${theme}: code ${text} on ${surface}`);
    }
  }
});

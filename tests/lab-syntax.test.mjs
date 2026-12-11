import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { DOMParser } from '@xmldom/xmldom';
import { compactLabHeader } from '../frontend/src/compact-lab-header.js';

const entries = [
  ['index', 'app', ['helpBtn', 'diagramHelpBtn'], 'helpDialog', 'openDialog'],
  ['sql', 'sql-app', ['sqlHelpBtn'], 'sqlHelpDialog', 'dialog'],
  ['api', 'api-app', ['apiHelpBtn', 'apiPreviewHelpBtn'], 'apiHelpDialog', 'dialog'],
  ['lab', 'lab-app', ['labHelp'], 'labHelpDialog', null],
];
const parse = source => new DOMParser({ onError() {} }).parseFromString(source, 'text/html');

test('all four lab shells expose syntax buttons in the workbench, outside hidden navigation and edit-only controls', async () => {
  for (const [entry, , ids, dialogId] of entries) {
    const doc = parse(await readFile(new URL('../frontend/src/' + entry + '.html', import.meta.url), 'utf8'));
    const all = [...doc.getElementsByTagName('*')];
    const targets = all.filter(node => node.hasAttribute('data-lab-syntax'));
    assert.deepEqual(targets.map(node => node.getAttribute('id')).sort(), [...ids].sort(), entry);
    assert.equal(doc.getElementById(dialogId)?.tagName.toLowerCase(), 'dialog', entry);
    for (const id of ids) {
      const button = doc.getElementById(id);
      assert.equal(all.filter(node => node.getAttribute('id') === id).length, 1, id);
      assert.equal(button.tagName.toLowerCase(), 'button');
      assert.equal(button.textContent.trim(), 'Синтаксис');
      assert.equal(button.getAttribute('type'), 'button');
      assert.equal(button.getAttribute('aria-haspopup'), 'dialog');
      assert.equal(button.getAttribute('aria-controls'), dialogId);
      for (let node = button; node?.nodeType === 1; node = node.parentNode) {
        assert.notEqual(node.tagName.toLowerCase(), 'header', id + ': embedded mode hides the header');
        assert.equal(node.hasAttribute('disabled'), false, id + ': help is available before start and for observers');
        assert.equal(node.hasAttribute('data-share-action'), false, id + ': help does not require sharing permission');
        assert.doesNotMatch(node.getAttribute('class') || '', /(?:^|\s)(?:sa-source-panel|er-workspace-heading|is-hidden|lab-actions-content)(?:\s|$)/, id);
      }
    }
  }
});

test('each ER, SQL and API syntax trigger opens the existing help dialog without invoking editor actions', async () => {
  for (const [, controller, ids, dialogId, method] of entries.filter(item => item[4])) {
    const source = await readFile(new URL('../frontend/src/' + controller + '.js', import.meta.url), 'utf8');
    const buttons = new Map(), opened = [];
    for (const id of ids) buttons.set(id, { addEventListener(name, handler) { assert.equal(name, 'click'); this.click = handler; } });
    const context = vm.createContext({ $: id => { assert(buttons.has(id), 'unexpected editor control'); return buttons.get(id); }, [method]: id => opened.push(id) });
    for (const id of ids) {
      const line = source.split('\n').find(value => value.startsWith("$('" + id + "').addEventListener('click'"));
      assert(line, id + ': missing dialog listener');
      vm.runInContext(line, context); buttons.get(id).click();
      assert.equal(opened.at(-1), dialogId);
    }
    assert.equal(opened.length, ids.length);
  }
});

function headerDocument(mixed) {
  const doc = parse('<html><body><header class="topbar"><div class="top-actions"><button id="share" data-share-action="" disabled="">Share</button>' + (mixed ? '<button id="public">Public action</button>' : '') + '</div></header></body></html>');
  const children = node => [...node.childNodes].filter(item => item.nodeType === 1);
  function decorate(node) {
    Object.defineProperty(node, 'children', { get: () => children(node) });
    Object.defineProperty(node, 'className', { get: () => node.getAttribute('class') || '', set: value => node.setAttribute('class', value) });
    node.classList = { contains: value => node.className.split(/\s+/).includes(value), add: value => { node.className += ' ' + value; } };
    node.append = (...items) => items.forEach(item => node.appendChild(item));
    node.matches = selector => selector === 'button,a' && ['button', 'a'].includes(node.tagName.toLowerCase());
    node.querySelector = selector => [...node.getElementsByTagName('*')].find(item => item.classList.contains(selector.slice(1))) || null;
    return node;
  }
  for (const node of [...doc.getElementsByTagName('*')]) decorate(node);
  const create = doc.createElement.bind(doc); doc.createElement = name => decorate(create(name));
  doc.body = doc.getElementsByTagName('body')[0];
  doc.querySelector = selector => [...doc.getElementsByTagName('*')].find(item => item.classList.contains(selector.slice(1))) || null;
  doc.addEventListener = () => {};
  return doc;
}

test('compacting only privileged actions keeps the permission boundary on the entire menu and preserves existing controls', () => {
  const previous = Object.fromEntries(['window', 'location', 'document'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    for (const mixed of [false, true]) {
      const doc = headerDocument(mixed), win = {}; win.parent = win;
      globalThis.window = win; globalThis.location = { search: '' }; globalThis.document = doc;
      const share = doc.getElementById('share'); share.existingListener = () => {};
      compactLabHeader();
      const menu = doc.querySelector('.lab-actions-menu');
      assert(menu); assert.equal(menu.hasAttribute('data-share-action'), !mixed);
      assert.strictEqual(doc.getElementById('share'), share, 'controls are moved, never cloned');
      assert.equal(share.hasAttribute('disabled'), true);
      assert.equal(typeof share.existingListener, 'function');
      compactLabHeader();
      assert.equal([...doc.getElementsByTagName('details')].length, 1, 'repeated setup is idempotent');
    }
  } finally {
    for (const [key, descriptor] of Object.entries(previous)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
  }
});

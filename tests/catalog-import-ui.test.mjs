import test from 'node:test';
import assert from 'node:assert/strict';
import { installDeploymentPolicy, resetDeploymentPolicy } from '../frontend/src/deployment-policy.js';
import { mountCatalogImport } from '../frontend/src/catalog-import.js';

/** Small native-event DOM fixture: assertions observe rendered state and API effects. */
class Element extends EventTarget {
  constructor(tag = 'div') { super(); this.tagName = tag.toUpperCase(); this.children = []; this.attributes = new Map(); this.value = ''; this.files = []; this.disabled = false; this.hidden = false; this.ownText = ''; }
  set textContent(value) { this.ownText = String(value); this.children = []; }
  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.ownText = ''; this.children = [...children]; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
}
const walk = root => [root, ...root.children.flatMap(walk)];
const button = (root, text) => walk(root).find(item => item.tagName === 'BUTTON' && item.textContent === text);
const click = element => { assert.ok(element, 'button exists'); assert.equal(element.disabled, false, 'button is enabled'); element.dispatchEvent(new Event('click')); };
const settle = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const packageRow = (fields = {}) => ({ packageId: 'school-test-v1', packageHash: 'a'.repeat(64), version: 1, archived: false, domainCount: 0, exerciseCount: 1, ...fields });
const exercise = { id: 'custom-task', lab: 'requirements', domainId: 'bookstore', level: 'junior', title: 'Проверяемое задание', description: 'Сформулируйте правило и критерий приёмки.', minutes: 15, format: 'markdown', starter: '# Ответ\n', checklist: [] };

function fixture(t, { api: handle = async () => ({ packages: [] }), onChanged = async () => {} } = {}) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'document', previous); else delete globalThis.document; });
  const elements = new Map();
  const el = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  const templates = ['json', 'csv', 'xlsx'].map(format => { const item = new Element('button'); item.dataset = { catalogTemplate: format }; return item; });
  globalThis.document = { getElementById: el, createElement: tag => new Element(tag), querySelector: () => el('catalogImportFileLabel'), querySelectorAll: selector => selector === '[data-catalog-template]' ? templates : selector === '[data-catalog-template="xlsx"]' ? templates.filter(item => item.dataset.catalogTemplate === 'xlsx') : [] };
  let user = { id: 'admin-a', role: 'admin' };
  const calls = [];
  const api = async (path, request = {}) => {
    calls.push({ path, ...request });
    if (path.endsWith('/validate')) return { valid: true, preview: { packageId: 'school-test-v1', domains: [], exercises: [exercise], counts: { domains: 0, exercises: 1 } } };
    return handle(path, request);
  };
  const app = mountCatalogImport({ getUser: () => user, api, verifyIdentity: async () => {}, onChanged });
  return {
    app, el, calls, templates,
    async prepare() {
      const bytes = new TextEncoder().encode('{"schemaVersion":1}');
      el('catalogImportFile').files = [{ name: 'catalog.json', size: bytes.length, arrayBuffer: async () => bytes.buffer }];
      el('catalogImportFile').dispatchEvent(new Event('change')); await settle();
      click(el('catalogImportValidate')); await settle();
      assert.equal(el('catalogImportPublish').disabled, false);
    },
    switchAccount() { user = { id: 'admin-b', role: 'admin' }; app.reset(); },
  };
}

test('successful publication survives catalog-refresh failure and renders the committed package', async t => {
  let refreshed = 0;
  const row = packageRow();
  const f = fixture(t, {
    api: async (_path, request) => request.method === 'POST' ? { published: true, idempotent: false, package: row } : { packages: [row] },
    onChanged: async () => { refreshed++; throw new Error('Refresh connection lost'); },
  });
  await f.prepare(); click(f.el('catalogImportPublish')); await settle();
  assert.equal(refreshed, 1);
  assert.match(f.el('catalogImportStatus').textContent, /Пакет опубликован/);
  assert.match(f.el('catalogImportStatus').textContent, /Не удалось обновить каталог/);
  assert.notEqual(f.el('catalogImportStatus').className, 'learning-error');
  assert.match(f.el('catalogImportsList').textContent, /school-test-v1/);
  assert.ok(button(f.el('catalogImportsList'), 'Архивировать пакет'));
  assert.equal(f.el('catalogImportPublish').disabled, true, 'committed publication is not offered a second time without validation');
  assert.equal(f.el('catalogImportFile').disabled, false);
  assert.equal(f.calls.filter(call => call.method === 'POST' && !call.path.endsWith('/validate')).length, 1);
});

test('successful archive survives refresh failure and exposes restore with the new server version', async t => {
  const original = packageRow();
  const f = fixture(t, {
    api: async (_path, request) => request.method === 'PATCH' ? { package: packageRow({ archived: request.body.archived, version: request.body.expectedVersion + 1 }) } : { packages: [original] },
    onChanged: async () => { throw new Error('Refresh unavailable'); },
  });
  await f.app.open(); click(button(f.el('catalogImportsList'), 'Архивировать пакет')); await settle();
  assert.match(f.el('catalogImportsStatus').textContent, /Пакет убран из новых тренировок/);
  assert.match(f.el('catalogImportsStatus').textContent, /Не удалось обновить каталог/);
  assert.notEqual(f.el('catalogImportsStatus').className, 'learning-error');
  assert.ok(button(f.el('catalogImportsList'), 'Вернуть в каталог'));
  assert.deepEqual(f.calls.find(call => call.method === 'PATCH').body, { archived: true, expectedVersion: 1 });
  click(button(f.el('catalogImportsList'), 'Вернуть в каталог')); await settle();
  assert.deepEqual(f.calls.filter(call => call.method === 'PATCH')[1].body, { archived: false, expectedVersion: 2 });
  assert.ok(button(f.el('catalogImportsList'), 'Архивировать пакет'));
});

test('post-publication list response cannot repopulate another account after reset', async t => {
  const pending = deferred(), row = packageRow();
  const f = fixture(t, { api: async (_path, request) => request.method === 'POST' ? { published: true, idempotent: false, package: row } : pending.promise });
  await f.prepare(); click(f.el('catalogImportPublish')); await settle();
  assert.match(f.el('catalogImportsList').textContent, /school-test-v1/);
  f.switchAccount(); pending.resolve({ packages: [row] }); await settle();
  assert.equal(f.el('catalogImportStatus').textContent, '');
  assert.equal(f.el('catalogImportsStatus').textContent, '');
  assert.equal(f.el('catalogImportsList').textContent, '');
  assert.equal(f.el('catalogImportPreview').textContent, '');
  assert.equal(f.el('catalogImportPublish').disabled, true);
});

for (const conflict of [false, true]) test(`archive ${conflict ? 'conflict' : 'success'} follow-up cannot write stale status after account switch`, async t => {
  const pending = deferred(), row = packageRow(); let loads = 0;
  const f = fixture(t, { api: async (_path, request) => {
    if (request.method === 'PATCH') {
      if (conflict) throw Object.assign(new Error('Version conflict'), { status: 409 });
      return { package: packageRow({ archived: true, version: 2 }) };
    }
    return loads++ ? pending.promise : { packages: [row] };
  } });
  await f.app.open(); click(button(f.el('catalogImportsList'), 'Архивировать пакет')); await settle();
  f.switchAccount(); pending.resolve({ packages: [row] }); await settle();
  assert.equal(f.el('catalogImportsStatus').textContent, '');
  assert.equal(f.el('catalogImportsList').textContent, '');
});

test('a late failed list request cannot overwrite a newer successful refresh', async t => {
  const old = deferred(), current = deferred(); let number = 0;
  const f = fixture(t, { api: async () => number++ ? current.promise : old.promise });
  const first = f.app.open(), second = f.app.open();
  current.resolve({ packages: [packageRow({ packageId: 'newer-package' })] }); await second;
  old.reject(new Error('Old request failed')); await first;
  assert.equal(f.el('catalogImportsStatus').textContent, '');
  assert.match(f.el('catalogImportsList').textContent, /newer-package/);
});

test('archive conflict does not claim list refresh succeeded when the follow-up read fails', async t => {
  let loads = 0;
  const f = fixture(t, { api: async (_path, request) => {
    if (request.method === 'PATCH') throw Object.assign(new Error('Conflict'), { status: 409 });
    if (loads++) throw new Error('List unavailable');
    return { packages: [packageRow()] };
  } });
  await f.app.open(); click(button(f.el('catalogImportsList'), 'Архивировать пакет')); await settle();
  assert.doesNotMatch(f.el('catalogImportsStatus').textContent, /Список обновлён/);
  assert.match(f.el('catalogImportsStatus').textContent, /не обнов|Обновите|Обновить список/i);
  assert.equal(f.el('catalogImportsStatus').className, 'learning-error');
});


test('public import exposes JSON/CSV and refuses XLSX before reading the selected file', async t => {
  resetDeploymentPolicy();
  installDeploymentPolicy({ registrationEnabled:false, deploymentProfile:'public', capabilities:{ customer:false, media:false, plantuml:false, xlsx:false } });
  t.after(resetDeploymentPolicy);
  const f = fixture(t);
  assert.equal(f.el('catalogImportFile').accept, '.json,.csv');
  assert.equal(f.el('catalogImportFileLabel').textContent, 'Файл пакета · JSON или CSV');
  const xlsx = f.templates.find(item => item.dataset.catalogTemplate === 'xlsx');
  assert.equal(xlsx.hidden, true); assert.equal(xlsx.disabled, true);
  for (const format of ['json', 'csv']) assert.equal(f.templates.find(item => item.dataset.catalogTemplate === format).disabled, false);
  let read = false;
  f.el('catalogImportFile').files = [{ name:'catalog.xlsx', size:1, arrayBuffer: async () => { read=true; return new Uint8Array([0]).buffer; } }];
  f.el('catalogImportFile').dispatchEvent(new Event('change')); await settle();
  assert.equal(read, false); assert.match(f.el('catalogImportFileStatus').textContent, /XLSX временно отключён/);
  await f.prepare(); assert.equal(f.el('catalogImportPublish').disabled, false);
});

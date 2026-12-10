import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DOMParser } from '@xmldom/xmldom';
import { MODULES, getExercise } from '../frontend/src/assessment-catalog.js';
import { deploymentPolicy, labAvailable, availableModules, availableProfile, installDeploymentPolicy, resetDeploymentPolicy, loadDeploymentPolicy } from '../frontend/src/deployment-policy.js';

test('full policy keeps the existing catalogue and does not mutate module metadata', () => {
  resetDeploymentPolicy(); installDeploymentPolicy({ registrationEnabled: true });
  assert.equal(availableModules(MODULES).length, 17); assert(labAvailable('customer'));
  assert.equal(deploymentPolicy().profile, 'full'); assert.equal(deploymentPolicy().plantuml, true);
});
test('pilot filters only new Customer selections and preserves saved exercise metadata', () => {
  resetDeploymentPolicy(); const original = JSON.stringify(MODULES);
  installDeploymentPolicy({ registrationEnabled: false, deploymentProfile: 'pilot', capabilities: { customer: false, media: false } });
  const selected = availableModules(MODULES);
  assert.equal(selected.length, 16); assert(!selected.some(item => item.id === 'customer'));
  for (const id of ['broker', 'sql', 'er', 'observability', 'data-flow']) assert(labAvailable(id));
  assert.equal(JSON.stringify(MODULES), original); assert.equal(getExercise('customer', 'bookstore', 'customer-bookstore-middle').id, 'customer-bookstore-middle');
  assert(Object.isFrozen(deploymentPolicy())); assert.equal(deploymentPolicy().plantuml, true); resetDeploymentPolicy();
});
test('inconsistent or unknown pilot capability declarations are refused', () => {
  for (const data of [{}, { registrationEnabled: false, deploymentProfile: 'other' }, { registrationEnabled: true, deploymentProfile: 'pilot', capabilities: { customer: false, media: false } }, { registrationEnabled: false, deploymentProfile: 'pilot', capabilities: { customer: true, media: false } }]) assert.throws(() => installDeploymentPolicy(data));
  resetDeploymentPolicy();
});
test('server-free imports never fetch installation settings', async () => {
  resetDeploymentPolicy(); let called = false;
  assert.equal((await loadDeploymentPolicy({ request: () => { called = true; throw Error('network'); } })).profile, 'full'); assert.equal(called, false);
});

test('P2 interview preset keeps diagnostics and data flow when customer AI is unavailable', () => {
  const p2 = [['customer', 20], ['observability', 25], ['data-flow', 25]], before = JSON.stringify(p2);
  resetDeploymentPolicy(); assert.deepEqual(availableProfile(p2), p2);
  installDeploymentPolicy({ registrationEnabled: false, deploymentProfile: 'pilot', capabilities: { customer: false, media: false } });
  assert.deepEqual(availableProfile(p2), [['observability', 25], ['data-flow', 25]]);
  assert.equal(availableProfile(p2).reduce((sum, [, minutes]) => sum + minutes, 0), 50);
  assert.deepEqual(availableProfile([['customer', 20]]), []);
  assert.equal(JSON.stringify(p2), before); resetDeploymentPolicy();
});

test('public deployment retains the reduced catalogue and its distinct profile', () => {
  resetDeploymentPolicy(); const original = JSON.stringify(MODULES);
  installDeploymentPolicy({ registrationEnabled: false, deploymentProfile: 'public', capabilities: { customer: false, media: false, plantuml: false, xlsx: false } });
  assert.deepEqual(deploymentPolicy(), { profile: 'public', customer: false, media: false, plantuml: false, xlsx: false });
  assert.equal(availableModules(MODULES).length, 16);
  assert(!labAvailable('customer')); assert(labAvailable('broker'));
  assert.equal(JSON.stringify(MODULES), original);
  assert.equal(getExercise('customer', 'bookstore', 'customer-bookstore-middle').id, 'customer-bookstore-middle');
  for (const change of [{ registrationEnabled: true }, { capabilities: { customer: true, media: false } }, { capabilities: { customer: false, media: true, plantuml: false, xlsx: false } }, { capabilities: { customer: false, media: false } }, { capabilities: { customer: false, media: false, plantuml: true } }]) {
    assert.throws(() => installDeploymentPolicy({ registrationEnabled: false, deploymentProfile: 'public', capabilities: { customer: false, media: false, plantuml: false, xlsx: false }, ...change }));
  }
  resetDeploymentPolicy();
});

const publicSettings = { registrationEnabled: false, deploymentProfile: 'public', capabilities: { customer: false, media: false, plantuml: false, xlsx: false } };
const publicRequest = async () => ({ ok: true, json: async () => publicSettings });

// Parse the real page trees. Only DOM Level4 sibling methods missing from this
// package are supplied; placement assertions use actual nodes and parent links.
function browserDocument(html) {
  const doc = new DOMParser({ onError() {} }).parseFromString(html, 'text/html');
  const body = doc.getElementsByTagName('body')[0];
  const decorate = node => {
    node.after = other => node.parentNode.insertBefore(other, node.nextSibling);
    node.before = other => node.parentNode.insertBefore(other, node);
    node.remove = () => node.parentNode?.removeChild(node);
    node.classList = { contains: value => (node.getAttribute('class') || '').split(/\s+/).includes(value) };
    return node;
  };
  for (const element of [...doc.getElementsByTagName('*')]) decorate(element);
  const create = doc.createElement.bind(doc); doc.createElement = tag => decorate(create(tag));
  doc.body = body;
  doc.querySelector = selector => {
    const tag = ({ 'body > header': 'header', 'body > main': 'main' })[selector];
    assert(tag, 'Unexpected document query');
    return [...body.childNodes].find(node => node.nodeType === 1 && node.tagName.toLowerCase() === tag) || null;
  };
  return doc;
}
async function withBrowser(html, { search = '', iframe = false } = {}, run) {
  const previous = { location: globalThis.location, document: globalThis.document, window: globalThis.window };
  const doc = browserDocument(html), window = {}; window.parent = iframe ? {} : window;
  globalThis.location = { origin: 'https://analyst-lab.ru', search }; globalThis.document = doc; globalThis.window = window;
  try { resetDeploymentPolicy(); return await run(doc); }
  finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; }
    resetDeploymentPolicy();
  }
}

test('standalone real entries keep notices on hub pages and preserve viewport lab layouts', async () => {
  for (const entry of ['index', 'sql', 'api', 'lab', 'interview', 'learning']) {
    const html = await readFile(new URL('../frontend/src/' + entry + '.html', import.meta.url), 'utf8');
    await withBrowser(html, {}, async doc => {
      const header = doc.querySelector('body > header'), main = doc.querySelector('body > main');
      const before = [...doc.body.childNodes];
      const policy = await loadDeploymentPolicy({ request: publicRequest });
      const notice = doc.getElementById('deploymentNotice');
      assert.equal(policy.profile, 'public');
      if (!['interview', 'learning'].includes(entry)) {
        assert.equal(notice, null, entry); assert.deepEqual([...doc.body.childNodes], before, entry);
        assert.equal(labAvailable('customer'), false); assert.equal(policy.plantuml, false); return;
      }
      assert(notice, entry);
      assert.equal(notice.parentNode, doc.body, entry);
      assert.equal(header.nextSibling, notice, entry);
      assert.equal(notice.getAttribute('class'), 'deployment-notice');
      assert.equal(notice.getAttribute('style'), null);
      assert.equal(notice.getAttribute('role'), 'status');
      assert.match(notice.textContent, /Импорт заданий доступен в JSON и CSV/);
      await loadDeploymentPolicy({ request: () => { throw Error('Must reuse policy'); } });
      assert.equal([...doc.getElementsByTagName('p')].filter(node => node.getAttribute('id') === 'deploymentNotice').length, 1);
      assert(main == null || main.parentNode === doc.body);
    });
  }
});

test('embedded editors fetch and enforce capabilities without adding a body sibling before editor setup', async () => {
  for (const settings of [{ search: '?embed=1', iframe: true }, { search: '?embed=1' }, { iframe: true }]) {
    await withBrowser('<html><head/><body class="interview-body"><header/><main id="editor"/></body></html>', settings, async doc => {
      const before = [...doc.body.childNodes]; let requests = 0;
      await loadDeploymentPolicy({ request: async () => { requests++; return publicRequest(); } });
      assert.equal(requests, 1); assert.equal(deploymentPolicy().profile, 'public');
      assert.equal(labAvailable('customer'), false); assert.equal(deploymentPolicy().plantuml, false); assert.equal(deploymentPolicy().xlsx, false);
      assert.equal(doc.getElementById('deploymentNotice'), null);
      assert.deepEqual([...doc.body.childNodes], before);
    });
  }
});

test('embedded CSS markers remove a preexisting notice while preserving the workspace', async () => {
  for (const attributes of ['<html class="interview-embedded"><body class="learning-body">', '<html><body class="is-embedded learning-body">']) {
    await withBrowser(attributes + '<p id="deploymentNotice">Old notice</p><main id="editor"/></body></html>', {}, async doc => {
      const workspace = doc.getElementById('editor');
      await loadDeploymentPolicy({ request: publicRequest });
      assert.equal(doc.getElementById('deploymentNotice'), null); assert.equal(workspace.parentNode, doc.body);
    });
  }
});

test('notice fallback precedes a top-level main and never attaches to a nested editor header', async () => {
  await withBrowser('<html><body class="learning-body"><aside><header id="nested"/></aside><main id="editor"/></body></html>', {}, async doc => {
    const nested = doc.getElementById('nested'), main = doc.getElementById('editor');
    await loadDeploymentPolicy({ request: publicRequest });
    const notice = doc.getElementById('deploymentNotice');
    assert.equal(notice.nextSibling, main); assert.equal(notice.parentNode, doc.body);
    assert.equal(nested.parentNode.childNodes.length, 1);
  });
  await withBrowser('<html><body class="learning-body"><dialog><header/></dialog><input/></body></html>', {}, async doc => {
    const before = [...doc.body.childNodes];
    await loadDeploymentPolicy({ request: publicRequest });
    assert.equal(doc.getElementById('deploymentNotice'), null); assert.deepEqual([...doc.body.childNodes], before);
  });
});

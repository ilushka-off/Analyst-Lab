import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAccountTemplates, saveAccountTemplates, removeAccountTemplate, hasLegacyTemplates, importLegacyTemplates } from '../frontend/src/template-store.js';

const legacyKey = 'analyst-lab:templates:v2';
const entry = (title, savedAt = 1) => ({ savedAt, config: { title, domainId: 'bookstore', stages: [{ id: title, lab: 'er', title: 'ER', description: 'Public task', minutes: 20 }] } });
function storage(initial = {}) { const data = new Map(Object.entries(initial)); return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), data }; }

test('account templates remain isolated for reading, saving and deletion', () => {
  const store = storage();
  saveAccountTemplates(store, 'teacher-one', [entry('Private one')]);
  saveAccountTemplates(store, 'teacher-two', [entry('Private two')]);
  assert.deepEqual(loadAccountTemplates(store, 'teacher-one'), [entry('Private one')]);
  assert.deepEqual(loadAccountTemplates(store, 'teacher-two'), [entry('Private two')]);
  removeAccountTemplate(store, 'teacher-two', entry('Private one'));
  assert.deepEqual(loadAccountTemplates(store, 'teacher-one'), [entry('Private one')]);
  assert.deepEqual(loadAccountTemplates(store, null), []);
  assert.throws(() => saveAccountTemplates(store, null, []), /Войдите/);
});

test('legacy templates are never loaded automatically and explicit import preserves the original', () => {
  const raw = JSON.stringify([entry('Legacy')]), store = storage({ [legacyKey]: raw });
  assert.equal(hasLegacyTemplates(store), true);
  assert.deepEqual(loadAccountTemplates(store, 'teacher-one'), []);
  importLegacyTemplates(store, 'teacher-one');
  assert.deepEqual(loadAccountTemplates(store, 'teacher-one'), [entry('Legacy')]);
  assert.deepEqual(loadAccountTemplates(store, 'teacher-two'), []);
  assert.equal(store.getItem(legacyKey), raw);
});

test('import is idempotent, deduplicates repeated configs and caps the result at twenty', () => {
  const store = storage({ [legacyKey]: JSON.stringify(Array.from({ length: 20 }, (_, i) => entry('Legacy ' + i))) });
  saveAccountTemplates(store, 'teacher', [entry('New'), entry('New', 9)]);
  const once = importLegacyTemplates(store, 'teacher'), twice = importLegacyTemplates(store, 'teacher');
  assert.equal(once.length, 20); assert.equal(once[0].config.title, 'New');
  assert.deepEqual(twice, once);
});

test('deletion identifies the displayed template even if another tab inserted an earlier one', () => {
  const store = storage(); const remove = entry('Remove');
  saveAccountTemplates(store, 'teacher', [entry('Inserted later'), remove, entry('Keep')]);
  removeAccountTemplate(store, 'teacher', remove);
  assert.deepEqual(loadAccountTemplates(store, 'teacher').map(value => value.config.title), ['Inserted later', 'Keep']);
});

test('corrupt, oversized and invalid stored data cannot break the template dialog', () => {
  const store = storage({ [legacyKey]: '[', 'analyst-lab:templates:v3:teacher': JSON.stringify([{}, entry('Valid'), { config: null }]) });
  assert.equal(hasLegacyTemplates(store), false);
  assert.deepEqual(loadAccountTemplates(store, 'teacher'), [entry('Valid')]);
  store.setItem('analyst-lab:templates:v3:teacher', ' '.repeat(4000001));
  assert.deepEqual(loadAccountTemplates(store, 'teacher'), []);
});

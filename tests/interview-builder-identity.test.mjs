import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { canShareAssignments } from '../frontend/src/role-permissions.js';

// Execute the application's actual permission event handler after an already
// hydrated account. Unrelated UI services are stubs; draft resets are real.
const source = await readFile(new URL('../frontend/src/interview-app.js', import.meta.url), 'utf8');
const start = source.indexOf('let selectionIdentity = ');
const end = source.indexOf('// Returning to the page', start);
assert(start >= 0 && end > start);
function page() {
  const handlers = new Map(), calls = { clear: 0, render: 0, profile: 0, close: 0, templateClear: 0 };
  const fields = {
    interviewTitle: { value: 'Собеседование системного аналитика' },
    templatesDialog: { open: false, close() { calls.close++; this.open = false; } },
    templateList: { replaceChildren() { calls.templateClear++; } },
  };
  const state = {
    sharingState: { loaded: true, user: { id: 'admin-a', role: 'admin' } },
    client: null, room: null, builderEpoch: 0, builderStages: [],
    document: { addEventListener(type, handler) { handlers.set(type, handler); } },
    $: id => fields[id], selectionCatalog: { clear() { calls.clear++; } },
    canShareAssignments, renderBuilder() { calls.render++; }, renderCards() {},
    applyProfile() { calls.profile++; return Promise.resolve(); }, updateHubRoute() {}, showError(error) { throw error; },
  };
  state.builderIdentity = () => state.sharingState.user?.id + ':' + state.sharingState.user?.role;
  vm.runInNewContext(source.slice(start, end), state, { filename: 'interview-app-permission-handler.js' });
  const draft = [{ id: 'er-one', lab: 'er' }, { id: 'broker-two', lab: 'broker' }];
  state.builderStages = draft; fields.interviewTitle.value = 'Мой ER + Kafka';
  fields.templatesDialog.open = true;
  return { state, fields, draft, calls, refresh: () => handlers.get('sharing-permissions')() };
}

test('first same-account permission refresh preserves the title and two-stage draft after hydration', () => {
  const p = page();
  p.state.sharingState.user = { id: 'admin-a', role: 'admin', name: 'Updated display name' };
  p.refresh(); p.refresh();
  assert.equal(p.state.builderStages, p.draft);
  assert.equal(p.fields.interviewTitle.value, 'Мой ER + Kafka');
  assert.equal(p.state.builderEpoch, 0); assert.equal(p.fields.templatesDialog.open, true);
  assert.deepEqual(p.calls, { clear: 0, render: 0, profile: 0, close: 0, templateClear: 0 });
});
for (const next of [{ id: 'admin-b', role: 'admin' }, { id: 'interviewer-a', role: 'interviewer' }, { id: 'admin-a', role: 'student' }]) {
  test(`a real account or role change still discards the previous actor draft: ${next.id}/${next.role}`, () => {
    const p = page(); p.state.sharingState.user = next; p.refresh();
    assert.equal(p.state.builderStages.length, 0); assert.equal(p.state.builderEpoch, 1);
    assert.equal(p.fields.interviewTitle.value, 'Собеседование системного аналитика');
    assert.equal(p.fields.templatesDialog.open, false); assert.equal(p.calls.clear, 1);
    assert.equal(p.calls.render, 1); assert.equal(p.calls.close, 1); assert.equal(p.calls.templateClear, 1);
    assert.equal(p.calls.profile, canShareAssignments(next) ? 1 : 0);
  });
}

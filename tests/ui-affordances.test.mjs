import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { bindTabList, bindFrameEscape } from '../frontend/src/ui-affordances.js';

function tabFixture() {
  const handlers = {}, tabs = ['questions', 'history', 'assessment', 'archived'].map((name, index) => ({
    name, hidden: index === 3, disabled: index === 2, attributes: { 'aria-selected': String(index === 0) },
    getAttribute(key) { return this.attributes[key]; },
    click() { for (const tab of tabs) tab.attributes['aria-selected'] = String(tab === this); handlers.click?.(); },
    focus() { this.focused = true; },
  }));
  const list = { querySelectorAll: () => tabs, addEventListener: (name, callback) => handlers[name] = callback };
  bindTabList(list);
  return { tabs, key(target, key, extra = {}) { const event = { target, key, preventDefault() { this.prevented = true; }, ...extra }; handlers.keydown(event); return event; } };
}

test('tab keyboard navigation activates visible enabled panels and leaves one tab stop', () => {
  const { tabs, key } = tabFixture();
  assert.deepEqual(tabs.map(tab => tab.tabIndex), [0, -1, -1, -1]);
  assert.equal(key(tabs[0], 'ArrowRight').prevented, true);
  assert.equal(tabs[1].focused, true); assert.equal(tabs[1].tabIndex, 0);
  key(tabs[1], 'ArrowRight'); assert.equal(tabs[0].tabIndex, 0);
  key(tabs[0], 'End'); assert.equal(tabs[1].tabIndex, 0);
  key(tabs[1], 'Home'); assert.equal(tabs[0].tabIndex, 0);
  assert.equal(key(tabs[0], 'Tab').prevented, undefined);
  assert.equal(key(tabs[0], 'ArrowRight', { defaultPrevented: true }).prevented, undefined);
  assert.equal(tabs[0].tabIndex, 0, 'an existing component keyboard handler must not activate twice');
});

function sqlKeyboard() {
  const source = readFileSync(new URL('../frontend/src/sql-app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('let editorTabNavigation = false;'), source.indexOf("$('sqlNotes').addEventListener('input'"));
  const listeners = {}, editor = { readOnly: false, value: 'select 1', selectionStart: 8, selectionEnd: 8,
    addEventListener(name, callback) { listeners[name] = callback; },
    setRangeText(text, start, end) { this.value = this.value.slice(0, start) + text + this.value.slice(end); this.selectionStart = this.selectionEnd = start + text.length; },
  };
  let edits = 0;
  vm.runInNewContext(code, { $: () => editor, canEdit: () => true, onEdit: () => edits++ });
  return { editor, edits: () => edits, key(key, extra = {}) { const event = { key, currentTarget: editor, preventDefault() { this.prevented = true; }, ...extra }; listeners.keydown(event); return event; } };
}

test('the SQL editor supports indentation and an explicit keyboard exit without altering the answer', () => {
  const sql = sqlKeyboard(), before = sql.editor.value;
  sql.key('Escape'); assert.equal(sql.key('Tab').prevented, undefined);
  assert.equal(sql.editor.value, before); assert.equal(sql.edits(), 0);
  assert.equal(sql.key('Tab', { shiftKey: true }).prevented, undefined);
  assert.equal(sql.key('Tab', { ctrlKey: true }).prevented, undefined);
  assert.equal(sql.key('Tab').prevented, true); assert.equal(sql.editor.value, before + '  '); assert.equal(sql.edits(), 1);
  sql.editor.readOnly = true;
  assert.equal(sql.key('Tab').prevented, undefined); assert.equal(sql.edits(), 1);
});

function surface(parent, tagName = 'DIV', inert = false) {
  const item = { tagName, inert, parentElement: parent, children: [], classList: { toggle() {} }, setAttribute() {} };
  parent?.children.push(item); return item;
}

test('fullscreen fallback makes outside content inert and restores existing keyboard boundaries', () => {
  const html = surface(null, 'HTML'), body = surface(html, 'BODY'), header = surface(body, 'HEADER'), room = surface(body, 'MAIN');
  const sidebar = surface(room, 'ASIDE', true), content = surface(room), brief = surface(content), workspace = surface(content), dialog = surface(body, 'DIALOG');
  const toggle = surface(workspace, 'BUTTON');
  const source = readFileSync(new URL('../frontend/src/interview-app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('const fullscreenInert = new Map();'), source.indexOf('async function exitWorkspace()'));
  const context = vm.createContext({ document: { body, documentElement: html }, workspaceExpanded: true, $: id => id === 'editorWorkspace' ? workspace : toggle });
  vm.runInContext(code, context); context.updateWorkspaceMode();
  assert.equal(header.inert, true); assert.equal(brief.inert, true); assert.equal(sidebar.inert, true);
  assert.equal(workspace.inert, false); assert.equal(dialog.inert, false);
  context.workspaceExpanded = false; context.updateWorkspaceMode();
  assert.equal(header.inert, false); assert.equal(brief.inert, false); assert.equal(sidebar.inert, true);
});

test('Escape in a same-origin frame exits only the outer fallback and respects child dialogs and keyboard handlers', async () => {
  let handler, load, open = false, enabled = true, exits = 0;
  const child = { querySelector: () => open, addEventListener(_name, listener) { handler = listener; } };
  const frame = { contentDocument: child, addEventListener(_name, listener) { load = listener; } };
  bindFrameEscape(frame, () => enabled, () => exits++);
  handler({ key: 'Escape' }); await Promise.resolve(); assert.equal(exits, 1);
  open = true; handler({ key: 'Escape' }); await Promise.resolve(); assert.equal(exits, 1);
  open = false;
  const consumed = { key: 'Escape' }; handler(consumed); consumed.defaultPrevented = true;
  await Promise.resolve(); assert.equal(exits, 1, 'a later child handler can consume Escape');
  enabled = false; handler({ key: 'Escape' }); await Promise.resolve(); assert.equal(exits, 1);
  enabled = true;
  frame.contentDocument = { querySelector: () => false, addEventListener(_name, listener) { handler = listener; } };
  load(); handler({ key: 'Tab' }); await Promise.resolve(); assert.equal(exits, 1);
  handler({ key: 'Escape' }); await Promise.resolve(); assert.equal(exits, 2, 'a replacement lab document gets its own listener');
});

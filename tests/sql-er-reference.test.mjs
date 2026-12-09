import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { SQL_DATASETS, getSqlDataset } from '../frontend/src/sql-domains.js';
import { GRADE_IDS } from '../frontend/src/grades.js';
import { getExercises } from '../frontend/src/assessment-catalog.js';
import { buildDatasetEr, buildDatasetErReference, renderDatasetErReference } from '../frontend/src/sql-er.js';

class Element {
  constructor(tag, ownerDocument) { this.tagName = tag.toUpperCase(); this.ownerDocument = ownerDocument; this.children = []; this.attributes = {}; this.listeners = {}; this.value = ''; this._text = ''; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; this._text = ''; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(child => child.textContent ?? String(child)).join(''); }
  set innerHTML(_value) { throw new Error('Untrusted schema metadata must never enter innerHTML'); }
}
const documentForTest = () => ({ createElement(tag) { return new Element(tag, this); } });
function elements(root, tag) { return [root, ...root.children.flatMap(child => child instanceof Element ? elements(child, tag) : [])].filter(item => item.tagName === tag.toUpperCase()); }

test('all five domains retain their own table descriptions, exact fields and dialect types', () => {
  assert.equal(SQL_DATASETS.length, 5);
  for (const dataset of SQL_DATASETS) for (const dialect of ['sqlite', 'postgres']) {
    const reference = buildDatasetErReference(dataset, dialect);
    assert.deepEqual(reference.tables.map(table => table.name), dataset.tables.map(table => table.name));
    for (const original of dataset.tables) {
      const table = reference.tables.find(table => table.name === original.name);
      assert.equal(table.label, original.label); assert.equal(table.description, original.description);
      assert.deepEqual(table.primaryKey, original.columns.filter(column => column.pk).map(column => column.name));
      assert.deepEqual(table.columns.map(column => column.name), original.columns.map(column => column.name));
      for (const column of original.columns) {
        const field = table.columns.find(field => field.name === column.name);
        assert.equal(field.type, dialect === 'postgres' ? column.postgresType || column.type : column.type);
        assert.equal(field.nullable, column.pk || column.nullable === false ? false : column.nullable === true ? true : null);
      }
      for (const relation of table.outgoing) assert.equal(relation.fromTable, original.name);
      for (const relation of table.incoming) assert.equal(relation.toTable, original.name);
    }
  }
  assert.equal(buildDatasetErReference(getSqlDataset('booking'), 'postgres').tables.find(table => table.name === 'client').columns.find(column => column.name === 'email').nullable, true);
  assert.equal(buildDatasetErReference(getSqlDataset('bookstore'), 'postgres').tables.find(table => table.name === 'book').columns.find(column => column.name === 'current_price').type, 'NUMERIC(12,2)');
});

test('composite keys remain grouped and relations are copied without inventing descriptions', () => {
  for (const [domain, name] of [['delivery', 'order_item'], ['learning', 'lesson_progress']]) {
    const dataset = getSqlDataset(domain), original = dataset.tables.find(table => table.name === name);
    const reference = buildDatasetErReference(dataset);
    const table = reference.tables.find(table => table.name === name);
    assert.equal(table.primaryKey.length, 2);
    const compound = table.outgoing.filter(relation => relation.fromColumns.length > 1);
    assert.equal(compound.length, original.foreignKeys.length);
    for (const relation of compound) {
      assert.ok(original.foreignKeys.some(key => JSON.stringify(key.columns) === JSON.stringify(relation.fromColumns) && key.references.table === relation.toTable && JSON.stringify(key.references.columns) === JSON.stringify(relation.toColumns)));
      assert.ok(reference.tables.find(table => table.name === relation.toTable).incoming.some(incoming => JSON.stringify(incoming) === JSON.stringify(relation)));
    }
    table.description = 'changed'; compound[0].fromColumns[0] = 'changed';
    assert.notEqual(buildDatasetErReference(dataset).tables.find(table => table.name === name).description, 'changed');
    assert.notEqual(original.foreignKeys[0].columns[0], 'changed');
  }
  const custom = buildDatasetErReference({ title: 'Пользовательская схема', tables: [{ name: 'custom_table', columns: [{ name: 'value', type: 'TEXT' }] }] });
  assert.equal(custom.tables[0].description, ''); assert.equal(custom.tables[0].columns[0].nullable, null);
  assert.deepEqual(custom.tables[0].outgoing, []);
  const doc = documentForTest(), mount = doc.createElement('div'); renderDatasetErReference(mount, custom);
  assert.match(mount.textContent, /Описание таблицы пока не задано/);
  assert.match(mount.textContent, /NULL: не указано/);
});

test('reference rendering keeps hostile metadata as text and filtering matches names, purpose and columns', () => {
  const doc = documentForTest(), mount = doc.createElement('div');
  const hostile = '<img src=x onerror=alert(1)>';
  const reference = buildDatasetErReference({ title: hostile, tables: [{ name: hostile, label: hostile, description: hostile, columns: [{ name: '<script>bad()</script>', type: hostile, nullable: true }] }] });
  renderDatasetErReference(mount, reference);
  assert.ok(mount.textContent.includes(hostile)); assert.equal(elements(mount, 'img').length, 0); assert.equal(elements(mount, 'script').length, 0);
  const rows = elements(mount, 'td'); assert.ok(rows.some(row => row.textContent === hostile));
  renderDatasetErReference(mount, buildDatasetErReference(getSqlDataset('bookstore')));
  const search = elements(mount, 'input')[0];
  assert.equal(search.attributes['aria-label'], 'Найти таблицу в ER-модели');
  search.value = 'quantity'; search.listeners.input();
  assert.equal(elements(mount, 'article').filter(card => !card.hidden).length, 2);
  search.value = 'Каталог изданий'; search.listeners.input();
  assert.equal(elements(mount, 'article').filter(card => !card.hidden).length, 1);
  search.value = 'нет такой таблицы'; search.listeners.input();
  assert.equal(elements(mount, 'article').filter(card => !card.hidden).length, 0); assert.match(mount.textContent, /Таблицы не найдены/);
});

test('the actual ER modal controller always renders the currently selected domain and dialect for every grade', () => {
  const source = readFileSync(new URL('../frontend/src/sql-app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function openErModel() {'), source.indexOf('function applyTask()'));
  const doc = documentForTest(), nodes = new Map(), references = [];
  const context = vm.createContext({
    dataset: null, dialect: 'sqlite', selectedGrade: 'junior', erModel: null, erModelKey: null, erDiagram: null,
    buildDatasetEr, buildDatasetErReference,
    renderDatasetErReference(_mount, reference) { references.push(reference); },
    $: id => { if (!nodes.has(id)) nodes.set(id, doc.createElement('div')); return nodes.get(id); },
    document: doc, dialog() {}, dialectName: () => 'SQL', requestAnimationFrame: callback => callback(),
    Diagram: class { setModel(model) { this.model = model; } fit() {} }, toast: message => { throw new Error(message); },
  });
  vm.runInContext(code, context);
  for (const dataset of SQL_DATASETS) for (const grade of GRADE_IDS) for (const dialect of ['sqlite', 'postgres']) {
    assert.ok(getExercises('sql', dataset.domainId, grade).length, 'the selected grade must have a real SQL assignment');
    context.dataset = getSqlDataset(dataset.domainId); context.dialect = dialect; context.selectedGrade = grade;
    context.openErModel();
    const rendered = references.at(-1);
    assert.equal(rendered.title, dataset.title);
    assert.deepEqual(rendered.tables.map(table => table.description), dataset.tables.map(table => table.description));
    assert.equal(nodes.get('sqlErTitle').textContent, 'ER-модель: ' + dataset.title);
  }
});

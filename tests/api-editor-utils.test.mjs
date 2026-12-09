import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDocument } from '../frontend/src/vendor/yaml/index.js';
import { API_STARTER } from '../frontend/src/api-data.js';
import { parseOpenApi } from '../frontend/src/api-spec.js';
import { MAX_API_SOURCE, formatEditorSource, insertMethodTemplate, prepareKeyboardEdit } from '../frontend/src/api-editor-utils.js';

function compactContract(length) {
  const spec = { openapi: '3.1.0', info: { title: 'X', version: '1.0.0', description: '' }, paths: {} };
  spec.info.description = 'x'.repeat(length - JSON.stringify(spec).length);
  return JSON.stringify(spec);
}

const applyEdit = (source, edit) => source.slice(0, edit.start) + edit.text + source.slice(edit.end);

test('starter paths: {} expands into readable block YAML for the full new method', () => {
  const { source, path } = insertMethodTemplate(API_STARTER);
  assert.equal(path, '/resource');
  assert.match(source, /paths:\n  \/resource:\n    get:\n/);
  const doc = parseDocument(source);
  for (const at of [['paths'], ['paths', path], ['paths', path, 'get'], ['paths', path, 'get', 'responses']]) {
    assert.notEqual(doc.getIn(at, true).flow, true);
  }
  assert.equal(doc.toJS().paths[path].get.responses['200'].description, 'Успешный ответ');
  assert.deepEqual(parseOpenApi(source).errors, []);
});

test('adding a method retains YAML comments and existing operations without overwriting paths', () => {
  const original = `# header comment\n${API_STARTER.replace('paths: {}', `paths: # paths comment
  /resource:
    # original operation comment
    get:
      responses:
        '204':
          description: Existing response # response comment`)}`;
  const first = insertMethodTemplate(original);
  assert.equal(first.path, '/resource-2');
  for (const comment of ['# header comment', '# paths comment', '# original operation comment', '# response comment']) {
    assert.ok(first.source.includes(comment), comment);
  }
  assert.equal(parseDocument(first.source).toJS().paths['/resource'].get.responses['204'].description, 'Existing response');
  assert.equal(insertMethodTemplate(first.source).path, '/resource-3');
});

test('YAML insertion changes flow-style ancestors to block style, while JSON remains valid JSON', () => {
  const original = JSON.stringify({ openapi: '3.1.0', info: { title: 'X', version: '1.0.0' }, paths: {} });
  const yaml = insertMethodTemplate(original, 'yaml');
  assert.match(yaml.source, /"?paths"?:\n  \/resource:\n    get:\n/);
  const json = insertMethodTemplate(original, 'json');
  assert.equal(JSON.parse(json.source).paths['/resource'].get.summary, 'Описание операции');
});

test('a structurally unfinished draft can receive a method and a missing paths object', () => {
  const original = '# unfinished draft\ninfo:\n  title: Draft\n';
  assert.ok(parseOpenApi(original).errors.length > 0);
  const result = insertMethodTemplate(original);
  assert.ok(result.source.includes('# unfinished draft'));
  assert.ok(parseDocument(result.source).toJS().paths['/resource']);
  assert.throws(() => insertMethodTemplate('paths: []\n'), /paths.*объект/);
});

test('template insertion uses the shared depth, node-count, and alias preflight', () => {
  const deeplyNested = `x: ${'['.repeat(65)}0${']'.repeat(65)}\npaths: {}\n`;
  const tooManyNodes = `x:\n${'- 0\n'.repeat(20001)}paths: {}\n`;
  const alias = 'x: &original {value: example}\ny: *original\npaths: {}\n';
  assert.throws(() => insertMethodTemplate(deeplyNested), /глубок|уровн/i);
  assert.throws(() => insertMethodTemplate(tooManyNodes), /сложн|число полей/i);
  assert.throws(() => insertMethodTemplate(alias), /alias|ссылки/i);
});

test('template growth past 100k is rejected before the caller can replace its source', () => {
  const original = compactContract(99990);
  let editorSource = original;
  assert.throws(() => { editorSource = insertMethodTemplate(editorSource, 'json').source; }, /100 000/);
  assert.equal(editorSource, original);
  assert.throws(() => insertMethodTemplate('x'.repeat(100001)), /100 000/);
});

test('formatting growth past 100k leaves the original source available', () => {
  const original = compactContract(99990);
  let editorSource = original;
  assert.throws(() => { editorSource = formatEditorSource(editorSource, 'json'); }, /100 000/);
  assert.equal(editorSource, original);
});

test('Tab accepts an exact-limit edit and rejects both collapsed and multiline overflow', () => {
  const source = 'x'.repeat(MAX_API_SOURCE - 2);
  const edit = prepareKeyboardEdit(source, source.length, source.length, 'Tab');
  assert.equal(applyEdit(source, edit).length, MAX_API_SOURCE);
  const full = `${source}xx`;
  assert.throws(() => prepareKeyboardEdit(full, full.length, full.length, 'Tab'), /100 000/);
  const multiline = 'a\nb\n' + 'x'.repeat(MAX_API_SOURCE - 4);
  assert.throws(() => prepareKeyboardEdit(multiline, 0, 3, 'Tab'), /100 000/);
});

test('Enter counts automatic indentation and accounts for replaced selection', () => {
  const source = '  ' + 'x'.repeat(MAX_API_SOURCE - 3);
  assert.equal(source.length, MAX_API_SOURCE - 1);
  assert.throws(() => prepareKeyboardEdit(source, source.length, source.length, 'Enter'), /100 000/);
  const edit = prepareKeyboardEdit(source, source.length - 4, source.length, 'Enter');
  assert.equal(edit.text, '\n  ');
  assert.equal(applyEdit(source, edit).length, MAX_API_SOURCE - 2);
});

test('Shift+Tab can shrink a full editor rather than incorrectly rejecting all limit-sized input', () => {
  const source = '  a\n  b\n' + 'x'.repeat(MAX_API_SOURCE - 8);
  const edit = prepareKeyboardEdit(source, 0, 7, 'Tab', true);
  assert.equal(edit.selectionMode, 'select');
  assert.equal(applyEdit(source, edit).length, MAX_API_SOURCE - 4);
  assert.ok(applyEdit(source, edit).startsWith('a\nb\n'));
});

const enterAtEnd = (source, format = 'yaml') => prepareKeyboardEdit(source, source.length, source.length, 'Enter', false, format);

test('YAML Enter adds one level after mapping keys, including the reported paths/get draft', () => {
  for (const source of ['paths:', '"paths":', "'paths':", '/books/{id}:', 'paths: # child mapping']) {
    assert.equal(enterAtEnd(source).text, '\n  ', source);
  }
  assert.equal(enterAtEnd('paths:\n  /bookings:\n    get:').text, '\n      ');
  assert.equal(enterAtEnd('parameters:\n  - schema:').text, '\n      ');
  assert.equal(enterAtEnd('parameters:\n  - name: id').text, '\n  ');
  const reported = 'openapi: 3.1.0\ninfo:\n  title: Бронирование времени\n  version: 1.0.0\npaths: {\n  get:\n    /\n}';
  for (const [needle, expected] of [['paths: {', '\n  '], ['  get:', '\n    ']]) {
    const at = reported.indexOf(needle) + needle.length;
    assert.equal(prepareKeyboardEdit(reported, at, at, 'Enter').text, expected);
  }
});

test('YAML values and comments do not gain indentation from literal punctuation', () => {
  for (const source of [
    '  title: текст', '  title: text {', '  title: text [', '  title: text:',
    '  title: "text:"', "  title: 'text {'", '  title: "escaped \\" {"',
    "  title: 'escaped '' ['", '  # example:', '  # example {',
    '  title: text # comment:', '  title: text # comment [',
  ]) assert.equal(enterAtEnd(source).text, '\n  ', source);
  const comment = 'paths: # a comment: ends here';
  const at = comment.indexOf(': ends') + 1;
  assert.equal(prepareKeyboardEdit(comment, at, at, 'Enter').text, '\n');
  const quoted = '  title: "value:{}"';
  const inside = quoted.indexOf('{}') + 1;
  assert.equal(prepareKeyboardEdit(quoted, inside, inside, 'Enter').text, '\n  ');
  const url = '  title: https://example.test/';
  const middle = url.indexOf('://') + 1;
  assert.equal(prepareKeyboardEdit(url, middle, middle, 'Enter').text, '\n  ');
});

test('block and multiline scalars retain their indentation while following YAML keys still indent', () => {
  for (const source of [
    'description: |\n  example:', 'description: >-\n  example {',
    'description: |2+\n  example [', 'description: "first line\n  second: {',
    "description: 'first line\n  second: [", 'description: plain\n  continuation:',
  ]) assert.equal(enterAtEnd(source).text, '\n  ', source);
  assert.equal(enterAtEnd('description: |\n  example:\npaths:').text, '\n  ');
});

test('YAML and JSON indent after opening collections; JSON colons and quoted punctuation do not', () => {
  for (const format of ['yaml', 'json']) {
    assert.equal(enterAtEnd('  "paths": {', format).text, '\n    ');
    assert.equal(enterAtEnd('  "tags": [', format).text, '\n    ');
    assert.equal(enterAtEnd('  "title": "literal {"', format).text, '\n  ');
    assert.equal(enterAtEnd('  "title": "unterminated [', format).text, '\n  ');
  }
  assert.equal(enterAtEnd('  "paths":', 'json').text, '\n  ');
  assert.equal(enterAtEnd('  "paths":', 'yaml').text, '\n    ');
  assert.throws(() => enterAtEnd('paths:', 'xml'), /yaml или json/);
});

test('Enter between empty paired collections creates a body line and an absolute caret', () => {
  for (const [source, format, pair, expected] of [
    ['paths: {}', 'yaml', '{}', 'paths: {\n  \n}'],
    ['  - {}', 'yaml', '{}', '  - {\n      \n    }'],
    ['  "tags": []', 'json', '[]', '  "tags": [\n    \n  ]'],
  ]) {
    const at = source.indexOf(pair) + 1;
    const edit = prepareKeyboardEdit(source, at, at, 'Enter', false, format);
    assert.equal(applyEdit(source, edit), expected);
    assert.equal(edit.caret, expected.indexOf('\n', expected.indexOf('\n') + 1));
    assert.equal(expected[edit.caret - 1], ' ');
    assert.equal(expected[edit.caret], '\n');
  }
  const source = 'paths: {old}';
  const start = source.indexOf('old'), end = start + 3;
  const edit = prepareKeyboardEdit(source, start, end, 'Enter');
  assert.equal(edit.caret, undefined, 'selected contents are replaced using ordinary selectionMode=end');
  assert.equal(applyEdit(source, edit), 'paths: {\n  }');
});

test('Enter includes structural and paired indentation in the existing 100k bound', () => {
  const suffix = '\npaths: {}';
  const prefix = '# ' + 'x'.repeat(MAX_API_SOURCE - suffix.length - 2);
  const source = prefix + suffix, at = source.length - 1;
  assert.equal(source.length, MAX_API_SOURCE);
  assert.throws(() => prepareKeyboardEdit(source, at, at, 'Enter'), /100 000/);
  const exact = '# ' + 'x'.repeat(MAX_API_SOURCE - 12) + '\npaths:';
  assert.equal(applyEdit(exact, enterAtEnd(exact)).length, MAX_API_SOURCE);
});

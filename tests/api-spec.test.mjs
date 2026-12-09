import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOpenApi, resolveLocalRef, formatSpec } from '../frontend/src/api-spec.js';
import { API_STARTER, API_EXERCISES, API_HELP_EXAMPLE } from '../frontend/src/api-data.js';
import { parseDocument, isMap, isSeq } from '../frontend/src/vendor/yaml/index.js';

const base = () => ({
  openapi: '3.1.0', info: { title: 'Книги 📚', version: '1.0.0' },
  paths: { '/books/{id}': {
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
    get: { operationId: 'getBook', responses: {
      '200': { description: 'Книга', content: { 'application/json': { schema: { $ref: '#/components/schemas/Book' } } } },
      '404': { description: 'Не найдена', content: { 'application/json': { schema: { type: 'object' } } } }
    } }
  } },
  components: { schemas: { Book: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, title: { type: 'string' } } } } }
});
const parse = value => parseOpenApi(JSON.stringify(value));
const valid = value => { const result = parse(value); assert.deepEqual(result.errors, []); return result; };
const errorLike = (value, pattern) => assert.ok(parse(value).errors.some(item => pattern.test(item.message)), pattern.toString());

test('public starters and syntax example parse without errors', () => {
  for (const source of [API_STARTER, API_HELP_EXAMPLE, ...API_EXERCISES.map(item => item.starterYaml)]) {
    const result = parseOpenApi(source);
    assert.deepEqual(result.errors, [], source);
    assert.ok(result.spec);
  }
  const demo = parseOpenApi(API_HELP_EXAMPLE);
  assert.equal(demo.operations[0].id, 'get:/tasks');
  assert.deepEqual(demo.stats, { paths: 1, operations: 1, schemas: 1 });
  assert.equal(demo.operations[0].line, 7);
});

test('JSON operation shape, parameters inheritance and 404 body', () => {
  const spec = base(), parsed = valid(spec);
  assert.equal(parsed.operations[0].path, '/books/{id}');
  assert.equal(parsed.operations[0].method, 'get');
  assert.deepEqual(parsed.operations[0].operation, spec.paths['/books/{id}'].get);
  assert.deepEqual(parsed.operations[0].pathItem, spec.paths['/books/{id}']);
  assert.ok(!parsed.warnings.some(item => item.message.includes('404')));
});

test('YAML duplicate keys and duplicate JSON keys are errors with lines', () => {
  const yaml = parseOpenApi('openapi: 3.1.0\ninfo: {title: A, version: "1"}\npaths: {}\npaths: {}');
  assert.equal(yaml.spec, null);
  assert.equal(yaml.errors[0].line, 4);
  assert.match(yaml.errors[0].message, /повторно/);
  const json = parseOpenApi('{"openapi":"3.1.0","info":{"title":"A","version":"1"},"paths":{},"paths":{}}');
  assert.equal(json.spec, null);
  assert.match(json.errors[0].message, /повторно/);
});

test('single-document, aliases, custom tags and non-JSON values are bounded', () => {
  for (const source of ['a: 1\n---\nb: 2', 'a: &x [1]\nb: *x', 'a: !!js/function blah', 'a: .nan', 'a: .inf']) {
    const parsed = parseOpenApi(source);
    assert.equal(parsed.spec, null, source);
    assert.ok(parsed.errors.length, source);
  }
  assert.equal(parseOpenApi(' ').spec, null);
  assert.equal(parseOpenApi('[]').spec, null);
  assert.match(parseOpenApi('x'.repeat(100001)).errors[0].message, /100 000/);
  assert.match(parseOpenApi('['.repeat(1000) + ']'.repeat(1000)).errors[0].message, /вложен/);
  const blockDepth = Array.from({ length: 100 }, (_, i) => `${' '.repeat(i * 2)}k:`).join('\n');
  assert.match(parseOpenApi(blockDepth).errors[0].message, /вложен/);
});

test('logical diagnostics retain spec and source locations', () => {
  const parsed = parseOpenApi('openapi: 3.1.0\ninfo:\n  title: A\n  version: 1\npaths: {}\n');
  assert.ok(parsed.spec);
  const issue = parsed.errors.find(item => item.path === '#/info/version');
  assert.equal(issue.line, 4);
  assert.match(issue.message, /строка/);
});

test('required info and unsupported versions are reported', () => {
  errorLike({ openapi: '3.1.0', paths: {} }, /info/);
  const spec = base(); spec.info.version = 2; errorLike(spec, /info.version/);
  spec.openapi = '3.2.0'; errorLike(spec, /Другие версии/);
});

test('3.1 permits components-only and missing responses; 3.0 requires paths/responses', () => {
  const componentsOnly = { openapi: '3.1.1', info: { title: 'A', version: '1' }, components: { schemas: { Any: true } } };
  assert.deepEqual(parse(componentsOnly).errors, []);
  errorLike({ ...componentsOnly, openapi: '3.0.4' }, /обязательно поле paths/);
  const spec = base(); delete spec.paths['/books/{id}'].get.responses;
  const result = valid(spec); assert.ok(result.warnings.some(item => /Добавьте responses/.test(item.message)));
  spec.openapi = '3.0.4'; errorLike(spec, /обязательно поле responses/);
  errorLike({ openapi: '3.1.1', info: { title: 'A', version: '1' } }, /paths, components или webhooks/);
});

test('response codes, descriptions and empty maps', () => {
  const spec = base(); const op = spec.paths['/books/{id}'].get;
  op.responses = { '2XX': { description: 'Успех' }, default: { description: '' } }; valid(spec);
  op.responses = { '2xx': { description: 'wrong' } }; errorLike(spec, /Ключ ответа/);
  op.responses = { '600': { description: 'wrong' } }; errorLike(spec, /Ключ ответа/);
  op.responses = { '200': {} }; errorLike(spec, /description/);
  op.responses = {}; errorLike(spec, /хотя бы один/);
});

test('204 body is an HTTP warning and 204 empty content is allowed', () => {
  const spec = base(), op = spec.paths['/books/{id}'].get;
  op.responses = { '204': { description: 'Удалено', content: { 'application/json': { schema: { type: 'object' } } } } };
  const checked = valid(spec);
  assert.ok(checked.warnings.some(item => /HTTP 204/.test(item.message)));
  op.responses['204'].content = {};
  assert.ok(!valid(spec).warnings.some(item => /HTTP 204/.test(item.message)));
});

test('duplicate operationId and equivalent templated paths', () => {
  const spec = base();
  spec.paths['/books/{id}'].post = structuredClone(spec.paths['/books/{id}'].get);
  errorLike(spec, /operationId.*уже/);
  delete spec.paths['/books/{id}'].post;
  spec.paths['/books/{anotherId}'] = {};
  errorLike(spec, /эквивалентен/);
});

test('path parameters are mandatory and must match names', () => {
  const spec = base(); spec.paths['/books/{id}'].parameters[0].required = 'true';
  errorLike(spec, /required: true/);
  spec.paths['/books/{id}'].parameters = []; errorLike(spec, /Для \{id\}/);
  spec.paths['/books/{id}'].parameters = [{ name: 'wrong', in: 'path', required: true, schema: { type: 'string' } }];
  errorLike(spec, /отсутствует в шаблоне/);
  spec.paths = { '/books/{id}': {} }; valid(spec);
});

test('operation parameter override is valid, duplicates within one list are not', () => {
  const spec = base(), item = spec.paths['/books/{id}'];
  item.get.parameters = [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }];
  valid(spec);
  item.get.parameters.push(structuredClone(item.get.parameters[0]));
  errorLike(spec, /пары|парой name\/in/);
});

test('parameter schema/content exclusion and content cardinality', () => {
  const spec = base(), param = spec.paths['/books/{id}'].parameters[0];
  param.content = { 'application/json': { schema: { type: 'string' } } };
  errorLike(spec, /ровно одно/);
  delete param.schema; valid(spec);
  param.content['text/plain'] = { schema: { type: 'string' } }; errorLike(spec, /ровно один медиатип/);
  delete param.content; errorLike(spec, /ровно одно/);
});

test('request body content and header schema validation', () => {
  const spec = base(); spec.paths['/books/{id}'].get.requestBody = {};
  errorLike(spec, /requestBody.*content/);
  delete spec.paths['/books/{id}'].get.requestBody;
  spec.paths['/books/{id}'].get.responses['200'].headers = { 'X-Count': { schema: { type: 'integer' } } }; valid(spec);
});

test('boolean schemas, union types and nullable differ between 3.0 and 3.1', () => {
  const spec = base(); spec.components.schemas = {
    Any: true, Never: false, Nullable: { type: ['string', 'null'] }, FreeObject: { type: 'object', additionalProperties: false }
  };
  delete spec.paths['/books/{id}'].get.responses['200'].content;
  valid(spec);
  spec.openapi = '3.0.4'; errorLike(spec, /Schema должна быть объектом/); errorLike(spec, /type — одна строка/);
  spec.components.schemas = { FreeObject: { type: 'object', additionalProperties: false }, Nullable: { type: 'string', nullable: true } }; valid(spec);
  spec.components.schemas.BadArray = { type: 'array' }; errorLike(spec, /обязательно поле items/);
});

test('schemas check required arrays, nested definitions and duplicate type names', () => {
  const spec = base(); spec.components.schemas.Book.required = true; errorLike(spec, /массив уникальных/);
  spec.components.schemas.Book.required = ['id']; spec.components.schemas.Book.properties.title.type = ['string', 'string'];
  errorLike(spec, /уникальных имён типов/);
  spec.components.schemas.Book.properties.title = { type: 'string', minLength: -1 }; errorLike(spec, /minLength/);
});

test('local refs resolve escaped pointers, percent-encoded Unicode and own properties', () => {
  const doc = JSON.parse('{"a/b":{"~1":false},"ключ":true,"__proto__":{"safe":42},"items":[10]}');
  assert.equal(resolveLocalRef(doc, '#/a~1b/~01'), false);
  assert.equal(resolveLocalRef(doc, '#/%D0%BA%D0%BB%D1%8E%D1%87'), true);
  assert.equal(resolveLocalRef(doc, '#/__proto__/safe'), 42);
  assert.equal(resolveLocalRef({}, '#/constructor'), undefined);
  assert.equal(resolveLocalRef(doc, '#/items/0'), 10);
  assert.equal(resolveLocalRef(doc, '#/items/length'), undefined);
  assert.equal(resolveLocalRef(doc, '#/a~2b'), undefined);
  assert.equal(resolveLocalRef(doc, '#/%ZZ'), undefined);
  assert.equal(resolveLocalRef(doc, 'https://example.com/spec.json#/a'), undefined);
  assert.equal(resolveLocalRef(doc, '#'), doc);
});

test('dangling refs are errors, external refs are warnings without fetching', () => {
  const spec = base(); spec.paths['/books/{id}'].get.responses['200'].content['application/json'].schema.$ref = '#/components/schemas/Missing';
  errorLike(spec, /Локальная ссылка.*не найдена/);
  spec.paths['/books/{id}'].get.responses['200'].content['application/json'].schema.$ref = 'https://example.com/schema.json';
  const checked = valid(spec); assert.ok(checked.warnings.some(item => /Внешний \$ref/.test(item.message)));
});

test('recursive schemas terminate and 3.1 $ref siblings are checked', () => {
  const spec = base(); spec.components.schemas.Book.properties.next = { $ref: '#/components/schemas/Book' }; valid(spec);
  spec.components.schemas.Book.properties.next.maxLength = -1; errorLike(spec, /maxLength/);
  spec.openapi = '3.0.4'; const checked = valid(spec);
  assert.ok(checked.warnings.some(item => /Соседние поля \$ref/.test(item.message)));
});

test('reference parameters, responses and path items are resolved', () => {
  const spec = base();
  spec.components.parameters = { BookId: spec.paths['/books/{id}'].parameters[0] };
  spec.paths['/books/{id}'].parameters = [{ $ref: '#/components/parameters/BookId' }];
  spec.components.responses = { NotFound: spec.paths['/books/{id}'].get.responses['404'] };
  spec.paths['/books/{id}'].get.responses['404'] = { $ref: '#/components/responses/NotFound' };
  spec.components.pathItems = { Book: spec.paths['/books/{id}'] };
  spec.paths['/books/{id}'] = { $ref: '#/components/pathItems/Book' };
  const checked = valid(spec); assert.equal(checked.operations.length, 1);
});

test('Path Item $ref permits non-conflicting sibling operations', () => {
  const spec = base();
  spec.components.pathItems = { Book: spec.paths['/books/{id}'] };
  spec.paths['/books/{id}'] = {
    $ref: '#/components/pathItems/Book',
    post: { operationId: 'createBook', responses: { '201': { description: 'Создана' } } }
  };
  const checked = valid(spec);
  assert.deepEqual(checked.operations.map(operation => operation.id).sort(), ['get:/books/{id}', 'post:/books/{id}']);
  assert.ok(!checked.warnings.some(item => /Соседние поля \$ref/.test(item.message)));
});

test('arbitrary example data containing $ref is not interpreted as a reference', () => {
  const spec = base(); spec.components.schemas.Book.example = { $ref: 'ordinary-user-value', required: true };
  const checked = valid(spec); assert.ok(!checked.warnings.some(item => /Внешний \$ref/.test(item.message)));
});

test('formatting JSON/YAML preserves data and permits incomplete logical drafts', () => {
  const json = formatSpec(API_HELP_EXAMPLE, 'json');
  const yaml = formatSpec(json, 'yaml');
  assert.doesNotMatch(yaml, /^\s*\{/);
  assert.match(yaml, /^"?paths"?:\s*$/m);
  assert.deepEqual(parseOpenApi(yaml).spec, parseOpenApi(API_HELP_EXAMPLE).spec);
  assert.equal(JSON.parse(formatSpec('info: {}', 'json')).info.constructor, Object);
  assert.throws(() => formatSpec('a: 1\na: 2', 'yaml'), /повторно/);
  assert.throws(() => formatSpec(API_HELP_EXAMPLE, 'xml'), /yaml или json/);
});

test('a method directly in paths formats without repairing the OpenAPI structure', () => {
  const source = 'openapi: 3.1.0\ninfo:\n  title: Бронирование времени\n  version: 1.0.0\npaths: {\n  get:\n    /\n}';
  const before = parseOpenApi(source);
  assert.deepEqual(before.spec.paths, { get: '/' });
  assert.equal(before.errors.length, 1);
  assert.equal(before.errors[0].path, '#/paths/get');
  assert.equal(before.errors[0].line, 6);
  assert.match(before.errors[0].message, /В paths сначала укажите путь \/…, затем внутри него метод get/);
  assert.ok(!before.warnings.some(item => /paths пуст/.test(item.message)));

  const formatted = formatSpec(source, 'yaml');
  assert.match(formatted, /^paths:\n  get: \/$/m);
  const after = parseOpenApi(formatted);
  assert.deepEqual(after.spec, before.spec);
  assert.deepEqual(Object.keys(after.spec.paths), ['get']);
  assert.deepEqual(after.errors, before.errors);
  assert.equal(after.operations.length, 0);
  assert.ok(!after.warnings.some(item => /paths пуст/.test(item.message)));
  assert.equal(formatSpec(formatted, 'yaml'), formatted);
});

test('empty paths differs from invalid keys and misplaced uppercase HTTP methods', () => {
  const spec = base();
  spec.paths = {};
  assert.ok(parse(spec).warnings.some(item => /paths пуст/.test(item.message)));

  spec.paths = { GET: {} };
  const method = parse(spec);
  assert.match(method.errors[0].message, /внутри него метод get/);
  assert.equal(method.errors[0].path, '#/paths/GET');
  assert.ok(!method.warnings.some(item => /paths пуст/.test(item.message)));

  spec.paths = { slots: {} };
  const invalidPath = parse(spec);
  assert.match(invalidPath.errors[0].message, /начинаться с «\/»/);
  assert.ok(!invalidPath.warnings.some(item => /paths пуст/.test(item.message)));
});

test('nested flow collections become stable block YAML with data and comments intact', () => {
  const source = `# Проверка форматирования
openapi: 3.1.0
info: { title: Бронирование времени, version: 1.0.0 } # О контракте
paths: {
  /slots: { # Список окон
    get: {
      operationId: listSlots,
      responses: {
        "200": {
          description: Свободные окна,
          content: { application/json: { schema: { type: array, items: { $ref: "#/components/schemas/Slot" } } } }
        }
      }
    }
  }
}
components: { schemas: { Slot: { type: object, required: [id], properties: { id: { type: string, example: "slot:1" } } } } } # Модель окна
`;
  const before = parseOpenApi(source);
  assert.deepEqual(before.errors, []);
  assert.equal(before.operations[0].id, 'get:/slots');
  const formatted = formatSpec(source, 'yaml');
  const after = parseOpenApi(formatted);
  assert.deepEqual(after.errors, []);
  assert.deepEqual(after.spec, before.spec);
  assert.equal(after.spec.components.schemas.Slot.properties.id.example, 'slot:1');
  assert.equal(after.operations[0].operation.responses['200'].content['application/json'].schema.items.$ref, '#/components/schemas/Slot');
  for (const comment of ['Проверка форматирования', 'О контракте', 'Список окон', 'Модель окна']) {
    assert.ok(formatted.includes(`# ${comment}`), comment);
  }
  const doc = parseDocument(formatted);
  assert.deepEqual(doc.errors, []);
  const nodes = [doc.contents];
  while (nodes.length) {
    const node = nodes.pop();
    if (isMap(node)) {
      assert.notEqual(node.flow, true, 'a mapping remains in flow style');
      for (const pair of node.items) nodes.push(pair.value);
    } else if (isSeq(node)) {
      assert.notEqual(node.flow, true, 'a sequence remains in flow style');
      nodes.push(...node.items);
    }
  }
  assert.equal(formatSpec(formatted, 'yaml'), formatted);
});

test('formatting rejects malformed YAML instead of treating it as an incomplete API draft', () => {
  const source = 'openapi: 3.1.0\ninfo: { title: Бронирование, version: 1.0.0 }\npaths: {\n  /slots: { get: [ }\n}';
  const parsed = parseOpenApi(source);
  assert.equal(parsed.spec, null);
  assert.ok(parsed.errors.length);
  for (const format of ['yaml', 'json']) assert.throws(() => formatSpec(source, format), /Ошибка YAML\/JSON/);
});

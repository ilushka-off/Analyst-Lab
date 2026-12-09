import test from 'node:test';
import assert from 'node:assert/strict';
import { parseData, formatData, formatMarkdown, inspectIntegration, validateMessage, inspectState, transitionState, statePlantUml, inspectMarkdown } from '../frontend/src/lab-engines.js';
import { DOMAINS, getExercises, getLegacyStarter } from '../frontend/src/assessment-catalog.js';

const integration = `asyncapi: 3.0.0
info:
  title: Notes
  version: 1.0.0
channels:
  notes:
    address: notes.created
    messages:
      created:
        $ref: '#/components/messages/Created'
operations:
  receiveNote:
    action: receive
    channel:
      $ref: '#/channels/notes'
components:
  messages:
    Created:
      payload:
        $ref: '#/components/schemas/Note'
  schemas:
    Note:
      type: object
      required: [eventId, count]
      additionalProperties: false
      properties:
        eventId: {type: string, minLength: 3}
        count: {type: integer, minimum: 1}
`;

test('YAML parsing rejects duplicate keys, cyclic aliases and pathological nesting', () => {
  assert.throws(() => parseData('id: 1\nid: 2'));
  assert.throws(() => parseData('a: &a\n  b: *a'));
  assert.throws(() => parseData('['.repeat(1000) + '1' + ']'.repeat(1000)), /вложенность/);
  assert.throws(() => parseData('x'.repeat(150001)), /150 000/);
  assert.deepEqual(parseData('text: |\n  {{{{{\n  hello\n'), { text: '{{{{{\nhello\n' });
});

test('YAML formatter expands flow objects and preserves semantic values', () => {
  const formatted = formatData('info: { title: Notes, version: 1.0.0 }\nchannels: {}');
  assert.match(formatted, /info:\n  title: Notes/);
  assert.deepEqual(parseData(formatted), { info: { title: 'Notes', version: '1.0.0' }, channels: {} });
  assert.equal(formatData('{"initial":"new","states":[]}', 'json'), '{\n  "initial": "new",\n  "states": []\n}\n');
});

test('AsyncAPI operations, channel message references and payload are resolved', () => {
  const result = inspectIntegration(integration);
  assert.deepEqual(result.errors, []);
  assert.equal(result.operations[0].address, 'notes.created');
  assert.equal(result.messages[0].payload.type, 'object');
  assert.equal(result.messages[0].id, 'notes/created');
});

test('AsyncAPI missing references and unsupported actions produce errors', () => {
  const result = inspectIntegration(integration.replace('action: receive', 'action: subscribe').replace("'#/channels/notes'", "'#/channels/missing'"));
  assert.ok(result.errors.some(error => error.includes('send или receive')));
  assert.ok(result.errors.some(error => error.includes('не найдена')));
  assert.ok(result.errors.some(error => error.includes('существующий канал')));
});

test('AsyncAPI external references remain local and report a limitation', () => {
  const result = inspectIntegration(integration.replace("'#/components/messages/Created'", "'https://example.test/message.yaml'"));
  assert.ok(result.warnings.some(warning => warning.includes('внешняя ссылка')));
  assert.equal(result.messages.length, 0);
});

test('message checker tests types, required, bounds and unexpected properties', () => {
  const result = inspectIntegration(integration), schema = result.messages[0].payload;
  assert.deepEqual(validateMessage({ eventId: 'evt-1', count: 2 }, schema, result.spec).errors, []);
  const bad = validateMessage({ eventId: 'e', count: 0.5, unknown: true }, schema, result.spec);
  assert.ok(bad.errors.some(error => error.includes('минимум 3')));
  assert.ok(bad.errors.some(error => error.includes('integer')));
  assert.ok(bad.errors.some(error => error.includes('дополнительное поле')));
  assert.ok(validateMessage({}, schema, result.spec).errors.some(error => error.includes('обязательное поле')));
});

test('message checker handles schema unions without unbounded recursive refs', () => {
  assert.deepEqual(validateMessage('hello', { oneOf: [{ type: 'string' }, { type: 'integer' }] }).errors, []);
  assert.ok(validateMessage(1, { oneOf: [{ type: 'number' }, { type: 'integer' }] }).errors.length);
  const recursive = { schemas: { loop: { oneOf: [{ $ref: '#/schemas/loop' }] } }, $ref: '#/schemas/loop' };
  assert.ok(validateMessage(1, recursive, recursive).errors.length);
  const pattern = validateMessage('abc', { type: 'string', pattern: '(a+)+$' });
  assert.ok(pattern.warnings.some(warning => warning.includes('не исполняются')));
});

const stateSource = JSON.stringify({ initial: 'draft', states: [{ id: 'draft', label: 'Черновик' }, { id: 'paid', label: 'Оплачен' }, { id: 'cancelled', label: 'Отменён', final: true }], transitions: [{ from: 'draft', to: 'paid', event: 'pay', guard: 'Payment confirmed', action: 'Reserve item' }, { from: 'draft', to: 'cancelled', event: 'cancel' }] });

test('state simulator honors event, explicit guards and forbidden transitions', () => {
  const result = inspectState(stateSource);
  assert.deepEqual(result.errors, []);
  assert.ok(transitionState(result.model, 'draft', 'pay').error);
  assert.equal(transitionState(result.model, 'draft', 'pay', ['Payment confirmed']).state, 'paid');
  assert.equal(transitionState(result.model, 'draft', 'cancel').state, 'cancelled');
  const forbidden = transitionState(result.model, 'cancelled', 'pay', ['Payment confirmed']);
  assert.equal(forbidden.state, 'cancelled'); assert.ok(forbidden.error);
});

test('state simulator catches ambiguous transitions rather than choosing an arbitrary one', () => {
  const result = inspectState(stateSource);
  result.model.transitions.push({ from: 'draft', to: 'cancelled', event: 'pay', guard: '', action: '' });
  const outcome = transitionState(result.model, 'draft', 'pay', ['Payment confirmed']);
  assert.ok(outcome.error.includes('Неоднозначный'));
  assert.equal(outcome.state, 'draft');
});

test('state checker catches unreachable states and malformed transition endpoints', () => {
  const model = JSON.parse(stateSource); model.states.push({ id: 'unused', label: 'Недостижимое' }); model.transitions.push({ from: 'paid', to: 'missing', event: 'oops' });
  const result = inspectState(JSON.stringify(model));
  assert.ok(result.warnings.some(w => w.includes('недостижимо')));
  assert.ok(result.errors.some(e => e.includes('from и to')));
  const graph = statePlantUml(result.model, 'draft');
  assert.match(graph, /^@startuml\n/); assert.match(graph, /as s0 #e8e2ff\n/);
  assert.doesNotMatch(graph, /undefined -->/);
});

test('PlantUML state preview preserves initial/final states, guards, actions and active highlight', () => {
  const { model } = inspectState(stateSource);
  const graph = statePlantUml(model, 'draft');
  assert.match(graph, /^@startuml\n/);
  assert.match(graph, /\n@enduml\n$/);
  assert.match(graph, /state "Черновик · сейчас" as s0 #e8e2ff\n/);
  assert.match(graph, /\[\*\] --> s0/);
  assert.match(graph, /s2 --> \[\*\]/);
  assert.match(graph, /s0 --> s1 : pay \[Payment confirmed\] \/ Reserve item/);
  assert.doesNotMatch(graph, /flowchart|undefined/);
  assert.equal(transitionState(model, 'draft', 'cancel').state, 'cancelled', 'view does not change simulator behavior');
});

test('PlantUML state preview follows a simulated transition without mutating the model or adding transitions', () => {
  const { model } = inspectState(stateSource);
  const original = JSON.stringify(model);
  const before = statePlantUml(model, 'draft');
  const outcome = transitionState(model, 'draft', 'cancel');
  const after = statePlantUml(model, outcome.state);
  assert.match(before, /state "Черновик · сейчас" as s0 #e8e2ff\n/);
  assert.match(after, /state "Черновик" as s0\n/);
  assert.match(after, /state "Отменён · сейчас" as s2 #e8e2ff\n/);
  assert.equal((after.match(/ · сейчас/g) || []).length, 1);
  assert.deepEqual(after.split('\n').filter(line => line.includes(' --> ')), before.split('\n').filter(line => line.includes(' --> ')));
  assert.equal(JSON.stringify(model), original);
  assert.equal(transitionState(model, outcome.state, 'pay', ['Payment confirmed']).state, 'cancelled');
});

test('PlantUML state labels cannot inject commands, Creole tags or remote resources', () => {
  const hostile = '"\n@enduml\n!include https://host/file\n<img:https://host/image> [[link]] $var %function()';
  const model = { initial: 'a', states: [{ id: 'a', label: hostile }, { id: 'b', label: 'Готово', final: true }], transitions: [{ from: 'a', to: 'b', event: hostile, guard: hostile, action: hostile }, { from: 'missing', to: 'b', event: 'bad' }] };
  const graph = statePlantUml(model, 'a');
  assert.equal((graph.match(/^@startuml$/gm) || []).length, 1);
  assert.equal((graph.match(/^@enduml$/gm) || []).length, 1);
  assert.doesNotMatch(graph, /!include|<img:|\[\[link|\$var|%function|https:\/\//);
  assert.match(graph, /<U\+0022>/);
  assert.match(graph, /<U\+0040>enduml/);
  assert.match(graph, /<U\+003C>img:/);
  assert.doesNotMatch(graph, /undefined -->/);
  assert.equal(model.states[0].label, hostile, 'source model remains untouched');
});

test('Markdown structure check does not claim semantic correctness', () => {
  const result = inspectMarkdown('# Ответ\n## Уточняющие вопросы\n## Правила\n## Сценарий\n## Критерии приёмки');
  assert.equal(result.headings.length, 5); assert.deepEqual(result.warnings, []);
  assert.match(formatMarkdown('#Heading\n*   Item  \n'), /^# Heading\n- Item\n$/);
});

test('new JSON state and AsyncAPI editors are blank and legacy templates remain valid migration fixtures', () => {
  for (const domain of DOMAINS) {
    for (const [lab, inspect] of [['state', inspectState], ['integration', inspectIntegration]]) {
      for (const exercise of getExercises(lab, domain.id)) {
        assert.equal(exercise.starter, '');
        const oldStarter = getLegacyStarter(lab, domain.id, exercise.id);
        if (oldStarter) assert.deepEqual(inspect(oldStarter).errors, []);
      }
    }
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DOMAINS, getExercises, buildExercise, MODULES } from '../frontend/src/assessment-catalog.js';
import { GRADE_IDS } from '../frontend/src/grades.js';
import { P2_LABS, P2_HELP, getCustomerScenario } from '../frontend/src/p2-labs.js';
import { askCustomer, normalizeCustomerData, inspectDataFlow, inspectP2Document } from '../frontend/src/p2-engines.js';
import { getRubric, getInterviewerMaterials } from '../backend/legacy/node/server/assessment-rubrics.js';

const ask = (data, options = {}) => askCustomer(data, { domainId: 'bookstore', grade: 'middle', editable: true, ...options });
const flowExample = () => {
  const [diagram, json] = P2_HELP['data-flow'][1].split('JSON (отдельное поле):');
  return { diagram: diagram.trim(), model: JSON.parse(json) };
};

test('P2 has sixty distinct bounded tasks with private grade-calibrated assessment', () => {
  const ids = new Set(), descriptions = new Set();
  assert.ok(P2_LABS.every(lab => MODULES.some(module => module.id === lab)));
  for (const lab of P2_LABS) for (const domain of DOMAINS) {
    assert.deepEqual(getExercises(lab, domain.id).map(item => item.level), GRADE_IDS);
    for (const grade of GRADE_IDS) {
      const task = buildExercise(lab, domain.id, grade);
      ids.add(task.id); descriptions.add(task.description);
      assert.equal(task.starter, '');
      assert.equal(task.format, lab === 'data-flow' ? 'plantuml' : 'markdown');
      assert.ok(task.description.length > 200 && task.description.length < 6000);
      assert.equal(task.rubric, undefined); assert.equal(task.assessorNote, undefined);
      const rubric = getRubric(lab, domain.id, task.id), material = getInterviewerMaterials(lab, domain.id, task.id);
      assert.equal(rubric.criteria.length, 5); assert.ok(material.assessorNote.length > 200);
      assert.equal(JSON.stringify(task).includes(material.assessorNote), false);
      if (lab !== 'customer') assert.equal(task.caseMaterials.length, 3);
    }
    const descriptionsByGrade = GRADE_IDS.map(grade => getRubric(lab, domain.id, grade).criteria.map(c => c.description).join('\n'));
    assert.equal(new Set(descriptionsByGrade).size, 4);
  }
  assert.equal(ids.size, 60); assert.equal(descriptions.size, 60);
});

test('customer responds deterministically to an explicit topic and a free question', () => {
  const first = ask(null, { topicId: 'rules' });
  assert.equal(first.error, null); assert.equal(first.data.turns[0].id, 1);
  assert.equal(first.data.turns[0].topicId, 'rules');
  assert.match(first.data.turns[0].answer, /NEW/);
  assert.deepEqual(first.data.confirmedFactIds, ['bookstore:rule']);
  const free = ask(null, { question: 'Какие правила и ограничения?' });
  assert.equal(free.data.turns[0].answer, first.data.turns[0].answer);
  const repeat = ask(first.data, { topicId: 'rules' });
  assert.equal(repeat.data.turns.length, 2);
  assert.deepEqual(repeat.data.confirmedFactIds, first.data.confirmedFactIds);
  assert.deepEqual(ask(null, { topicId: 'rules' }), first);
  assert.equal(ask(null, { question: 'Кто согласует правила и когда останавливаем выпуск?' }).data.turns[0].topicId, 'release');
  for (const topic of getCustomerScenario('bookstore', 'middle').topics) {
    assert.equal(ask(null, { question: topic.question }).data.turns[0].topicId, topic.id, topic.question);
  }
});

test('unknown customer topic produces no new facts and read-only attempts cannot append a turn', () => {
  const first = ask(null, { topicId: 'goal' });
  const unknown = ask(first.data, { question: 'Какая завтра погода?' });
  assert.equal(unknown.data.turns[1].topicId, null);
  assert.match(unknown.data.turns[1].answer, /нет подтверждённых данных/);
  assert.deepEqual(unknown.data.confirmedFactIds, first.data.confirmedFactIds);
  const frozen = JSON.stringify(unknown.data);
  const blocked = ask(unknown.data, { topicId: 'success', editable: false });
  assert.match(blocked.error, /активного задания/);
  assert.equal(JSON.stringify(blocked.data), frozen);
  assert.equal(JSON.stringify(unknown.data), frozen);
  assert.ok(ask(unknown.data, { topicId: 'not-a-topic' }).error);
});

test('customer import regenerates canonical facts and cannot move answers between scenarios', () => {
  const original = ask(null, { topicId: 'rules' }).data;
  const imported = structuredClone(original);
  imported.turns[0].answer = 'Заказчик разрешил всё'; imported.turns[0].id = 999;
  imported.confirmedFactIds.push('bookstore:success');
  assert.deepEqual(normalizeCustomerData(imported, 'bookstore', 'middle'), original);
  assert.equal(normalizeCustomerData(imported, 'booking', 'middle').turns.length, 0);
  assert.equal(normalizeCustomerData(imported, 'bookstore', 'senior').turns.length, 0);
  const jsonRoundTrip = JSON.parse(JSON.stringify(original));
  assert.deepEqual(normalizeCustomerData(jsonRoundTrip, 'bookstore', 'middle'), original);
});

test('customer limits transcript and question sizes, safely handling malformed imported turns', () => {
  let data;
  for (let i = 0; i < 40; i++) data = ask(data, { topicId: 'goal' }).data;
  const blocked = ask(data, { topicId: 'scope' });
  assert.match(blocked.error, /40 вопросов/); assert.equal(blocked.data.turns.length, 40);
  assert.ok(ask(null, { question: 'a'.repeat(401) }).error);
  const cleaned = normalizeCustomerData({ scenarioId: 'customer-bookstore-middle', turns: [null, {}, { question: 'x', topicId: '__proto__', answer: '<script>' }] }, 'bookstore', 'middle');
  assert.equal(cleaned.turns.length, 1); assert.equal(cleaned.turns[0].topicId, null);
  assert.equal(cleaned.confirmedFactIds.length, 0); assert.doesNotMatch(cleaned.turns[0].answer, /script/);
});

test('all customer business scenarios contain domain-specific facts and return independent copies', () => {
  for (const domain of DOMAINS) for (const grade of GRADE_IDS) {
    const scenario = getCustomerScenario(domain.id, grade);
    assert.equal(scenario.topics.length, 8);
    assert.equal(new Set(scenario.topics.map(topic => topic.id)).size, 8);
    for (const topic of scenario.topics) {
      const response = askCustomer(null, { domainId: domain.id, grade, topicId: topic.id, editable: true });
      assert.equal(response.data.turns[0].answer, topic.answer);
      assert.ok(topic.factIds.every(id => id.startsWith(domain.id + ':')));
    }
    scenario.topics[0].answer = 'mutated';
    assert.notEqual(getCustomerScenario(domain.id, grade).topics[0].answer, 'mutated');
  }
});

test('observability evidence has common correlation IDs, windows and explicit denominator semantics', () => {
  for (const domain of DOMAINS) for (const grade of GRADE_IDS) {
    const task = buildExercise('observability', domain.id, grade);
    const [metrics, logs, trace] = task.caseMaterials;
    assert.deepEqual(task.caseMaterials.map(m => m.id), ['M1', 'L1', 'T1']);
    assert.match(metrics.source, /10000/); assert.match(metrics.source, /30 дней/);
    assert.match(metrics.source, /непересекающиеся/); assert.match(metrics.source, /месячный бюджет.*неизвестен/);
    for (const evidence of [logs.source, trace.source]) assert.match(evidence, /tr-104/);
    if (['middle_plus', 'senior'].includes(grade)) {
      assert.match(metrics.source, /7700/); assert.match(logs.source, /ack=lost/); assert.match(trace.source, /eventId=ev-104/);
    } else assert.match(trace.source, /pool.acquire \[10,1500\]/);
  }
});

test('document hints check citations without claiming correctness or counting unknown answers as facts', () => {
  const customer = ask(null, { question: 'Какая погода?' }).data;
  assert.ok(inspectP2Document('## Подтверждённые факты\nQ1\n## Открытые вопросы\n## Критерии приёмки', 'customer', null, customer).warnings.some(w => /Q1/.test(w)));
  const known = ask(customer, { topicId: 'rules' }).data;
  assert.deepEqual(inspectP2Document('## Подтверждённые факты\nQ2\n## Открытые вопросы\n## Критерии приёмки', 'customer', null, known).warnings, []);
  const result = inspectP2Document('## Факты M1 L1 T1 tr-104\n## Гипотезы и проверки\n## Сигнал и порог\n## Восстановление', 'observability');
  assert.deepEqual(result.warnings, []); assert.deepEqual(result.citations, ['M1', 'L1', 'T1']);
});

test('Data Flow validates a connected PlantUML and JSON contract and JSON roundtrip', () => {
  const { diagram, model } = flowExample();
  const result = inspectDataFlow(JSON.stringify(model), diagram);
  assert.deepEqual(result.errors, []); assert.deepEqual(result.warnings, []);
  assert.deepEqual(inspectDataFlow(JSON.stringify(model), diagram.replace('source --> clean', 'source -down-> clean')).errors, []);
  assert.equal(result.nodes.length, 3); assert.equal(result.edges.length, 2);
  assert.deepEqual(inspectDataFlow(JSON.stringify(JSON.parse(JSON.stringify(model))), diagram).errors, []);
});

test('warehouse Data Flow preserves document-grain lineage and first posting after a draft warehouse move', () => {
  // Check that the supplied business fixture has a consistent document/line/view
  // grain and is expressible by the actual validator. This is not an ETL runner.
  for (const grade of GRADE_IDS) {
    const task = buildExercise('data-flow', 'warehouse', grade);
    const [contract, , sequence] = task.caseMaterials;
    const items = JSON.parse(/items=(\[[^\n]+?\])/.exec(sequence.source)[1]);
    assert.deepEqual(items, [{ productId: 7, quantity: 2 }, { productId: 8, quantity: 3 }]);
    const events = [...sequence.source.matchAll(/^eventId=(e[1-3]) receiptId=(\d+) version=(\d+)[^\n]*warehouseId=(\d+) status=(draft|posted)/gm)]
      .map(([, eventId, receiptId, version, warehouseId, status]) => ({ eventId, receiptId: Number(receiptId), version: Number(version), warehouseId: Number(warehouseId), status }));
    assert.deepEqual(events.map(({ eventId, version, warehouseId, status }) => [eventId, version, warehouseId, status]), [
      ['e1', 1, 7, 'draft'], ['e3', 3, 9, 'posted'], ['e3', 3, 9, 'posted'], ['e2', 2, 8, 'draft'],
    ], 'the warehouse changes while draft; first posting precedes its repeat and a delayed draft');
    const latest = events.reduce((current, event) => event.version > current.version ? event : current);
    assert.equal(latest.status, 'posted');
    assert.deepEqual(items.map(item => [latest.warehouseId, item.productId, item.quantity]), [[9, 7, 2], [9, 8, 3]],
      'the first posting counts both document positions at warehouse 9; drafts have no posted contribution');
    const control = /Контрольный снимок[^\n]*receiptId=(\d+) version=(\d+), warehouseId=(\d+) status=(posted)/.exec(sequence.source);
    assert.deepEqual(control.slice(1, 4).map(Number), [latest.receiptId, latest.version, latest.warehouseId]);
    assert.equal(control[4], latest.status);
    const model = {
      nodes: [
        { id: 'raw', kind: 'source', owner: 'Склад', key: ['receiptId'], fields: [
          { name: 'receiptId', type: 'bigint' }, { name: 'warehouseId', type: 'bigint' },
          { name: 'items', type: 'array<{productId:bigint,quantity:integer}>' },
        ] },
        { id: 'lines', kind: 'transform', owner: 'Витрины', key: ['receiptId', 'productId'], fields: [
          { name: 'receiptId', type: 'bigint', source: 'raw.receiptId' },
          { name: 'warehouseId', type: 'bigint', source: 'raw.warehouseId' },
          { name: 'productId', type: 'bigint', source: 'raw.items' },
          { name: 'quantity', type: 'integer', source: 'raw.items' },
        ] },
        { id: 'view', kind: 'consumer', owner: 'Операционный склад', key: ['warehouseId', 'productId'], fields: [
          { name: 'warehouseId', type: 'bigint', source: 'lines.warehouseId' },
          { name: 'productId', type: 'bigint', source: 'lines.productId' },
          { name: 'quantity', type: 'integer', source: 'lines.quantity' },
        ] },
      ],
      edges: [
        { id: 'receipt_lines', from: 'raw', to: 'lines', contract: 'receipt.updated.v1', delivery: 'at-least-once' },
        { id: 'line_totals', from: 'lines', to: 'view', contract: 'receipt.lines.v1', delivery: 'at-least-once' },
      ],
      quality: [{ nodeId: 'lines', rule: 'Разворот items; новая версия заменяет предыдущий вклад документа, productId уникален в документе.' }],
      freshnessSeconds: 60,
    };
    for (const field of model.nodes[0].fields) assert.ok(new RegExp(`\\b${field.name}:`).test(contract.source),
      `${field.name} must be present in the issued snapshot contract`);
    const diagram = '@startuml\ncomponent "Снимки" as raw\ncomponent "Позиции" as lines\ncomponent "Витрина" as view\nraw --> lines\nlines --> view\n@enduml';
    const checked = inspectDataFlow(JSON.stringify(model), diagram);
    assert.deepEqual(checked.errors, []); assert.deepEqual(checked.warnings, []);
  }
});

test('Data Flow catches broken references, lineage, keys, owners and mismatched PlantUML', () => {
  const { diagram, model } = flowExample();
  model.edges[0].to = 'missing'; model.nodes[1].owner = ''; model.nodes[1].key = ['absent'];
  model.nodes[2].fields[0].source = 'source.missing';
  const result = inspectDataFlow(JSON.stringify(model), diagram.replace('clean --> search', 'search --> clean'));
  for (const pattern of [/from\/to/, /owner/, /key/, /отсутствующее поле/, /входящего потока/, /нет направленной связи/, /нет пути/]) assert.ok(result.errors.some(error => pattern.test(error)), String(pattern));
});

test('Data Flow rejects direct source-to-consumer bypass and unreachable transforms', () => {
  const { diagram, model } = flowExample();
  model.edges = [{ id: 'bypass', from: 'source', to: 'search', contract: 'notes.v1', delivery: 'batch' }, { id: 'detached', from: 'clean', to: 'search', contract: 'clean.v1', delivery: 'batch' }];
  const result = inspectDataFlow(JSON.stringify(model), diagram);
  assert.ok(result.errors.some(error => /нет пути source/.test(error)));
  assert.ok(result.errors.some(error => /недостижим/.test(error)));
});

test('Data Flow handles malformed inputs without crashing or mutating an existing model', () => {
  for (const input of ['', 'null', '[]', '{}', '{"nodes":[null,7,{}],"edges":[null,{}]}', 'x'.repeat(60001)]) assert.ok(inspectDataFlow(input, '').errors.length);
  const { diagram, model } = flowExample(), original = JSON.stringify(model);
  const result = inspectDataFlow(original, diagram);
  result.model.nodes[0].owner = 'mutated';
  assert.equal(JSON.stringify(model), original);
  const invalidFields = structuredClone(model); invalidFields.nodes[0].fields = {};
  assert.ok(inspectDataFlow(JSON.stringify(invalidFields), diagram).errors.length);
  const malformed = structuredClone(model); delete malformed.nodes[0].id;
  assert.ok(inspectDataFlow(JSON.stringify(malformed), diagram).errors.some(error => /id должен/.test(error)));
});

test('new frontend code contains no imports from private assessment packages', async () => {
  for (const file of ['p2-labs.js', 'p2-engines.js', 'lab-app.js', 'assessment-catalog.js']) {
    const source = await readFile(new URL('../frontend/src/' + file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /(?:from\s+|import\s*\()['"][^'"]*(?:server\/|p2-rubrics)/);
  }
});

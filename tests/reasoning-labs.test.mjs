import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAINS, getExercises, buildExercise, getLegacyStarter } from '../frontend/src/assessment-catalog.js';
import { GRADE_IDS } from '../frontend/src/grades.js';
import { REASONING_LABS, buildReasoningExercise, inspectReasoningDocument, reasoningSection, REASONING_HELP } from '../frontend/src/reasoning-labs.js';

test('reasoning cases cover each domain and grade with fresh inputs and blank answers', () => {
  const descriptions = new Set();
  for (const lab of REASONING_LABS) for (const domain of DOMAINS) {
    const cases = getExercises(lab, domain.id);
    assert.deepEqual(cases.map(item => item.level), GRADE_IDS);
    for (const exercise of cases) {
      assert.equal(exercise.format, 'markdown');
      assert.equal(exercise.starter, '');
      assert.equal(getLegacyStarter(lab, domain.id, exercise.id), '');
      assert.ok(exercise.caseMaterials.length >= 3);
      assert.equal(new Set(exercise.caseMaterials.map(item => item.id)).size, exercise.caseMaterials.length);
      for (const input of exercise.caseMaterials) {
        assert.ok(input.source.length > 100, `${exercise.id}:${input.id}`);
        assert.ok(input.title.startsWith(input.id));
      }
      assert.equal(descriptions.has(exercise.description), false);
      descriptions.add(exercise.description);
      exercise.caseMaterials[0].source = 'mutated';
      exercise.checklist[0] = 'mutated';
      const fresh = buildExercise(lab, domain.id, exercise.level);
      assert.notEqual(fresh.caseMaterials[0].source, 'mutated');
      assert.notEqual(fresh.checklist[0], 'mutated');
    }
  }
  assert.equal(descriptions.size, 60);
  assert.equal(buildReasoningExercise('debug', 'unknown', 'middle'), undefined);
  assert.equal(buildReasoningExercise('debug', 'booking', 'unknown'), undefined);
  assert.equal(buildReasoningExercise('unknown', 'booking', 'middle'), undefined);
});

test('incident evidence correlates HTTP, Kafka and SQL with grade-specific failures', () => {
  for (const domain of DOMAINS) {
    const logs = [];
    for (const level of GRADE_IDS) {
      const item = buildExercise('debug', domain.id, level);
      assert.deepEqual(item.caseMaterials.map(material => material.id), ['D1', 'D2', 'D3', 'D4']);
      const http = item.caseMaterials[1].source, sql = item.caseMaterials[2].source, kafka = item.caseMaterials[3].source;
      assert.match(http, /202 означает только принятие/);
      for (const source of [http, sql, kafka]) assert.match(source, /trace-104/);
      assert.match(sql, /SQLSTATE (23503|40001|42703)/);
      assert.match(kafka, /partition=2 offset=881 key=104/);
      assert.match(kafka, /evt-104/);
      logs.push(sql);
    }
    assert.equal(new Set(logs).size, 4, domain.id);
  }
  const middle = buildExercise('debug', 'booking', 'middle').caseMaterials[2].source;
  assert.match(middle, /COMMIT;\nBEGIN;/);
  assert.match(middle, /23505 duplicate key/);
  const plus = buildExercise('debug', 'booking', 'middle_plus').caseMaterials[3].source;
  assert.match(plus, /evt-103 version=1/);
  assert.match(plus, /обработки.*|Обработка слушателя параллельная/);
});

test('test-design inputs define observable boundaries, authorization and concurrent outcomes', () => {
  for (const domain of DOMAINS) {
    const item = buildExercise('test-design', domain.id, 'middle_plus');
    const text = item.caseMaterials.map(input => input.source).join('\n');
    assert.match(text, /400/);
    assert.match(text, /403/);
    assert.match(text, /404/);
    assert.match(text, /409/);
    assert.match(text, /атомарн/);
    assert.match(text, /барьер/);
    assert.match(item.description, /допустимые исходы обеих операций/);
  }
  const booking = buildExercise('test-design', 'booking', 'junior').caseMaterials[0].source;
  assert.match(booking, /1–80 Unicode/);
  assert.match(booking, /в точности в момент начала/);
  const learning = buildExercise('test-design', 'learning', 'middle').caseMaterials[1].source;
  assert.match(learning, /не меняет completedAt/);
  const warehouse = buildExercise('test-design', 'warehouse', 'middle').caseMaterials[1].source;
  assert.match(warehouse, /не увеличивает остаток второй раз/);
});

test('change-impact inputs supply current SQL/API/events, new rules and coexistence constraints', () => {
  for (const domain of DOMAINS) {
    const item = buildExercise('change-impact', domain.id, 'senior');
    const before = item.caseMaterials[0].source, after = item.caseMaterials[1].source, rollout = item.caseMaterials[2].source;
    assert.match(before, /CREATE TABLE/);
    assert.match(before, /POST|PUT/);
    assert.match(before, /Event .+\.v1/);
    assert.match(before, /Компоненты:/);
    assert.match(after, /Первая версия/);
    assert.match(rollout, /30 дней/);
    assert.match(rollout, /события могут задерживаться/);
    assert.match(rollout, /Откат/);
    assert.match(item.description, /PlantUML/);
  }
});

test('structure hints accept multilingual themes but never score correctness or inject solution text', () => {
  assert.deepEqual(inspectReasoningDocument('', 'debug').warnings, []);
  const incomplete = inspectReasoningDocument('# Факты\nD1: виден 202', 'debug');
  assert.equal(incomplete.coverage.find(item => item.title === 'Факты и хронология').present, true);
  assert.equal(incomplete.coverage.find(item => item.title === 'Гипотезы').present, false);
  assert.ok(incomplete.warnings.some(item => item.includes('План проверок')));
  const complete = inspectReasoningDocument('# Факты D1\n## Гипотезы\n## План проверок\n## Восстановление', 'debug');
  assert.deepEqual(complete.warnings, []);
  assert.equal(complete.score, undefined);
  assert.equal(complete.correct, undefined);
  for (const lab of REASONING_LABS) {
    assert.match(reasoningSection(lab), /^\n\n##/);
    assert.equal(REASONING_HELP[lab].length, 2);
  }
  assert.equal(reasoningSection('unknown'), '');
});

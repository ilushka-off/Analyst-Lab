import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { readFile } from 'node:fs/promises';
import { MODULES, DOMAINS, LEVELS, getExercises, getExercise, buildExercise, getLegacyStarter } from '../frontend/src/assessment-catalog.js';
import { getAssessmentExercise, getRubric, getInterviewerMaterials } from '../backend/legacy/node/server/assessment-rubrics.js';
import { getSqlDataset } from '../frontend/src/sql-domains.js';
import { GRADE_IDS } from '../frontend/src/grades.js';

const newLabs = ['sequence', 'requirements', 'review', 'integration', 'state', 'bpmn', 'architecture', 'debug', 'test-design', 'change-impact', 'customer', 'observability', 'data-flow'];

test('all seventeen labs offer each of four grades in every domain with distinct bounded briefs', () => {
  assert.equal(MODULES.length, 17);
  assert.equal(DOMAINS.length, 5);
  assert.deepEqual(LEVELS.map(item => item.title), ['Junior', 'Middle', 'Middle+', 'Senior']);
  const ids = new Set(), descriptions = new Set();
  for (const { id: lab } of MODULES) for (const domain of DOMAINS) {
    const exercises = getExercises(lab, domain.id);
    assert.deepEqual(GRADE_IDS.filter(grade => exercises.some(item => item.level === grade)), GRADE_IDS);
    if (lab === 'broker') assert.equal(exercises.length, 12);
    else if (lab !== 'sql') assert.equal(exercises.length, 4);
    for (const item of exercises) {
      if (newLabs.includes(lab)) assert.equal(item.id, `${lab}-${domain.id}-${item.level}`);
      assert.ok(item.title.length >= 10 && item.title.length <= 120);
      assert.ok(item.description.length > 100 && item.description.length < 6000, item.id);
      assert.ok(item.minutes >= 5 && item.minutes <= 20, item.id);
      if (lab === 'broker') { assert.deepEqual(JSON.parse(item.starter).actions, []); assert.equal(item.format, 'json'); }
      else assert.equal(item.starter, '', item.id);
      assert.ok(item.checklist.length >= 4);
      assert.ok(item.changeRequest.length > 50);
      const key = lab + ':' + domain.id + ':' + item.id;
      assert.ok(!ids.has(key)); ids.add(key);
      assert.ok(!descriptions.has(item.description)); descriptions.add(item.description);
    }
  }
  assert.equal(ids.size, 388);
});

test('broker grade filters expose three exact selectable profiles while defaults and old links stay stable', () => {
  for (const domain of DOMAINS) for (const grade of GRADE_IDS) {
    const pair = getExercises('broker', domain.id, grade);
    assert.equal(pair.length, 3);
    assert.deepEqual(new Set(pair.map(item => { const doc = JSON.parse(item.starter); return doc.broker + ':' + doc.version; })), new Set(['kafka:1', 'rabbitmq:1', 'kafka:2']));
    assert.equal(buildExercise('broker', domain.id, grade).id, `broker-${domain.id}-${grade}`);
    for (const item of pair) assert.deepEqual(getExercise('broker', domain.id, item.id), item);
  }
});

test('legacy catalog keeps original SQL and API exercise identifiers and briefs', () => {
  for (const domain of DOMAINS) {
    assert.equal(buildExercise('er', domain.id).description, domain.erTask.description);
    assert.equal(buildExercise('api', domain.id).id, domain.apiExercise.id);
    assert.equal(buildExercise('api', domain.id).description, domain.apiExercise.description);
    const originals = getSqlDataset(domain.id).exercises;
    assert.deepEqual(getExercises('sql', domain.id).map(item => item.id), originals.map(item => item.id));
    for (const item of getExercises('sql', domain.id)) {
      assert.equal(item.description, originals.find(original => original.id === item.id).description);
      assert.equal(item.solutionSql, undefined);
      assert.equal(item.hint, undefined);
      assert.equal(item.expectedColumns, undefined);
      assert.equal(item.level, originals.find(original => original.id === item.id).grade);
    }
  }
});

test('all new Sequence and Architecture tasks use PlantUML without rewriting legacy starters', () => {
  for (const domain of DOMAINS) for (const level of GRADE_IDS) {
    const architecture = buildExercise('architecture', domain.id, level);
    assert.equal(architecture.format, 'plantuml');
    assert.equal(architecture.starter, '');
    assert.match(architecture.description, /PlantUML/);
    const sequence = buildExercise('sequence', domain.id, level);
    assert.equal(sequence.format, 'plantuml');
    assert.equal(sequence.starter, '');
    assert.match(sequence.description, /PlantUML/);
    assert.equal(buildExercise('state', domain.id, level).format, 'json');
    const legacy = getLegacyStarter('architecture', domain.id, architecture.id);
    if (level === 'middle_plus') assert.equal(legacy, '');
    else {
      assert.match(legacy, /^flowchart TB\n/);
      assert.doesNotMatch(legacy, /@startuml/);
    }
    const legacySequence = getLegacyStarter('sequence', domain.id, sequence.id);
    if (level === 'middle_plus') assert.equal(legacySequence, '');
    else {
      assert.match(legacySequence, /^sequenceDiagram\n/);
      assert.doesNotMatch(legacySequence, /@startuml/);
    }
  }
});

test('lookup rejects unknown ids, modules and domains instead of silently changing a task', () => {
  assert.deepEqual(getExercises('missing', 'bookstore'), []);
  assert.deepEqual(getExercises('sequence', 'missing'), []);
  assert.equal(getExercise('sequence', 'booking', 'sequence-bookstore-middle'), undefined);
  assert.equal(getAssessmentExercise('sequence', 'booking', 'injected-task'), undefined);
  assert.equal(getAssessmentExercise('sequence', 'booking', 'senior').id, 'sequence-booking-senior');
  assert.equal(getAssessmentExercise('er', 'booking', 'junior').id, 'er-booking-junior');
  assert.equal(getAssessmentExercise('api', 'booking', 'middle_plus').id, 'api-booking-middle_plus');
  assert.equal(buildExercise('er', 'booking', 'invented'), undefined);
  assert.deepEqual(getExercises('er', 'booking', 'invented'), []);
  for (const lab of MODULES) for (const domain of DOMAINS) for (const grade of GRADE_IDS) {
    const filtered = getExercises(lab.id, domain.id, grade);
    assert.ok(filtered.length);
    assert.ok(filtered.every(item => item.level === grade));
    assert.equal(buildExercise(lab.id, domain.id, grade)?.level, grade);
  }
});

test('editors start empty while old neutral starters can be recognized without changing old ids', () => {
  for (const lab of MODULES) for (const domain of DOMAINS) for (const exercise of getExercises(lab.id, domain.id)) if (lab.id !== 'broker') assert.equal(exercise.starter, '');
  for (const domain of DOMAINS) for (const level of ['junior', 'middle', 'senior']) {
    const integration = parse(getLegacyStarter('integration', domain.id, 'integration-' + domain.id + '-' + level));
    assert.equal(integration.asyncapi, '3.0.0');
    assert.equal(integration.info.version, '1.0.0');
    assert.deepEqual(integration.channels, {});
    assert.deepEqual(integration.operations, {});
    const state = JSON.parse(getLegacyStarter('state', domain.id, 'state-' + domain.id + '-' + level));
    assert.ok(state.states.some(item => item.id === state.initial));
    assert.equal(state.states.length, 1);
    assert.deepEqual(state.transitions, []);
    const xml = getLegacyStarter('bpmn', domain.id, 'bpmn-' + domain.id + '-' + level);
    assert.match(xml, /xmlns:bpmn="http:\/\/www.omg.org\/spec\/BPMN\/20100524\/MODEL"/);
    assert.match(xml, /bpmnElement="StartEvent_1"/);
    assert.doesNotMatch(xml, /<bpmn:sequenceFlow/);
  }
  assert.equal(getLegacyStarter('state', 'bookstore', 'state-bookstore-middle_plus'), '');
  assert.equal(getLegacyStarter('state', 'booking', 'state-bookstore-middle'), '');
  assert.equal(getLegacyStarter('state', 'bookstore', 'unknown'), '');
  assert.equal(getLegacyStarter('state', 'unknown', 'state-unknown-middle'), '');
  for (const domain of DOMAINS) {
    assert.equal(getLegacyStarter('er', domain.id, 'er-' + domain.id + '-middle'), domain.erStarter);
    assert.equal(getLegacyStarter('api', domain.id, domain.id), domain.apiExercise.starterYaml);
  }
});

test('private review findings are available only from the server module', async () => {
  for (const domain of DOMAINS) for (const level of GRADE_IDS) {
    const exercise = buildExercise('review', domain.id, level);
    assert.equal(exercise.reviewMaterials.length, 2);
    assert.equal(exercise.reviewFindings, undefined);
    const privateMaterial = getInterviewerMaterials('review', domain.id, exercise.id);
    assert.equal(privateMaterial.reviewFindings.length, 3);
    assert.ok(privateMaterial.hints.length >= 2);
    for (const finding of privateMaterial.reviewFindings) {
      assert.ok(finding.problem && finding.consequence && finding.repair);
      assert.ok(!JSON.stringify(exercise).includes(finding.repair));
    }
  }
  for (const file of ['assessment-catalog.js', 'grade-exercises.js', 'grades.js', 'reasoning-labs.js', 'candidate-workspace.js']) {
    const publicSource = await readFile(new URL('../frontend/src/' + file, import.meta.url), 'utf8');
    assert.doesNotMatch(publicSource, /(?:from\s+|import\s*\()['"](?:\.\.\/)?server\//);
  }
  for (const domain of DOMAINS) {
    const middle = buildExercise('review', domain.id, 'middle');
    const plus = buildExercise('review', domain.id, 'middle_plus');
    const senior = buildExercise('review', domain.id, 'senior');
    assert.notEqual(plus.reviewMaterials[1].source, middle.reviewMaterials[1].source);
    assert.notEqual(plus.reviewMaterials[1].source, senior.reviewMaterials[1].source);
  }
});

test('every selectable exercise has explicit criteria and an independent unassessed label', () => {
  for (const module of MODULES) for (const domain of DOMAINS) for (const exercise of getExercises(module.id, domain.id)) {
    const rubric = getRubric(module.id, domain.id, exercise.id);
    assert.ok(rubric);
    assert.equal(rubric.exerciseId, exercise.id);
    assert.equal(rubric.grade, exercise.level);
    assert.equal(rubric.gradeTitle, LEVELS.find(item => item.id === exercise.level).title);
    assert.ok(rubric.gradeExpectation.length > 100);
    assert.ok(rubric.criteria.length >= 4 && rubric.criteria.length <= 6);
    assert.equal(new Set(rubric.criteria.map(item => item.id)).size, rubric.criteria.length);
    assert.deepEqual(rubric.scale.map(item => item.value), [0, 1, 2, 3]);
    assert.equal(rubric.unassessedLabel, 'Не проверялось');
    assert.ok(getInterviewerMaterials(module.id, domain.id, exercise.id));
  }
});

test('rubric criteria are calibrated to each grade instead of changing only the label', () => {
  for (const lab of MODULES) {
    const descriptions = GRADE_IDS.map(grade => getRubric(lab.id, 'bookstore', grade).criteria.map(item => item.description).join('\n'));
    assert.equal(new Set(descriptions).size, 4, lab.id);
  }
  assert.match(getRubric('api', 'bookstore', 'junior').criteria[0].description, /чтения/);
  assert.match(getRubric('api', 'bookstore', 'middle_plus').criteria[2].description, /Повтор|повтор/);
  assert.match(getRubric('api', 'bookstore', 'senior').criteria[4].description, /эволюция/);
});

test('caller mutation cannot change future exercises or rubrics', () => {
  const first = buildExercise('review', 'booking');
  first.checklist[0] = 'changed';
  first.reviewMaterials[0].source = 'changed';
  assert.notEqual(buildExercise('review', 'booking').checklist[0], 'changed');
  assert.notEqual(buildExercise('review', 'booking').reviewMaterials[0].source, 'changed');
  const rubric = getRubric('sequence', 'bookstore');
  rubric.criteria[0].title = 'changed';
  assert.notEqual(getRubric('sequence', 'bookstore').criteria[0].title, 'changed');
});

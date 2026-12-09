import assert from 'node:assert/strict';
import test from 'node:test';
import { DOMAINS } from '../frontend/src/domains.js';
import { GRADE_IDS } from '../frontend/src/grades.js';
import { getExercises, buildExercise } from '../frontend/src/assessment-catalog.js';
import { getApiExercise, getApiExercises, getDefaultApiTask } from '../frontend/src/api-data.js';
import { validatePayload, encodePayload, decodePayload } from '../frontend/src/codec.js';
import { validateApiPayload, encodeApiPayload, decodeApiPayload } from '../frontend/src/api-share.js';
import { validateSqlPayload, encodeSqlPayload, decodeSqlPayload } from '../frontend/src/sql-share.js';
import { EmbeddedSession } from '../frontend/src/embedded-session.js';

const brief = { id: 'grade-link', title: 'Проверка уровня', description: 'Собственное условие интервьюера', domainId: 'bookstore' };
const times = { startedAt: 1796460000000, finishedAt: 1796460900000, notes: 'Допущение кандидата' };
const transports = [
  {
    lab: 'er', validate: validatePayload, encode: encodePayload, decode: decodePayload,
    task: { version: 1, kind: 'task', task: { ...brief, duration: 20 } },
    answerKind: 'answer', answer: { ...times, code: 'Table draft { id uuid [pk] }', positions: {} },
  },
  {
    lab: 'api', validate: validateApiPayload, encode: encodeApiPayload, decode: decodeApiPayload,
    task: { version: 1, kind: 'api-task', task: { ...brief, minutes: 20, exerciseId: null } },
    answerKind: 'api-answer', answer: { ...times, source: 'paths:\n  /unfinished:\n    get:', format: 'yaml' },
  },
  {
    lab: 'sql', validate: validateSqlPayload, encode: encodeSqlPayload, decode: decodeSqlPayload,
    task: { version: 1, kind: 'sql-task', dataset: 'bookstore-v1', dialect: 'postgres', task: { ...brief, minutes: 20, exerciseId: null } },
    answerKind: 'sql-answer', answer: { ...times, sql: 'SELECT 42 AS candidate_answer;' },
  },
];

test('all four grades survive task and answer links without leaking answer fields into tasks', async () => {
  for (const transport of transports) for (const level of GRADE_IDS) {
    const task = { ...transport.task, task: { ...transport.task.task, level, ...(transport.lab === 'er' ? { exerciseId: `er-bookstore-${level}` } : {}) } };
    const encodedTask = await transport.decode(await transport.encode({ ...task, answer: transport.answer, solution: 'SECRET', task: { ...task.task, solution: 'SECRET' } }));
    assert.deepEqual(encodedTask, transport.validate(task));
    assert.equal(encodedTask.task.level, level);
    assert.equal(Object.hasOwn(encodedTask, 'answer'), false);
    assert.doesNotMatch(JSON.stringify(encodedTask), /SECRET/);
    const answer = { ...task, kind: transport.answerKind, answer: transport.answer };
    const decoded = await transport.decode(await transport.encode(answer));
    assert.deepEqual(decoded.answer, transport.answer);
    assert.equal(decoded.task.level, level);
    if (transport.lab === 'er') assert.equal(decoded.task.exerciseId, `er-bookstore-${level}`);
  }
});

test('missing optional grades retain the legacy normalized metadata shape', () => {
  for (const transport of transports) {
    const normalized = transport.validate(transport.task);
    assert.equal(Object.hasOwn(normalized.task, 'level'), false);
    if (transport.lab === 'er') assert.deepEqual(normalized.task, transport.task.task);
    else assert.equal(normalized.task.exerciseId, null);
  }
});

test('share codecs reject unsupported grade names instead of silently assigning a level', () => {
  for (const transport of transports) for (const level of ['Middle+', 'middle+', 'lead', '', null, {}, 2]) {
    assert.throws(() => transport.validate({ ...transport.task, task: { ...transport.task.task, level } }), /Грейд/);
  }
});

test('canonical ER and API exercises from another domain become custom without replacing the brief', () => {
  for (const transport of transports.filter(item => item.lab !== 'sql')) for (const level of GRADE_IDS) {
    const normalized = transport.validate({ ...transport.task, task: { ...transport.task.task, level, exerciseId: `${transport.lab}-booking-${level}` } });
    assert.equal(normalized.task.exerciseId, null);
    assert.equal(normalized.task.description, brief.description);
    assert.equal(normalized.task.domainId, 'bookstore');
    assert.equal(normalized.task.level, level);
  }
});

test('API grade defaults and selectors use the same domain-specific catalog exercises', () => {
  for (const domain of DOMAINS) for (const level of GRADE_IDS) {
    const exercise = buildExercise('api', domain.id, level);
    assert.equal(exercise.level, level);
    const task = getDefaultApiTask(domain.id, undefined, level);
    assert.equal(task.exerciseId, exercise.id);
    assert.equal(task.description, exercise.description);
    assert.equal(task.minutes, exercise.minutes);
    assert.equal(task.level ?? 'middle', level);
    assert.deepEqual(getApiExercises(domain.id, level).map(item => item.id), getExercises('api', domain.id).filter(item => item.level === level).map(item => item.id));
    assert.equal(getApiExercise(task.exerciseId, domain.id).level, level);
    assert.equal(getApiExercise(task.exerciseId, domain.id).starterYaml, '');
    assert.equal(getApiExercise(task.exerciseId, DOMAINS.find(item => item.id !== domain.id).id), undefined);
  }
});

test('legacy API default and profile IDs remain stable', () => {
  for (const domain of DOMAINS) {
    const task = getDefaultApiTask(domain.id);
    assert.equal(task.id, `api-${domain.id}-v1`);
    assert.equal(task.exerciseId, domain.id);
    assert.equal(Object.hasOwn(task, 'level'), false);
    assert.equal(task.description, domain.apiExercise.description);
  }
  const profile = getDefaultApiTask('bookstore', 'profile');
  assert.equal(profile.id, 'api-profile-v1');
  assert.equal(profile.minutes, 15);
  assert.equal(getApiExercise('profile', 'booking'), undefined);
});

function bridgeHarness(lab) {
  let state;
  const bridge = Object.assign(Object.create(EmbeddedSession.prototype), {
    lab, _configured: false, role: 'observer', writable: false,
    getState: () => state,
    onLoad: value => { state = value.state; },
    onRemote: value => { state = value.state; },
    _resolve() {},
  });
  return { bridge, read: () => state };
}

test('embedded labs retain exact grade/exercise metadata and start empty despite old supplied starters', async () => {
  for (const lab of ['er', 'api', 'sql']) for (const level of GRADE_IDS) {
    const { bridge, read } = bridgeHarness(lab);
    const exercise = buildExercise(lab, 'bookstore', level);
    assert.equal(exercise.level, level);
    await bridge.configure({
      lab, taskId: `interview-${lab}-${level}`, stageId: `stage-${lab}`, title: exercise.title,
      description: exercise.description, domainId: 'bookstore', exerciseId: exercise.id, level,
      minutes: exercise.minutes, starter: 'OLD PREFILLED CODE', artifact: null,
      startedAt: null, finishedAt: null, readOnly: true, role: 'candidate', attempt: 1,
    });
    const snapshot = read().snapshot;
    assert.equal(snapshot.task.level, level);
    assert.equal(snapshot.task.exerciseId, exercise.id);
    assert.equal(snapshot.answer[{ er: 'code', api: 'source', sql: 'sql' }[lab]], '');
    assert.equal(snapshot.answer.startedAt, null);
    const transport = transports.find(item => item.lab === lab);
    assert.doesNotThrow(() => transport.validate(snapshot));
  }
});

test('embedded refresh preserves candidate drafts and started answers verbatim', async () => {
  for (const transport of transports) {
    const { bridge, read } = bridgeHarness(transport.lab);
    const exercise = buildExercise(transport.lab, 'bookstore', 'middle');
    const config = {
      lab: transport.lab, taskId: `interview-${transport.lab}-saved`, stageId: 'saved-stage',
      title: exercise.title, description: exercise.description, domainId: 'bookstore', exerciseId: exercise.id,
      level: 'middle', minutes: exercise.minutes, readOnly: false, role: 'candidate', attempt: 2,
      artifact: { snapshot: { answer: transport.answer }, extra: null }, starter: 'OLD PREFILLED CODE',
    };
    for (const startedAt of [null, times.startedAt]) {
      await bridge.configure({ ...config, startedAt, finishedAt: startedAt ? times.finishedAt : null });
      const field = { er: 'code', api: 'source', sql: 'sql' }[transport.lab];
      assert.equal(read().snapshot.answer[field], transport.answer[field]);
      assert.equal(read().snapshot.answer.notes, times.notes);
      assert.equal(read().snapshot.answer.startedAt, startedAt);
    }
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { MODULES, DOMAINS, getExercises } from '../frontend/src/assessment-catalog.js';
import { trainingExercisePreview } from '../frontend/src/training-preview.js';

const admin = { id: 'admin-one', role: 'admin' };
const row = (lab, domainId, exercise) => ({ ...exercise, lab, domainId, hidden: false });
const paths = { er: '/', sql: '/sql.html', api: '/api.html' };

test('administrator previews every real catalog exercise on its exact laboratory page', () => {
  let covered = 0;
  for (const module of MODULES) for (const domain of DOMAINS) {
    const exercises = getExercises(module.id, domain.id);
    assert.ok(exercises.length, `${module.id}/${domain.id} must have exercises`);
    for (const exercise of exercises) {
      const preview = trainingExercisePreview(row(module.id, domain.id, exercise), admin);
      assert.ok(preview, `${module.id}/${domain.id}/${exercise.id}`);
      const url = new URL(preview, 'https://school.example');
      assert.equal(url.origin, 'https://school.example');
      assert.equal(url.pathname, paths[module.id] || '/lab.html');
      assert.equal(url.searchParams.get('domain'), domain.id);
      assert.equal(url.searchParams.get('level'), exercise.level);
      assert.equal(url.searchParams.get('exercise'), exercise.id);
      assert.equal(url.searchParams.get('lab'), paths[module.id] ? null : module.id);
      assert.equal(url.hash, '');
      for (const name of ['room', 'account', 'includeHidden', 'access']) assert.equal(url.searchParams.has(name), false);
      covered++;
    }
  }
  assert.ok(covered > 300);
});

test('preview preserves a later exercise and its grade instead of selecting the catalog default', () => {
  const exercises = getExercises('sql', 'bookstore');
  const exercise = exercises.at(-1);
  assert.notEqual(exercise.id, exercises[0].id);
  const preview = new URL(trainingExercisePreview(row('sql', 'bookstore', exercise), admin), 'https://school.example');
  assert.equal(preview.searchParams.get('exercise'), exercise.id);
  assert.equal(preview.searchParams.get('level'), exercise.level);
});

test('preview navigation is limited to administrators and exercises currently marked visible', () => {
  const exercise = row('er', 'bookstore', getExercises('er', 'bookstore')[0]);
  for (const user of [null, {}, { role: 'student' }, { role: 'teacher' }, { role: 'interviewer' }]) assert.equal(trainingExercisePreview(exercise, user), null);
  for (const hidden of [true, undefined, 'false', 0]) assert.equal(trainingExercisePreview({ ...exercise, hidden }, admin), null);
  assert.ok(trainingExercisePreview(exercise, admin));
});

test('invalid or stale catalog selections never produce another exercise or an external link', () => {
  const exercise = row('er', 'bookstore', getExercises('er', 'bookstore')[0]);
  for (const patch of [
    { lab: 'https://other.example/' },
    { lab: '__proto__' },
    { domainId: '../other' },
    { domainId: 'missing' },
    { id: 'missing-task' },
    { id: 'task&room=private' },
    { id: null },
    { level: 'not-a-grade' },
    { level: 'middle' === exercise.level ? 'junior' : 'middle' },
  ]) assert.equal(trainingExercisePreview({ ...exercise, ...patch }, admin), null, JSON.stringify(patch));
  for (const value of [null, undefined, {}, []]) assert.equal(trainingExercisePreview(value, admin), null);
});

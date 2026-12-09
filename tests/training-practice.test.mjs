import test from 'node:test';
import assert from 'node:assert/strict';
import { filterPracticeExercises, filterPracticeRuns, practiceRunStatus, summarizePracticeRuns } from '../frontend/src/training-practice.js';

const samples = () => [
  { id: 'a', title: 'Ключи заказа', lab: 'er', updatedAt: 200, startedAt: null, finishedAt: null },
  { id: 'b', title: 'Расчёт выручки', lab: 'sql', updatedAt: 400, startedAt: 100, finishedAt: null },
  { id: 'c', title: 'Сбор требований', lab: 'requirements', updatedAt: 300, startedAt: 50, finishedAt: 250 },
  { id: 'd', title: 'Связи заказа', lab: 'er', updatedAt: 100, startedAt: 80, finishedAt: null },
];

test('personal practice status follows nullable timestamps and ignores homework review', () => {
  assert.equal(practiceRunStatus({ startedAt: null, finishedAt: null }), 'notStarted');
  assert.equal(practiceRunStatus({ startedAt: 0, finishedAt: null }), 'inProgress');
  assert.equal(practiceRunStatus({ startedAt: null, finishedAt: 0 }), 'finished');
  assert.equal(practiceRunStatus({ startedAt: 10, finishedAt: null, review: { status: 'accepted', locked: true } }), 'inProgress');
});

test('summary counts all owned personal practice states before display filters', () => {
  const runs = samples();
  assert.deepEqual(summarizePracticeRuns(runs), { total: 4, notStarted: 1, inProgress: 2, finished: 1 });
  assert.equal(filterPracticeRuns(runs, { lab: 'er' }).length, 2);
  assert.deepEqual(summarizePracticeRuns(runs), { total: 4, notStarted: 1, inProgress: 2, finished: 1 });
  assert.deepEqual(summarizePracticeRuns([]), { total: 0, notStarted: 0, inProgress: 0, finished: 0 });
});

test('lab and state filters combine with Russian case insensitive search', () => {
  assert.deepEqual(filterPracticeRuns(samples(), { query: 'ЗАКАЗА', lab: 'er', status: 'inProgress' }).map(run => run.id), ['d']);
  assert.deepEqual(filterPracticeRuns(samples(), { query: 'расчет' }).map(run => run.id), ['b']);
  assert.deepEqual(filterPracticeRuns(samples(), { query: 'нет такого задания' }), []);
});

test('search includes public lab names and supports terms across title and lab', () => {
  assert.deepEqual(filterPracticeRuns(samples(), { query: 'Requirements Lab' }).map(run => run.id), ['c']);
  assert.deepEqual(filterPracticeRuns(samples(), { query: 'заказа ER' }).map(run => run.id), ['a', 'd']);
});

test('date sorting is deterministic and places invalid timestamps last in both directions', () => {
  const runs = [
    { id: 'z', title: 'Я', updatedAt: 'bad' },
    { id: 'b', title: 'Б', updatedAt: 20 },
    { id: 'empty', title: 'А', updatedAt: '' },
    { id: 'a', title: 'А', updatedAt: '20' },
    { id: 'old', title: 'В', updatedAt: 10 },
    { id: 'null', title: 'Б', updatedAt: null },
  ];
  assert.deepEqual(filterPracticeRuns(runs).map(run => run.id), ['a', 'b', 'old', 'empty', 'null', 'z']);
  assert.deepEqual(filterPracticeRuns(runs, { sort: 'updated-asc' }).map(run => run.id), ['old', 'a', 'b', 'empty', 'null', 'z']);
});

test('title sorting uses Russian order, numeric names and ids for stable ties', () => {
  const runs = [
    { id: 'z', title: 'Упражнение 10' },
    { id: 'b', title: 'Упражнение 2' },
    { id: 'a', title: 'Упражнение 2' },
    { id: 'first', title: 'Анализ' },
  ];
  assert.deepEqual(filterPracticeRuns(runs, { sort: 'title' }).map(run => run.id), ['first', 'a', 'b', 'z']);
});

test('unknown state and sort retain all runs with the default ordering', () => {
  const runs = samples();
  assert.deepEqual(filterPracticeRuns(runs, { status: 'accepted', sort: 'unknown' }).map(run => run.id), ['b', 'c', 'a', 'd']);
});

test('filtering and summarizing preserve source rows without mutating inputs', () => {
  const runs = samples().map(run => Object.freeze(run));
  Object.freeze(runs);
  const before = JSON.stringify(runs);
  const result = filterPracticeRuns(runs, { sort: 'title' });
  summarizePracticeRuns(runs);
  assert.notEqual(result, runs);
  assert.equal(result.find(run => run.id === 'a'), runs[0]);
  assert.equal(JSON.stringify(runs), before);
});

test('exercise search includes the Russian brief and public lab title without changing catalog order', () => {
  const exercises = [
    { id: 'one', lab: 'requirements', title: 'Перенос записи', description: 'Уточните правила отмены брони', level: 'middle' },
    { id: 'two', lab: 'er', title: 'Заказы', description: 'Количество книг в заказе', level: 'junior' },
    { id: 'three', lab: 'requirements', title: 'Лист ожидания', description: 'Подтверждённая бронь и отмена', level: 'senior' },
  ];
  const before = structuredClone(exercises);
  assert.deepEqual(filterPracticeExercises(exercises, 'ПРАВИЛА ОТМЕНЫ').map(exercise => exercise.id), ['one']);
  assert.deepEqual(filterPracticeExercises(exercises, 'подтвержденная').map(exercise => exercise.id), ['three']);
  assert.deepEqual(filterPracticeExercises(exercises, 'Requirements Lab').map(exercise => exercise.id), ['one', 'three']);
  const all = filterPracticeExercises(exercises);
  assert.deepEqual(all.map(exercise => exercise.id), ['one', 'two', 'three']);
  assert.notEqual(all, exercises);
  assert.equal(all[0], exercises[0]);
  assert.deepEqual(exercises, before);
  assert.deepEqual(filterPracticeExercises(exercises, 'несуществующее слово'), []);
});

test('missing responses and malformed entries produce an empty usable result', () => {
  assert.deepEqual(filterPracticeRuns(null), []);
  assert.deepEqual(summarizePracticeRuns(undefined), { total: 0, notStarted: 0, inProgress: 0, finished: 0 });
  assert.deepEqual(filterPracticeRuns([null, undefined, 'not a run']), []);
});

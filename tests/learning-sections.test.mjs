import test from 'node:test';
import assert from 'node:assert/strict';
import { ACCOUNT_ROLE_TITLES, canUsePersonalPractice } from '../frontend/src/role-permissions.js';
import { MENTOR_MODULE_ENABLED, allowedLearningViews, defaultLearningView, resolveLearningView } from '../frontend/src/learning-sections.js';

test('training is the student entry and administration starts with the catalog', () => {
  assert.equal(MENTOR_MODULE_ENABLED, false);
  assert.deepEqual(allowedLearningViews('student'), ['practice']);
  assert.deepEqual(allowedLearningViews('admin'), ['catalog', 'imports', 'users']);
  assert.equal(defaultLearningView('student'), 'practice');
  assert.equal(defaultLearningView('admin'), 'catalog');
});
test('direct mentor bookmarks cannot reopen disabled views', () => {
  for (const hash of ['#courses', '#lessons', '#groups', '#editor', '#runs', '#progress', '#reviews', '#statistics', '#lesson-123']) {
    assert.equal(resolveLearningView(hash, 'student'), 'practice', hash);
    assert.equal(resolveLearningView(hash, 'admin'), 'catalog', hash);
    assert.equal(resolveLearningView(hash, 'teacher'), 'overview', hash);
  }
});
test('navigation keeps role restrictions and does not change teacher interview access', () => {
  assert.equal(resolveLearningView('#users', 'student'), 'practice');
  assert.equal(resolveLearningView('#practice', 'admin'), 'catalog');
  assert.equal(resolveLearningView('#users', 'admin'), 'users');
  assert.deepEqual(allowedLearningViews('teacher'), ['overview']);
  for (const role of [undefined, null, '', 'superadmin']) {
    assert.deepEqual(allowedLearningViews(role), []);
    assert.equal(resolveLearningView('#catalog', role), '');
  }
});
test('enabling mentoring restores its routes without a data migration', () => {
  const options = { mentoring: true };
  assert.equal(resolveLearningView('#lesson-123', 'student', options), 'lessons');
  assert.equal(defaultLearningView('teacher', options), 'courses');
  assert.equal(resolveLearningView('#catalog', 'student', options), 'courses');
  assert.ok(allowedLearningViews('admin', options).includes('editor'));
});


test('interviewers enter interview tools and can use only their own practice, including with mentoring enabled', () => {
  for (const options of [{ mentoring: false }, { mentoring: true }]) {
    assert.deepEqual(allowedLearningViews('interviewer', options), ['overview', 'practice']);
    assert.equal(defaultLearningView('interviewer', options), 'overview');
    assert.equal(resolveLearningView('#practice', 'interviewer', options), 'practice');
    for (const view of ['users', 'catalog', 'imports', 'courses', 'lessons', 'groups', 'reviews', 'statistics', 'editor', 'runs', 'progress', 'lesson-private']) {
      assert.equal(resolveLearningView('#' + view, 'interviewer', options), 'overview', view);
    }
  }
});


test('personal practice is an explicit capability for students and interviewers', () => {
  for (const role of ['student', 'interviewer']) assert.equal(canUsePersonalPractice({ role }), true);
  for (const value of [null, undefined, {}, { role: 'admin' }, { role: 'teacher' }, { role: 'observer' }, { role: 'Interviewer' }, 'interviewer']) {
    assert.equal(canUsePersonalPractice(value), false);
  }
  assert.equal(ACCOUNT_ROLE_TITLES.interviewer, 'Собеседующий');
});

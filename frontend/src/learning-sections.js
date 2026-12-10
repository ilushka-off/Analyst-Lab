/** Product navigation policy. Mentoring data and API remain intact. */
export const MENTOR_MODULE_ENABLED = false;
export const LEARNING_VIEWS = Object.freeze(['courses', 'lessons', 'groups', 'progress', 'practice', 'editor', 'runs', 'users', 'catalog', 'imports', 'reviews', 'statistics', 'overview']);
export function allowedLearningViews(role, { mentoring = MENTOR_MODULE_ENABLED } = {}) {
  if (!['student', 'admin', 'teacher', 'interviewer'].includes(role)) return [];
  if (role === 'interviewer') return ['overview', 'practice'];
  if (!mentoring) return role === 'student' ? ['practice'] : role === 'admin' ? ['catalog', 'imports', 'users'] : ['overview'];
  return ['courses', 'lessons', 'reviews', 'statistics', ...(role === 'student' ? ['practice', 'progress'] : ['groups', 'editor', 'runs']), ...(role === 'admin' ? ['users', 'catalog', 'imports'] : [])];
}
export function defaultLearningView(role, options) {
  return allowedLearningViews(role, options)[0] || '';
}
export function resolveLearningView(value, role, options) {
  const requested = String(value || '').startsWith('#lesson-') ? 'lessons' : String(value || '').replace(/^#/, '');
  return allowedLearningViews(role, options).includes(requested) ? requested : defaultLearningView(role, options);
}

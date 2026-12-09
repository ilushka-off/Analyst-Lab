/** Keep structure and selection rules shared by the course browser and editors. */
export function filterLearningLessons(model, courseId = '', topicId = '') {
  return (model.lessons || []).filter(lesson => (courseId === 'standalone' ? !lesson.courseId : !courseId || lesson.courseId === courseId) && (!topicId || lesson.topicId === topicId));
}

export function courseOutline(model, courseId) {
  return (model.topics || []).filter(topic => topic.courseId === courseId)
    .sort((a, b) => Number(a.position) - Number(b.position) || a.title.localeCompare(b.title, 'ru'))
    .map(topic => ({ ...topic, lessons: filterLearningLessons(model, courseId, topic.id) }));
}

export function courseProgress(model, courseId) {
  const homework = filterLearningLessons(model, courseId).flatMap(lesson => lesson.homework || []).filter(item => item.assigned !== false);
  return { assigned: homework.length, started: homework.filter(item => item.run?.startedAt).length, finished: homework.filter(item => item.run?.finishedAt).length };
}

export function lessonTopicChoices(model, ownerId) {
  const courses = new Map((model.courses || []).filter(course => course.ownerId === ownerId).map(course => [course.id, course]));
  return (model.topics || []).filter(topic => courses.has(topic.courseId))
    .sort((a, b) => courses.get(a.courseId).title.localeCompare(courses.get(b.courseId).title, 'ru') || Number(a.position) - Number(b.position))
    .map(topic => ({ id: topic.id, title: `${courses.get(topic.courseId).title} → ${topic.title}${courses.get(topic.courseId).archived ? ' (архив)' : ''}` }));
}

export function groupCourseChoices(model, group) {
  return (model.courses || []).filter(course => course.ownerId === group.ownerId);
}

export function groupHomeworkChoices(model, group) {
  const courseIds = new Set(groupCourseChoices(model, group).map(course => course.id));
  const enrolled = new Set((group.enrollments || []).filter(item => item.active).map(item => item.courseId));
  return (model.lessons || []).filter(lesson => courseIds.has(lesson.courseId) && enrolled.has(lesson.courseId))
    .flatMap(lesson => (lesson.homework || []).map(homework => ({ id: homework.id, title: `${lesson.title} → ${homework.title}`, courseId: lesson.courseId })));
}

/** A local draft belongs to an account, including when a teacher signs out. */
export function learningDraftStore(storage, accountId) {
  const key = 'analyst-lab:program-drafts:v1:' + accountId;
  return {
    load() { try { const raw = storage.getItem(key); if (!raw || raw.length > 200000) return {}; const value = JSON.parse(raw); return value?.version === 1 && value.drafts && typeof value.drafts === 'object' && !Array.isArray(value.drafts) ? value.drafts : {}; } catch { return {}; } },
    save(drafts) { storage.setItem(key, JSON.stringify({ version: 1, drafts })); },
  };
}

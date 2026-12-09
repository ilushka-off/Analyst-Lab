import test from 'node:test';
import assert from 'node:assert/strict';
import { mountLearningProgram } from '../frontend/src/learning-program.js';
import { filterLearningLessons, courseOutline, courseProgress, lessonTopicChoices, groupCourseChoices, groupHomeworkChoices, learningDraftStore } from '../frontend/src/learning-program-utils.js';

const sample = () => ({
  courses: [{ id: 'course-a', ownerId: 'teacher-a', ownerName: 'Анна', title: 'Анализ', published: true, archived: false, updatedAt: 10 }, { id: 'course-b', ownerId: 'teacher-b', title: 'Другая программа', published: true }],
  topics: [{ id: 'topic-last', courseId: 'course-a', title: 'Вторая тема', position: 2 }, { id: 'topic-a', courseId: 'course-a', title: 'Первая тема', position: 1 }, { id: 'topic-b', courseId: 'course-b', title: 'Другая тема', position: 0 }],
  lessons: [{ id: 'legacy', title: 'Отдельный урок', homework: [] }, { id: 'lesson-a', ownerId: 'teacher-a', title: 'Требования', courseId: 'course-a', topicId: 'topic-a', published: true, homework: [{ id: 'homework-a', title: 'Начатое', assigned: true, run: { id: 'run-a', startedAt: 1, finishedAt: 2 } }, { id: 'homework-revoked', title: 'Не выдано', assigned: false, run: { id: 'run-old', finishedAt: 3 } }, { id: 'homework-new', title: 'Новое', assigned: true }] }, { id: 'lesson-b', courseId: 'course-b', topicId: 'topic-b', title: 'Чужой урок', homework: [{ id: 'homework-b', title: 'Чужое' }] }],
  groups: [{ id: 'group-a', ownerId: 'teacher-a', name: 'Поток 1', updatedAt: 1, members: [{ name: 'Студент', email: 'private@example.test', active: true }], enrollments: [{ courseId: 'course-a', active: true }], assignments: [] }],
});

test('course/topic filters retain legacy lessons and do not mix courses', () => {
  const model = sample();
  assert.deepEqual(filterLearningLessons(model, 'standalone').map(item => item.id), ['legacy']);
  assert.deepEqual(filterLearningLessons(model, 'course-a', 'topic-a').map(item => item.id), ['lesson-a']);
  assert.deepEqual(filterLearningLessons(model, 'course-b', 'topic-a'), []);
  assert.deepEqual(courseOutline(model, 'course-a').map(topic => [topic.id, topic.lessons.length]), [['topic-a', 1], ['topic-last', 0]]);
  assert.deepEqual(courseProgress(model, 'course-a'), { assigned: 2, started: 1, finished: 1 }, 'a revoked assignment does not count as a newly assigned task');
});

test('lesson topics and group homework stay within the actual owner and active enrollment', () => {
  const model = sample(), group = model.groups[0];
  assert.deepEqual(lessonTopicChoices(model, 'teacher-a').map(item => item.id), ['topic-a', 'topic-last']);
  assert.deepEqual(groupCourseChoices(model, group).map(item => item.id), ['course-a']);
  assert.deepEqual(groupHomeworkChoices(model, group).map(item => item.id), ['homework-a', 'homework-revoked', 'homework-new']);
  group.enrollments[0].active = false;
  assert.deepEqual(groupHomeworkChoices(model, group), []);
});

class Element extends EventTarget {
  constructor(tag = 'div', root = false) { super(); this.tagName = tag.toUpperCase(); this.children = []; this.attributes = new Map(); this.dataset = {}; this.value = ''; this.checked = false; this.hidden = false; this.disabled = false; this.type = ''; this.className = ''; this.parentElement = null; this.root = root; this.ownText = ''; }
  set textContent(value) { this.ownText = String(value); this.replaceChildren(); }
  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value); else if (['type', 'value'].includes(name)) this[name] = value; }
  append(...children) { for (const child of children) { this.children.push(child); child.parentElement = this; } }
  replaceChildren(...children) { for (const child of this.children) child.parentElement = null; this.children = []; this.append(...children); }
  get isConnected() { return this.root || !!this.parentElement?.isConnected; }
  querySelectorAll(selector) { const result = []; for (const child of this.children) { if (selector === 'button' && child.tagName === 'BUTTON' || selector === '[data-relation-input]' && child.attributes.has('data-relation-input')) result.push(child); result.push(...child.querySelectorAll(selector)); } return result; }
  scrollIntoView() {}
  focus() { this.focused = true; }
}
const walk = root => [root, ...root.children.flatMap(walk)];
const find = (root, tag, text) => walk(root).find(item => item.tagName === tag.toUpperCase() && (text === undefined || item.textContent === text));
function fixture(t, { role = 'teacher', api = async () => ({}) } = {}) {
  const previous = Object.fromEntries(['document', 'Option', 'localStorage', 'window'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete globalThis[key]; else Object.defineProperty(globalThis, key, value); } });
  const elements = new Map(), values = new Map();
  const storage = { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) };
  globalThis.document = { createElement: tag => new Element(tag), createTextNode: value => { const element = new Element('#text'); element.textContent = value; return element; }, getElementById: id => { if (!elements.has(id)) elements.set(id, new Element('div', true)); return elements.get(id); } };
  globalThis.Option = class extends Element { constructor(title, value) { super('option'); this.textContent = title; this.value = value; } };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: storage }); globalThis.window = { confirm: () => true };
  let user = { id: 'teacher-a', role }, model = sample(), reloads = 0;
  const program = mountLearningProgram({ getUser: () => user, getModel: () => model, api, reload: async () => { reloads++; program.render(); }, openLessons() {}, openLesson() {}, newLesson() {} });
  program.accountChanged(user); program.render();
  return { program, model, storage, el: id => document.getElementById(id), reloads: () => reloads, setUser: next => { user = next; program.accountChanged(user); program.render(); } };
}
const click = element => element.dispatchEvent(new Event('click'));
const input = (form, control, value) => { control.value = value; form.dispatchEvent(new Event('input')); };
const submit = form => form.dispatchEvent(new Event('submit', { cancelable: true }));
const settle = () => new Promise(resolve => setImmediate(resolve));

test('student course rendering never mounts staff forms, roster or emails and clears them after role change', t => {
  const app = fixture(t);
  assert.match(app.el('groupDetail').textContent, /private@example\.test/);
  assert.ok(find(app.el('courseEditorHost'), 'form'));
  app.setUser({ id: 'student', role: 'student' });
  assert.equal(app.el('courseEditorHost').children.length, 0);
  assert.equal(app.el('topicEditorHost').children.length, 0);
  assert.equal(app.el('groupEditorHost').children.length, 0);
  assert.equal(app.el('groupDetail').textContent, '');
  assert.equal(app.el('groupList').textContent, '');
  assert.doesNotMatch(app.el('courseDetail').textContent, /private@example|Редактировать|Добавить тему|Создать урок/);
  assert.match(app.el('courseDetail').textContent, /Поток 1/);
});

test('a course draft survives server refresh and version conflict, isolated from other accounts', async t => {
  const calls = [];
  const app = fixture(t, { api: async (path, request) => { calls.push({ path, request }); throw Object.assign(new Error('conflict'), { status: 409 }); } });
  click(find(app.el('courseDetail'), 'button', 'Редактировать курс'));
  const form = find(app.el('courseEditorHost'), 'form'), title = find(form, 'input');
  input(form, title, 'Мой несохранённый курс');
  app.program.render();
  assert.equal(title.value, 'Мой несохранённый курс');
  submit(form); await settle();
  assert.equal(calls[0].request.body.expectedUpdatedAt, 10);
  assert.equal(calls[0].request.method, 'PUT');
  assert.match(form.textContent, /Ваш черновик сохранён/);
  assert.equal(title.value, 'Мой несохранённый курс');
  assert.equal(learningDraftStore(app.storage, 'teacher-a').load().course.title, 'Мой несохранённый курс');
  assert.deepEqual(learningDraftStore(app.storage, 'other').load(), {});
  app.setUser({ id: 'other', role: 'teacher' });
  assert.equal(find(app.el('courseEditorHost'), 'input').value, '');
  app.setUser({ id: 'teacher-a', role: 'teacher' });
  assert.equal(find(app.el('courseEditorHost'), 'input').value, 'Мой несохранённый курс');
});

test('typing during save retains the new draft with the confirmed server version', async t => {
  let finish;
  const app = fixture(t, { api: () => new Promise(resolve => { finish = resolve; }) });
  click(find(app.el('courseDetail'), 'button', 'Редактировать курс'));
  const form = find(app.el('courseEditorHost'), 'form'), title = find(form, 'input');
  input(form, title, 'Отправленный заголовок'); submit(form);
  input(form, title, 'Новый локальный заголовок');
  finish({ course: { ...app.model.courses[0], title: 'Отправленный заголовок', updatedAt: 11 } }); await settle();
  assert.equal(title.value, 'Новый локальный заголовок');
  assert.equal(learningDraftStore(app.storage, 'teacher-a').load().course.expectedUpdatedAt, 11);
  assert.equal(app.reloads(), 1);
  assert.match(form.textContent, /Новые изменения ещё не отправлены/);
});

test('relationship email survives refresh and conflict without resubmitting a stale group version', async t => {
  const calls = [];
  const app = fixture(t, { api: async (path, request) => { calls.push({ path, request }); throw Object.assign(new Error('conflict'), { status: 409 }); } });
  let form = walk(app.el('groupDetail')).find(item => item.tagName === 'FORM' && /Добавить или вернуть участника/.test(item.textContent));
  input(form, find(form, 'input'), 'another@example.test');
  // The actual browser bubbles input events to the relation host.
  app.el('groupDetail').dispatchEvent(new Event('input'));
  app.program.render();
  form = walk(app.el('groupDetail')).find(item => item.tagName === 'FORM' && /Добавить или вернуть участника/.test(item.textContent));
  assert.equal(find(form, 'input').value, 'another@example.test');
  submit(form); await settle();
  assert.equal(calls[0].request.body.email, 'another@example.test');
  assert.equal(calls[0].request.body.expectedUpdatedAt, 1);
  assert.match(app.el('groupActionStatus').textContent, /черновик сохранён/);
  assert.equal(find(form, 'input').value, 'another@example.test');
});

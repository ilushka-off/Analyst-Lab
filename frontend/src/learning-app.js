import { ACCOUNT_ROLE_TITLES, canUsePersonalPractice } from './role-permissions.js';
import { authFetch, bootstrapAccount, acknowledgeAccount } from './auth-client.js';
import { availableModules, loadDeploymentPolicy } from './deployment-policy.js';
await loadDeploymentPolicy();
import './ui-affordances.js';
import { MODULES, DOMAINS, getExercise } from './assessment-catalog.js';
import { mountCatalogImport } from './catalog-import.js';
import { refreshRuntimeCatalog, resetRuntimeCatalog, getActiveDomains } from './runtime-catalog.js';
import { GRADES, gradeTitle } from './grades.js';
import { safeLearningReturnTo, safeLearningLabReturnTo, safeLearningVideo, updateLearningLabLinks } from './learning-utils.js';
import { mountLessonMedia } from './lesson-media.js';
import { fetchLabExercises } from './lab-catalog-client.js';
import { mountLearningStatistics } from './learning-statistics.js';
import { mountLearningReviews } from './learning-reviews.js';
import { reviewStatusTitle } from './work-review-state.js';
import { mountLabCuration } from './lab-curation.js';
import { mountLearningProgram } from './learning-program.js';
import { filterLearningLessons, lessonTopicChoices } from './learning-program-utils.js';
import { MENTOR_MODULE_ENABLED, LEARNING_VIEWS, allowedLearningViews, resolveLearningView } from './learning-sections.js';
import { summarizePracticeRuns, filterPracticeRuns, practiceRunStatus, filterPracticeExercises } from './training-practice.js';

const $ = id => document.getElementById(id);
const roleTitles = ACCOUNT_ROLE_TITLES;
const returnTo = safeLearningLabReturnTo(new URLSearchParams(location.search).get('returnTo'), location.origin, location.hash);
const clone = value => JSON.parse(JSON.stringify(value));
const canTeach = () => MENTOR_MODULE_ENABLED && user && ['teacher', 'admin'].includes(user.role);
const date = value => value ? new Date(value).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Moscow' }) : 'ещё не начато';
const emptyModel = () => ({ courses: [], topics: [], groups: [], lessons: [], runs: [], practiceRuns: [], homeworkRuns: [] });
const viewFromHash = () => resolveLearningView(location.hash, user?.role);
let user = null, model = emptyModel(), activeLessonId = '', activeView = '', courseFilter = '', topicFilter = '';
let registrationEnabled = false;
let editorOwnerId = '';
const program = mountLearningProgram({ getUser: () => user, getModel: () => model, api, reload: loadLearning, openLessons: (courseId = '') => { courseFilter = courseId; topicFilter = ''; renderLessonFilters(); renderLessons(); showView('lessons'); }, openLesson: id => { courseFilter = ''; topicFilter = ''; renderLessonFilters(); chooseLesson(id); showView('lessons'); }, newLesson: topicId => newLesson(topicId) });
let editorUserId = '', expectedUpdatedAt = null, editorDirty = false, applyingEditor = false, editorSavePending = false, draftTimer, loadSerial = 0;
let detailMedia = null, editorMedia = null;
const refreshedMediaPermissions = new Set();
const curation = mountLabCuration({ getUser: () => user });
const catalogImport = mountCatalogImport({ getUser: () => user, api, verifyIdentity: verifyLearningIdentity, onChanged: async () => { await refreshPracticeDomains(); window.dispatchEvent(new Event('analyst:catalog-changed')); } });
async function refreshPracticeDomains() {
  const accountId = user?.id, role = user?.role;
  const applied = await refreshRuntimeCatalog({ request: path => api(path) });
  if (!applied || accountId !== user?.id || role !== user?.role) return false;
  const previous = $('practiceDomain').value;
  options($('practiceDomain'), getActiveDomains(), previous);
  return true;
}
let practiceSerial = 0, practiceCatalog = [], practiceCatalogBusy = false, practiceSubmitPending = false, practiceAccountEpoch = 0;
const statistics = mountLearningStatistics({ getUser: () => user, verifyIdentity: verifyLearningIdentity });
const reviews = mountLearningReviews({ getUser: () => user, getModel: () => model, reload: loadLearning, verifyIdentity: verifyLearningIdentity });

function node(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'text') element.textContent = String(value ?? '');
    else if (key === 'class') element.className = value;
    else if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else if (key in element) element[key] = value;
    else element.setAttribute(key, value);
  }
  for (const child of children.flat()) if (child != null) element.append(typeof child === 'string' ? document.createTextNode(child) : child);
  return element;
}
function options(select, values, selected) {
  select.replaceChildren(...values.map(item => new Option(item.title, item.id)));
  if (selected != null && values.some(item => item.id === selected)) select.value = selected;
}
function message(target, text, isError = false) {
  target.textContent = text || ''; target.hidden = !text;
  if (target === $('pageStatus')) target.classList.toggle('error', isError);
}
function errorText(error) { return error instanceof TypeError ? 'Не удалось связаться с сервером. Проверьте соединение и повторите действие.' : String(error.message || error); }
async function api(path, { method = 'GET', body } = {}) {
  const response = await authFetch(path, { method, credentials: 'same-origin', cache: 'no-store', headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },{expectedActorId:user?.id});
  let result;
  try { result = await response.json(); } catch { result = {}; }
  if (!response.ok) {
    const error = new Error(typeof result.error === 'string' ? result.error : result.error?.message || result.message || `Сервер вернул ошибку ${response.status}.`);
    error.status = response.status; throw error;
  }
  return result;
}
async function action(button, handler, errorTarget) {
  if (button.disabled) return;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  if (errorTarget) message(errorTarget, '');
  try { await handler(); } catch (error) { if (errorTarget?.classList.contains('learning-success')) errorTarget.className = 'learning-error'; message(errorTarget || $('pageStatus'), errorText(error), true); }
  finally { if (button.isConnected) { button.disabled = false; button.removeAttribute('aria-busy'); } }
}
function accountChanged(nextUser) {
  const differentUser = user?.id !== nextUser?.id || user?.role !== nextUser?.role;
  if (differentUser) {
    detailMedia?.dispose(); editorMedia?.dispose(); detailMedia = null; editorMedia = null;
    refreshedMediaPermissions.clear(); curation.reset(); catalogImport.reset(); resetRuntimeCatalog(); reviews.reset(); statistics.reset(); practiceSerial++; practiceCatalog = []; practiceCatalogBusy = false; practiceSubmitPending = false; practiceAccountEpoch++;
    saveEditorDraft(); editorDirty = false; editorUserId = ''; activeLessonId = ''; expectedUpdatedAt = null;
    model = emptyModel(); courseFilter = ''; topicFilter = ''; editorOwnerId = ''; activeView = resolveLearningView(location.hash, nextUser?.role);
    // Logout and an account/role switch remove the previous account's content
    // from the DOM as well as hiding the private sections.
    for (const id of ['lessonList', 'lessonDetail', 'studentRuns', 'practiceRuns', 'userList', 'homeworkEditor', 'homeworkRuns']) $(id).replaceChildren();
    $('lessonForm').reset(); $('lessonId').value = '';
    for (const id of ['lessonDraftStatus', 'lessonError', 'lessonSavedStatus', 'usersError', 'practiceError', 'practiceCatalogSummary', 'practiceRunsSummary', 'practiceDescription']) message($(id), '');
    for (const id of ['loginEmail', 'loginPassword', 'registerName', 'registerEmail', 'registerPassword']) $(id).value = '';
    message($('loginError'), ''); message($('registerError'), '');
    for (const id of ['practiceSearch', 'practiceRunsSearch', 'practiceRunsLab', 'practiceRunsStatus']) $(id).value = '';
    $('practiceRunsSort').value = 'updated-desc';
    for (const id of ['practiceTotal', 'practiceNotStarted', 'practiceInProgress', 'practiceFinished']) $(id).textContent = '0';
    $('practiceExercise').replaceChildren(); $('practiceForm').querySelector('[type=submit]').disabled = true;
  }
  user = nextUser;
  acknowledgeAccount(user);
  program.accountChanged(user);
  updateLearningLabLinks(document, !!user);
  $('accountSummary').textContent = user ? `${user.name} · ${roleTitles[user.role] || user.role}` : '';
  $('logoutButton').hidden = !user; $('authView').hidden = !!user; $('learningView').hidden = !user;
  if (!user) { loadSerial++; return; }
  $('roleEyebrow').textContent = roleTitles[user.role] || '';
  $('welcomeHeading').textContent = user.role === 'student' ? 'Ваши тренировки' : user.role === 'admin' ? 'Управление тренировками' : 'Лаборатории и интервью';
  $('welcomeText').textContent = user.role === 'student' ? 'Выбирайте задачи, продолжайте свои решения и следите за состоянием тренировок.' : user.role === 'admin' ? 'Управляйте каталогом, импортируйте свои области и задания, открывайте упражнения для просмотра и назначайте роли.' : user.role === 'interviewer' ? 'Проводите собеседования, сохраняйте оценки и готовьтесь в личных тренировках. Управление пользователями и каталогом доступно администратору.' : 'Используйте лаборатории для подготовки и конструктор для практической части собеседования.';
  $('courseScope').textContent = user.role === 'student' ? 'Опубликованные курсы, на которые зачислены ваши группы. Домашние задания выдаёт преподаватель.' : user.role === 'admin' ? 'Все курсы преподавателей, включая черновики и архив. Группа, курс и урок должны иметь одного владельца.' : 'Ваши курсы и темы, включая черновики и архив. Для доступа студентов зачислите группу на опубликованный курс.';
  $('groupsTab').hidden = !canTeach(); $('newCourse').hidden = !canTeach(); $('progressTab').hidden = user.role !== 'student';
  $('lessonScope').textContent = user.role === 'student' ? 'Уроки ваших курсов и отдельные опубликованные материалы. Запуск курсового задания доступен после назначения группе.' : user.role === 'admin' ? 'Все уроки преподавателей. Черновики видны только преподавателям и администратору.' : 'Ваши опубликованные уроки и черновики.';
  $('practiceTab').hidden = !canUsePersonalPractice(user); $('lessonEditorTab').hidden = !canTeach(); $('studentRunsTab').hidden = !canTeach(); $('newLesson').hidden = !canTeach(); $('usersTab').hidden = user.role !== 'admin'; $('catalogTab').hidden = user.role !== 'admin'; $('statisticsTab').hidden = false; $('statisticsScope').textContent = user.role === 'student' ? 'Ваши назначенные домашние задания и сохранённые работы. Личная практика учитывается отдельно и не смешивается с зачётом.' : 'Домашние задания доступных вам курсантов, курсов и групп. Личная практика не смешивается с назначенными работами.'; $('reviewsTab').hidden = false; $('reviewsTab').textContent = user.role === 'student' ? 'Сдача и обратная связь' : 'Проверка работ'; $('reviewsScope').textContent = user.role === 'student' ? 'Здесь видны назначенные домашние работы, сданные версии и комментарии преподавателя. Личная практика не отправляется на зачёт.' : 'Проверяйте зафиксированные сдачи, оставляйте видимые курсанту комментарии, возвращайте на доработку и выставляйте зачёт. Приватная оценка интервьюера остаётся отдельно.';
  const allowed = allowedLearningViews(user.role);
  for (const button of document.querySelectorAll('[data-view]')) button.hidden = !allowed.includes(button.dataset.view);
}
function switchAuth(mode) {
  const login = mode === 'login' || !registrationEnabled;
  $('loginForm').hidden = !login; $('registerForm').hidden = login;
  $('loginTab').setAttribute('aria-selected', String(login)); $('registerTab').setAttribute('aria-selected', String(!login));
  $('loginTab').tabIndex = login ? 0 : -1; $('registerTab').tabIndex = login ? -1 : 0;
  if (login && !$('loginEmail').value) $('loginEmail').value = $('registerEmail').value;
  if (!login && !$('registerEmail').value) $('registerEmail').value = $('loginEmail').value;
}
async function loadAuthPolicy() {
  // Public capability only. Failure keeps registration closed and leaves login usable.
  let notice = 'Не удалось проверить доступность регистрации. Вход в существующую учётную запись доступен.';
  try {
    const response = await fetch('/api/account/config', { credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('Account policy unavailable');
    const result = await response.json();
    if (typeof result.registrationEnabled !== 'boolean') throw new Error('Account policy invalid');
    registrationEnabled = result.registrationEnabled;
    notice = registrationEnabled ? '' : 'Учётные записи для этого стенда выдаёт администратор.';
  } catch { registrationEnabled = false; }
  $('registerTab').hidden = !registrationEnabled;
  message($('registrationNotice'), notice);
  $('returnNotice').textContent = (registrationEnabled ? 'Войдите или зарегистрируйтесь.' : 'Войдите.') + ' После входа откроется выбранная страница лабораторий.';
  if (!registrationEnabled) switchAuth('login');
}
async function authenticated(nextUser) {
  accountChanged(nextUser || (await api('/api/account/me')).user);
  if (!user) throw new Error('Вход не подтверждён сервером. Попробуйте ещё раз.');
  $('loginPassword').value = ''; $('registerPassword').value = '';
  if (returnTo) { location.assign(returnTo); return; }
  await loadLearning();
}
for (const mode of ['login', 'register']) {
  $(mode + 'Tab').addEventListener('click', () => switchAuth(mode));
  $(mode + 'Tab').addEventListener('keydown', event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { event.preventDefault(); const next = !registrationEnabled || event.key === 'Home' ? 'login' : event.key === 'End' ? 'register' : mode === 'login' ? 'register' : 'login'; switchAuth(next); $(next + 'Tab').focus(); } });
  $(mode + 'Form').addEventListener('submit', event => {
    event.preventDefault();
    if (mode === 'register' && !registrationEnabled) { switchAuth('login'); return; }
    const body = { email: $(mode + 'Email').value.trim(), password: $(mode + 'Password').value, ...(mode === 'register' ? { name: $('registerName').value.trim() } : {}) };
    void action(event.currentTarget.querySelector('button[type=submit]'), async () => { const result = await api('/api/account/' + mode, { method: 'POST', body }); await authenticated(result.user); }, $(mode + 'Error'));
  });
}
$('returnNotice').hidden = !returnTo;
$('logoutButton').addEventListener('click', () => void action($('logoutButton'), async () => { saveEditorDraft(); await api('/api/account/logout', { method: 'POST', body: {} }); accountChanged(null); message($('pageStatus'), 'Вы вышли из учётной записи.'); }));

function showView(view) {
  const previousView = activeView;
  activeView = resolveLearningView(view, user?.role);
  for (const name of LEARNING_VIEWS) $(name + 'View').hidden = name !== activeView;
  for (const button of document.querySelectorAll('[data-view]')) { const current = button.dataset.view === activeView; button.classList.toggle('active', current); if (current) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current'); }
  if (!(activeView === 'lessons' && location.hash.startsWith('#lesson-'))) history.replaceState(null, '', location.pathname + location.search + '#' + activeView);
  if (activeView === 'users') void loadUsers();
  if (activeView === 'catalog') void curation.open();
  if (activeView === 'imports') void catalogImport.open();
  if (activeView === 'reviews') reviews.refresh();
  if (activeView === 'statistics') void statistics.open();
  if (activeView === 'practice') void practiceExercises();
  if (activeView === 'editor') for (const row of homeworkRows()) void row.refreshCatalog?.();
  if (previousView !== activeView && activeView === 'lessons') void detailMedia?.refresh();
  if (previousView !== activeView && activeView === 'editor') { void editorMedia?.refresh(); homeworkRows().forEach(row => void row.refreshCatalog?.()); }
}
document.querySelectorAll('[data-view]').forEach(button => button.addEventListener('click', () => showView(button.dataset.view)));

async function loadLearning() {
  const serial = ++loadSerial, accountId = user?.id;
  if (!accountId) return;
  message($('pageStatus'), 'Обновляем тренировки…');
  try {
    const [result] = await Promise.all([api('/api/learning'), refreshPracticeDomains()]);
    if (serial !== loadSerial || accountId !== user?.id) return;
    if (result.user) accountChanged(result.user);
    model = Object.fromEntries(Object.keys(emptyModel()).map(key => [key, Array.isArray(result[key]) ? result[key] : []]));
    if (MENTOR_MODULE_ENABLED && user.role !== 'interviewer') { program.render(); renderLessonFilters(); renderLessons(); renderRuns(); reviews.render(); }
    else renderPracticeRuns();
    if (canTeach() && editorUserId !== user.id) { editorUserId = user.id; restoreEditorDraft(); }
    if (canTeach()) { syncLessonTopics(); renderEditorMedia(); }
    showView(activeView);
    message($('pageStatus'), '');
  } catch (error) {
    if (serial !== loadSerial || accountId !== user?.id) return;
    if (error.status === 401) { saveEditorDraft(); accountChanged(null); message($('pageStatus'), 'Срок входа закончился. Войдите снова.'); }
    else message($('pageStatus'), errorText(error), true);
  }
}
$('refreshLearning').addEventListener('click', () => void action($('refreshLearning'), loadLearning));

function empty(text) { return node('p', { class: 'learning-empty', text }); }
function renderLessonFilters() {
  if (courseFilter && courseFilter !== 'standalone' && !model.courses.some(course => course.id === courseFilter)) courseFilter = '';
  const topics = model.topics.filter(topic => !courseFilter || topic.courseId === courseFilter).sort((a, b) => Number(a.position) - Number(b.position));
  if (!topics.some(topic => topic.id === topicFilter)) topicFilter = '';
  options($('lessonCourseFilter'), [{ id: '', title: 'Все доступные уроки' }, { id: 'standalone', title: 'Отдельные уроки без курса' }, ...model.courses.map(course => ({ id: course.id, title: course.title + (course.archived ? ' · архив' : '') }))], courseFilter);
  options($('lessonTopicFilter'), [{ id: '', title: 'Все темы' }, ...topics.map(topic => ({ id: topic.id, title: topic.title }))], topicFilter);
  $('lessonTopicFilter').disabled = courseFilter === 'standalone' || !topics.length;
}
function syncLessonTopics(selected = $('lessonTopic').value) {
  const choices = [{ id: '', title: 'Отдельный урок без курса' }, ...lessonTopicChoices(model, editorOwnerId || user?.id)];
  if (selected && !choices.some(item => item.id === selected)) choices.push({ id: selected, title: 'Сохранённая тема недоступна — выберите другую' });
  options($('lessonTopic'), choices, selected);
}
$('lessonCourseFilter').addEventListener('change', () => { courseFilter = $('lessonCourseFilter').value; topicFilter = ''; renderLessonFilters(); renderLessons(); });
$('lessonTopicFilter').addEventListener('change', () => { topicFilter = $('lessonTopicFilter').value; renderLessons(); });

function chooseLesson(id) { if (!filterLearningLessons(model, courseFilter, topicFilter).some(lesson => lesson.id === id)) { courseFilter = ''; topicFilter = ''; renderLessonFilters(); } activeLessonId = id; history.replaceState(null, '', location.pathname + location.search + '#lesson-' + encodeURIComponent(id)); renderLessons(); }
function renderLessons() {
  const lessons = filterLearningLessons(model, courseFilter, topicFilter);
  detailMedia?.dispose(); detailMedia = null;
  let requested = ''; try { if (location.hash.startsWith('#lesson-')) requested = decodeURIComponent(location.hash.slice(8)); } catch { /* An incomplete URL fragment does not hide lessons. */ }
  if (!lessons.some(lesson => lesson.id === activeLessonId)) activeLessonId = lessons.some(lesson => lesson.id === requested) ? requested : lessons[0]?.id || '';
  $('lessonList').replaceChildren(...lessons.map(lesson => {
    const card = node('button', { type: 'button', class: 'lesson-list-card' + (lesson.id === activeLessonId ? ' active' : ''), onclick: () => chooseLesson(lesson.id) },
      node('span', { class: 'learning-badge' + (lesson.published ? ' published' : ''), text: lesson.published ? 'Опубликован' : 'Черновик' }),
      node('h3', { text: lesson.title }), node('p', { text: `${lesson.ownerName || 'Преподаватель'} · Заданий: ${lesson.homework?.length || 0}` }));
    if (lesson.id === activeLessonId) card.setAttribute('aria-current', 'true');
    return card;
  }));
  if (!lessons.length) $('lessonList').append(empty(user.role === 'student' ? 'В выбранном разделе пока нет опубликованных уроков. Выберите другой курс или личную практику.' : 'В выбранном разделе уроков пока нет. Создайте урок и выберите для него тему курса.'));
  const lesson = lessons.find(item => item.id === activeLessonId);
  $('lessonDetail').replaceChildren();
  if (!lesson) return;
  const heading = node('div', { class: 'lesson-detail-head' }, node('div', {}, node('span', { class: 'learning-eyebrow', text: lesson.ownerName || 'Учебный материал' }), node('h2', { text: lesson.title })));
  if (canTeach()) heading.append(node('button', { type: 'button', class: 'button outline', text: 'Редактировать', 'aria-label': 'Редактировать урок «' + lesson.title + '»', onclick: () => editLesson(lesson) }));
  $('lessonDetail').append(heading, node('div', { class: 'lesson-body', text: lesson.body || 'Материал ещё не добавлен.' }));
  const video = safeLearningVideo(lesson.videoUrl);
  if (video) $('lessonDetail').append(node('a', { class: 'lesson-video', href: video, target: '_blank', rel: 'noopener noreferrer', text: 'Открыть видеозапись ↗' }));
  const mediaContainer = node('div', { class: 'lesson-media-container' });
  $('lessonDetail').append(mediaContainer);
  detailMedia = mountLessonMedia(mediaContainer, { lessonId: lesson.id, user, getUser: () => user, api, onManage: () => editLesson(lesson), onAccessError: mediaAccessError });
  $('lessonDetail').append(node('h3', { text: 'Домашние задания' }));
  if (!lesson.homework?.length) $('lessonDetail').append(node('p', { class: 'learning-muted', text: 'В этом уроке пока нет домашних заданий.' }));
  for (const homework of lesson.homework || []) {
    const meta = `${MODULES.find(module => module.id === homework.lab)?.title || homework.lab} · ${DOMAINS.find(domain => domain.id === homework.domainId)?.title || homework.domainId} · ${gradeTitle(homework.level)} · ${homework.minutes} мин`;
    const card = node('section', { class: 'homework-card' }, node('span', { class: 'homework-meta', text: meta }), node('h4', { text: homework.title }), node('p', { class: 'homework-description', text: homework.description }));
    if (user.role === 'student' && homework.assigned === false) card.append(node('p', { class: 'learning-muted', text: homework.run ? 'Назначение отозвано. Ваша начатая работа доступна во вкладке «Мои домашние задания».' : 'Преподаватель ещё не выдал это задание вашей группе.' }));
    if (user.role === 'student' && homework.assigned !== false) {
      if (homework.run) card.append(node('p', { class: 'homework-status', text: `${homework.run.finishedAt ? 'Завершено' : homework.run.startedAt ? 'В работе' : 'Работа создана'} · Обновлено ${date(homework.run.updatedAt)}` }));
      const error = node('p', { class: 'learning-error', role: 'alert', hidden: true });
      const start = node('button', { type: 'button', class: 'button primary', text: homework.run?.finishedAt ? 'Открыть решение' : homework.run ? 'Продолжить задание' : 'Начать задание', 'aria-label': (homework.run?.finishedAt ? 'Открыть решение' : homework.run ? 'Продолжить задание' : 'Начать задание') + ' «' + homework.title + '»' });
      start.addEventListener('click', () => void action(start, async () => { const result = await api(`/api/learning/homework/${encodeURIComponent(homework.id)}/start`, { method: 'POST', body: {} }); openRun(result.url); }, error));
      card.append(start, error);
    }
    $('lessonDetail').append(card);
  }
}
function mediaAccessError(error, lessonId) {
  if (error.status === 401) {
    saveEditorDraft(); accountChanged(null);
    message($('pageStatus'), 'Срок входа закончился. Войдите снова.');
  } else if ([403, 404].includes(error.status)) {
    // Refresh visibility/role after an unpublished lesson or a revoked role.
    // This leaves an unsaved editor draft untouched for an unchanged account.
    const key = `${user?.id}:${lessonId}`;
    if (!refreshedMediaPermissions.has(key)) { refreshedMediaPermissions.add(key); void loadLearning(); }
  }
}
function renderEditorMedia() {
  if (!canTeach()) return;
  const lessonId = $('lessonId').value;
  if (editorMedia?.lessonId === lessonId && editorMedia.actor?.id === user.id && editorMedia.actor?.role === user.role) return;
  editorMedia?.dispose();
  editorMedia = mountLessonMedia($('lessonMediaEditor'), { lessonId, user, getUser: () => user, api, manage: true, onAccessError: mediaAccessError });
}
function openRun(value) {
  const path = safeLearningReturnTo(value, location.origin);
  if (!path) throw new Error('Сервер вернул некорректную ссылку на работу. Обновите страницу и повторите действие.');
  location.assign(path);
}
function runLink(id) { return '/interview?' + new URLSearchParams({ room: String(id), account: '1' }); }
function renderRuns() {
  const runs = (canTeach() ? [...model.runs] : []).sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  $('studentRuns').replaceChildren(...runs.map(run => node('div', { class: 'learning-run-card' }, node('div', {}, node('h3', { text: run.homeworkTitle || 'Домашнее задание' }), node('p', { text: run.lessonTitle || '' }), node('p', { text: `${run.studentName || 'Студент'} · ${run.studentEmail || ''}` }), node('p', { text: `${run.review?.eligible ? reviewStatusTitle(run.review) : run.finishedAt ? 'Завершено' : 'В работе'} · Обновлено ${date(run.updatedAt)}` })), node('a', { class: 'button outline', href: runLink(run.id), text: 'Открыть работу' }))));
  if (!runs.length) $('studentRuns').append(empty('Студенты ещё не открывали задания из ваших уроков. Их работы появятся здесь.'));
  renderPracticeRuns();
  const homeworkRuns = [...model.homeworkRuns].sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  $('homeworkRuns').replaceChildren(...homeworkRuns.map(run => node('div', { class: 'learning-run-card' }, node('div', {}, node('h3', { text: run.homeworkTitle || 'Домашнее задание' }), node('p', { text: run.lessonTitle || '' }), node('p', { text: `${run.review?.eligible ? reviewStatusTitle(run.review) : run.finishedAt ? 'Завершено' : run.startedAt ? 'В работе' : 'Можно начинать'} · Обновлено ${date(run.updatedAt)}` })), node('a', { class: 'button outline', href: runLink(run.id), text: run.review?.locked || run.finishedAt ? 'Открыть решение' : 'Продолжить' }))));
  if (!homeworkRuns.length) $('homeworkRuns').append(empty('Начатых домашних заданий пока нет. Откройте урок и начните задание, выданное преподавателем.'));
}

function renderPracticeRuns() {
  const all = canUsePersonalPractice(user) ? model.practiceRuns : [];
  const summary = summarizePracticeRuns(all);
  for (const [id, key] of [['practiceTotal', 'total'], ['practiceNotStarted', 'notStarted'], ['practiceInProgress', 'inProgress'], ['practiceFinished', 'finished']]) $(id).textContent = String(summary[key]);
  const runs = filterPracticeRuns(all, { query: $('practiceRunsSearch').value, lab: $('practiceRunsLab').value, status: $('practiceRunsStatus').value, sort: $('practiceRunsSort').value });
  const statuses = { notStarted: 'Можно начать', inProgress: 'В работе', finished: 'Завершено' };
  message($('practiceRunsSummary'), `Показано ${runs.length} из ${all.length} последних тренировок`);
  $('practiceRuns').replaceChildren(...runs.map(run => node('div', { class: 'learning-run-card' }, node('div', {}, node('h3', { text: run.title || MODULES.find(module => module.id === run.lab)?.title || 'Практическое задание' }), node('p', { text: MODULES.find(module => module.id === run.lab)?.title || run.lab || 'Лаборатория' }), node('p', { text: `${statuses[practiceRunStatus(run)]} · Обновлено ${date(run.updatedAt)}` })), node('a', { class: 'button outline', href: runLink(run.id), text: run.finishedAt ? 'Открыть решение' : run.startedAt ? 'Продолжить' : 'Начать', 'aria-label': (run.finishedAt ? 'Открыть решение: ' : run.startedAt ? 'Продолжить: ' : 'Начать: ') + (run.title || run.lab) }))));
  if (!runs.length) $('practiceRuns').append(empty(all.length ? 'По этим условиям тренировок нет. Измените поиск или фильтры.' : 'Выберите упражнение в каталоге. Ваша тренировка появится здесь после открытия.'));
}
options($('practiceLab'), [{ id: '', title: 'Все лаборатории' }, ...availableModules(MODULES)], ''); options($('practiceDomain'), DOMAINS, 'bookstore'); options($('practiceGrade'), [{ id: '', title: 'Все грейды' }, ...GRADES], '');
options($('practiceRunsLab'), [{ id: '', title: 'Все лаборатории' }, ...MODULES], '');
const practiceKey = row => row.lab + ':' + row.id;
const selectedPracticeExercise = () => practiceCatalog.find(row => practiceKey(row) === $('practiceExercise').value);
function renderPracticeExercises(selected = $('practiceExercise').value) {
  const rows = filterPracticeExercises(practiceCatalog, $('practiceSearch').value);
  options($('practiceExercise'), rows.length ? rows.map(row => ({ id: practiceKey(row), title: `${MODULES.find(module => module.id === row.lab)?.title || row.lab}: ${row.title} (${gradeTitle(row.level)})` })) : [{ id: '', title: practiceCatalogBusy ? 'Загружаем доступные задания…' : 'Нет подходящих заданий' }], selected);
  $('practiceExercise').disabled = practiceCatalogBusy || !rows.length;
  $('practiceForm').querySelector('[type=submit]').disabled = practiceSubmitPending || practiceCatalogBusy || !rows.length;
  message($('practiceCatalogSummary'), practiceCatalogBusy ? 'Загружаем каталог…' : `Найдено ${rows.length} из ${practiceCatalog.length} доступных заданий`);
  describePractice();
}
async function practiceExercises() {
  const serial = ++practiceSerial, identity = user?.id;
  const selected = $('practiceExercise').value;
  practiceCatalog = []; practiceCatalogBusy = true; renderPracticeExercises(selected);
  message($('practiceError'), '');
  if (!identity || !canUsePersonalPractice(user)) { practiceCatalogBusy = false; renderPracticeExercises(); return; }
  const lab = $('practiceLab').value, grade = $('practiceGrade').value, domainId = $('practiceDomain').value;
  try {
    const labs = lab ? availableModules(MODULES).filter(module => module.id === lab) : availableModules(MODULES);
    const lists = await Promise.all(labs.map(async module => (await fetchLabExercises(module.id, { domainId, ...(grade ? { grade } : {}) })).map(row => ({ ...row, lab: module.id }))));
    if (serial !== practiceSerial || identity !== user?.id || !canUsePersonalPractice(user)) return;
    practiceCatalog = lists.flat(); practiceCatalogBusy = false; renderPracticeExercises(selected);
    message($('practiceError'), practiceCatalog.length ? '' : 'Для выбранных области, лаборатории и грейда задания пока недоступны. Выберите другой вариант.');
  } catch (error) {
    if (serial !== practiceSerial || identity !== user?.id) return;
    practiceCatalogBusy = false; renderPracticeExercises(); message($('practiceError'), errorText(error), true);
  }
}
function describePractice() { message($('practiceDescription'), selectedPracticeExercise()?.description || ''); }
for (const id of ['practiceLab', 'practiceDomain', 'practiceGrade']) $(id).addEventListener('change', () => void practiceExercises());
$('practiceSearch').addEventListener('input', () => renderPracticeExercises());
$('practiceExercise').addEventListener('change', describePractice);
for (const id of ['practiceRunsSearch', 'practiceRunsLab', 'practiceRunsStatus', 'practiceRunsSort']) $(id).addEventListener(id === 'practiceRunsSearch' ? 'input' : 'change', renderPracticeRuns);
$('practiceForm').addEventListener('submit', event => {
  event.preventDefault();
  const exercise = selectedPracticeExercise();
  if (!exercise || practiceSubmitPending || practiceCatalogBusy || !canUsePersonalPractice(user)) return;
  const epoch = practiceAccountEpoch;
  practiceSubmitPending = true;
  void action(event.currentTarget.querySelector('[type=submit]'), async () => {
    const result = await api('/api/learning/practice', { method: 'POST', body: { lab: exercise.lab, domainId: $('practiceDomain').value, level: exercise.level, exerciseId: exercise.id } });
    if (epoch !== practiceAccountEpoch) return;
    openRun(result.url);
  }, $('practiceError')).finally(() => {
    if (epoch === practiceAccountEpoch) practiceSubmitPending = false;
    renderPracticeExercises();
  });
});

function draftKey() { return user ? 'analyst-lab:lesson-draft:v1:' + user.id : null; }
function homeworkRows() { return [...$('homeworkEditor').querySelectorAll('fieldset')]; }
function rowValue(row, name) { return row.querySelector(`[data-homework-field="${name}"]`).value; }
function captureEditor() {
  return { id: $('lessonId').value, expectedUpdatedAt, ownerId: editorOwnerId, topicId: $('lessonTopic').value || null, title: $('lessonTitle').value, body: $('lessonBody').value, videoUrl: $('lessonVideo').value, published: $('lessonPublished').checked, homework: homeworkRows().map(row => ({ ...(row.dataset.homeworkId ? { id: row.dataset.homeworkId } : {}), title: rowValue(row, 'title'), description: rowValue(row, 'description'), lab: rowValue(row, 'lab'), domainId: rowValue(row, 'domainId'), level: rowValue(row, 'level'), minutes: rowValue(row, 'minutes'), exerciseId: rowValue(row, 'exerciseId') })) };
}
function saveEditorDraft() {
  clearTimeout(draftTimer);
  if (!user || editorUserId !== user.id || !editorDirty || applyingEditor) return;
  try { localStorage.setItem(draftKey(), JSON.stringify({ version: 1, savedAt: Date.now(), lesson: captureEditor() })); $('lessonDraftStatus').textContent = 'Несохранённый черновик хранится на этом устройстве.'; }
  catch { $('lessonDraftStatus').textContent = 'Не удалось сохранить черновик на устройстве. Сохраните урок перед уходом со страницы.'; }
}
function editorChanged() {
  if (applyingEditor) return;
  editorDirty = true; message($('lessonSavedStatus'), '');
  clearTimeout(draftTimer); draftTimer = setTimeout(saveEditorDraft, 250);
}
function removeSavedDraft() { try { localStorage.removeItem(draftKey()); } catch { /* The server copy has already been confirmed. */ } }
function restoreEditorDraft() {
  let saved;
  try { const raw = localStorage.getItem(draftKey()); if (raw?.length < 250000) saved = JSON.parse(raw); } catch { /* A corrupt local draft must not prevent opening the course. */ }
  if (saved?.version === 1 && saved.lesson && typeof saved.lesson.title === 'string' && Array.isArray(saved.lesson.homework)) {
    fillEditor(saved.lesson); editorDirty = true;
    $('lessonDraftStatus').textContent = `Восстановлен несохранённый черновик от ${date(saved.savedAt)}. Проверьте и сохраните урок.`;
  } else fillEditor(null);
}
function fillEditor(lesson) {
  applyingEditor = true; clearTimeout(draftTimer);
  $('lessonId').value = lesson?.id || ''; editorOwnerId = lesson?.ownerId || model.lessons.find(item => item.id === lesson?.id)?.ownerId || user?.id || ''; syncLessonTopics(lesson?.topicId || ''); expectedUpdatedAt = lesson?.expectedUpdatedAt ?? lesson?.updatedAt ?? null;
  $('lessonTitle').value = lesson?.title || ''; $('lessonBody').value = lesson?.body || ''; $('lessonVideo').value = lesson?.videoUrl || ''; $('lessonPublished').checked = lesson?.published === true;
  $('homeworkEditor').replaceChildren();
  for (const homework of (lesson?.homework || []).slice(0, 10)) addHomework(homework, false);
  $('editorHeading').textContent = lesson?.id ? 'Редактирование урока' : 'Новый урок'; $('viewEditedLesson').hidden = !lesson?.id;
  message($('lessonError'), ''); message($('lessonSavedStatus'), ''); $('lessonDraftStatus').textContent = '';
  editorDirty = false; applyingEditor = false; updateHomeworkNumbers();
  renderEditorMedia();
}
function canReplaceEditor() { if (editorSavePending) { message($('lessonError'), 'Дождитесь завершения сохранения урока.'); return false; } if (editorMedia?.isBusy()) { message($('lessonError'), 'Дождитесь завершения загрузки файла или отмените её в разделе материалов.'); return false; } return !editorDirty || window.confirm('В редакторе есть несохранённые изменения. Заменить этот черновик другим уроком?'); }
function editLesson(lesson) { if (!canReplaceEditor()) return; removeSavedDraft(); fillEditor(clone(lesson)); showView('editor'); $('lessonTitle').focus(); }
function newLesson(topicId = '') { if (!canReplaceEditor()) return; removeSavedDraft(); fillEditor(topicId ? { topicId } : null); showView('editor'); $('lessonTitle').focus(); }
$('newLesson').addEventListener('click', () => newLesson()); $('resetLesson').addEventListener('click', () => newLesson());
$('viewEditedLesson').addEventListener('click', () => { chooseLesson($('lessonId').value); showView('lessons'); });
function updateHomeworkNumbers() {
  const rows = homeworkRows();
  rows.forEach((row, index) => { row.querySelector('legend').textContent = 'Задание ' + (index + 1); row.querySelector('[data-move=up]').disabled = index === 0; row.querySelector('[data-move=down]').disabled = index === rows.length - 1; });
  $('addHomework').disabled = rows.length >= 10;
}
function addHomework(value = {}, notify = true) {
  if (homeworkRows().length >= 10) return;
  const row = node('fieldset'); row.dataset.homeworkId = value.id || crypto.randomUUID();
  const labSelect = node('select', { 'data-homework-field': 'lab' }), domainSelect = node('select', { 'data-homework-field': 'domainId' }), gradeSelect = node('select', { 'data-homework-field': 'level' }), exerciseSelect = node('select', { 'data-homework-field': 'exerciseId' });
  options(labSelect, availableModules(MODULES), value.lab || 'requirements'); options(domainSelect, DOMAINS, value.domainId || 'bookstore'); options(gradeSelect, GRADES, value.level || 'middle');
  const title = node('input', { 'data-homework-field': 'title', maxLength: 160, required: true, value: value.title || '' });
  const description = node('textarea', { 'data-homework-field': 'description', maxLength: 12000, rows: 5, required: true, value: value.description || '' });
  const minutes = node('input', { 'data-homework-field': 'minutes', type: 'number', min: 1, max: 180, step: 1, required: true, value: value.minutes ?? 20 });
  const findExercise = () => getExercise(labSelect.value, domainSelect.value, exerciseSelect.value);
  let catalogSerial = 0;
  const catalogStatus = node('p', { class: 'learning-muted', role: 'status' });
  const persisted = model.lessons.find(lesson => lesson.id === $('lessonId').value)?.homework?.find(homework => homework.id === value.id);
  const canonicalId = (lab, domainId, id) => getExercise(lab, domainId, id)?.id || id;
  const original = persisted?.exerciseId ? { lab: persisted.lab, domain: persisted.domainId, level: persisted.level, id: canonicalId(persisted.lab, persisted.domainId, persisted.exerciseId) } : null;
  async function setExerciseOptions(requestedId = exerciseSelect.value) {
    const serial = ++catalogSerial, identity = user?.id;
    const lab = labSelect.value, domainId = domainSelect.value, grade = gradeSelect.value;
    requestedId = canonicalId(lab, domainId, requestedId);
    exerciseSelect.disabled = true; row.dataset.catalogPending = 'true';
    // Keep the draft selection while refreshing, including an already issued hidden task.
    if (!exerciseSelect.options.length) options(exerciseSelect, [{ id: requestedId || '', title: 'Загружаем задания…' }], requestedId);
    catalogStatus.textContent = 'Обновляем список доступных заданий…';
    try {
      const exercises = await fetchLabExercises(lab, { domainId, grade });
      if (serial !== catalogSerial || identity !== user?.id || !row.isConnected) return;
      const sameExisting = original && original.lab === lab && original.domain === domainId && original.level === grade;
      const items = [...exercises];
      if (requestedId && !items.some(item => item.id === requestedId)) items.unshift({ id: requestedId, title: sameExisting && original.id === requestedId ? 'Текущее задание · сохранено в уроке' : 'Задание недоступно · выберите другое' });
      options(exerciseSelect, items.length ? items : [{ id: '', title: 'Нет доступных заданий' }], requestedId);
      exerciseSelect.disabled = !items.length;
      catalogStatus.textContent = !exercises.length ? 'Новые задания этого грейда пока недоступны.' : '';
      if (!requestedId && !value.title && !value.description && !title.value && !description.value) { const exercise = findExercise(); if (exercise) { title.value = exercise.title; description.value = exercise.description; minutes.value = exercise.minutes; } }
      delete row.dataset.catalogPending;
    } catch (error) {
      if (serial !== catalogSerial || identity !== user?.id || !row.isConnected) return;
      catalogStatus.textContent = errorText(error);
      row.dataset.catalogPending = 'error';
    }
  }
  row.refreshCatalog = () => setExerciseOptions();
  function useCatalog() { const exercise = findExercise(); if (!exercise || exerciseSelect.disabled || row.dataset.catalogPending) return; title.value = exercise.title; description.value = exercise.description; minutes.value = exercise.minutes; editorChanged(); }
  function updateLimits() { const legacy = ['er', 'sql', 'api'].includes(labSelect.value); title.maxLength = legacy ? 100 : 160; description.maxLength = legacy ? 6000 : 12000; }
  updateLimits();
  for (const select of [labSelect, domainSelect, gradeSelect]) select.addEventListener('change', () => { void setExerciseOptions(''); updateLimits(); editorChanged(); });
  const up = node('button', { type: 'button', class: 'button ghost', 'data-move': 'up', text: 'Выше', onclick: () => { const previous = row.previousElementSibling; if (previous) { $('homeworkEditor').insertBefore(row, previous); updateHomeworkNumbers(); editorChanged(); } } });
  const down = node('button', { type: 'button', class: 'button ghost', 'data-move': 'down', text: 'Ниже', onclick: () => { const next = row.nextElementSibling; if (next) { next.after(row); updateHomeworkNumbers(); editorChanged(); } } });
  const remove = node('button', { type: 'button', class: 'button ghost', text: 'Убрать задание', onclick: () => { row.remove(); updateHomeworkNumbers(); editorChanged(); } });
  row.append(node('legend', { text: 'Задание' }), node('div', { class: 'learning-form-grid' }, node('label', {}, 'Лаборатория', labSelect), node('label', {}, 'Предметная область', domainSelect), node('label', {}, 'Грейд', gradeSelect), node('label', {}, 'Задание каталога', exerciseSelect), node('label', {}, 'Время, минут', minutes)), node('label', {}, 'Название задания', title), node('label', {}, 'Условие задания', description), node('div', { class: 'homework-row-actions' }, node('button', { type: 'button', class: 'button outline', text: 'Взять название и условие из каталога', onclick: useCatalog }), node('div', {}, up, down, remove)));
  if (value.id) row.append(node('p', { class: 'learning-muted', text: 'Идентификатор задания сохраняется при редактировании. Если студенты уже начали работу, удалить это задание нельзя.' }));
  row.append(catalogStatus); $('homeworkEditor').append(row); void setExerciseOptions(value.exerciseId); updateHomeworkNumbers(); if (notify) editorChanged();
}
$('addHomework').addEventListener('click', () => addHomework());
$('lessonForm').addEventListener('input', editorChanged); $('lessonForm').addEventListener('change', editorChanged);
$('lessonVideo').addEventListener('input', () => $('lessonVideo').setCustomValidity(''));
$('lessonForm').addEventListener('submit', event => {
  event.preventDefault();
  if (homeworkRows().some(row => row.dataset.catalogPending)) { message($('lessonError'), 'Дождитесь загрузки каталога заданий. Если произошла ошибка, вернитесь к редактору или обновите учебный раздел. Черновик сохранён.'); saveEditorDraft(); return; }
  const value = captureEditor();
  if (value.videoUrl && !safeLearningVideo(value.videoUrl.trim())) { $('lessonVideo').setCustomValidity('Укажите HTTPS-ссылку на видеозапись без имени пользователя и пароля.'); $('lessonVideo').reportValidity(); return; }
  const body = { topicId: value.topicId, title: value.title.trim(), body: value.body, videoUrl: value.videoUrl.trim(), published: value.published, homework: value.homework.map(homework => ({ ...homework, title: homework.title.trim(), minutes: Number(homework.minutes) })), ...(value.id && expectedUpdatedAt != null ? { expectedUpdatedAt } : {}) };
  const savingAccount = user.id;
  saveEditorDraft();
  void action(event.currentTarget.querySelector('button[type=submit]'), async () => {
    let result;
    editorSavePending = true;
    try { result = await api('/api/learning/lessons' + (value.id ? '/' + encodeURIComponent(value.id) : ''), { method: value.id ? 'PUT' : 'POST', body }); }
    finally { editorSavePending = false; }
    if (user?.id !== savingAccount) return;
    const savedSnapshot = JSON.stringify(value);
    // Typing while a request is in flight must remain a new local draft.
    const unchanged = JSON.stringify(captureEditor()) === savedSnapshot;
    if (unchanged) {
      const lesson = result.lesson || { ...body, id: result.id || value.id };
      if (!lesson.id) throw new Error('Урок сохранён, но сервер не вернул его идентификатор. Обновите список перед повторным сохранением.');
      fillEditor(lesson); editorDirty = false; removeSavedDraft(); $('lessonDraftStatus').textContent = '';
    } else {
      if (!value.id && result.id) $('lessonId').value = result.id;
      expectedUpdatedAt = result.lesson?.updatedAt ?? expectedUpdatedAt;
      editorDirty = true; saveEditorDraft();
    }
    message($('lessonSavedStatus'), unchanged ? 'Урок сохранён.' : 'Отправленная версия сохранена. Новые изменения остаются в черновике.');
    activeLessonId = result.id || result.lesson?.id || value.id; await loadLearning();
  }, $('lessonError'));
});

async function loadUsers() {
  if (user?.role !== 'admin') return;
  const accountId = user.id;
  message($('usersError'), '');
  try {
    const result = await api('/api/account/users');
    if (user?.id !== accountId || user.role !== 'admin') return;
    $('userList').replaceChildren(...(result.users || []).map(account => {
      const role = node('select', { 'aria-label': 'Роль пользователя ' + account.email }); options(role, Object.entries(roleTitles).map(([id, title]) => ({ id, title })), account.role);
      const feedback = node('p', { role: 'status', hidden: true }), row = node('form', { class: 'learning-user-card' });
      const submit = node('button', { class: 'button outline', type: 'submit', text: 'Сохранить роль', 'aria-label': 'Сохранить роль пользователя ' + account.email });
      row.append(node('div', {}, node('strong', { text: account.name }), node('p', { text: account.email + (account.id === user.id ? ' · Это вы' : '') })), node('div', { class: 'learning-user-controls' }, node('label', { class: 'learning-user-role' }, 'Роль', role), submit), feedback);
      row.addEventListener('submit', event => { event.preventDefault(); void action(submit, async () => {
        if (role.value === account.role) { feedback.className = 'learning-success'; message(feedback, 'Эта роль уже назначена.'); return; }
        await api('/api/account/users/' + encodeURIComponent(account.id), { method: 'PATCH', body: { role: role.value } });
        account.role = role.value; feedback.className = 'learning-success'; message(feedback, 'Роль сохранена. Пользователю нужно войти заново.');
        if (account.id === user?.id) { saveEditorDraft(); accountChanged((await api('/api/account/me')).user); message($('pageStatus'), 'Роль изменена. Войдите снова.'); }
      }, feedback); });
      // Errors use the same local feedback area without replacing any selection.
      feedback.className = 'learning-error';
      return row;
    }));
    if (!result.users?.length) $('userList').append(empty('Пользователи пока не найдены.'));
  } catch (error) { message($('usersError'), errorText(error)); }
}
let identityRefresh;
async function verifyLearningIdentity(force = false) {
  if (!user) throw new Error('Войдите в учётную запись заново.');
  if (identityRefresh) return identityRefresh;
  identityRefresh = (async () => {
    const actor = user, result = await bootstrapAccount({ force });
    if (user?.id !== actor.id || user?.role !== actor.role) throw new Error('Учётная запись изменилась. Повторите действие в текущем аккаунте.');
    if (result.user?.id !== actor.id || result.user?.role !== actor.role) {
      accountChanged(result.user || null);
      if (result.user) await loadLearning();
      throw new Error('Учётная запись изменилась. Содержимое прежнего аккаунта убрано; проверьте текущий вход.');
    }
  })().finally(() => { identityRefresh = null; });
  return identityRefresh;
}
for (const name of ['focus', 'pageshow']) window.addEventListener(name, () => { if (user && !document.hidden) void verifyLearningIdentity(true).catch(reason => message($('pageStatus'), errorText(reason), true)); });
async function refreshLearningSelections() {
  if (!user || document.hidden) return;
  try { if (!await refreshPracticeDomains()) return; } catch (error) { message($('pageStatus'), errorText(error), true); return; }
  if (activeView === 'practice' && canUsePersonalPractice(user)) void practiceExercises();
  if (activeView === 'editor' && canTeach()) homeworkRows().forEach(row => void row.refreshCatalog?.());
}
for (const name of ['focus', 'pageshow', 'analyst:catalog-changed']) window.addEventListener(name, refreshLearningSelections);
window.addEventListener('pagehide', () => { saveEditorDraft(); program.saveDrafts(); });
window.addEventListener('beforeunload', event => { if (!editorDirty && !editorMedia?.isBusy() && !program.hasDraft()) return; saveEditorDraft(); program.saveDrafts(); event.preventDefault(); event.returnValue = ''; });
window.addEventListener('hashchange', () => {
  if (!user) return;
  if (MENTOR_MODULE_ENABLED && location.hash.startsWith('#lesson-')) { activeLessonId = ''; courseFilter = ''; topicFilter = ''; renderLessonFilters(); renderLessons(); }
  showView(viewFromHash());
});

let authReconcile;
window.addEventListener('analyst:auth-change', () => {
  if (authReconcile) return;
  authReconcile = bootstrapAccount().then(async ({user:next}) => {
    if (next?.id===user?.id && next?.role===user?.role) { acknowledgeAccount(next); return; }
    if (next) await authenticated(next); else accountChanged(null);
  }).catch(reason => message($('pageStatus'), errorText(reason), true)).finally(() => { authReconcile=null; });
});


void loadAuthPolicy();
try { const result = await bootstrapAccount(); if (result.user) await authenticated(result.user); else { accountChanged(null); message($('pageStatus'), ''); } }
catch (error) { accountChanged(null); message($('pageStatus'), errorText(error), true); }

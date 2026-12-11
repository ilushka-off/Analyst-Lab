import { parseSchema } from './schema.js';
import { formatDbml } from './dbml-format.js';
import { Diagram } from './diagram.js';
import { encodePayload, decodePayload, validatePayload, taskStorageKey } from './codec.js';
import { DOMAINS, getDomain, isDomainId } from './domains.js';
import { LiveSession } from './live-session.js';
import { getExercises, getExercise, buildExercise } from './assessment-catalog.js';
import { fetchLabExercises } from './lab-catalog-client.js';
import { GRADES, isGrade, gradeTitle } from './grades.js';
import { requireSharingPermission, canShareAssignments, sharingState } from './account-permissions.js';

import { bootstrapRuntimeCatalog } from './runtime-catalog.js';
import { registerDomainSnapshot, normalizeDomainSnapshot } from './catalog-registry.js';
await bootstrapRuntimeCatalog();

const $ = id => document.getElementById(id);
const erCatalog = new Map();
async function loadErCatalog(domainId) {
  erCatalog.set(domainId, await fetchLabExercises('er', { domainId }));
}
const erExercises = domainId => erCatalog.get(domainId) || getExercises('er', domainId);
const erExercise = (domainId, exerciseId) => erCatalog.has(domainId) ? erCatalog.get(domainId).find(item => item.id === exerciseId) : getExercise('er', domainId, exerciseId);
const defaultErExercise = (domainId, level) => erCatalog.has(domainId) ? erCatalog.get(domainId).find(item => item.level === level) : buildExercise('er', domainId, level);
function domainTask(domainId = 'bookstore', level = 'middle', exerciseId) {
  const domain = getDomain(domainId);
  if (!domain) throw new Error('Предметная область не поддерживается.');
  const item = exerciseId ? erExercise(domainId, exerciseId) : defaultErExercise(domainId, level);
  if (!item && exerciseId) throw new Error('Задание скрыто или больше недоступно для нового выбора. Сохранённые работы доступны в учебном разделе.');
  if (!item) return { id: `er-free-${domainId}-v1`, title: `Свободная практика — ${domain.title}`, description: 'В этом грейде пока нет доступных заданий. Можно построить собственную ER-модель или выбрать другой грейд и предметную область. Сохранённые работы доступны в учебном разделе.', duration: 20, domainId, level, exerciseId: null };
  const domainSnapshot = domain.imported ? { domainSnapshot: normalizeDomainSnapshot(domain) } : {};
  if (item.id === `er-${domainId}-middle`) return { id: `${domainId}-20min-v1`, title: item.title, description: item.description, duration: item.minutes, domainId, level: item.level, exerciseId: item.id, ...domainSnapshot };
  return { id: item.id, title: item.title, description: item.description, duration: item.minutes, domainId, level: item.level, exerciseId: item.id, ...domainSnapshot };
}
const EXAMPLE = `Table teams {
  id uuid [pk]
  name varchar [not null]
}

Table members {
  id uuid [pk]
  team_id uuid [not null]
  email varchar [unique]
}

Ref: members.team_id > teams.id
`;
let task = domainTask();
let attempt = blankAttempt();
let reviewing = false;
let currentModel = { tables: [], refs: [], errors: [], warnings: [] };
let parseTimer, saveTimer, toastTimer;
let currentSharePayload = null;
let confirmResolver = null;
let storageAvailable = true;
let initialized = false;
let lastDiagramModel = null;

const live = new LiveSession({
  lab: 'er',
  getTask: () => validatePayload({ version: 1, kind: 'task', task }),
  getState: () => ({ snapshot: currentPayload(), extra: null }),
  onLoad: loadLiveSession,
  onRemote: applyLiveState,
  onMode: () => { if (initialized) updateSessionUI(); }
});

const diagram = new Diagram($('diagramMount'), {
  onPositionsChange(positions) { if (editable()) { attempt.positions = positions; scheduleSave(); } },
  onTableClick(table) {
    const name = typeof table === 'string' ? table : table?.name;
    const found = currentModel.tables.find(item => item.name === name);
    if (found) goToLine(found.line);
  },
  onZoomChange(scale) { $('zoomValue').textContent = `${Math.round(scale * 100)}%`; }
});

function starterCode() { const selected = currentExercise(); return selected?.id.startsWith('custom-') ? selected.starter || '' : ''; }
function currentExercise() {
  if (task.exerciseId) return erExercise(task.domainId, task.exerciseId);
  const middle = erExercise(task.domainId, `er-${task.domainId}-middle`);
  return middle?.description === task.description ? middle : null;
}
function taskGrade() { return task.level || currentExercise()?.level || 'middle'; }
function fillErExercises(select, domainId, level, custom = false) {
  select.replaceChildren();
  if (custom) select.append(new Option('Своё условие', 'custom'));
  for (const item of erExercises(domainId).filter(item => item.level === level)) select.append(new Option(item.title, item.id));
}

function blankAttempt(code = starterCode()) {
  return { code, notes: '', startedAt: null, finishedAt: null, positions: {} };
}

function canChangeAttempt() {
  return initialized && !reviewing && (!live.active || live.writable);
}

function editable() {
  return canChangeAttempt() && !!attempt.startedAt && !attempt.finishedAt;
}

function sessionNow() { return live.active ? live.serverNow() : Date.now(); }

function readLiveAttempt(state, expectedTask) {
  if (state?.snapshot == null) return blankAttempt();
  const snapshot = validatePayload(state.snapshot);
  if (snapshot.kind !== 'answer' || JSON.stringify(snapshot.task) !== JSON.stringify(expectedTask)) {
    throw new Error('Состояние сессии относится к другому заданию.');
  }
  return snapshot.answer;
}

function loadLiveSession({ taskPayload, state, role }) {
  const data = validatePayload(taskPayload);
  if (data.kind !== 'task' || !['candidate', 'observer'].includes(role)) throw new Error('Не удалось прочитать ER-сессию.');
  const nextAttempt = readLiveAttempt(state, data.task);
  task = data.task;
  attempt = nextAttempt;
  reviewing = role === 'observer';
  if (initialized) applyTask();
}

function applyLiveState({ state }) {
  if (!live.active) return;
  const nextAttempt = readLiveAttempt(state, task);
  const editor = $('sourceInput'), notes = $('notesInput');
  const sourceChanged = editor.value !== nextAttempt.code;
  const positionsChanged = JSON.stringify(attempt.positions) !== JSON.stringify(nextAttempt.positions);
  const view = { top: editor.scrollTop, left: editor.scrollLeft, start: editor.selectionStart, end: editor.selectionEnd, notesTop: notes.scrollTop };
  clearTimeout(saveTimer);
  attempt = nextAttempt;
  reviewing = live.role === 'observer';
  if (sourceChanged) {
    editor.value = attempt.code;
    editor.setSelectionRange(Math.min(view.start, editor.value.length), Math.min(view.end, editor.value.length));
    editor.scrollTop = view.top; editor.scrollLeft = view.left;
    updateHighlight();
  }
  if (notes.value !== attempt.notes) { notes.value = attempt.notes; notes.scrollTop = view.notesTop; }
  // Keep the observer's pan/zoom and the current diagram when an unfinished edit
  // cannot be parsed; valid remote positions are applied by the normal renderer.
  if (sourceChanged || positionsChanged) updateModel();
  updateSessionUI();
}

function newId() {
  return globalThis.crypto?.randomUUID?.() || `task-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function minutesText(n) {
  const tail = n % 100;
  const word = tail >= 11 && tail <= 14 ? 'минут' : n % 10 === 1 ? 'минута' : [2,3,4].includes(n % 10) ? 'минуты' : 'минут';
  return `${n} ${word}`;
}

function toast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4200);
}

function openDialog(id) {
  const dialog = $(id);
  if (!dialog.open) dialog.showModal();
}

function confirmAction(title, message, label = 'Продолжить') {
  $('confirmTitle').textContent = title;
  $('confirmMessage').textContent = message;
  $('acceptConfirmBtn').textContent = label;
  openDialog('confirmDialog');
  return new Promise(resolve => { confirmResolver = resolve; });
}

function resolveConfirm(value) {
  const resolver = confirmResolver;
  confirmResolver = null;
  $('confirmDialog').close();
  resolver?.(value);
}

function escapeHTML(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function highlight(source) {
  const tokens = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|\b(Table|Ref|indexes)\b|\b(uuid|int|integer|bigint|varchar|text|decimal|numeric|timestamp|date|boolean|bool|float|double|json|jsonb)\b|\b(pk|unique|not null|primary key|increment|ref|default|note)\b/gi;
  let html = '', start = 0;
  for (const match of source.matchAll(tokens)) {
    html += escapeHTML(source.slice(start, match.index));
    const cls = match[1] ? 'hl-comment' : match[2] ? 'hl-name' : match[3] ? 'hl-keyword' : match[4] ? 'hl-type' : 'hl-flag';
    html += `<span class="${cls}">${escapeHTML(match[0])}</span>`;
    start = match.index + match[0].length;
  }
  return html + escapeHTML(source.slice(start)) + '\n';
}

function updateHighlight() {
  const source = $('sourceInput').value;
  $('highlightCode').innerHTML = highlight(source);
  const count = source.split('\n').length;
  $('lineNumbers').textContent = Array.from({ length: count }, (_, i) => i + 1).join('\n');
  syncScroll();
}

function syncScroll() {
  $('highlightLayer').scrollTop = $('sourceInput').scrollTop;
  $('highlightLayer').scrollLeft = $('sourceInput').scrollLeft;
  $('lineNumbers').style.transform = `translateY(${-$('sourceInput').scrollTop}px)`;
}

function goToLine(line) {
  const editor = $('sourceInput');
  const lines = editor.value.split('\n');
  const index = Math.max(0, Math.min(lines.length - 1, (line || 1) - 1));
  const position = lines.slice(0, index).reduce((sum, item) => sum + item.length + 1, 0);
  editor.focus();
  editor.setSelectionRange(position, position + lines[index].length);
  editor.scrollTop = Math.max(0, index * 24 - editor.clientHeight / 3);
  syncScroll();
}

function updateModel({ resetPositions = false } = {}) {
  clearTimeout(parseTimer);
  currentModel = parseSchema($('sourceInput').value);
  const { tables, refs, errors, warnings } = currentModel;
  const panel = $('validationPanel');
  panel.classList.toggle('error', errors.length > 0);
  panel.classList.toggle('warning', errors.length === 0 && warnings.length > 0);
  $('validationIcon').textContent = errors.length ? '!' : warnings.length ? '△' : '✓';
  $('validationTitle').textContent = errors.length ? `Исправьте код · ошибок: ${errors.length}` : warnings.length ? `Схема построена · замечаний: ${warnings.length}` : tables.length ? 'Синтаксис проверен' : 'Готово к работе';
  $('validationMessages').replaceChildren();
  const messages = errors.length ? errors.slice(0, 5) : warnings.slice(0, 4);
  for (const item of messages) {
    const button = document.createElement('button');
    button.className = `validation-message${errors.length ? '' : ' warning'}`;
    button.textContent = `Строка ${item.line}: ${item.message}`;
    button.addEventListener('click', () => goToLine(item.line));
    $('validationMessages').append(button);
  }
  if (!errors.length) {
    lastDiagramModel = currentModel;
    diagram.setModel(currentModel, { positions: attempt.positions, preservePositions: !resetPositions });
    attempt.positions = diagram.getPositions();
    $('tableCount').textContent = tables.length;
    $('refCount').textContent = refs.length;
  }
  const hasDiagram = Boolean(lastDiagramModel?.tables.length);
  $('emptyState').hidden = hasDiagram;
  $('canvasNote').hidden = !hasDiagram;
  $('canvasNote').textContent = errors.length ? 'Показана последняя схема без ошибок в коде' : 'Перетаскивайте таблицы за заголовок';
  $('exportSvgBtn').disabled = !!errors.length || !tables.length;
}

function storageKey() { return taskStorageKey(task); }

function scheduleSave() {
  if (!canChangeAttempt()) return;
  if (live.active) live.changed();
  clearTimeout(saveTimer);
  $('saveStatus').textContent = storageAvailable ? 'Сохраняем черновик…' : 'Автосохранение недоступно';
  saveTimer = setTimeout(saveNow, 400);
}

function saveNow() {
  clearTimeout(saveTimer);
  if (!canChangeAttempt()) return;
  attempt.code = $('sourceInput').value;
  attempt.notes = $('notesInput').value;
  if (live.active) {
    live.changed();
    $('saveStatus').textContent = 'Изменения передаются в сессию';
    return;
  }
  try {
    localStorage.setItem(storageKey(), JSON.stringify({ ...validatePayload({ version: 1, kind: 'answer', task, answer: attempt }), editorVersion: 2 }));
    storageAvailable = true;
    $('saveStatus').textContent = 'Черновик сохранён на устройстве';
  } catch {
    storageAvailable = false;
    $('saveStatus').textContent = 'Автосохранение недоступно';
  }
}

function restoreDraft() {
  if (live.active) return;
  try {
    const raw = localStorage.getItem(storageKey()) ?? localStorage.getItem(`erlab:attempt:${task.id}`);
    if (!raw) return;
    const stored = JSON.parse(raw), payload = validatePayload(stored);
    const expectedTask = validatePayload({ version: 1, kind: 'task', task }).task;
    // Historic default ER drafts predate optional catalogue identity metadata.
    if (payload.task.level === undefined) delete expectedTask.level;
    if (payload.task.exerciseId === undefined) delete expectedTask.exerciseId;
    if (payload.kind === 'answer' && JSON.stringify(payload.task) === JSON.stringify(expectedTask)) {
      attempt = payload.answer;
      if (stored.editorVersion === undefined && !attempt.startedAt && !attempt.finishedAt && !attempt.notes && !Object.keys(attempt.positions).length && attempt.code === getDomain(task.domainId)?.erStarter) attempt.code = '';
    }
  } catch { storageAvailable = false; }
}

function applyTask() {
  if (task.domainSnapshot) registerDomainSnapshot(task.domainSnapshot);
  const domain = task.domainSnapshot || getDomain(task.domainId);
  if (!$('domainSelect').querySelector(`option[value="${domain.id}"]`)) $('domainSelect').append(new Option(domain.title + ' · сохранённая область', domain.id));
  $('domainSelect').value = domain.id;
  $('erGradeSelect').value = taskGrade();
  fillErExercises($('erExerciseSelect'), domain.id, taskGrade());
  const selectedExercise = currentExercise();
  if (selectedExercise) $('erExerciseSelect').value = selectedExercise.id;
  else { $('erExerciseSelect').append(new Option(task.title, 'custom')); $('erExerciseSelect').value = 'custom'; }
  $('erGradeTag').textContent = gradeTitle(taskGrade());
  $('domainDescription').textContent = domain.summary;
  document.querySelectorAll('[data-lab-url]').forEach(link => {
    const url = window.AnalystNavigation.pageUrl(link.dataset.labUrl);
    url.search = ''; url.hash = ''; url.searchParams.set('domain', domain.id); url.searchParams.set('level', taskGrade()); link.href = url.href;
  });
  $('taskTitle').textContent = task.title;
  $('erTaskContext').textContent = task.title + ' · ' + (GRADES.find(grade => grade.id === taskGrade())?.title || 'Middle');
  $('taskDescription').textContent = task.description;
  const checklist = document.querySelector('.task-checklist');
  checklist.replaceChildren();
  for (const text of selectedExercise?.checklist || ['Сущности и основные атрибуты', 'Первичные и внешние ключи', 'Кардинальности связей', 'Допущения к модели']) {
    const item = document.createElement('li'); item.textContent = text; checklist.append(item);
  }
  $('durationTag').textContent = minutesText(task.duration);
  document.title = `${task.title} · ER Lab`;
  $('sourceInput').value = attempt.code;
  $('notesInput').value = attempt.notes;
  $('newTitle').value = task.title;
  $('newDomain').value = domain.id;
  $('newLevel').value = taskGrade(); fillErExercises($('newExercise'), domain.id, taskGrade(), true); $('newExercise').value = selectedExercise?.id || 'custom';
  $('newDescription').value = task.description;
  $('newDuration').value = [10,15,20,30,45,60].includes(task.duration) ? String(task.duration) : '20';
  updateHighlight();
  lastDiagramModel = null;
  diagram.setModel({ tables: [], refs: [] }, { preservePositions: false });
  updateModel({ resetPositions: true });
  updateSessionUI();
}

function elapsedSeconds() {
  if (!attempt.startedAt) return 0;
  return Math.max(0, Math.floor(((attempt.finishedAt || sessionNow()) - attempt.startedAt) / 1000));
}

function formatTime(seconds) {
  const safe = Math.max(0, Math.floor(seconds));
  return `${Math.floor(safe / 60).toString().padStart(2, '0')}:${(safe % 60).toString().padStart(2, '0')}`;
}

function updateTimer() {
  const remaining = live.deadlineAt != null && attempt.startedAt != null ? (live.deadlineAt - (attempt.finishedAt ?? sessionNow())) / 1000 : task.duration * 60 - elapsedSeconds();
  const ended = !!attempt.finishedAt;
  const snapshot = reviewing && !live.active;
  $('timer').textContent = snapshot || ended ? formatTime(elapsedSeconds()) : formatTime(Math.ceil(Math.max(0, remaining)));
  $('timer').setAttribute('aria-label', snapshot || ended ? 'Затраченное время' : 'Оставшееся время');
  $('timer').classList.toggle('urgent', !ended && !snapshot && attempt.startedAt !== null && remaining <= 180);
  $('timerLabel').textContent = snapshot ? 'время в снимке ответа' : ended ? 'затрачено' : !attempt.startedAt ? 'на выполнение' : remaining <= 0 ? 'время истекло' : 'осталось';
  if (live.deadlineAt != null && remaining <= 0 && attempt.startedAt && !ended) { $('modeBanner').hidden = false; $('modeBanner').textContent = 'Время задания вышло. Ввод заблокирован до продления интервьюером.'; }
  else if (remaining <= 0 && attempt.startedAt && !ended && !snapshot && (!live.active || live.writable || live.role === 'observer')) {
    $('modeBanner').hidden = false;
    $('modeBanner').textContent = reviewing
      ? 'Время задания истекло. Участник может закончить модель; вы продолжаете видеть его изменения.'
      : 'Время задания истекло. Можно закончить модель и передать ответ; фактическое время будет указано в результате.';
  }
}

function updateSessionUI() {
  for (const id of ['domainSelect','erGradeSelect','erExerciseSelect']) $(id).disabled = !initialized || live.active || !!attempt.startedAt || reviewing;
  for (const id of ['createBtn', 'quickShareBtn', 'shareTaskBtn']) $(id).disabled = !initialized || live.active;
  document.querySelectorAll('[data-lab-url]').forEach(link => {
    if (live.active) {
      link.removeAttribute('href'); link.setAttribute('aria-disabled', 'true'); link.tabIndex = -1;
      link.title = 'Для смены лаборатории выйдите из сессии через «Обычный режим».';
    }
  });
  const ended = !!attempt.finishedAt;
  const observer = live.active && live.role === 'observer';
  const blocked = live.active && !live.writable && !observer;
  const locked = !editable();
  $('sourceInput').readOnly = locked;
  $('notesInput').readOnly = locked;
  $('formatCodeBtn').disabled = locked;
  $('insertBtn').disabled = locked;
  $('insertExampleBtn').disabled = locked;
  $('importBtn').disabled = locked;
  $('layoutBtn').disabled = locked;
  $('startBtn').disabled = !canChangeAttempt();
  $('startBtn').hidden = !!attempt.startedAt || reviewing || (live.active && live.role !== 'candidate');
  $('finishBtn').hidden = !attempt.startedAt || reviewing || (live.active && live.role !== 'candidate');
  $('finishBtn').disabled = !canChangeAttempt() || !attempt.startedAt;
  $('finishBtn').textContent = attempt.finishedAt ? (canShareAssignments(sharingState.user) ? (live.active ? 'Снимок ответа' : 'Передать ответ') : 'Завершено') : 'Завершить';
  if (attempt.finishedAt && !canShareAssignments(sharingState.user)) $('finishBtn').disabled = true;
  $('resetTimeBtn').hidden = !attempt.startedAt || reviewing || (live.active && live.role !== 'candidate');
  $('resetTimeBtn').disabled = !canChangeAttempt() || !attempt.startedAt;
  $('resumeBtn').hidden = observer || (live.active && live.role !== 'candidate') || (!reviewing && !ended);
  $('resumeBtn').disabled = live.active && !live.writable;
  $('resumeBtn').textContent = reviewing ? 'Своя копия' : 'Продолжить';
  $('modeBanner').hidden = !reviewing && !blocked && !ended && !observer;
  if (blocked) {
    $('modeBanner').textContent = 'Редактирование недоступно. Проверьте состояние сессии сверху.';
  } else if (observer) {
    $('modeBanner').textContent = !attempt.startedAt
      ? 'Живая сессия · только просмотр. Участник ещё не начал задание.'
      : ended ? 'Участник завершил задание. Здесь показано актуальное состояние его решения.'
        : 'Живая сессия · только просмотр. Код, диаграмма и время обновляются по мере работы участника.';
    $('saveStatus').textContent = 'Живая сессия · только просмотр';
  } else if (reviewing) {
    $('modeBanner').textContent = 'Просмотр снимка ответа. Код и время переданы автором; эта ссылка не обновляется при дальнейших правках.';
    $('saveStatus').textContent = 'Снимок ответа · только просмотр';
  } else if (ended) {
    $('modeBanner').textContent = live.active
      ? 'Задание завершено. Проверьте доставку в панели сессии. Свой ответ можно скачать кнопкой «Ответ JSON».'
      : 'Задание завершено. Свой ответ можно скачать кнопкой «Ответ JSON» или продолжить работу.';
  } else if (!attempt.startedAt) {
    $('modeBanner').textContent = 'Нажмите „Начать задание“, чтобы редактировать код';
  }
  if (live.active && !observer) $('saveStatus').textContent = 'Состояние синхронизации — в панели сессии';
  else if (!reviewing && !storageAvailable) $('saveStatus').textContent = 'Автосохранение недоступно';
  updateTimer();
}

function startAttempt() {
  if (!canChangeAttempt() || attempt.finishedAt) return false;
  if (!attempt.startedAt) {
    attempt.startedAt = sessionNow();
    updateSessionUI();
    saveNow();
  }
  return true;
}

function resetTime() {
  if (!canChangeAttempt() || !attempt.startedAt) return;
  attempt.startedAt = null;
  attempt.finishedAt = null;
  updateSessionUI();
  saveNow();
  toast('Время сброшено. Решение сохранено.');
}

function handleEdit() {
  if (!editable()) return;
  attempt.code = $('sourceInput').value;
  updateHighlight();
  clearTimeout(parseTimer);
  parseTimer = setTimeout(() => updateModel(), 200);
  scheduleSave();
}

function formatCode() {
  if (!editable()) return;
  const editor = $('sourceInput');
  const { selectionStart, selectionEnd, selectionDirection, scrollTop, scrollLeft } = editor;
  let formatted;
  try {
    formatted = formatDbml(editor.value);
  } catch (error) {
    toast(`Не удалось отформатировать код: ${error.message}`);
    return;
  }
  editor.value = formatted;
  editor.setSelectionRange(Math.min(selectionStart, formatted.length), Math.min(selectionEnd, formatted.length), selectionDirection);
  editor.scrollTop = scrollTop;
  editor.scrollLeft = scrollLeft;
  updateHighlight();
  updateModel();
  saveNow();
  editor.focus({ preventScroll: true });
  toast('Код отформатирован');
}

function replaceEditorRange(text, start, end, selectionMode = 'end') {
  if (!editable()) return false;
  const editor = $('sourceInput');
  if (editor.value.length - (end - start) + text.length > 100000) {
    toast('В коде не может быть больше 100 000 символов.');
    return false;
  }
  editor.setRangeText(text, start, end, selectionMode);
  return true;
}

function currentPayload() {
  return validatePayload({ version: 1, kind: 'answer', task, answer: {
    ...attempt,
    code: $('sourceInput').value,
    notes: $('notesInput').value,
    positions: diagram.getPositions()
  } });
}

async function makeLink(payload) {
  const encoded = await encodePayload(payload);
  const url = new URL(location.href);
  url.search = '';
  url.searchParams.set('domain', validatePayload(payload).task.domainId);
  url.hash = `${payload.kind === 'task' ? 'task' : 'answer'}=${encoded}`;
  return url.href;
}

async function showShare(payload, { created = false, autoCopy = false, completion = false } = {}) {
  try { await requireSharingPermission(); }
  catch (error) { if (!completion) throw error; return false; }
  currentSharePayload = validatePayload(payload);
  const isAnswer = payload.kind === 'answer';
  $('shareEyebrow').textContent = isAnswer ? 'РЕЗУЛЬТАТ РАБОТЫ' : 'ДЛЯ КАНДИДАТА';
  $('shareTitle').textContent = isAnswer ? 'Ответ готов к передаче' : 'Ссылка на задание';
  $('shareDescription').textContent = isAnswer
    ? 'Отправьте эту ссылку интервьюеру. Он увидит код, диаграмму, допущения и время выполнения. Ссылка содержит снимок текущей работы.'
    : 'Получатель откроет условие и пустой редактор. Редактирование и таймер включатся по кнопке «Начать задание».';
  $('downloadResultBtn').hidden = !isAnswer;
  $('openCreatedBtn').hidden = !created;
  $('shareStats').hidden = !isAnswer;
  $('shareStats').replaceChildren();
  $('shareCopyStatus').textContent = '';
  if (isAnswer) {
    const model = parseSchema(payload.answer.code);
    const elapsed = payload.answer.startedAt ? Math.max(0, Math.floor(((payload.answer.finishedAt || Date.now()) - payload.answer.startedAt) / 1000)) : 0;
    for (const label of [`${model.tables.length} таблиц`, `${model.refs.length} связей`, `${formatTime(elapsed)} затрачено`, model.errors.length ? `Ошибок в коде: ${model.errors.length}` : 'Код без синтаксических ошибок']) {
      const span = document.createElement('span');
      span.textContent = label;
      $('shareStats').append(span);
    }
  }
  $('copyUrlBtn').disabled = true;
  $('shareUrl').value = 'Подготавливаем ссылку…';
  $('shareNote').textContent = isAnswer ? 'Ответ доступен любому, у кого есть эта ссылка. Результат нужно отправить самостоятельно. Для больших схем удобнее файл JSON.' : 'У каждого получателя свой черновик на его устройстве. Совместное редактирование в реальном времени не включено.';
  openDialog('shareDialog');
  try {
    const url = await makeLink(currentSharePayload);
    $('shareUrl').value = url;
    $('copyUrlBtn').disabled = false;
    if (autoCopy && $('shareDialog').open) {
      await requireSharingPermission();
      try { await navigator.clipboard.writeText(url); $('shareCopyStatus').textContent = 'Ссылка скопирована. Вставьте её в чат собеседования.'; }
      catch { $('shareUrl').focus(); $('shareUrl').select(); const copied = document.execCommand?.('copy'); $('shareCopyStatus').textContent = copied ? 'Ссылка скопирована. Вставьте её в чат собеседования.' : 'Ссылка выделена. Нажмите Ctrl+C или ⌘C.'; }
    }
    if (url.length > 16000) $('shareNote').textContent += ' Ссылка получилась длинной: некоторые мессенджеры могут её обрезать. Используйте JSON.';
  } catch (error) {
    if ([401, 403].includes(error.status)) throw error;
    $('shareUrl').value = '';
    $('shareNote').textContent = `Не удалось создать ссылку: ${error.message}. Сохраните ответ файлом JSON.`;
  }
}

function downloadFile(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function finishAttempt() {
  if (!canChangeAttempt() || !attempt.startedAt) return;
  const finishingAttempt = attempt, startedAt = attempt.startedAt;
  updateModel();
  if (!attempt.finishedAt && (currentModel.errors.length || !currentModel.tables.length)) {
    const ok = await confirmAction('Передать незавершённую модель?', currentModel.errors.length ? 'В коде есть ошибки. Код и допущения сохранятся, но интервьюер не увидит корректную диаграмму, пока ошибки не будут исправлены.' : 'В схеме пока нет таблиц. Можно сохранить пустой ответ или вернуться к заданию.', 'Сохранить ответ');
    if (!ok || !editable() || attempt !== finishingAttempt || attempt.startedAt !== startedAt) return;
  }
  attempt.finishedAt ||= sessionNow();
  saveNow();
  updateSessionUI();
  const snapshot = currentPayload();
  if (live.active && !await live.flush()) toast('Снимок готов; онлайн-изменения ещё не доставлены.');
  await showShare(snapshot, { completion: true });
}

async function copyShareLink() {
  await requireSharingPermission();
  const input = $('shareUrl');
  try {
    await navigator.clipboard.writeText(input.value);
    toast('Ссылка скопирована');
  } catch {
    input.focus(); input.select();
    const copied = document.execCommand?.('copy');
    toast(copied ? 'Ссылка скопирована' : 'Ссылка выделена. Нажмите Ctrl+C или ⌘C, чтобы скопировать.');
  }
}

async function insertExample() {
  if (!editable()) return;
  const editingAttempt = attempt, startedAt = attempt.startedAt;
  if ($('sourceInput').value.trim() && $('sourceInput').value !== starterCode()) {
    $('helpDialog').close();
    if (!await confirmAction('Заменить текущий код?', 'Пример с командами и участниками заменит текущую схему. Сначала скачайте код, если хотите сохранить свою работу.', 'Заменить код')) return;
  } else $('helpDialog').close();
  if (!editable() || attempt !== editingAttempt || attempt.startedAt !== startedAt) return;
  $('sourceInput').value = EXAMPLE;
  attempt.positions = {};
  handleEdit();
  updateModel({ resetPositions: true });
}

function insertTable() {
  if (!editable()) return;
  const used = new Set(currentModel.tables.map(table => table.name));
  let count = 1;
  while (used.has(`table_${count}`)) count++;
  const code = `\nTable table_${count} {\n  id uuid [pk]\n}\n`;
  const editor = $('sourceInput');
  if (!replaceEditorRange(code, editor.selectionStart, editor.selectionEnd)) return;
  editor.focus();
  handleEdit();
}

async function importFile(file) {
  if (!file || !editable()) return;
  const editingAttempt = attempt, startedAt = attempt.startedAt;
  if (file.size > 500000) { toast('Файл слишком большой. Ограничение — 500 КБ.'); return; }
  try {
    const text = await file.text();
    if (!editable() || attempt !== editingAttempt || attempt.startedAt !== startedAt) return;
    let payload = null;
    if (/\.json$/i.test(file.name)) payload = validatePayload(JSON.parse(text));
    else if (text.length > 100000) throw new Error('В коде больше 100 000 символов.');
    if (live.active && payload) throw new Error('В живой сессии импортируйте код DBML. Файлы заданий и снимков открываются в обычном режиме.');
    if ($('sourceInput').value !== starterCode() && $('sourceInput').value.trim()) {
      if (!await confirmAction('Открыть файл вместо текущей работы?', 'Сначала скачайте текущий код, если он ещё понадобится. Файл откроется в этом редакторе.', 'Открыть файл')) return;
    }
    if (!editable() || attempt !== editingAttempt || attempt.startedAt !== startedAt) return;
    saveNow();
    if (payload) {
      const importedUrl = await makeLink(payload);
      if (!editable() || attempt !== editingAttempt || attempt.startedAt !== startedAt) return;
      task = payload.task;
      if (task.domainSnapshot) registerDomainSnapshot(task.domainSnapshot);
      reviewing = payload.kind === 'answer';
      attempt = reviewing ? payload.answer : blankAttempt();
      if (!reviewing) restoreDraft();
      history.replaceState(null, '', importedUrl);
      applyTask();
      toast(reviewing ? 'Открыт снимок ответа из файла' : 'Задание загружено');
    } else {
      attempt.positions = {};
      $('sourceInput').value = text;
      handleEdit();
      updateModel({ resetPositions: true });
      toast('Код загружен');
    }
  } catch (error) { toast(`Не удалось открыть файл: ${error.message}`); }
}

async function loadFromURL() {
  const hash = location.hash.slice(1);
  if (hash) {
    const match = hash.match(/^(task|answer)=(.+)$/);
    if (!match) { toast('Не удалось распознать ссылку. Открыто стандартное задание.'); return; }
    try {
      const payload = await decodePayload(match[2]);
      if (payload.kind !== match[1]) throw new Error('Тип ссылки не совпадает с содержимым.');
      task = payload.task;
      if (task.domainSnapshot) registerDomainSnapshot(task.domainSnapshot);
      reviewing = payload.kind === 'answer';
      if (reviewing) attempt = payload.answer;
      else { attempt = blankAttempt(); restoreDraft(); }
    } catch (error) { toast(`Ссылка повреждена: ${error.message}`); }
  } else {
    const query = new URL(location.href).searchParams;
    const requested = query.get('domain');
    if (requested !== null && !isDomainId(requested)) throw new Error('Предметная область не найдена. Обновите каталог или откройте сохранённую работу из учебного раздела.');
    const domainId = requested ?? 'bookstore';
    if (window.parent === window && query.get('embed') !== '1') await loadErCatalog(domainId);
    task = domainTask(domainId, isGrade(query.get('level')) ? query.get('level') : 'middle', query.get('exercise'));
    attempt = blankAttempt();
    restoreDraft();
  }
}

async function fillCreateForm() {
  if (!initialized || live.active) return;
  await requireSharingPermission();
  if (!initialized || live.active) return;
  await loadErCatalog(task.domainId);
  $('newDomain').value = task.domainId;
  $('newLevel').value = taskGrade(); fillErExercises($('newExercise'), task.domainId, taskGrade(), true); $('newExercise').value = currentExercise()?.id || 'custom';
  $('newTitle').value = task.title;
  $('newDescription').value = task.description;
  $('newDuration').value = [10,15,20,30,45,60].includes(task.duration) ? String(task.duration) : '20';
  openDialog('createDialog');
}

for (const domain of DOMAINS) {
  for (const id of ['domainSelect', 'newDomain']) {
    const option = document.createElement('option'); option.value = domain.id; option.textContent = domain.title; $(id).append(option);
  }
}
for (const id of ['erGradeSelect','newLevel']) for (const grade of GRADES) $(id).append(new Option(grade.title, grade.id));
function navigateEr(domainId, level, exerciseId) {
  if (!initialized || live.active || attempt.startedAt || reviewing || !isDomainId(domainId) || !isGrade(level)) return;
  saveNow(); const url = new URL('./', location.href); url.search = ''; url.hash = ''; url.searchParams.set('domain', domainId); url.searchParams.set('level', level);
  if (exerciseId && exerciseId !== 'custom') url.searchParams.set('exercise', exerciseId);
  location.href = url.href;
}
$('domainSelect').addEventListener('change', () => {
  navigateEr($('domainSelect').value, taskGrade());
});
$('erGradeSelect').addEventListener('change', () => navigateEr(task.domainId, $('erGradeSelect').value));
$('erExerciseSelect').addEventListener('change', () => { const item = erExercise(task.domainId, $('erExerciseSelect').value); if (item) navigateEr(task.domainId, item.level, item.id); });
function applyErPreset() {
  const item = erExercise($('newDomain').value, $('newExercise').value); if (!item) return;
  $('newTitle').value = item.title; $('newDescription').value = item.description; $('newDuration').value = String(item.minutes);
}
for (const id of ['newDomain','newLevel']) $(id).addEventListener('change', async () => {
  const domainId = $('newDomain').value;
  try {
    await loadErCatalog(domainId);
    if ($('newDomain').value !== domainId) return;
    fillErExercises($('newExercise'), domainId, $('newLevel').value, true);
    const item = defaultErExercise(domainId, $('newLevel').value); $('newExercise').value = item?.id || 'custom'; applyErPreset();
  } catch (error) { toast(error.message); }
});
$('newExercise').addEventListener('change', applyErPreset);

$('sourceInput').addEventListener('input', handleEdit);
$('sourceInput').addEventListener('scroll', syncScroll);
let editorTabNavigation = false;
$('sourceInput').addEventListener('blur', () => { editorTabNavigation = false; });
$('sourceInput').addEventListener('keydown', event => {
  const editor = event.currentTarget;
  if (event.key === 'Escape') { editorTabNavigation = true; return; }
  if (event.key === 'Tab' && (editorTabNavigation || event.ctrlKey || event.metaKey || event.altKey || (event.shiftKey && editor.selectionStart === editor.selectionEnd))) { editorTabNavigation = false; return; }
  editorTabNavigation = false;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault(); saveNow();
    toast(live.active ? (live.role === 'observer' ? 'Живая сессия доступна только для просмотра' : 'Состояние синхронизации показано в панели сессии') : reviewing ? 'Вы просматриваете снимок ответа' : storageAvailable ? 'Черновик сохранён' : 'Автосохранение недоступно. Скачайте код или ответ.'); return;
  }
  if (event.shiftKey && event.altKey && !event.ctrlKey && !event.metaKey && (event.code === 'KeyF' || event.key.toLowerCase() === 'f')) {
    event.preventDefault(); formatCode(); return;
  }
  if (!editable()) return;
  if (event.key === 'Tab') {
    event.preventDefault();
    const start = editor.selectionStart, end = editor.selectionEnd;
    if (start !== end) {
      const first = editor.value.lastIndexOf('\n', start - 1) + 1;
      const segment = editor.value.slice(first, end);
      const replacement = event.shiftKey ? segment.replace(/^ {1,2}/gm, '') : segment.replace(/^/gm, '  ');
      if (!replaceEditorRange(replacement, first, end, 'select')) return;
    } else if (!replaceEditorRange('  ', start, end)) return;
    handleEdit();
  } else if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    const before = editor.value.slice(0, editor.selectionStart);
    const line = before.slice(before.lastIndexOf('\n') + 1);
    const indent = line.match(/^\s*/)[0] + (line.trimEnd().endsWith('{') ? '  ' : '');
    if (!replaceEditorRange(`\n${indent}`, editor.selectionStart, editor.selectionEnd)) return;
    handleEdit();
  }
});
$('notesInput').addEventListener('input', () => { if (!editable()) return; attempt.notes = $('notesInput').value; scheduleSave(); });
$('startBtn').addEventListener('click', () => { if (startAttempt()) $('sourceInput').focus(); });
$('resetTimeBtn').addEventListener('click', resetTime);
$('finishBtn').addEventListener('click', () => { finishAttempt().catch(error => toast(error.message)); });
$('resumeBtn').addEventListener('click', async () => {
  if (!initialized || (live.active && (!live.writable || reviewing))) return;
  if (reviewing) {
    const code = $('sourceInput').value, notes = $('notesInput').value;
    task = { ...task, id: newId() };
    attempt = { ...blankAttempt(code), notes, positions: diagram.getPositions() };
    reviewing = false;
    history.replaceState(null, '', await makeLink({ version: 1, kind: 'task', task }));
    applyTask();
    saveNow();
    toast('Создана ваша копия. Таймер пока не запущен.');
  } else {
    attempt.finishedAt = null;
    updateSessionUI();
    saveNow();
    toast('Работа продолжена. Отсчёт идёт от первого запуска.');
  }
});
$('helpBtn').addEventListener('click', () => openDialog('helpDialog'));
$('diagramHelpBtn').addEventListener('click', () => openDialog('helpDialog'));
$('emptyHelpBtn').addEventListener('click', () => openDialog('helpDialog'));
$('createBtn').addEventListener('click', () => fillCreateForm().catch(error => toast(error.message)));
$('briefToggle').addEventListener('click', () => { const visible = $('briefPanel').classList.toggle('visible'); $('briefToggle').setAttribute('aria-expanded', String(visible)); });
$('insertExampleBtn').addEventListener('click', insertExample);
$('formatCodeBtn').addEventListener('click', formatCode);
$('insertBtn').addEventListener('click', insertTable);
$('importBtn').addEventListener('click', () => { if (!editable()) return; $('fileInput').value = ''; $('fileInput').click(); });
$('fileInput').addEventListener('change', event => importFile(event.target.files[0]));
$('downloadCodeBtn').addEventListener('click', () => downloadFile('schema.dbml', $('sourceInput').value, 'text/plain;charset=utf-8'));
$('erDownloadAnswerBtn').addEventListener('click', () => downloadFile('er-lab-answer.json', JSON.stringify(currentPayload(), null, 2), 'application/json;charset=utf-8'));
$('exportSvgBtn').addEventListener('click', () => { updateModel(); if (!currentModel.errors.length && currentModel.tables.length) downloadFile('er-diagram.svg', diagram.exportSVG(), 'image/svg+xml;charset=utf-8'); });
$('zoomInBtn').addEventListener('click', () => diagram.zoomBy(1.2));
$('zoomOutBtn').addEventListener('click', () => diagram.zoomBy(1 / 1.2));
$('fitBtn').addEventListener('click', () => diagram.fit());
$('layoutBtn').addEventListener('click', () => { if (!editable()) return; diagram.resetLayout(); attempt.positions = diagram.getPositions(); scheduleSave(); });
$('quickShareBtn').addEventListener('click', () => { if (!initialized || live.active) return; showShare({ version: 1, kind: 'task', task: { ...task, id: newId() } }, { created: true, autoCopy: true }).catch(error => toast(error.message)); });
$('shareTaskBtn').addEventListener('click', () => { if (!initialized || live.active) return; showShare({ version: 1, kind: 'task', task }).catch(error => toast(error.message)); });
$('copyUrlBtn').addEventListener('click', () => copyShareLink().catch(error => toast(error.message)));
$('downloadResultBtn').addEventListener('click', () => { if (currentSharePayload) downloadFile('er-lab-answer.json', JSON.stringify(currentSharePayload, null, 2), 'application/json;charset=utf-8'); });
$('openCreatedBtn').addEventListener('click', () => { if ($('shareUrl').value.startsWith(location.origin)) { $('shareDialog').close(); location.href = $('shareUrl').value; } });
$('createForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (!initialized || live.active) return;
  try {
    await requireSharingPermission();
    const selected = erExercise($('newDomain').value, $('newExercise').value);
    const nextTask = { id: newId(), title: $('newTitle').value.trim(), description: $('newDescription').value.trim(), duration: Number($('newDuration').value), domainId: $('newDomain').value, level: $('newLevel').value, exerciseId: selected?.description === $('newDescription').value.trim() ? selected.id : null };
    if (getDomain(nextTask.domainId)?.imported) nextTask.domainSnapshot = normalizeDomainSnapshot(getDomain(nextTask.domainId));
    const payload = validatePayload({ version: 1, kind: 'task', task: nextTask }); $('createDialog').close(); await showShare(payload, { created: true });
  }
  catch (error) { toast(error.message); }
});
$('acceptConfirmBtn').addEventListener('click', () => resolveConfirm(true));
$('cancelConfirmBtn').addEventListener('click', () => resolveConfirm(false));
$('confirmDialog').addEventListener('cancel', () => resolveConfirm(false));
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => {
  const dialog = button.closest('dialog');
  if (dialog.id === 'confirmDialog') resolveConfirm(false); else dialog.close();
}));
document.querySelectorAll('dialog').forEach(dialog => dialog.addEventListener('click', event => {
  if (event.target !== dialog) return;
  const rect = dialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
    if (dialog.id === 'confirmDialog') resolveConfirm(false); else dialog.close();
  }
}));
window.addEventListener('pagehide', saveNow);
window.addEventListener('hashchange', () => {
  saveNow();
  location.reload();
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveNow(); else updateTimer(); });

function expandDiagram(expand) {
  const panel = document.querySelector('.diagram-panel');
  panel.classList.toggle('expanded', expand);
  $('expandDiagramBtn').setAttribute('aria-expanded', String(expand));
  $('expandDiagramBtn').setAttribute('aria-label', expand ? 'Свернуть диаграмму' : 'Развернуть диаграмму');
  $('expandDiagramBtn').querySelector('span').textContent = expand ? 'Свернуть' : 'Развернуть';
  requestAnimationFrame(() => diagram.fit());
}
$('expandDiagramBtn').addEventListener('click', () => expandDiagram(!document.querySelector('.diagram-panel').classList.contains('expanded')));
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !document.querySelector('dialog[open]')) expandDiagram(false); });

try {
  if (!await live.connectFromUrl()) await loadFromURL();
  initialized = true;
  applyTask();
  live.ready();
  setInterval(updateTimer, 1000);
} catch (error) {
  if ([401,403].includes(error.status)) location.replace('/learning?returnTo=' + encodeURIComponent(location.pathname + location.search));
  $('modeBanner').hidden = false; $('modeBanner').textContent = error.message || 'Не удалось загрузить задание. Обновите страницу.';
  toast($('modeBanner').textContent);
}
document.addEventListener('account:before-logout', event => { event.detail.waitUntil(Promise.resolve(saveNow())); });

document.addEventListener('sharing-permissions', () => { if (initialized) updateSessionUI(); });

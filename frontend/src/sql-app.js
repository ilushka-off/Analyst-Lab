import { DOMAINS, getDomain } from './domains.js';
import { getSqlDataset } from './sql-domains.js';
import { SqlEngine } from './sql-engine.js';
import { compareResults } from './sql-grade.js';
import { encodeSqlPayload, decodeSqlPayload, validateSqlPayload } from './sql-share.js';
import { Diagram } from './diagram.js';
import { buildDatasetEr, buildDatasetErReference, renderDatasetErReference } from './sql-er.js';
import { formatSql } from './sql-format.js';
import { LiveSession } from './live-session.js';
import { normalizeSqlLiveExtra, buildSqlInterviewArtifact } from './sql-live.js';
import { isInterviewEmbed } from './embedded-session.js';
import { GRADES, isGrade, gradeTitle } from './grades.js';
import { matchesSqlDraftTask, migrateSqlDraftAnswer } from './sql-drafts.js';
import { requireSharingPermission, canShareAssignments, sharingState } from './account-permissions.js';
import { fetchLabExercises } from './lab-catalog-client.js';

import { bootstrapRuntimeCatalog } from './runtime-catalog.js';
await bootstrapRuntimeCatalog();

const $ = id => document.getElementById(id);
const navigationLinks = [...document.querySelectorAll('.sql-body .lab-navigation a,.sql-body .brand')].map(link => ({
  link, baseHref: link.getAttribute('href'), title: link.getAttribute('title'), tabIndex: link.getAttribute('tabindex')
}));
const BOOKSTORE_FREE_TASK = {
  id: 'sql-free-bookstore-v1', title: 'Исследуйте книжный магазин',
  description: 'Выбирайте данные, соединяйте таблицы и считайте показатели. Состав таблиц находится слева. Для практики с самопроверкой выберите задание из списка.',
  minutes: 20, exerciseId: null
};
const routeParams = new URL(location.href).searchParams;
let dataset = getSqlDataset(routeParams.get('domain')) || getSqlDataset('bookstore');
let selectedGrade = isGrade(routeParams.get('level')) ? routeParams.get('level') : 'all';
let task = freeTask();
let answer = blankAnswer();
let reviewing = false, initialized = false, busy = false, dbReady = false;
let storageOk = true, saveTimeout, toastTimeout, confirmation;
let activeResults = [], resultIndex = 0, lastMeta = null, currentShare = null;
let history = [];
let databaseChanged = false;
let activeOperation = 0;
let dialect = routeParams.get('dialect') === 'sqlite' ? 'sqlite' : 'postgres';
let engine;
let erDiagram = null, erModel = null, erModelKey = null;
let live = null, lastRun = null, transmissionTruncated = false;
live = new LiveSession({
  lab: 'sql',
  getTask: () => payload('sql-task'),
  getState: liveState,
  onLoad: loadLiveSession,
  onRemote: applyLiveState,
  onMode: () => {
    if (!initialized) return;
    if (liveBlocked() && busy) { ++activeOperation; engine?.stop(); busy = false; dbReady = false; databaseChanged = false; }
    updateControls();
  }
});

function liveState() {
  const state = { snapshot: payload(), extra: lastRun ? { lastRun } : {} };
  if (!isInterviewEmbed()) return state;
  const artifact = buildSqlInterviewArtifact(state.snapshot, state.extra);
  const shortened = !!lastRun && (!artifact.extra.lastRun || artifact.extra.lastRun.displayTruncated === true);
  if (shortened !== transmissionTruncated) { transmissionTruncated = shortened; renderRunCaption(); }
  return artifact;
}

function liveBlocked() { return !!live?.active && !live.writable; }
function liveObserver() { return !!live?.active && live.role === 'observer'; }
function now() { return Math.floor(live?.active ? live.serverNow() : Date.now()); }
function liveChanged() { if (initialized && live?.active && live.writable) live.changed(); }
function historyKey() { return live?.active ? `sqllab:live-history:${task.id}:${dataset.id}:${dialect}` : `sqllab:history:${dataset.id}:${dialect}`; }

function liveAnswer(taskPayload, state) {
  if (!state?.snapshot) return null;
  const snapshot = validateSqlPayload(state.snapshot);
  if (snapshot.kind !== 'sql-answer' || snapshot.dataset !== taskPayload.dataset || snapshot.dialect !== taskPayload.dialect
    || JSON.stringify(snapshot.task) !== JSON.stringify(taskPayload.task)) throw new Error('Состояние SQL не соответствует заданию этой комнаты.');
  return snapshot.answer;
}
function loadLiveSession({ taskPayload, state }) {
  const selected = validateSqlPayload(taskPayload);
  if (selected.kind !== 'sql-task') throw new Error('В комнате ожидается SQL-задание.');
  const incoming = liveAnswer(selected, state);
  const sameDatabase = initialized && dataset.id === selected.dataset && dialect === selected.dialect && task.id === selected.task.id && !liveBlocked();
  ++activeOperation;
  if (!sameDatabase) { engine?.destroy(); engine = null; databaseChanged = false; }
  dataset = getSqlDataset(selected.dataset); task = selected.task; dialect = selected.dialect;
  selectedGrade = exercise()?.grade || task.level || 'all';
  answer = incoming || blankAnswer();
  reviewing = false; busy = false; dbReady = !!engine;
  lastRun = normalizeSqlLiveExtra(state?.extra).lastRun || null;
  transmissionTruncated = false;
  activeResults = []; resultIndex = 0; lastMeta = null;
  erDiagram?.destroy(); erDiagram = null; erModel = null; erModelKey = null;
  if (initialized) {
    initExercises(); renderDomain(); renderTables(); loadHistory(); applyTask(); renderRemoteRun();
    if (!liveBlocked()) initializeEngine();
  }
}
function replaceObservedText(editor, value) {
  if (editor.value === value) return;
  const { selectionStart, selectionEnd, selectionDirection, scrollTop, scrollLeft } = editor;
  editor.value = value;
  editor.setSelectionRange(Math.min(selectionStart, value.length), Math.min(selectionEnd, value.length), selectionDirection);
  editor.scrollTop = scrollTop; editor.scrollLeft = scrollLeft;
}
function applyLiveState({ state }) {
  if (!initialized) return;
  const incoming = liveAnswer(payload('sql-task'), state);
  answer = incoming || blankAnswer();
  if (busy && (!answer.startedAt || answer.finishedAt)) {
    ++activeOperation; engine?.stop(); busy = false; dbReady = false; databaseChanged = false;
  }
  replaceObservedText($('sqlInput'), answer.sql); replaceObservedText($('sqlNotes'), answer.notes);
  paintCode();
  const nextRun = normalizeSqlLiveExtra(state?.extra).lastRun || null;
  const runChanged = JSON.stringify(nextRun) !== JSON.stringify(lastRun);
  lastRun = nextRun; transmissionTruncated = false;
  updateControls(); renderRunCaption();
  if (runChanged) renderRemoteRun();
}
function recordRun(run) {
  transmissionTruncated = false;
  lastRun = normalizeSqlLiveExtra({ lastRun: run }).lastRun || null;
  renderRunCaption(); liveChanged();
}
function renderRunCaption() {
  $('sqlLastRun').hidden = !lastRun;
  if (!lastRun) return;
  const labels = { query: 'Последний запуск SQL', check: 'Последний запрос самопроверки', preview: 'Последний просмотр таблицы' };
  const statuses = { running: 'выполняется', success: 'выполнен', error: 'ошибка' };
  const different = !lastRun.sqlTruncated && lastRun.kind !== 'preview' && lastRun.sql.trim() !== $('sqlInput').value.trim();
  $('sqlLastRunTitle').textContent = `${labels[lastRun.kind]} · ${statuses[lastRun.status]}${liveObserver() ? ' у участника' : ''}${different ? ' · SQL отличается от редактора' : ''}`;
  $('sqlLastRunCode').textContent = lastRun.sql;
  const notes = [];
  if (lastRun.kind === 'preview') notes.push('Просмотр данных не выполняет код редактора.');
  else if (different) notes.push('Этот результат относится к показанному ниже запуску; текущий код редактора отличается.');
  else notes.push('Результат относится к этому SQL-запуску.');
  if (lastRun.sqlTruncated) notes.push('Текст выполненного запроса сокращён для трансляции.');
  if (transmissionTruncated || lastRun.displayTruncated) notes.push('Результаты сокращены для передачи в комнату. Исходный SQL и заметки не сокращаются.');
  if (live?.active) notes.push('Передаётся результат запроса. Изменения самой базы остаются в браузере участника.');
  $('sqlLastRunNote').textContent = notes.join(' ');
}
function renderRemoteRun() {
  renderRunCaption(); $('checkMessage').hidden = true;
  if (!lastRun) {
    activeResults = []; lastMeta = null;
    $('resultsContent').replaceChildren();
    const empty = document.createElement('div'); empty.className = 'sql-empty';
    const title = document.createElement('h3'); title.textContent = 'Результаты ещё не переданы';
    const note = document.createElement('p'); note.textContent = liveObserver() ? 'Здесь появятся результаты и ошибки запросов участника.' : 'Выполните SQL-запрос, чтобы передать результат наблюдателю.';
    empty.append(title, note); $('resultsContent').append(empty);
    $('resultCount').textContent = ''; $('resultMeta').textContent = ''; $('resultSetTabs').hidden = true; $('csvBtn').disabled = true;
    $('resultFooter').textContent = liveObserver() ? 'Ожидаем результаты запросов участника.' : 'Запросы выполняются локально в вашем браузере.';
    return;
  }
  const scroll = { top: $('resultsContent').scrollTop, left: $('resultsContent').scrollLeft };
  const previousIndex = resultIndex;
  const historyVisible = !$('historyContent').hidden;
  if (lastRun.status === 'success') {
    activeResults = lastRun.results;
    lastMeta = { elapsedMs: lastRun.durationMs || 0, modified: lastRun.modified || 0, remote: true };
    renderResult(Math.min(previousIndex, Math.max(0, activeResults.length - 1)));
  } else if (lastRun.status === 'error') {
    showError(new Error(lastRun.error || 'Запрос завершился ошибкой.'), { remote: true });
  } else {
    renderPendingRun();
  }
  $('resultsContent').scrollTop = scroll.top; $('resultsContent').scrollLeft = scroll.left;
  if (historyVisible && !liveObserver()) showView('history');
}
function renderPendingRun(local = false) {
  activeResults = []; lastMeta = null; $('resultsContent').replaceChildren();
  const pending = document.createElement('div'); pending.className = 'sql-empty';
  const title = document.createElement('h3'); title.textContent = local ? 'Выполняем запрос…' : 'Последнее состояние: запрос выполняется';
  const note = document.createElement('p'); note.textContent = local ? 'Результат появится после выполнения SQL.' : 'Результат ещё не передан. Этот запуск здесь не повторяется автоматически.';
  pending.append(title, note); $('resultsContent').append(pending);
  $('resultCount').textContent = ''; $('resultMeta').textContent = 'Выполняется'; $('resultSetTabs').hidden = true; $('csvBtn').disabled = true;
  $('resultFooter').textContent = local ? 'Запрос выполняется локально в вашем браузере.' : 'Последнее переданное состояние запроса участника.';
  showView('results');
}

function freeTask() {
  const grade = isGrade(selectedGrade) ? { level: selectedGrade } : {};
  if (dataset.domainId === 'bookstore') return { ...BOOKSTORE_FREE_TASK, ...grade };
  return {
    id: `sql-free-${dataset.id}`, title: `${dataset.title}: свободная практика`,
    description: `${dataset.description}\n\nИзучайте таблицы, соединяйте данные и считайте показатели. Готовые задания с самопроверкой доступны в списке выше.`,
    minutes: 20, exerciseId: null, ...grade
  };
}

function dialectName(value = dialect) { return value === 'postgres' ? 'PostgreSQL' : 'SQLite'; }
function createEngine() { return new SqlEngine({ dialect, dataset: dataset.id, onStatus(status) {
  const labels = { loading: 'загрузка', ready: databaseChanged ? 'изменена' : 'готова', running: 'выполнение', stopped: 'остановлена', error: 'ошибка' };
  $('dbState').textContent = labels[status] || status;
  if (status === 'ready') { dbReady = true; updateControls(); }
  if (status === 'stopped') { dbReady = false; databaseChanged = false; }
  if (status === 'error' && !engine.worker) { dbReady = false; databaseChanged = false; }
}}); }

function blankAnswer(sql = '') {
  return { sql, notes: '', startedAt: null, finishedAt: null };
}
function uuid() { return globalThis.crypto?.randomUUID?.() || `sql-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`; }
function exercise() { return dataset.exercises.find(item => item.id === task.exerciseId) || null; }
function exerciseTask(item) { return { id: `sql-${dataset.id}-${item.id}`, title: item.title, description: item.description, minutes: item.minutes, exerciseId: item.id, level: item.grade }; }
function key(mode = dialect, taskId = task.id) { return `sqllab:${dataset.id}:${mode}:${taskId}`; }
function payload(kind = 'sql-answer') { return validateSqlPayload({ version: 1, kind, dataset: dataset.id, domain: dataset.domainId, dialect, task, ...(kind === 'sql-answer' ? { answer: { ...answer, sql: $('sqlInput').value, notes: $('sqlNotes').value } } : {}) }); }

function toast(message) {
  clearTimeout(toastTimeout);
  $('sqlToast').textContent = message;
  $('sqlToast').hidden = false;
  toastTimeout = setTimeout(() => { $('sqlToast').hidden = true; }, 4400);
}
function dialog(id) { if (!$(id).open) $(id).showModal(); }
function confirm(title, message, label = 'Продолжить') {
  $('sqlConfirmTitle').textContent = title;
  $('sqlConfirmMessage').textContent = message;
  $('sqlAcceptConfirm').textContent = label;
  dialog('sqlConfirmDialog');
  return new Promise(resolve => { confirmation = resolve; });
}
function resolveConfirm(value) {
  const resolve = confirmation; confirmation = null;
  $('sqlConfirmDialog').close(); resolve?.(value);
}
function escapeHTML(text) { return text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;'); }
function highlight(source) {
  const regex = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^']|'')*'|"(?:[^"]|"")*")|\b(SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|CROSS|FULL|ON|AS|AND|OR|NOT|NULL|IS|IN|EXISTS|BETWEEN|LIKE|ILIKE|SIMILAR|TO|DISTINCT|GROUP|BY|ORDER|ASC|DESC|HAVING|LIMIT|OFFSET|WITH|RECURSIVE|UNION|ALL|INTERSECT|EXCEPT|CASE|WHEN|THEN|ELSE|END|OVER|PARTITION|ROWS|RANGE|UNBOUNDED|PRECEDING|FOLLOWING|CURRENT|ROW|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|ALTER|DROP|PRIMARY|FOREIGN|KEY|REFERENCES|CHECK|DEFAULT|UNIQUE|RETURNING|PRAGMA|BEGIN|COMMIT|ROLLBACK|FILTER|CONFLICT|DO|NOTHING|USING|LATERAL|NULLS|FIRST|LAST|FETCH|NEXT|ONLY|TRUE|FALSE|INTERVAL|AT|TIME|ZONE)\b|\b(COUNT|SUM|AVG|MIN|MAX|ROUND|COALESCE|NULLIF|CAST|ROW_NUMBER|DENSE_RANK|RANK|LAG|LEAD|DATE|DATETIME|STRFTIME|SUBSTR|LENGTH|UPPER|LOWER|DATE_TRUNC|EXTRACT|TO_CHAR|STRING_AGG|ARRAY_AGG|JSON_AGG|JSONB_AGG|JSON_BUILD_OBJECT|JSONB_BUILD_OBJECT|GENERATE_SERIES|NOW|CURRENT_DATE|CURRENT_TIMESTAMP|TIMESTAMP|NUMERIC|TEXT|INTEGER|BOOLEAN|JSON|JSONB)\b|\b(\d+(?:\.\d+)?)\b/gi;
  let html = '', start = 0;
  for (const match of source.matchAll(regex)) {
    html += escapeHTML(source.slice(start, match.index));
    const cls = match[1] ? 'hl-comment' : match[2] ? 'hl-name' : match[3] ? 'hl-keyword' : match[4] ? 'hl-type' : 'hl-flag';
    html += `<span class="${cls}">${escapeHTML(match[0])}</span>`;
    start = match.index + match[0].length;
  }
  return html + escapeHTML(source.slice(start)) + '\n';
}
function paintCode() {
  const value = $('sqlInput').value;
  $('sqlHighlightCode').innerHTML = highlight(value);
  $('sqlLineNumbers').textContent = Array.from({ length: value.split('\n').length }, (_, i) => i + 1).join('\n');
  syncScroll();
}
function syncScroll() {
  $('sqlHighlightLayer').scrollTop = $('sqlInput').scrollTop;
  $('sqlHighlightLayer').scrollLeft = $('sqlInput').scrollLeft;
  $('sqlLineNumbers').style.transform = `translateY(${-$('sqlInput').scrollTop}px)`;
}
function scheduleSave() {
  if (!initialized || reviewing || liveBlocked()) return;
  clearTimeout(saveTimeout);
  $('sqlSaveStatus').textContent = live.active ? 'Состояние синхронизации — в панели сессии' : storageOk ? 'Сохраняем черновик…' : 'Автосохранение недоступно';
  saveTimeout = setTimeout(saveNow, 350);
}
function saveNow() {
  clearTimeout(saveTimeout);
  if (!initialized || reviewing || liveBlocked()) return;
  answer.sql = $('sqlInput').value;
  answer.notes = $('sqlNotes').value;
  try {
    localStorage.setItem(key(), JSON.stringify({ ...payload(), editorVersion: 1 }));
    storageOk = true;
    $('sqlSaveStatus').textContent = 'Черновик сохранён на устройстве';
  } catch { storageOk = false; $('sqlSaveStatus').textContent = 'Автосохранение недоступно'; }
  if(live.active)$('sqlSaveStatus').textContent='Состояние синхронизации — в панели сессии';
  liveChanged();
}
function restoreDraft() {
  try {
    const raw = localStorage.getItem(key()) || (dataset.domainId === 'bookstore' && dialect === 'sqlite' ? localStorage.getItem(`sqllab:${dataset.id}:${task.id}`) : null);
    if (!raw) return;
    const saved = JSON.parse(raw);
    const data = validateSqlPayload(saved);
    const currentTask = validateSqlPayload({ version:1,kind:'sql-task',dataset:dataset.id,dialect,task }).task;
    if (data.kind === 'sql-answer' && data.dataset === dataset.id && data.dialect === dialect && matchesSqlDraftTask(data.task, currentTask)) {
      let savedHistory = [];
      try { const history = JSON.parse(localStorage.getItem(historyKey()) || '[]'); if (Array.isArray(history)) savedHistory = history; } catch {}
      answer = migrateSqlDraftAnswer(data.answer, { dataset, task, editorVersion: saved.editorVersion, history: savedHistory });
      if (answer !== data.answer) localStorage.setItem(key(), JSON.stringify({ ...data, task: currentTask, answer, editorVersion: 1 }));
    }
  } catch { storageOk = false; }
}
function elapsed() { return answer.startedAt ? Math.max(0, Math.floor(((answer.finishedAt || now()) - answer.startedAt) / 1000)) : 0; }
function time(seconds) { const n=Math.max(0,Math.floor(seconds)); return `${String(Math.floor(n/60)).padStart(2,'0')}:${String(n%60).padStart(2,'0')}`; }
function tick() {
  const done = reviewing || !!answer.finishedAt;
  const remaining = live.deadlineAt != null && answer.startedAt != null ? (live.deadlineAt - (answer.finishedAt ?? now())) / 1000 : task.minutes * 60 - elapsed();
  $('sqlTimer').textContent = time(done ? elapsed() : Math.ceil(Math.max(0, remaining)));
  $('sqlTimer').title = done ? 'Затраченное время по данным автора' : 'Оставшееся время';
  $('sqlTimer').setAttribute('aria-label', done ? 'Затраченное время' : 'Оставшееся время');
  $('sqlTimer').classList.toggle('urgent', !done && !!answer.startedAt && remaining <= 180);
  if (live.deadlineAt != null && !done && answer.startedAt && remaining <= 0) { $('sqlModeBanner').hidden = false; $('sqlModeBanner').textContent = 'Время задания вышло. Ввод заблокирован до продления интервьюером.'; }
  else if (!done && answer.startedAt && remaining <= 0) {
    $('sqlModeBanner').hidden=false;
    $('sqlModeBanner').textContent=liveObserver()?'Время участника истекло. Он может завершить работу; фактическое время продолжает учитываться.':'Время истекло. Можно закончить запрос и передать ответ; фактическое время будет указано в снимке.';
  }
}
function canEdit() { return initialized && !liveBlocked() && !!answer.startedAt && !reviewing && !answer.finishedAt && !busy; }
function canExecute() { return initialized && !liveBlocked() && !busy && (reviewing || (!!answer.startedAt && !answer.finishedAt)); }
function explainLocked() {
  if (liveBlocked()) toast('Эта комната доступна здесь только для наблюдения. SQL выполняет участник.');
  else if (busy) toast('Дождитесь завершения запроса.');
  else if (reviewing) toast('Снимок ответа доступен только для просмотра. Создайте свою копию, чтобы менять SQL.');
  else if (answer.finishedAt) toast('Нажмите «Продолжить», чтобы менять SQL и выполнять запросы.');
  else toast('Нажмите «Начать задание», чтобы писать SQL и выполнять запросы.');
}
function updateControls() {
  const locked = reviewing || !!answer.finishedAt;
  const roomLocked = liveBlocked();
  const editable = canEdit();
  for (const { link, baseHref, title, tabIndex } of navigationLinks) {
    if (live.active) {
      link.removeAttribute('href'); link.setAttribute('aria-disabled', 'true'); link.tabIndex = -1;
      link.title = 'Для смены лаборатории выйдите из сессии через «Обычный режим».';
    } else {
      link.setAttribute('href', link.dataset.sqlLabHref || baseHref);
      link.removeAttribute('aria-disabled');
      if (title === null) link.removeAttribute('title'); else link.setAttribute('title', title);
      if (tabIndex === null) link.removeAttribute('tabindex'); else link.setAttribute('tabindex', tabIndex);
    }
  }
  $('sqlInput').readOnly = !editable;
  $('sqlNotes').readOnly = !editable;
  $('sqlStartBtn').hidden = !!answer.startedAt || reviewing || roomLocked;
  $('sqlStartBtn').disabled = busy || roomLocked;
  $('sqlResetTimeBtn').hidden = reviewing || roomLocked;
  $('sqlResetTimeBtn').disabled = !answer.startedAt || busy || roomLocked;
  $('sqlFinishBtn').hidden = reviewing || roomLocked;
  $('sqlFinishBtn').disabled = !answer.startedAt || busy || roomLocked;
  $('sqlFinishBtn').textContent = answer.finishedAt ? (canShareAssignments(sharingState.user) ? (live.active ? 'Снимок ответа' : 'Передать ответ') : 'Завершено') : 'Завершить';
  if (answer.finishedAt && !canShareAssignments(sharingState.user)) $('sqlFinishBtn').disabled = true;
  $('sqlResumeBtn').hidden = !locked || roomLocked;
  $('sqlResumeBtn').disabled = busy || roomLocked;
  $('sqlResumeBtn').textContent = reviewing ? 'Своя копия' : 'Продолжить';
  $('sqlImportBtn').disabled = !editable;
  $('sqlFormatBtn').disabled = !editable;
  for (const button of $('historyContent').querySelectorAll('.history-item')) button.disabled = !editable;
  $('sqlRunBtn').disabled = !canExecute();
  $('sqlCheckBtn').hidden = !exercise();
  $('sqlCheckBtn').disabled = !canExecute();
  $('sqlStopBtn').hidden = !busy || roomLocked;
  $('exerciseSelect').disabled = busy || live.active;
  $('sqlGradeSelect').disabled = busy || live.active;
  $('sqlDomainSelect').disabled = busy || live.active;
  $('sqlDialectSelect').disabled = busy || locked || live.active;
  $('resetDbBtn').disabled = busy || roomLocked;
  $('sqlCreateBtn').disabled = busy || live.active;
  $('sqlQuickShareBtn').hidden = live.active;
  $('sqlShareTaskBtn').hidden = live.active;
  $('historyTab').hidden = liveObserver();
  for (const button of $('tableList').querySelectorAll('.db-preview')) button.disabled = busy || roomLocked;
  $('sqlLiveDatabaseNote').hidden = !live.active;
  $('sqlLiveDatabaseNote').textContent = liveObserver()
    ? 'Вы видите код, таймер и результаты участника. SQL здесь не выполняется; изменения его учебной базы не копируются. Доступны состав таблиц и ER-модель.'
    : 'В комнату передаются код, время и результаты запусков. Изменения базы действуют только в этой вкладке; при перезагрузке база будет создана заново.';
  $('sqlResultLimit').textContent = liveObserver() ? 'Трансляция: до 100 строк · 40 столбцов' : 'До 500 строк · выполнение до 6 с';
  $('sqlModeBanner').hidden = !locked && !!answer.startedAt && !roomLocked;
  if (roomLocked) {
    $('sqlModeBanner').textContent = liveObserver()
      ? answer.finishedAt ? 'Участник завершил задание. Показаны его код, время и последние переданные результаты.' : answer.startedAt ? 'Наблюдение за участником. Код и результаты обновляются автоматически; таймер показывает оставшееся время.' : 'Ожидаем, когда участник нажмёт «Начать задание».'
      : 'Ожидаем подтверждения доступа к комнате. Изменения временно недоступны.';
    $('sqlSaveStatus').textContent = liveObserver() ? 'Код участника · только просмотр' : 'Комната · только чтение';
    $('dbState').textContent = liveObserver() ? 'у участника' : 'недоступна';
  } else if (reviewing) {
    $('sqlModeBanner').textContent='Снимок SQL-ответа. Запрос можно выполнить на исходной учебной базе. Результаты и изменения базы в ссылку не включены.';
    $('sqlSaveStatus').textContent='Снимок ответа · только просмотр';
  } else if (answer.finishedAt) $('sqlModeBanner').textContent=live.active
    ? 'Задание завершено. Проверьте доставку в панели сессии. Свой ответ можно скачать кнопкой «Ответ JSON».'
    : 'Задание завершено. Свой ответ можно скачать кнопкой «Ответ JSON» или продолжить работу.';
  else if (!answer.startedAt) $('sqlModeBanner').textContent='Изучите условие, таблицы и ER-модель. Нажмите «Начать задание», чтобы писать SQL, добавлять комментарий и выполнять запросы. Таймер запустится после нажатия.';
  if(live.active&&!roomLocked)$('sqlSaveStatus').textContent='Состояние синхронизации — в панели сессии';
  tick();
}
function start() {
  if (!initialized || busy || reviewing || liveBlocked() || answer.finishedAt || answer.startedAt) return false;
  answer.startedAt = now(); updateControls(); saveNow();
  return true;
}
function resetTime() {
  if (busy || reviewing || liveBlocked() || !answer.startedAt) return;
  answer.startedAt = null;
  answer.finishedAt = null;
  $('sqlModeBanner').hidden = true;
  $('sqlModeBanner').textContent = '';
  saveNow();
  updateControls();
  toast('Время сброшено. Решение сохранено.');
}
function onEdit() {
  if (!canEdit()) return;
  answer.sql=$('sqlInput').value;
  paintCode(); scheduleSave(); $('checkMessage').hidden=true; renderRunCaption(); liveChanged();
}
function formatCode() {
  if (!canEdit()) { explainLocked(); return; }
  const editor = $('sqlInput');
  const before = editor.value;
  if (!before.trim()) { toast('Сначала напишите SQL-запрос.'); return; }
  try {
    const formatted = formatSql(before, dialect);
    if (formatted === before) { toast('SQL уже отформатирован.'); return; }
    const scrollTop = editor.scrollTop, scrollLeft = editor.scrollLeft;
    const cursor = editor.selectionStart;
    editor.setRangeText(formatted, 0, before.length, 'start');
    editor.setSelectionRange(Math.min(cursor, formatted.length), Math.min(cursor, formatted.length));
    editor.scrollTop = scrollTop; editor.scrollLeft = scrollLeft;
    onEdit(); saveNow();
    toast('SQL отформатирован.');
  } catch (error) {
    toast(`Не удалось отформатировать SQL. Код сохранён. ${error.message}`);
  }
}

function renderTables() {
  $('dbSummary').textContent=`${dataset.tables.length} таблиц`;
  $('tableList').replaceChildren();
  for (const [i, table] of dataset.tables.entries()) {
    const details=document.createElement('details'); details.className='db-table'; details.open=i===0;
    const summary=document.createElement('summary');
    const chevron=document.createElement('span'); chevron.className='table-chevron'; chevron.textContent='›';
    const name=document.createElement('span'); name.className='table-name'; name.textContent=table.name;
    const count=document.createElement('span'); count.className='table-rowcount'; count.textContent=table.rowCount; count.title='Строк в исходной учебной базе';
    summary.append(chevron,name,count); details.append(summary);
    if(table.label){const label=document.createElement('p');label.className='db-table-label';label.textContent=table.label;details.append(label);}
    const columns=document.createElement('div'); columns.className='db-columns';
    for (const column of table.columns) {
      const row=document.createElement('div'); row.className='db-column';
      if(column.pk) { const badge=document.createElement('span'); badge.className='column-key'; badge.textContent='PK'; row.append(badge); }
      if(column.fk) { const badge=document.createElement('span'); badge.className='column-key fk'; badge.textContent='FK'; badge.title=String(column.fk); row.append(badge); }
      const label=document.createElement('span'); label.className='column-name'; label.textContent=column.name;
      const columnType=dialect === 'postgres' ? (column.postgresType || column.type) : column.type;
      const type=document.createElement('span'); type.className='column-type'; type.textContent=columnType.toLowerCase();
      row.title=`${column.name} · ${columnType}${column.nullable?'':' · NOT NULL'}${column.fk?` · → ${column.fk}`:''}`;
      row.append(label,type); columns.append(row);
    }
    const preview=document.createElement('button'); preview.className='db-preview'; preview.textContent='Посмотреть данные'; preview.setAttribute('aria-label',`Посмотреть данные ${table.name}`);
    preview.disabled=liveBlocked()||busy;
    preview.addEventListener('click',()=>execute({preview:table.name}));
    details.append(columns,preview); $('tableList').append(details);
  }
}
function initExercises() {
  $('sqlGradeSelect').replaceChildren(new Option('Все уровни', 'all'), ...GRADES.map(grade => new Option(grade.title, grade.id)));
  $('sqlGradeSelect').value = selectedGrade;
  $('exerciseSelect').replaceChildren(new Option('Свободная практика','free'));
  $('sqlNewPreset').replaceChildren(new Option('Своё условие','custom'));
  for(const item of dataset.exercises.filter(item => selectedGrade === 'all' || item.grade === selectedGrade || (live.active && item.id === task.exerciseId))) {
    const option=document.createElement('option'); option.value=item.id; option.textContent=selectedGrade === 'all' ? `${gradeTitle(item.grade)} · ${item.title}` : item.title;
    $('exerciseSelect').append(option);
    const preset=option.cloneNode(true); $('sqlNewPreset').append(preset);
  }
}
function renderDomain() {
  const domain=getDomain(dataset.domainId);
  $('sqlDomainSelect').replaceChildren(...DOMAINS.filter(item=>getSqlDataset(item.id)).map(item=>new Option(item.title,item.id)));
  $('sqlDomainSelect').value=dataset.domainId;
  $('databaseTitle').textContent=dataset.title;
  $('databaseDescription').textContent=domain.summary;
  $('sqlDomainRules').replaceChildren();
  for(const rule of domain.rules||[]){const item=document.createElement('li');item.textContent=rule;$('sqlDomainRules').append(item);}
  for(const {link,baseHref} of navigationLinks){
    const url=window.AnalystNavigation.pageUrl(baseHref);url.search='';url.hash='';url.searchParams.set('domain',dataset.domainId);
    if(isGrade(selectedGrade))url.searchParams.set('level',selectedGrade);
    if(url.pathname.endsWith('/sql.html'))url.searchParams.set('dialect',dialect);
    link.dataset.sqlLabHref=url.href;
    if(!live.active)link.href=url.href;
  }
}
function openErModel() {
  try{
    const selectedKey=`${dataset.id}:${dialect}`;
    if(!erModel||erModelKey!==selectedKey){erModel=buildDatasetEr(dataset,dialect);erModelKey=selectedKey;}
    $('sqlErTitle').textContent=`ER-модель: ${dataset.title}`;
    $('sqlErDescription').textContent=`Исходная учебная схема · ${dialectName()}. Изменения таблиц командами SQL здесь не отображаются.`;
    $('sqlErStats').textContent=`${erModel.model.tables.length} таблиц · ${erModel.model.refs.length} связей`;
    renderDatasetErReference($('sqlErReference'),buildDatasetErReference(dataset,dialect));
    $('sqlErCompoundList').replaceChildren();
    $('sqlErCompound').hidden=!erModel.compositeForeignKeys.length;
    $('sqlErCompoundSummary').textContent=`Составные внешние ключи · ${erModel.compositeForeignKeys.length}`;
    for(const relation of erModel.compositeForeignKeys){const item=document.createElement('li');const code=document.createElement('code');code.textContent=`${relation.fromTable} (${relation.fromColumns.join(', ')}) → ${relation.toTable} (${relation.toColumns.join(', ')})`;item.append(code);$('sqlErCompoundList').append(item);}
    dialog('sqlErDialog');
    if(!erDiagram){erDiagram=new Diagram($('sqlErMount'),{onZoomChange(scale){$('sqlErZoomValue').textContent=`${Math.round(scale*100)}%`;}});erDiagram.setModel(erModel.model);}
    requestAnimationFrame(()=>erDiagram.fit());
  }catch(error){toast(error.message);}
}
function applyTask() {
  document.title=`${task.title} · ${dialectName()} · SQL Lab`;
  $('sqlDialectSelect').value=dialect;
  $('databaseDialect').textContent=dialectName();
  $('sqlHelpTitle').textContent=`SQL: ${dataset.title}`;
  $('sqlHelpExample').textContent=`SELECT * FROM "${dataset.tables[0].name}" LIMIT 10;`;
  $('sqlHelpDescription').textContent=`${dialectName()} · ${dataset.title}. Доступны выборки, соединения, группировки, подзапросы, CTE и оконные функции. Связи таблиц показаны в «ER-модели».`;
  $('sqlHelpDialect').textContent=dialect === 'postgres'
    ? 'PostgreSQL: доступны ILIKE, приведение ::type, DATE_TRUNC, DISTINCT ON, FILTER, JSON/JSONB и оконные функции. Типы полей выбранной базы указаны слева и в ER-модели.'
    : 'SQLite: даты хранятся текстом ISO. Для дат используйте date() и strftime(), для поиска — LIKE. Типы полей выбранной базы указаны слева и в ER-модели.';
  $('postgresExamples').hidden=dialect !== 'postgres';
  const ex=exercise();
  $('exerciseTitle').textContent=task.title;
  $('exerciseDescription').textContent=task.description;
  $('exerciseLevel').textContent=ex ? gradeTitle(ex.grade) : isGrade(task.level) ? gradeTitle(task.level) : (task.id===freeTask().id?'Песочница':'Своё условие');
  $('exerciseHint').hidden=!ex;
  $('exerciseHint').open=false;
  $('exerciseHintText').textContent=ex?.hint || '';
  if(ex) $('exerciseSelect').value=ex.id;
  else if(task.id===freeTask().id) $('exerciseSelect').value='free';
  else {
    const old=$('exerciseSelect').querySelector('option[value="custom"]'); old?.remove();
    const option=document.createElement('option'); option.value='custom'; option.textContent=task.title; $('exerciseSelect').append(option); $('exerciseSelect').value='custom';
  }
  $('sqlInput').value=answer.sql;
  $('sqlNotes').value=answer.notes;
  paintCode(); updateControls();
  if(!storageOk&&!reviewing&&!live.active) $('sqlSaveStatus').textContent='Автосохранение недоступно';
}
function showView(which) {
  const isResults=which==='results';
  $('resultsContent').hidden=!isResults; $('historyContent').hidden=isResults;
  $('resultsTab').classList.toggle('active',isResults); $('historyTab').classList.toggle('active',!isResults);
  $('resultsTab').setAttribute('aria-selected',String(isResults)); $('historyTab').setAttribute('aria-selected',String(!isResults));
  $('resultSetTabs').hidden=!isResults||activeResults.length<=1;
  $('csvBtn').disabled=!isResults||!activeResults[resultIndex]?.columns?.length;
  if(!isResults) $('checkMessage').hidden=true;
}
function formatCell(value) {
  if(value===null) return 'NULL';
  if(value instanceof Uint8Array) return `[BLOB · ${value.length} байт]`;
  if(ArrayBuffer.isView(value)) return `[BLOB · ${value.byteLength} байт]`;
  return String(value);
}
function renderResult(index=0) {
  resultIndex=index; const result=activeResults[index];
  $('resultsContent').replaceChildren();
  $('resultSetTabs').replaceChildren();
  for(const [i,set] of activeResults.entries()) {
    const btn=document.createElement('button'); btn.textContent=`Результат ${i+1}`; btn.classList.toggle('active',i===index);
    btn.addEventListener('click',()=>renderResult(i)); $('resultSetTabs').append(btn);
  }
  if(!result) {
    const wrap=document.createElement('div'); wrap.className='sql-success-message';
    const h=document.createElement('h3'); h.textContent='Запрос выполнен';
    const p=document.createElement('p'); p.textContent=`Изменено строк: ${lastMeta?.modified || 0}. Запрос не вернул таблицу результатов.`;
    wrap.append(h,p); $('resultsContent').append(wrap); $('resultCount').textContent='';
    $('csvBtn').disabled=true;
  } else {
    const table=document.createElement('table'); table.className='sql-result-table';
    const head=document.createElement('thead'); const tr=document.createElement('tr');
    const number=document.createElement('th'); number.textContent='#'; number.className='row-num'; tr.append(number);
    for(const name of result.columns) {const th=document.createElement('th'); th.textContent=name; th.scope='col'; tr.append(th);}
    head.append(tr); table.append(head);
    const body=document.createElement('tbody');
    for(const [rowIndex,row] of result.values.entries()) {
      const tr=document.createElement('tr'); const num=document.createElement('td'); num.textContent=rowIndex+1; num.className='row-num'; tr.append(num);
      for(const value of row) {
        const td=document.createElement('td');
        if(value===null) { const span=document.createElement('span'); span.textContent='NULL'; span.className='null-value'; td.append(span); }
        else {td.textContent=formatCell(value); if(typeof value==='number') td.classList.add('numeric');}
        td.title=formatCell(value); tr.append(td);
      }
      body.append(tr);
    }
    if(!result.values.length) {
      const tr=document.createElement('tr'),td=document.createElement('td'); td.colSpan=result.columns.length+1; td.textContent='Запрос выполнен. Строк, соответствующих условию, нет.'; tr.append(td);body.append(tr);
    }
    table.append(body); $('resultsContent').append(table); $('resultCount').textContent=String(result.values.length)+(result.truncated&&(!lastMeta?.remote||result.rowCount>result.values.length)?'+':'');
    $('csvBtn').disabled=false;
  }
  $('resultFooter').textContent=lastMeta?.remote
    ? result?.truncated?`Передано ${result.values.length} из ${result.rowCount} строк, полученных участником. Объём трансляции ограничен: строки, столбцы или длинные значения могут быть сокращены.`:'Результат получен из браузера участника. Здесь SQL повторно не выполнялся.'
    : result?.truncated?'Показаны первые 500 строк. Уточните фильтр или LIMIT для полного результата.':lastMeta?.preview?`Просмотр таблицы ${lastMeta.preview} в текущей базе`:'Запросы выполняются локально в вашем браузере';
  $('resultMeta').textContent=lastMeta?`${Math.max(1,Math.round(lastMeta.elapsedMs))} мс${lastMeta.modified?` · изменено ${lastMeta.modified}`:''}`:'';
  showView('results');
}
function showError(error, { remote = false } = {}) {
  activeResults=[];lastMeta=null;
  $('resultsContent').replaceChildren();$('resultSetTabs').hidden=true;$('resultCount').textContent='';$('resultMeta').textContent='';$('csvBtn').disabled=true;
  const wrap=document.createElement('div');wrap.className='sql-error';
  const title=document.createElement('h3');title.textContent='Не удалось выполнить запрос';
  const pre=document.createElement('pre');pre.textContent=error.message||String(error);
  const hint=document.createElement('p');hint.textContent=remote?`Ошибка последнего запроса участника. Диалект: ${dialectName()}.`:`Проверьте имена полей и таблиц слева. Выбран диалект ${dialectName()}.`;
  wrap.append(title,pre,hint);$('resultsContent').append(wrap);$('resultFooter').textContent=remote?'Ошибка получена из браузера участника. SQL здесь не выполнялся.':'Исправьте запрос и выполните его снова.';showView('results');
}
function loadHistory() {
  if(liveObserver()){history=[];renderHistory();return;}
  try {
    const data=JSON.parse(localStorage.getItem(historyKey())||(!live.active&&dataset.domainId==='bookstore'&&dialect==='sqlite'?localStorage.getItem(`sqllab:history:${dataset.id}`):null)||'[]');
    history=Array.isArray(data)?data.filter(v=>typeof v.sql==='string'&&v.sql.length<=100000&&Number.isFinite(v.at)).slice(0,20):[];
  }catch{history=[];}
  renderHistory();
}
function addHistory(sql,ok,rows=0) {
  history=[{sql,ok,rows,at:Date.now()},...history.filter(v=>v.sql!==sql)].slice(0,20);
  try{localStorage.setItem(historyKey(),JSON.stringify(history));}catch{/* Query drafts have separate storage. */}
  renderHistory();
}
function renderHistory() {
  $('historyCount').textContent=history.length?history.length:'';$('historyContent').replaceChildren();
  if(!history.length){const p=document.createElement('p');p.className='history-empty';p.textContent='Здесь будут последние выполненные запросы.';$('historyContent').append(p);return;}
  for(const entry of history){
    const button=document.createElement('button');button.className='history-item';button.title=entry.sql;
    button.disabled=!canEdit();
    const code=document.createElement('code');code.textContent=entry.sql.replace(/\s+/g,' ').slice(0,160);
    const result=document.createElement('span');result.className='history-result'+(entry.ok?'':' error');result.textContent=entry.ok?`${entry.rows} строк`:'Ошибка';
    const timeLabel=document.createElement('time');timeLabel.textContent=new Date(entry.at).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
    button.append(code,result,timeLabel);button.addEventListener('click',()=>{
      if(!canEdit()){explainLocked();return;}
      $('sqlInput').value=entry.sql;onEdit();$('sqlInput').focus();toast('Запрос из истории открыт в редакторе');
    });$('historyContent').append(button);
  }
}
async function execute({check=false,preview=null}={}) {
  if(busy||!initialized||liveBlocked())return;
  // Table previews inspect the database without changing the participant's SQL or timer.
  if(!preview&&!canExecute()){explainLocked();return;}
  const ex=exercise();
  if(check&&!ex)return;
  const editor=$('sqlInput');
  const selected=editor.value.slice(editor.selectionStart,editor.selectionEnd).trim();
  const sql=preview?`SELECT * FROM "${preview.replaceAll('"','""')}";`:check?editor.value:(selected||editor.value);
  if(!sql.trim()){toast('Сначала напишите SQL-запрос.');return;}
  const kind=preview?'preview':check?'check':'query';
  const began=performance.now();
  if(!engine)engine=createEngine();
  busy=true;const operation=++activeOperation;updateControls();$('checkMessage').hidden=true;
  recordRun({kind,sql,status:'running',results:[]});
  renderPendingRun(true);
  $('resultMeta').textContent=check?'Проверяем…':'Выполняем…';
  try {
    if(check){
      const checked=await engine.check(sql,ex.solutionSql);
      if(operation!==activeOperation)return;
      const verdict=compareResults(checked.actual,checked.expected,{ordered:ex.ordered,expectedColumns:ex.expectedColumns});
      activeResults=[checked.actual];lastMeta={elapsedMs:checked.elapsedMs,modified:0};renderResult();
      recordRun({kind,sql,status:'success',results:activeResults,durationMs:checked.elapsedMs,modified:0,finishedAt:now()});
      $('checkMessage').textContent=verdict.message;
      $('checkMessage').className='check-message'+(verdict.passed?'':' wrong');$('checkMessage').hidden=false;
      $('resultFooter').textContent='Самопроверка выполнена на исходной базе. Совпадение результата не доказывает корректность на любых данных.'+(ex.grade==='senior'?' Комментарий и обоснование оценивает интервьюер.':'');
      addHistory(sql,true,checked.actual.values.length);
    }else{
      const run=await engine.run(sql,{rowLimit:500});
      if(operation!==activeOperation)return;
      activeResults=run.results;lastMeta={elapsedMs:run.elapsedMs,modified:run.modified,preview};renderResult();
      recordRun({kind,sql,status:'success',results:run.results,durationMs:run.elapsedMs,modified:run.modified,finishedAt:now()});
      if(run.modified){databaseChanged=true;$('dbState').textContent='изменена';}
      if(!preview)addHistory(sql,true,run.results.reduce((sum,r)=>sum+r.values.length,0));
      else $('databasePanel').classList.remove('visible');
    }
  }catch(error){
    if(operation!==activeOperation)return;
    if(error.modified > 0) {databaseChanged=true;$('dbState').textContent='изменена';}
    showError(error);if(!preview)addHistory(sql,false);
    recordRun({kind,sql,status:'error',results:[],error:error.message||String(error),durationMs:performance.now()-began,modified:error.modified||0,finishedAt:now()});
  }finally{if(operation===activeOperation){busy=false;updateControls();saveNow();}}
}
async function initializeEngine() {
  if(liveBlocked())return;
  if(!engine)engine=createEngine();
  try{await engine.init();dbReady=true;updateControls();}
  catch(error){if(['RESET','CANCELLED','DESTROYED'].includes(error.code))return;showError(error);dbReady=false;$('dbState').textContent='ошибка';toast('База не загрузилась. Попробуйте «Восстановить базу».');updateControls();}
}
async function resetDatabase() {
  if(busy||liveBlocked())return;
  if(!await confirm('Восстановить учебную базу?','Все изменения таблиц и данных в этой вкладке будут сброшены. Ваш SQL-запрос и комментарий сохранятся.','Восстановить'))return;
  if(busy||liveBlocked())return;
  if(!engine)engine=createEngine();
  busy=true;updateControls();
  try{await engine.reset();databaseChanged=false;dbReady=true;$('dbState').textContent='готова';toast('Исходные таблицы и данные восстановлены');}
  catch(error){showError(error);}
  finally{busy=false;updateControls();}
}
function download(filename,content,type) {
  const blob=new Blob([content],{type});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=filename;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
function downloadCsv() {
  const result=activeResults[resultIndex];if(!result)return;
  const cell=value=>{
    let text=value===null?'':formatCell(value);
    if(typeof value==='string'&&/^[=+\-@\t\r]/.test(text))text="'"+text;
    return `"${text.replaceAll('"','""')}"`;
  };
  download('sql-result.csv','\ufeff'+[result.columns,...result.values].map(row=>row.map(cell).join(',')).join('\r\n'),'text/csv;charset=utf-8');
}
async function makeLink(data) {
  const clean=validateSqlPayload(data);const token=await encodeSqlPayload(clean);const url=new URL('./sql.html',location.href);url.search='';url.searchParams.set('domain',clean.domain);url.searchParams.set('dialect',clean.dialect);if(isGrade(clean.task.level))url.searchParams.set('level',clean.task.level);url.hash=`${clean.kind==='sql-task'?'task':'answer'}=${token}`;return url.href;
}
async function showShare(data,{created=false,autoCopy=false,completion=false}={}) {
  try { await requireSharingPermission(); }
  catch(error) { if(!completion)throw error; return false; }
  currentShare=validateSqlPayload(data);const isAnswer=data.kind==='sql-answer';
  $('sqlShareCopyStatus').textContent='';
  $('sqlShareTitle').textContent=isAnswer?'SQL-ответ готов к передаче':'Ссылка на SQL-задание';
  $('sqlShareEyebrow').textContent=isAnswer?'РЕЗУЛЬТАТ РАБОТЫ':'ДЛЯ КУРСАНТА';
  $('sqlShareDescription').textContent=isAnswer?'Отправьте ссылку преподавателю. Он увидит SQL, комментарий и затраченное время и сможет выполнить запрос на исходной учебной базе.':'Получатель откроет условие и учебную базу. У него будут свой SQL-запрос, черновик и таймер.';
  $('sqlShareNote').textContent=isAnswer?'Ссылка содержит снимок SQL-ответа. Результаты запросов и изменения базы в него не входят. Ссылку нужно передать самостоятельно.':'Код вашего решения в эту ссылку не попадает. Для каждого получателя база запускается отдельно в его браузере.';
  $('sqlShareDescription').textContent+=` База: ${getSqlDataset(currentShare.dataset).title}. Диалект: ${dialectName(currentShare.dialect)}.`;
  $('sqlShareUrl').value='Подготавливаем ссылку…';$('sqlCopyLinkBtn').disabled=true;
  $('sqlDownloadAnswerBtn').hidden=!isAnswer;$('sqlOpenTaskBtn').hidden=!created;dialog('sqlShareDialog');
  try{const url=await makeLink(currentShare);$('sqlShareUrl').value=url;$('sqlCopyLinkBtn').disabled=false;if(autoCopy&&$('sqlShareDialog').open){await requireSharingPermission();try{await navigator.clipboard.writeText(url);$('sqlShareCopyStatus').textContent='Ссылка скопирована. Вставьте её в чат собеседования.';}catch{$('sqlShareUrl').focus();$('sqlShareUrl').select();const copied=document.execCommand?.('copy');$('sqlShareCopyStatus').textContent=copied?'Ссылка скопирована. Вставьте её в чат собеседования.':'Ссылка выделена. Нажмите Ctrl+C или ⌘C.';}}if(url.length>16000)$('sqlShareNote').textContent+=' Ссылка длинная — лучше передать ответ файлом JSON.';}
  catch(error){if([401,403].includes(error.status))throw error;$('sqlShareUrl').value='';$('sqlShareNote').textContent=`Не удалось создать ссылку: ${error.message}`;}
}
async function finish() {
  if(!answer.startedAt||reviewing||busy||liveBlocked())return;
  answer.finishedAt ||= now();saveNow();updateControls();
  const snapshot=payload();
  if(live.active&&!await live.flush())toast('Отправка завершения в комнату пока не подтверждена. Снимок ответа готов по ссылке.');
  await showShare(snapshot,{completion:true});
}
async function fillCreateForm() {
  if(live.active)return;
  await requireSharingPermission();
  if(live.active)return;
  $('sqlNewDomainInfo').textContent=`Предметная область: ${dataset.title}${isGrade(selectedGrade) ? ` · ${gradeTitle(selectedGrade)}` : ''}`;
  $('sqlNewDialect').value=dialect;
  $('sqlNewPreset').value=exercise()?.id||'custom';$('sqlNewTitle').value=task.title;$('sqlNewDescription').value=task.description;
  $('sqlNewMinutes').value=[10,15,20,30,45].includes(task.minutes)?String(task.minutes):'20';dialog('sqlCreateDialog');
}
async function importFile(file) {
  if(!file||!canEdit())return;
  const importAnswer=answer, importStartedAt=answer.startedAt;
  const isCurrentImport=()=>canEdit()&&answer===importAnswer&&answer.startedAt===importStartedAt;
  if(file.size>500000){toast('Файл слишком большой. Ограничение — 500 КБ.');return;}
  try{
    const text=await file.text();let data=null;
    if(!isCurrentImport())return;
    if(/\.json$/i.test(file.name))data=validateSqlPayload(JSON.parse(text));
    else if(text.length>100000)throw new Error('В запросе больше 100 000 символов.');
    if($('sqlInput').value.trim()&&!await confirm('Открыть файл?','Текущий SQL в редакторе будет заменён. При необходимости сначала скачайте его.','Открыть'))return;
    if(!isCurrentImport())return;
    if(data){
      if(live.active){toast('В комнате можно открыть SQL-файл. JSON задания или ответа откройте в отдельной вкладке.');return;}
      // Prepare the link before replacing current state. Reload also resets the dataset.
      const url=await makeLink(data);if(!isCurrentImport())return;saveNow();location.href=url;
    }else{$('sqlInput').value=text;onEdit();toast('SQL-файл открыт');}
  }catch(error){toast(`Не удалось открыть файл: ${error.message}`);}
}
async function loadRoute() {
  if (!location.hash && routeParams.has('domain') && !getSqlDataset(routeParams.get('domain'))) throw new Error('В этой предметной области нет учебной SQL-базы. Выберите область со встроенным набором данных.');
  const hash=location.hash.slice(1);
  if(hash){
    const match=hash.match(/^(task|answer)=(.+)$/);
    if(!match){toast('Ссылка не распознана. Открыта свободная практика.');restoreDraft();return;}
    try{
      const data=await decodeSqlPayload(match[2]);
      if(data.kind!==`sql-${match[1]}`)throw new Error('Тип ссылки не совпадает с содержимым.');
      dataset=getSqlDataset(data.dataset);task=data.task;dialect=data.dialect;reviewing=data.kind==='sql-answer';
      selectedGrade=exercise()?.grade||task.level||'all';
      if(reviewing)answer=data.answer;else{answer=blankAnswer();restoreDraft();}
    }catch(error){toast(`Ссылка повреждена: ${error.message}`);restoreDraft();}
  }else{
    // Keep database seeds and local self-check queries; take task briefs from the selected lab API.
    if (window.parent === window && routeParams.get('embed') !== '1') {
      const catalogue = await fetchLabExercises('sql', { domainId: dataset.domainId });
      dataset = { ...dataset, exercises: catalogue.map(item => {
        const local = dataset.exercises.find(exercise => exercise.id === item.id);
        return { ...local, ...item, grade: item.level, level: local?.level || gradeTitle(item.level) };
      }) };
    }
    const id=routeParams.get('exercise');
    const ex=dataset.exercises.find(item=>item.id===id) || (id===null && isGrade(selectedGrade) ? dataset.exercises.find(item=>item.grade===selectedGrade) : null);
    if (id !== null && id !== 'free' && !ex) throw new Error('Задание скрыто или больше недоступно для нового выбора. Сохранённые работы доступны в учебном разделе.');
    if(ex){
      if(routeParams.get('level')!=='all')selectedGrade=ex.grade;
      task=exerciseTask(ex);answer=blankAnswer();
    }
    restoreDraft();
  }
}

async function switchDialect(next) {
  if(live.active||busy||reviewing||answer.finishedAt||next===dialect)return;
  saveNow();busy=true;updateControls();
  try{
    const nextTask={...payload('sql-task'),dialect:next};
    const url=await makeLink(nextTask);
    // Keep an independent draft for each dialect; carry the current query on the first switch.
    const hasLegacyDraft=dataset.domainId==='bookstore'&&next==='sqlite'&&localStorage.getItem(`sqllab:${dataset.id}:${task.id}`);
    if(!localStorage.getItem(key(next))&&!hasLegacyDraft)localStorage.setItem(key(next),JSON.stringify({...payload(),dialect:next,editorVersion:1}));
    location.href=url;
  }catch(error){busy=false;updateControls();$('sqlDialectSelect').value=dialect;toast(`Не удалось сменить диалект: ${error.message}`);}
}

async function switchDomain(next) {
  if(live.active||busy||next===dataset.domainId)return;
  const selected=getSqlDataset(next);if(!selected){$('sqlDomainSelect').value=dataset.domainId;return;}
  saveNow();
  const unsavedDraft=!reviewing&&!storageOk;
  if((databaseChanged||unsavedDraft)&&!await confirm('Сменить предметную область?',unsavedDraft?'Черновик не удалось сохранить. Перед переходом можно скачать SQL. Если продолжить, несохранённый код и изменения текущей базы будут потеряны.':'Изменения данных в текущей учебной базе будут сброшены. Ваш SQL и комментарий сохранены в черновике этой области.','Сменить область')){$('sqlDomainSelect').value=dataset.domainId;return;}
  const url=new URL('./sql.html',location.href);url.search='';url.hash='';url.searchParams.set('domain',selected.domainId);url.searchParams.set('dialect',dialect);
  if(isGrade(selectedGrade))url.searchParams.set('level',selectedGrade);
  location.href=url.href;
}

function switchGrade(next) {
  if(live.active||busy||next===selectedGrade||(!isGrade(next)&&next!=='all'))return;
  saveNow();
  const ex=exercise();
  const target=ex&&(next==='all'||ex.grade===next)?ex:dataset.exercises.find(item=>item.grade===next);
  const url=new URL('./sql.html',location.href);url.search='';url.hash='';
  url.searchParams.set('domain',dataset.domainId);url.searchParams.set('dialect',dialect);url.searchParams.set('level',next);
  url.searchParams.set('exercise',target?.id||'free');
  location.href=url.href;
}

$('sqlInput').addEventListener('input',onEdit);
$('sqlInput').addEventListener('scroll',syncScroll);
let editorTabNavigation = false;
$('sqlInput').addEventListener('blur', () => { editorTabNavigation = false; });
$('sqlInput').addEventListener('keydown',event=>{
  const editor=event.currentTarget;
  if(event.shiftKey&&event.altKey&&!event.ctrlKey&&!event.metaKey&&event.code==='KeyF'){event.preventDefault();formatCode();return;}
  if((event.ctrlKey||event.metaKey)&&event.key==='Enter'){event.preventDefault();execute();return;}
  if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){event.preventDefault();saveNow();toast(liveBlocked()?'Вы наблюдаете за кодом участника':live.active?'Состояние синхронизации показано в панели сессии':reviewing?'Вы просматриваете снимок SQL-ответа':storageOk?'Черновик сохранён':'Скачайте SQL: автосохранение недоступно');return;}
  if(!canEdit()||editor.readOnly)return;
  if(event.key==='Escape'){editorTabNavigation=true;return;}
  if(event.key==='Tab'&&(editorTabNavigation||event.ctrlKey||event.metaKey||event.altKey||(event.shiftKey&&editor.selectionStart===editor.selectionEnd))){editorTabNavigation=false;return;}
  editorTabNavigation=false;
  if(event.key==='Tab'){
    event.preventDefault();const start=editor.selectionStart,end=editor.selectionEnd;
    if(start!==end){const first=editor.value.lastIndexOf('\n',start-1)+1;const part=editor.value.slice(first,end);editor.setRangeText(event.shiftKey?part.replace(/^ {1,2}/gm,''):part.replace(/^/gm,'  '),first,end,'select');}
    else editor.setRangeText('  ',start,end,'end');onEdit();
  }else if(event.key==='Enter'){
    event.preventDefault();const before=editor.value.slice(0,editor.selectionStart);const line=before.slice(before.lastIndexOf('\n')+1);const indent=line.match(/^\s*/)[0];editor.setRangeText(`\n${indent}`,editor.selectionStart,editor.selectionEnd,'end');onEdit();
  }
});
$('sqlNotes').addEventListener('input',()=>{if(!canEdit())return;answer.notes=$('sqlNotes').value;scheduleSave();liveChanged();});
$('sqlFormatBtn').addEventListener('click',formatCode);
$('sqlRunBtn').addEventListener('click',()=>execute());$('sqlCheckBtn').addEventListener('click',()=>execute({check:true}));
$('sqlStopBtn').addEventListener('click',()=>{
  if(liveBlocked()||!busy)return;
  ++activeOperation;engine?.stop();busy=false;dbReady=false;databaseChanged=false;updateControls();
  const message='Выполнение остановлено. При следующем запросе будет создана исходная учебная база. SQL-код сохранён.';
  showError(new Error(message));
  recordRun({...lastRun,status:'error',results:[],error:message,finishedAt:now()});saveNow();
});
$('resetDbBtn').addEventListener('click',resetDatabase);
$('sqlDomainSelect').addEventListener('change',()=>switchDomain($('sqlDomainSelect').value));
$('sqlGradeSelect').addEventListener('change',()=>switchGrade($('sqlGradeSelect').value));
$('sqlErBtn').addEventListener('click',openErModel);
$('sqlErZoomInBtn').addEventListener('click',()=>erDiagram?.zoomBy(1.2));
$('sqlErZoomOutBtn').addEventListener('click',()=>erDiagram?.zoomBy(1/1.2));
$('sqlErFitBtn').addEventListener('click',()=>erDiagram?.fit());
$('sqlErLayoutBtn').addEventListener('click',()=>erDiagram?.resetLayout());
$('sqlErExportBtn').addEventListener('click',()=>{if(erDiagram)download(`${dataset.domainId}-er-model.svg`,erDiagram.exportSVG(),'image/svg+xml;charset=utf-8');});
$('sqlStartBtn').addEventListener('click',()=>{if(start())$('sqlInput').focus();});
$('sqlResetTimeBtn').addEventListener('click',resetTime);
$('sqlFinishBtn').addEventListener('click',()=>finish().catch(error=>toast(error.message)));
$('sqlResumeBtn').addEventListener('click',async()=>{
  if(busy||liveBlocked())return;
  if(reviewing){
    const nextTask={...task,id:uuid()};const url=await makeLink({version:1,kind:'sql-task',dataset:dataset.id,dialect,task:nextTask});
    const nextAnswer={...blankAnswer(answer.sql),notes:answer.notes};
    try{localStorage.setItem(key(dialect,nextTask.id),JSON.stringify({version:1,kind:'sql-answer',dataset:dataset.id,dialect,task:nextTask,answer:nextAnswer,editorVersion:1}));location.href=url;}
    catch{toast('Не удалось сохранить копию. Скачайте SQL и откройте его в свободной практике.');}
  }else if(answer.finishedAt){answer.finishedAt=null;updateControls();saveNow();toast('Работа продолжена. Время считается от нажатия «Начать задание».');}
});
$('exerciseSelect').addEventListener('change',()=>{
  if(live.active||busy)return;
  const id=$('exerciseSelect').value;if(id==='custom')return;saveNow();const url=new URL('./sql.html',location.href);url.hash='';url.search='';url.searchParams.set('domain',dataset.domainId);url.searchParams.set('dialect',dialect);url.searchParams.set('exercise',id);url.searchParams.set('level',selectedGrade);location.href=url.href;
});
$('sqlDialectSelect').addEventListener('change',()=>switchDialect($('sqlDialectSelect').value));
$('dbToggleBtn').addEventListener('click', () => { const visible = $('databasePanel').classList.toggle('visible'); $('dbToggleBtn').setAttribute('aria-expanded', String(visible)); });
$('sqlHelpBtn').addEventListener('click',()=>dialog('sqlHelpDialog'));
$('sqlCreateBtn').addEventListener('click',()=>fillCreateForm().catch(error=>toast(error.message)));
$('sqlNewPreset').addEventListener('change',()=>{
  const item=dataset.exercises.find(item=>item.id===$('sqlNewPreset').value);if(!item)return;
  $('sqlNewTitle').value=item.title;$('sqlNewDescription').value=item.description;$('sqlNewMinutes').value=[10,15,20,30,45].includes(item.minutes)?String(item.minutes):'20';
});
$('sqlCreateForm').addEventListener('submit',async event=>{
  event.preventDefault();if(live.active)return;
  try{
    await requireSharingPermission();
    const selected=dataset.exercises.find(item=>item.id===$('sqlNewPreset').value);
    const title=$('sqlNewTitle').value.trim(),description=$('sqlNewDescription').value.trim();
    const exerciseId=selected&&description===selected.description?selected.id:null;
    const level=selected?.grade||(isGrade(selectedGrade)?selectedGrade:undefined);
    const data=validateSqlPayload({version:1,kind:'sql-task',dataset:dataset.id,dialect:$('sqlNewDialect').value,task:{id:uuid(),title,description,minutes:Number($('sqlNewMinutes').value),exerciseId,...(level?{level}:{})}});$('sqlCreateDialog').close();await showShare(data,{created:true});
  }
  catch(error){toast(error.message);}
});
$('sqlQuickShareBtn').addEventListener('click',()=>{if(!live.active)showShare({...payload('sql-task'),task:{...task,id:uuid()}},{created:true,autoCopy:true}).catch(error=>toast(error.message));});
$('sqlShareTaskBtn').addEventListener('click',()=>{if(!live.active)showShare(payload('sql-task')).catch(error=>toast(error.message));});
$('sqlCopyLinkBtn').addEventListener('click',async()=>{
  try{await requireSharingPermission();}catch(error){toast(error.message);return;}
  try{await navigator.clipboard.writeText($('sqlShareUrl').value);toast('Ссылка скопирована');}
  catch{$('sqlShareUrl').focus();$('sqlShareUrl').select();const copied=document.execCommand?.('copy');toast(copied?'Ссылка скопирована':'Ссылка выделена. Нажмите Ctrl+C или ⌘C.');}
});
$('sqlOpenTaskBtn').addEventListener('click',()=>{if(live.active)return;const url=$('sqlShareUrl').value;if(url.startsWith(location.origin)){$('sqlShareDialog').close();saveNow();location.href=url;}});
$('sqlDownloadAnswerBtn').addEventListener('click',()=>{if(currentShare)download('sql-lab-answer.json',JSON.stringify(currentShare,null,2),'application/json;charset=utf-8');});
$('sqlDownloadBtn').addEventListener('click',()=>download('query.sql',$('sqlInput').value,'text/plain;charset=utf-8'));
$('sqlExportAnswerBtn').addEventListener('click',()=>download('sql-lab-answer.json',JSON.stringify(payload(),null,2),'application/json;charset=utf-8'));
$('sqlImportBtn').addEventListener('click',()=>{if(!canEdit())return;$('sqlFileInput').value='';$('sqlFileInput').click();});
$('sqlFileInput').addEventListener('change',event=>importFile(event.target.files[0]));
$('csvBtn').addEventListener('click',downloadCsv);
$('resultsTab').addEventListener('click',()=>showView('results'));$('historyTab').addEventListener('click',()=>showView('history'));
$('sqlAcceptConfirm').addEventListener('click',()=>resolveConfirm(true));$('sqlCancelConfirm').addEventListener('click',()=>resolveConfirm(false));$('sqlConfirmDialog').addEventListener('cancel',()=>resolveConfirm(false));
document.querySelectorAll('[data-sql-close]').forEach(button=>button.addEventListener('click',()=>{const d=button.closest('dialog');if(d.id==='sqlConfirmDialog')resolveConfirm(false);else d.close();}));
document.querySelectorAll('dialog').forEach(d=>d.addEventListener('click',event=>{
  if(event.target!==d)return;const rect=d.getBoundingClientRect();if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom){if(d.id==='sqlConfirmDialog')resolveConfirm(false);else d.close();}
}));
window.addEventListener('pagehide',()=>{saveNow();engine?.stop();});
window.addEventListener('hashchange',()=>{saveNow();location.reload();});
window.addEventListener('pageshow',event=>{if(event.persisted){if(!liveBlocked())initializeEngine();tick();}});
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')saveNow();else tick();});

let routeLoaded = false;
try { if(!await live.connectFromUrl())await loadRoute(); routeLoaded = true; }
catch(error) {
  if ([401,403].includes(error.status)) {
    const login = new URL('/learning', location.origin); login.searchParams.set('returnTo', location.pathname + location.search + location.hash); location.replace(login.href);
  }
  $('sqlModeBanner').hidden = false; $('sqlModeBanner').textContent = error.message;
  for (const id of ['sqlStartBtn','sqlFinishBtn','sqlResumeBtn','sqlCreateBtn','sqlQuickShareBtn']) $(id).disabled = true;
  toast(error.message);
}
if (routeLoaded) {
initialized=true;initExercises();renderDomain();renderTables();loadHistory();applyTask();
if(live.active)renderRemoteRun();
live.ready();
if(!liveBlocked())initializeEngine();
setInterval(tick,1000);
}

document.addEventListener('sharing-permissions', () => { if (initialized) updateControls(); });

// Fixed database drawer follows the actual wrapped header, including account controls.
const databaseHeader = document.querySelector('.topbar');
function updateDatabaseHeaderOffset() {
  if (databaseHeader) document.documentElement.style.setProperty('--sql-header-bottom', `${Math.max(0, Math.ceil(databaseHeader.getBoundingClientRect().bottom))}px`);
}
if (databaseHeader) {
  new ResizeObserver(updateDatabaseHeaderOffset).observe(databaseHeader);
  window.addEventListener('resize', updateDatabaseHeaderOffset);
  window.addEventListener('scroll', updateDatabaseHeaderOffset, { passive: true });
  updateDatabaseHeaderOffset();
}

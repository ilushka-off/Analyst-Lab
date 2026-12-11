import { API_STARTER, DEFAULT_API_TASK, API_HELP_EXAMPLE, getApiExercise as localApiExercise, getApiExercises as localApiExercises } from './api-data.js';
import { encodeApiPayload, decodeApiPayload, validateApiPayload, apiTaskStorageKey } from './api-share.js';
import { DOMAINS, getDomain, isDomainId } from './domains.js';
import { formatEditorSource, insertMethodTemplate, prepareKeyboardEdit } from './api-editor-utils.js';
import { ApiPreview } from './api-preview.js';
import { LiveSession } from './live-session.js';
import { GRADES, isGrade, gradeTitle } from './grades.js';
import { requireSharingPermission, canShareAssignments, sharingState } from './account-permissions.js';
import { fetchLabExercises } from './lab-catalog-client.js';

const serverApiCatalogues = new Map();
async function preloadApiCatalogue(domainId) {
  const exercises = await fetchLabExercises('api', { domainId });
  serverApiCatalogues.set(domainId, exercises.map(item => ({ ...item, starterYaml: '' })));
}
function getApiExercises(domainId, level) {
  const items = serverApiCatalogues.get(domainId);
  return items ? items.filter(item => !level || item.level === level) : localApiExercises(domainId, level);
}
function getApiExercise(id, domainId) {
  // Historic profile/shared snapshots remain valid even though they are absent from the current catalogue.
  if (id === 'profile') return localApiExercise(id, domainId);
  if (serverApiCatalogues.has(domainId)) return serverApiCatalogues.get(domainId).find(item => item.id === id);
  for (const items of serverApiCatalogues.values()) {
    const item = items.find(item => item.id === id && (domainId === undefined || item.domainId === domainId));
    if (item) return item;
  }
  return localApiExercise(id, domainId);
}
function getDefaultApiTask(domainId, exerciseId, level) {
  const item = getApiExercise(exerciseId, domainId) || getApiExercises(domainId, level)[0];
  if (!item) return { id: `api-free-${domainId}-v1`, title: `Свободная практика — ${getDomain(domainId).title}`, description: 'В этом грейде пока нет доступных заданий. Можно описать собственный API или выбрать другой грейд и предметную область. Сохранённые работы доступны в учебном разделе.', minutes: 20, exerciseId: null, domainId, level };
  return { id: `api-${item.id}-v1`, title: item.title, description: item.description, minutes: item.minutes, exerciseId: item.id, domainId, ...(getDomain(domainId)?.imported ? { domainSnapshot: normalizeDomainSnapshot(getDomain(domainId)) } : {}), ...(item.level === 'middle' ? {} : { level: item.level }) };
}

import { bootstrapRuntimeCatalog } from './runtime-catalog.js';
import { registerDomainSnapshot, normalizeDomainSnapshot } from './catalog-registry.js';
await bootstrapRuntimeCatalog();

const $ = id => document.getElementById(id);
const pluralRule = new Intl.PluralRules('ru');
function counted(number, one, few, many) { return `${number} ${{one,few,many}[pluralRule.select(number)] || many}`; }
let task = { ...DEFAULT_API_TASK };
let answer = blankAnswer();
let reviewing = false, initialized = false, storageOk = true;
let saveTimer, parseTimer, toastTimer, parseWatchdog, confirmation, autoFormatTimer;
let worker, parseId = 0, lastParsed = null, lastGood = null, currentShare = null;
let shareId = 0;
let formatDirty = false, formatUndo = null, pastePending = false;
const live = new LiveSession({
  lab: 'api',
  getTask: () => payload('api-task'),
  getState: () => ({ snapshot: payload(), extra: null }),
  onLoad: loadLiveSession,
  onRemote: applyLiveState,
  onMode: () => { if (initialized) updateControls(); }
});
const AUTO_FORMAT_KEY = 'apilab:autoformat:v1';
try { $('apiAutoFormat').checked = localStorage.getItem(AUTO_FORMAT_KEY) !== 'off'; } catch { /* The default remains enabled. */ }
const preview = new ApiPreview({ mount: $('apiPreview'), onSelectLine: goToLine });

function blankAnswer(source = '') { return { source, format: /^\s*\{/.test(source) ? 'json' : 'yaml', notes: '', startedAt: null, finishedAt: null }; }
function uuid() { return globalThis.crypto?.randomUUID?.() || `api-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`; }
function exercise() { return getApiExercise(task.exerciseId, task.domainId); }
function starterForTask() { const selected = exercise(); return selected?.id.startsWith('custom-') ? selected.starter || '' : ''; }
function taskGrade() { return task.level || exercise()?.level || 'middle'; }
function key(sourceTask = task) { return apiTaskStorageKey(sourceTask); }
function canChangeAnswer() { return initialized && !reviewing && (!live.active || live.writable); }
function editable() { return canChangeAnswer() && !!answer.startedAt && !answer.finishedAt; }
function sessionNow() { return live.active ? live.serverNow() : Date.now(); }
function readLiveAnswer(state, expectedTask) {
  if (state?.snapshot == null) {
    return blankAnswer();
  }
  const snapshot = validateApiPayload(state.snapshot);
  if (snapshot.kind !== 'api-answer' || JSON.stringify(snapshot.task) !== JSON.stringify(expectedTask)) throw new Error('Состояние сессии относится к другому заданию.');
  return snapshot.answer;
}
function loadLiveSession({ taskPayload, state, role }) {
  const data = validateApiPayload(taskPayload);
  if (data.kind !== 'api-task' || !['candidate', 'observer'].includes(role)) throw new Error('Не удалось прочитать API-сессию.');
  const nextAnswer = readLiveAnswer(state, data.task);
  task = data.task; answer = nextAnswer; reviewing = role === 'observer';
  if (initialized) applyTask();
}
function applyLiveState({ state }) {
  if (!live.active) return;
  const nextAnswer = readLiveAnswer(state, task);
  const editor = $('apiSource'), notes = $('apiNotes');
  const sourceChanged = editor.value !== nextAnswer.source;
  const view = { top: editor.scrollTop, left: editor.scrollLeft, start: editor.selectionStart, end: editor.selectionEnd, notesTop: notes.scrollTop };
  clearTimeout(saveTimer);
  clearFormatState();
  answer = nextAnswer; reviewing = live.role === 'observer';
  if (sourceChanged) {
    editor.value = answer.source;
    editor.setSelectionRange(Math.min(view.start, editor.value.length), Math.min(view.end, editor.value.length));
    editor.scrollTop = view.top; editor.scrollLeft = view.left;
    paintCode();
    // ApiPreview retains its selected tab, expanded operations and scroll.
    parseNow();
  }
  if (notes.value !== answer.notes) { notes.value = answer.notes; notes.scrollTop = view.notesTop; }
  updateControls();
}
function payload(kind = 'api-answer') {
  return validateApiPayload({ version: 1, kind, task,
    ...(kind === 'api-answer' ? { answer: { ...answer, source: $('apiSource').value, notes: $('apiNotes').value } } : {}) });
}
function toast(message) {
  clearTimeout(toastTimer); $('apiToast').textContent = message; $('apiToast').hidden = false;
  toastTimer = setTimeout(() => { $('apiToast').hidden = true; }, 4500);
}
function dialog(id) { if (!$(id).open) $(id).showModal(); }
function confirmAction(title, message, label = 'Продолжить') {
  $('apiConfirmTitle').textContent = title; $('apiConfirmMessage').textContent = message; $('apiAcceptConfirm').textContent = label;
  dialog('apiConfirmDialog'); return new Promise(resolve => { confirmation = resolve; });
}
function resolveConfirm(value) { const resolve = confirmation; confirmation = null; $('apiConfirmDialog').close(); resolve?.(value); }
function escapeHTML(value) { return value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;'); }
function highlight(source) {
  const pattern = /("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')|(#.*$)|(^\s*(?:-\s+)?[\w$./{}~-]+)(?=:\s|:$)|\b(true|false|null)\b|\b(\d+(?:\.\d+)?)\b/gm;
  let html = '', start = 0;
  for (const match of source.matchAll(pattern)) {
    html += escapeHTML(source.slice(start, match.index));
    const cls = match[1] ? 'hl-name' : match[2] ? 'hl-comment' : match[3] ? 'hl-keyword' : match[4] ? 'hl-type' : 'hl-flag';
    html += `<span class="${cls}">${escapeHTML(match[0])}</span>`;
    start = match.index + match[0].length;
  }
  return html + escapeHTML(source.slice(start)) + '\n';
}
function paintCode() {
  const source = $('apiSource').value, count = source.split('\n').length;
  $('apiHighlightCode').innerHTML = highlight(source);
  $('apiLineNumbers').textContent = Array.from({ length: count }, (_, i) => i + 1).join('\n');
  $('apiLineCount').textContent = `${count} стр.`; syncScroll();
}
function syncScroll() {
  $('apiHighlightLayer').scrollTop = $('apiSource').scrollTop; $('apiHighlightLayer').scrollLeft = $('apiSource').scrollLeft;
  $('apiLineNumbers').style.transform = `translateY(${-$('apiSource').scrollTop}px)`;
}
function goToLine(line) {
  if (!Number.isFinite(line)) return;
  const editor = $('apiSource'), lines = editor.value.split('\n');
  const index = Math.min(lines.length - 1, Math.max(0, Math.floor(line) - 1));
  const start = lines.slice(0, index).reduce((sum, text) => sum + text.length + 1, 0);
  editor.focus(); editor.setSelectionRange(start, start + lines[index].length);
  editor.scrollTop = Math.max(0, index * 24 - 72); syncScroll();
}
function scheduleSave() {
  if (!canChangeAnswer()) return;
  if (live.active) live.changed();
  clearTimeout(saveTimer); $('apiSaveStatus').textContent = storageOk ? 'Сохраняем черновик…' : 'Автосохранение недоступно';
  saveTimer = setTimeout(saveNow, 350);
}
function saveNow() {
  clearTimeout(saveTimer); if (!canChangeAnswer()) return;
  answer.source = $('apiSource').value; answer.notes = $('apiNotes').value;
  if (live.active) { live.changed(); $('apiSaveStatus').textContent = 'Изменения передаются в сессию'; return; }
  try { localStorage.setItem(key(), JSON.stringify({ ...payload(), editorVersion: 2 })); storageOk = true; $('apiSaveStatus').textContent = 'Черновик сохранён на устройстве'; }
  catch { storageOk = false; $('apiSaveStatus').textContent = 'Автосохранение недоступно — скачайте контракт'; }
}
function restoreDraft() {
  if (live.active) return;
  try {
    const raw = localStorage.getItem(key()) ?? localStorage.getItem(`apilab:v1:${task.id}`); if (!raw) return;
    const stored = JSON.parse(raw), data = validateApiPayload(stored);
    const expectedTask = validateApiPayload({ version: 1, kind: 'api-task', task }).task;
    if (data.kind === 'api-answer' && JSON.stringify(data.task) === JSON.stringify(expectedTask)) {
      answer = data.answer;
      const oldStarters = [API_STARTER, getDomain(task.domainId)?.apiExercise?.starterYaml, getApiExercise('profile', 'bookstore')?.starterYaml];
      if (stored.editorVersion === undefined && !answer.startedAt && !answer.finishedAt && !answer.notes && answer.format === 'yaml' && oldStarters.includes(answer.source)) answer.source = '';
    }
  } catch { storageOk = false; }
}
function elapsed() { return answer.startedAt ? Math.max(0, Math.floor(((answer.finishedAt || sessionNow()) - answer.startedAt) / 1000)) : 0; }
function time(seconds) { const n = Math.max(0, Math.floor(seconds)); return `${String(Math.floor(n / 60)).padStart(2,'0')}:${String(n % 60).padStart(2,'0')}`; }
function tick() {
  const done = (reviewing && !live.active) || !!answer.finishedAt, remaining = live.deadlineAt != null && answer.startedAt != null ? (live.deadlineAt - (answer.finishedAt ?? sessionNow())) / 1000 : task.minutes * 60 - elapsed();
  $('apiTimer').textContent = time(done ? elapsed() : Math.ceil(Math.max(0, remaining)));
  $('apiTimer').setAttribute('aria-label', done ? 'Затраченное время' : 'Оставшееся время');
  $('apiTimerLabel').textContent = done ? 'ЗАТРАЧЕНО' : !answer.startedAt ? 'НА ВЫПОЛНЕНИЕ' : remaining <= 0 ? 'ВРЕМЯ ИСТЕКЛО' : 'ОСТАЛОСЬ';
  $('apiTimer').classList.toggle('urgent', !done && !!answer.startedAt && remaining <= 180);
  if (live.deadlineAt != null && !done && answer.startedAt && remaining <= 0) { $('apiModeBanner').hidden = false; $('apiModeBanner').textContent = 'Время задания вышло. Ввод заблокирован до продления интервьюером.'; }
  else if (!done && answer.startedAt && remaining <= 0 && (!live.active || live.writable || live.role === 'observer')) {
    $('apiModeBanner').hidden = false;
    $('apiModeBanner').textContent = reviewing
      ? 'Время задания истекло. Участник может дописать контракт; вы продолжаете видеть его изменения.'
      : 'Время истекло. Можно дописать контракт и передать ответ. В снимке будет указано фактическое время работы.';
  }
}
function updateControls() {
  const canEdit = editable();
  const observer = live.active && live.role === 'observer';
  const blocked = live.active && !live.writable && !observer;
  for (const id of ['apiDownloadBtn','apiValidateBtn']) $(id).disabled = !initialized;
  for (const id of ['apiQuickShareBtn','apiCreateBtn','apiTaskSelect','apiDomainSelect']) $(id).disabled = !initialized || live.active;
  for (const id of ['apiTaskSelect','apiDomainSelect','apiGradeSelect']) $(id).disabled = !initialized || live.active || !!answer.startedAt || reviewing;
  document.querySelectorAll('[data-lab-url]').forEach(link => {
    if (live.active) {
      link.removeAttribute('href'); link.setAttribute('aria-disabled', 'true'); link.tabIndex = -1;
      link.title = 'Для смены лаборатории выйдите из сессии через «Обычный режим».';
    }
  });
  $('apiSource').readOnly = !canEdit; $('apiNotes').readOnly = !canEdit;
  $('apiEditHint').hidden = reviewing || blocked || !!answer.startedAt;
  for (const id of ['apiFormatSelect','apiFormatBtn','apiAutoFormat','apiInsertBtn','apiImportBtn','apiUseExampleBtn']) $(id).disabled = !canEdit;
  $('apiUndoFormatBtn').disabled = !canEdit;
  if (!canEdit) clearTimeout(autoFormatTimer);
  $('apiFormatSelect').value = answer.format;
  $('apiFileName').textContent = `openapi.${answer.format}`;
  $('apiDownloadBtn').textContent = `Скачать ${answer.format.toUpperCase()}`;
  $('apiStartBtn').hidden = reviewing || !!answer.startedAt || (live.active && live.role !== 'candidate');
  $('apiStartBtn').disabled = !canChangeAnswer();
  $('apiFinishBtn').hidden = reviewing || (live.active && live.role !== 'candidate'); $('apiFinishBtn').disabled = !canChangeAnswer() || !answer.startedAt;
  $('apiFinishBtn').textContent = answer.finishedAt ? (canShareAssignments(sharingState.user) ? (live.active ? 'Снимок ответа' : 'Передать ответ') : 'Завершено') : 'Завершить';
  if (answer.finishedAt && !canShareAssignments(sharingState.user)) $('apiFinishBtn').disabled = true;
  $('apiResetTimeBtn').hidden = reviewing || (live.active && live.role !== 'candidate');
  $('apiResetTimeBtn').disabled = !canChangeAnswer() || !answer.startedAt;
  $('apiResumeBtn').hidden = observer || (live.active && live.role !== 'candidate') || (!reviewing && !answer.finishedAt);
  $('apiResumeBtn').disabled = live.active && !live.writable;
  $('apiResumeBtn').textContent = reviewing ? 'Своя копия' : 'Продолжить';
  $('apiSessionHint').textContent = observer ? 'Наблюдение за участником' : reviewing ? 'Снимок ответа участника' : answer.finishedAt ? 'Задание завершено' : answer.startedAt ? 'Опишите контракт и проверьте детали' : 'Начните, когда будете готовы';
  $('apiModeBanner').hidden = !reviewing && !blocked && !answer.finishedAt;
  if (blocked) {
    $('apiModeBanner').textContent = 'Редактирование недоступно. Проверьте состояние сессии сверху.';
  } else if (observer) {
    $('apiModeBanner').textContent = !answer.startedAt
      ? 'Живая сессия · только просмотр. Участник ещё не начал задание.'
      : answer.finishedAt ? 'Участник завершил задание. Здесь показано актуальное состояние его решения.'
        : 'Живая сессия · только просмотр. Контракт, комментарии и время обновляются по мере работы участника.';
    $('apiSaveStatus').textContent = 'Живая сессия · только просмотр';
  } else if (reviewing) {
    $('apiModeBanner').textContent = 'Снимок API-ответа. Здесь сохранены контракт, комментарий и время участника. Для редактирования создайте свою копию.';
    $('apiSaveStatus').textContent = 'Снимок ответа · только просмотр';
  } else if (answer.finishedAt) $('apiModeBanner').textContent = live.active
    ? 'Задание завершено. Проверьте доставку в панели сессии. Свой ответ можно скачать кнопкой «Ответ JSON».'
    : 'Задание завершено. Свой ответ можно скачать кнопкой «Ответ JSON» или продолжить работу.';
  if (live.active && !observer) $('apiSaveStatus').textContent = 'Состояние синхронизации — в панели сессии';
  tick();
}
function start() {
  if (!canChangeAnswer() || answer.finishedAt || answer.startedAt) return;
  answer.startedAt = sessionNow(); updateControls(); saveNow(); $('apiSource').focus();
}
function resetTime() {
  if (!canChangeAnswer() || !answer.startedAt) return;
  answer.startedAt = null;
  answer.finishedAt = null;
  clearFormatState();
  $('apiModeBanner').textContent = '';
  updateControls();
  saveNow();
  toast('Время сброшено. Решение сохранено.');
}
function onEdit(event) {
  if (!editable()) return;
  const bulkInput = pastePending || event?.inputType === 'insertFromPaste' || event?.inputType === 'insertFromDrop'
    || (!event?.isComposing && typeof event?.data === 'string' && event.data.length > 1 && event.data.includes('\n'));
  pastePending = false;
  clearTimeout(autoFormatTimer);
  formatDirty = true; formatUndo = null; showFormatHint();
  answer.source = $('apiSource').value; paintCode(); scheduleSave(); scheduleParse();
  // Keep the caret stable when a fragment is pasted inside an existing method.
  // That draft is formatted on blur; a complete document/end paste can format now.
  const editor = $('apiSource');
  if (bulkInput && editor.selectionStart === editor.selectionEnd && !editor.value.slice(editor.selectionEnd).trim()) scheduleAutoFormat();
}
function showDiagnostics(parsed) {
  const errors = parsed.errors || [], warnings = parsed.warnings || [];
  $('apiValidation').className = 'api-validation' + (errors.length ? ' error' : warnings.length ? ' warning' : '');
  $('apiValidationTitle').textContent = errors.length ? `Ошибок: ${errors.length}` : warnings.length ? `Замечаний: ${warnings.length}` : 'Базовая проверка пройдена';
  $('apiMessages').replaceChildren();
  const visible = [...errors.map(value => ({...value,warning:false})), ...warnings.map(value => ({...value,warning:true}))].slice(0,10);
  for (const item of visible) {
    const button = document.createElement('button'); button.className = 'api-message' + (item.warning ? ' warning' : '');
    button.textContent = `${item.line ? `Стр. ${item.line}: ` : ''}${item.message}`;
    if (item.line) button.addEventListener('click', () => goToLine(item.line));
    else button.disabled = true;
    $('apiMessages').append(button);
  }
  if (errors.length + warnings.length > visible.length) {
    const text = document.createElement('span'); text.className = 'api-message warning'; text.textContent = 'Исправьте первые замечания, чтобы увидеть остальные.'; $('apiMessages').append(text);
  }
}
function renderParsed(parsed) {
  lastParsed = parsed; showDiagnostics(parsed);
  if (parsed.spec) { lastGood = parsed; preview.render(parsed); }
  else if (!lastGood) preview.render(parsed);
  const stale = !parsed.spec && !!lastGood;
  $('apiPreviewStatus').hidden = !stale && !(parsed.errors?.length);
  $('apiPreviewStatus').textContent = stale ? 'Показана последняя разобранная версия. Исправьте YAML или JSON слева, чтобы обновить визуализацию.' : 'Контракт содержит ошибки. Превью показывает доступные части описания.';
  const stats = (stale ? lastGood : parsed).stats || {};
  $('apiStats').textContent = `${counted(stats.operations || 0, 'метод', 'метода', 'методов')} · ${counted(stats.schemas || 0, 'модель', 'модели', 'моделей')}${stale ? ' · предыдущая версия' : ''}`;
}
function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./api-spec-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = event => {
    if (event.data?.id !== parseId) return;
    clearTimeout(parseWatchdog);
    if (event.data.result) renderParsed(event.data.result);
    else parserFailure(event.data.error?.message || 'Не удалось прочитать контракт.');
  };
  worker.onerror = event => { event.preventDefault?.(); parserFailure(event.message || 'Не удалось загрузить обработчик OpenAPI.'); };
  return worker;
}
function parserFailure(message) {
  clearTimeout(parseWatchdog); worker?.terminate(); worker = null;
  renderParsed({ spec:null, errors:[{message}], warnings:[], operations:[], stats:{paths:0,operations:0,schemas:0} });
}
function parseNow() {
  clearTimeout(parseTimer); clearTimeout(parseWatchdog);
  const id = ++parseId;
  if (!$('apiSource').value.trim()) {
    lastGood = null;
    renderParsed({ spec: null, errors: [], warnings: [], operations: [], stats: { paths: 0, operations: 0, schemas: 0 } });
    $('apiValidationTitle').textContent = 'Напишите контракт OpenAPI в пустом редакторе';
    return;
  }
  $('apiValidationTitle').textContent = 'Проверяем контракт…';
  try { ensureWorker().postMessage({ id, source: $('apiSource').value }); }
  catch (error) { parserFailure(error.message); return; }
  parseWatchdog = setTimeout(() => { if (id === parseId) parserFailure('Разбор занял слишком много времени. Упростите документ и нажмите «Проверить».'); }, 8000);
}
function scheduleParse() { clearTimeout(parseTimer); parseTimer = setTimeout(parseNow, 280); }
function applyTask() {
  clearFormatState();
  if (task.domainSnapshot) registerDomainSnapshot(task.domainSnapshot);
  const domain = task.domainSnapshot || getDomain(task.domainId);
  if (!$('apiDomainSelect').querySelector(`option[value="${domain.id}"]`)) $('apiDomainSelect').append(new Option(domain.title + ' · сохранённая область', domain.id));
  $('apiDomainSelect').value = domain.id;
  $('apiGradeSelect').value = taskGrade(); $('apiGradeTag').textContent = gradeTitle(taskGrade());
  $('apiDomainDescription').textContent = domain.summary;
  document.querySelectorAll('[data-lab-url]').forEach(link => {
    const url = window.AnalystNavigation.pageUrl(link.dataset.labUrl);
    url.search = ''; url.hash = ''; url.searchParams.set('domain', domain.id); url.searchParams.set('level', taskGrade()); link.href = url.href;
  });
  document.title = `${task.title} · API Lab`;
  $('apiTaskTitle').textContent = task.title; $('apiTaskDescription').textContent = task.description; $('apiDurationTag').textContent = `${task.minutes} минут`;
  const ex = exercise();
  fillPresetSelect($('apiTaskSelect'), domain.id, false, taskGrade());
  if (ex) $('apiTaskSelect').value = ex.id;
  else { const option = document.createElement('option'); option.value = 'custom'; option.textContent = task.title; $('apiTaskSelect').append(option); $('apiTaskSelect').value = 'custom'; }
  $('apiChecklist').replaceChildren();
  for (const text of ex?.checklist || ['Пути и HTTP-методы','Параметры и обязательные поля','Тела запросов и ответов','Коды ошибок и граничные случаи']) {
    const li = document.createElement('li'); li.textContent = text; $('apiChecklist').append(li);
  }
  $('apiSource').value = answer.source; $('apiNotes').value = answer.notes;
  paintCode(); updateControls(); parseNow();
  if (!live.active && !storageOk && !reviewing) $('apiSaveStatus').textContent = 'Автосохранение недоступно — скачайте контракт';
}
function download(name, text, type = 'text/plain;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text],{type})), a = document.createElement('a');
  a.href = url; a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url),1000);
}
async function makeLink(data) {
  const normalized = validateApiPayload(data), token = await encodeApiPayload(normalized), url = new URL('./api.html', location.href);
  url.search = ''; url.searchParams.set('domain', normalized.task.domainId);
  url.hash = `${normalized.kind === 'api-task' ? 'task' : 'answer'}=${token}`; return url.href;
}
async function copyShareLink() {
  await requireSharingPermission();
  const url = $('apiShareUrl').value; if (!url.startsWith(location.origin)) return false;
  try { await navigator.clipboard.writeText(url); $('apiCopyStatus').textContent = 'Ссылка скопирована. Вставьте её в чат собеседования.'; return true; }
  catch {
    $('apiShareUrl').focus(); $('apiShareUrl').select();
    const copied = document.execCommand?.('copy');
    $('apiCopyStatus').textContent = copied ? 'Ссылка скопирована. Вставьте её в чат собеседования.' : 'Ссылка выделена. Нажмите Ctrl+C или ⌘C, затем отправьте её участнику.';
    return !!copied;
  }
}
async function showShare(data, { created = false, autoCopy = false, completion = false } = {}) {
  try { await requireSharingPermission(); }
  catch (error) { if (!completion) throw error; return false; }
  const generation = ++shareId;
  currentShare = validateApiPayload(data); const snapshot = currentShare, isAnswer = snapshot.kind === 'api-answer';
  $('apiShareTitle').textContent = isAnswer ? 'API-ответ готов к передаче' : 'Задание готово к отправке';
  $('apiShareEyebrow').textContent = isAnswer ? 'РЕЗУЛЬТАТ РАБОТЫ' : 'ДЛЯ УЧАСТНИКА';
  $('apiShareDescription').textContent = isAnswer ? 'Интервьюер увидит ваш YAML или JSON, визуализацию API, комментарий и затраченное время.' : `${snapshot.task.title} · ${gradeTitle(snapshot.task.level || getApiExercise(snapshot.task.exerciseId, snapshot.task.domainId)?.level || 'middle')} · ${snapshot.task.minutes} минут. Получатель откроет условие и пустой редактор. Таймер ждёт нажатия «Начать задание».`;
  $('apiShareNote').textContent = isAnswer ? 'Это снимок работы. Дальнейшие изменения не попадут в уже отправленную ссылку.' : 'Новая попытка с отдельным черновиком. В ссылке только условие и время; код вашего решения не передаётся.';
  $('apiShareUrl').value = 'Подготавливаем ссылку…'; $('apiCopyBtn').disabled = true; $('apiCopyStatus').textContent = '';
  $('apiOpenTaskBtn').hidden = !created; $('apiOpenTaskBtn').disabled = true; $('apiDownloadAnswerBtn').hidden = !isAnswer;
  dialog('apiShareDialog');
  try {
    const url = await makeLink(snapshot); if (generation !== shareId) return;
    $('apiShareUrl').value = url; $('apiCopyBtn').disabled = false; $('apiOpenTaskBtn').disabled = false;
    if (url.length > 16000) $('apiShareNote').textContent += ' Ссылка длинная — ответ удобнее передать файлом JSON.';
    if (autoCopy && $('apiShareDialog').open) await copyShareLink();
  } catch (error) { if ([401, 403].includes(error.status)) throw error; if (generation !== shareId) return; $('apiShareUrl').value = ''; $('apiShareNote').textContent = `Не удалось создать ссылку: ${error.message}`; }
}
async function finish() {
  if (!canChangeAnswer() || !answer.startedAt) return;
  answer.finishedAt ||= sessionNow(); saveNow(); updateControls();
  const snapshot = payload();
  if (live.active && !await live.flush()) toast('Снимок готов; онлайн-изменения ещё не доставлены.');
  await showShare(snapshot,{autoCopy:true,completion:true});
}
async function fillCreateForm() {
  if (!initialized || live.active) return;
  await requireSharingPermission();
  if (!initialized || live.active) return;
  $('apiNewDomain').value = task.domainId;
  $('apiNewLevel').value = taskGrade();
  fillPresetSelect($('apiNewPreset'), task.domainId, true, taskGrade());
  $('apiNewPreset').value = exercise()?.id || 'custom'; $('apiNewTitle').value = task.title; $('apiNewDescription').value = task.description;
  $('apiNewMinutes').value = [10,15,20,30,45,60].includes(task.minutes) ? String(task.minutes) : '20'; dialog('apiCreateDialog');
}
async function importFile(file) {
  if (!file || !editable()) return;
  const session = answer, sessionStartedAt = answer.startedAt, sessionTaskId = task.id;
  const sameSession = () => editable() && answer === session && answer.startedAt === sessionStartedAt && task.id === sessionTaskId;
  if (file.size > 500000) { toast('Файл слишком большой. Ограничение — 500 КБ.'); return; }
  try {
    const text = await file.text(); let data = null;
    if (!sameSession()) return;
    if (/\.json$/i.test(file.name)) {
      let json; try { json = JSON.parse(text); } catch { /* Let the editor show the JSON error. */ }
      if (json?.kind === 'api-task' || json?.kind === 'api-answer') data = validateApiPayload(json);
    }
    if (live.active && data) throw new Error('В живой сессии импортируйте контракт OpenAPI в YAML или JSON. Файлы заданий и снимков открываются в обычном режиме.');
    if (!data && text.length > 100000) throw new Error('В контракте больше 100 000 символов.');
    if (!await confirmAction('Открыть файл?', 'Текущий контракт в редакторе будет заменён. При необходимости сначала скачайте его.', 'Открыть')) return;
    if (!sameSession()) return;
    if (data) { const url = await makeLink(data); if (!sameSession()) return; saveNow(); location.href = url; }
    else { $('apiSource').value = text; answer.format = /^\s*\{/.test(text) ? 'json' : 'yaml'; updateControls(); onEdit(); toast('Контракт открыт'); }
  } catch (error) { toast(`Не удалось открыть файл: ${error.message}`); }
}
async function loadRoute() {
  const hash = location.hash.slice(1);
  if (hash) {
    const match = hash.match(/^(task|answer)=(.+)$/);
    if (!match) { toast('Ссылка не распознана. Открыто стандартное задание.'); restoreDraft(); return; }
    try {
      const data = await decodeApiPayload(match[2]);
      if (data.kind !== `api-${match[1]}`) throw new Error('Тип ссылки не совпадает с содержимым.');
      task = data.task; if (task.domainSnapshot) registerDomainSnapshot(task.domainSnapshot); reviewing = data.kind === 'api-answer';
      if (reviewing) answer = data.answer;
      else { answer = blankAnswer(starterForTask()); restoreDraft(); }
    } catch (error) { toast(`Ссылка повреждена: ${error.message}`); restoreDraft(); }
  } else {
    const query = new URL(location.href).searchParams;
    const requested = query.get('domain'), oldExercise = getApiExercise(query.get('exercise'));
    if (requested !== null && !isDomainId(requested)) throw new Error('Предметная область не найдена. Обновите каталог или откройте сохранённую работу из учебного раздела.');
    const domainId = requested === null ? (oldExercise?.domainId || (isDomainId(oldExercise?.id) ? oldExercise.id : 'bookstore')) : requested;
    if (window.parent === window && query.get('embed') !== '1') await preloadApiCatalogue(domainId);
    const item = getApiExercise(query.get('exercise'), domainId);
    if (query.has('exercise') && !item) throw new Error('Задание скрыто или больше недоступно для нового выбора. Сохранённые работы доступны в учебном разделе.');
    task = getDefaultApiTask(domainId, item?.id, isGrade(query.get('level')) ? query.get('level') : 'middle');
    answer = blankAnswer(starterForTask());
    restoreDraft();
  }
}
function setFormatStatus(message, state = 'hint') {
  $('apiFormatStatus').textContent = message;
  $('apiFormatFeedback').dataset.state = state;
  $('apiUndoFormatBtn').hidden = !formatUndo;
}
function showFormatHint() {
  setFormatStatus($('apiAutoFormat').checked
    ? 'Автоматически при вставке и выходе из редактора. Shift+Alt+F — вручную.'
    : 'Форматирование по кнопке или Shift+Alt+F. Отступ — 2 пробела.');
}
function clearFormatState() {
  clearTimeout(autoFormatTimer);
  formatDirty = false; formatUndo = null; pastePending = false; showFormatHint();
}
function scheduleAutoFormat() {
  clearTimeout(autoFormatTimer);
  if (!editable() || !$('apiAutoFormat').checked) return;
  const session = answer, startedAt = answer.startedAt, source = $('apiSource').value;
  autoFormatTimer = setTimeout(() => {
    if (answer !== session || answer.startedAt !== startedAt || $('apiSource').value !== source) return;
    autoReformat();
  }, 0);
}
function autoReformat() {
  if (!editable() || !$('apiAutoFormat').checked || !formatDirty || !$('apiSource').value.trim()) return;
  reformat(answer.format, { automatic: true });
}
function reformat(format = answer.format, { automatic = false } = {}) {
  if (!editable()) return;
  clearTimeout(autoFormatTimer);
  try {
    const editor = $('apiSource'), start = editor.selectionStart, end = editor.selectionEnd;
    if (!editor.value.trim()) {
      answer.format = format; updateControls(); saveNow(); clearFormatState();
      setFormatStatus(`Выбран ${format.toUpperCase()}. Редактор пока пуст.`, 'hint');
      return;
    }
    const previous = { source: editor.value, format: answer.format, start, end };
    const formatted = formatEditorSource(editor.value, format);
    const changed = formatted !== editor.value || format !== answer.format;
    if (changed) {
      editor.value = formatted; answer.format = format; updateControls(); onEdit();
      formatUndo = { ...previous, result: formatted };
      const atEnd = start === end && !previous.source.slice(end).trim();
      editor.setSelectionRange(atEnd ? formatted.length : Math.min(start, formatted.length), atEnd ? formatted.length : Math.min(end, formatted.length));
    }
    formatDirty = false;
    if (!automatic) editor.focus();
    const message = changed
      ? `${automatic ? 'Отформатировано автоматически' : 'Код отформатирован'} · ${format.toUpperCase()}. Проверка структуры — ниже.`
      : `Код уже отформатирован · ${format.toUpperCase()}. Проверка структуры — ниже.`;
    setFormatStatus(message, 'success');
    if (!automatic) toast(changed ? `Код отформатирован · ${format.toUpperCase()}` : 'Код уже отформатирован');
  }
  catch (error) {
    formatDirty = false;
    $('apiFormatSelect').value = answer.format;
    const line = error.errors?.[0]?.line;
    const message = `Не удалось отформатировать${line ? ` (стр. ${line})` : ''}: ${error.message} Исходный текст сохранён.`;
    setFormatStatus(message, 'error');
    if (!automatic) toast(message);
  }
}
function undoFormat() {
  if (!editable() || !formatUndo || $('apiSource').value !== formatUndo.result) return;
  const previous = formatUndo, editor = $('apiSource');
  editor.value = previous.source; answer.format = previous.format;
  updateControls(); onEdit(); formatDirty = false;
  editor.focus(); editor.setSelectionRange(previous.start, previous.end);
  setFormatStatus('Форматирование отменено. Исходный текст восстановлен.');
}
function insertMethod() {
  if (!editable()) return;
  try {
    const { source, path } = insertMethodTemplate($('apiSource').value.trim() ? $('apiSource').value : API_STARTER, answer.format);
    $('apiSource').value = source;
    onEdit(); const line = $('apiSource').value.split('\n').findIndex(line => line.includes(path)); goToLine(line + 1); toast(`Добавлен GET ${path}. Уточните путь, параметры и ответы.`);
  } catch (error) { toast(error.message); }
}

function fillPresetSelect(select, domainId, custom, level = 'middle') {
  select.replaceChildren();
  const options = getApiExercises(domainId, level);
  if (task.exerciseId === 'profile' && domainId === 'bookstore' && level === 'middle') options.push(getApiExercise('profile', 'bookstore'));
  if (custom) { const option = document.createElement('option'); option.value = 'custom'; option.textContent = 'Своё условие'; select.append(option); }
  for (const item of options) { const option = document.createElement('option'); option.value = item.id; option.textContent = item.title; select.append(option); }
}
for (const domain of DOMAINS) {
  for (const id of ['apiDomainSelect','apiNewDomain']) { const option = document.createElement('option'); option.value=domain.id; option.textContent=domain.title; $(id).append(option); }
}
for (const id of ['apiGradeSelect','apiNewLevel']) for (const grade of GRADES) $(id).append(new Option(grade.title, grade.id));
$('apiHelpExample').textContent = API_HELP_EXAMPLE;
$('apiSource').addEventListener('input',onEdit); $('apiSource').addEventListener('scroll',syncScroll);
for (const eventName of ['paste','drop']) $('apiSource').addEventListener(eventName, () => {
  if (!editable()) return;
  // Some browser engines omit inputType on clipboard/drag input. Consume the
  // marker in the following input event; expire it if the insertion is blocked.
  pastePending = true;
  setTimeout(() => { pastePending = false; }, 0);
});
$('apiSource').addEventListener('blur', event => {
  if (['apiFormatBtn','apiFormatSelect','apiAutoFormat','apiUndoFormatBtn','apiResetTimeBtn'].includes(event.relatedTarget?.id)) return;
  autoReformat();
});
$('apiAutoFormat').addEventListener('change', () => {
  if (!editable()) return;
  try { localStorage.setItem(AUTO_FORMAT_KEY, $('apiAutoFormat').checked ? 'on' : 'off'); } catch { /* Preference is optional. */ }
  showFormatHint();
  if ($('apiAutoFormat').checked) autoReformat();
  else clearTimeout(autoFormatTimer);
});
$('apiUndoFormatBtn').addEventListener('click', undoFormat);
let editorTabNavigation = false;
$('apiSource').addEventListener('blur', () => { editorTabNavigation = false; });
$('apiSource').addEventListener('keydown',event => {
  const editor = event.currentTarget;
  if (event.key === 'Escape') { editorTabNavigation = true; return; }
  if (event.key === 'Tab' && (editorTabNavigation || event.ctrlKey || event.metaKey || event.altKey || (event.shiftKey && editor.selectionStart === editor.selectionEnd))) { editorTabNavigation = false; return; }
  editorTabNavigation = false;
  if (event.altKey && event.shiftKey && event.code === 'KeyF' && !event.ctrlKey && !event.metaKey) { event.preventDefault(); reformat(); return; }
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); parseNow(); return; }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault(); saveNow();
    toast(live.active ? (live.role === 'observer' ? 'Живая сессия доступна только для просмотра' : 'Состояние синхронизации показано в панели сессии') : reviewing ? 'Вы просматриваете снимок ответа' : storageOk ? 'Черновик сохранён' : 'Скачайте контракт: автосохранение недоступно'); return;
  }
  if (!editable()) return;
  if (event.key === 'Tab' || event.key === 'Enter') {
    event.preventDefault();
    try {
      const edit = prepareKeyboardEdit(editor.value, editor.selectionStart, editor.selectionEnd, event.key, event.shiftKey, answer.format);
      editor.setRangeText(edit.text, edit.start, edit.end, edit.selectionMode);
      if (Number.isInteger(edit.caret)) editor.setSelectionRange(edit.caret, edit.caret);
      onEdit();
    } catch (error) { toast(error.message); }
  }
});
$('apiNotes').addEventListener('input',()=>{if(editable()){answer.notes=$('apiNotes').value;scheduleSave();}});
$('apiStartBtn').addEventListener('click',start);
$('apiFinishBtn').addEventListener('click',()=>finish().catch(error=>toast(error.message)));
$('apiResetTimeBtn').addEventListener('click',resetTime);
$('apiResumeBtn').addEventListener('click',async()=>{
  if(!initialized||(live.active&&(!live.writable||reviewing)))return;
  if(reviewing){
    try {
      const nextTask={...task,id:uuid()},nextAnswer={...blankAnswer(answer.source),format:answer.format,notes:answer.notes};
      const data={version:1,kind:'api-task',task:nextTask},url=await makeLink(data);
      localStorage.setItem(key(nextTask),JSON.stringify({...validateApiPayload({...data,kind:'api-answer',answer:nextAnswer}),editorVersion:2})); location.href=url;
    }catch(error){toast(`Не удалось сохранить копию: ${error.message}. Скачайте контракт.`);}
  }else{answer.finishedAt=null;updateControls();saveNow();toast('Работа продолжена. Время считается от первого запуска.');}
});
function navigateApi(domainId, level, exerciseId) {
  if (!initialized || live.active || answer.startedAt || reviewing || !isDomainId(domainId) || !isGrade(level)) return;
  saveNow(); const url = new URL('./api.html', location.href); url.search = ''; url.hash = ''; url.searchParams.set('domain', domainId); url.searchParams.set('level', level);
  if (exerciseId && exerciseId !== 'custom') url.searchParams.set('exercise', exerciseId);
  location.href = url.href;
}
$('apiTaskSelect').addEventListener('change',()=>{ const item = getApiExercise($('apiTaskSelect').value, task.domainId); if (item) navigateApi(task.domainId, item.level, item.id); });
$('apiDomainSelect').addEventListener('change',()=>navigateApi($('apiDomainSelect').value, taskGrade()));
$('apiGradeSelect').addEventListener('change',()=>navigateApi(task.domainId, $('apiGradeSelect').value));
$('apiQuickShareBtn').addEventListener('click',()=>{if(!initialized||live.active)return;showShare({version:1,kind:'api-task',task:{...task,id:uuid()}},{created:true,autoCopy:true}).catch(error=>toast(error.message));});
$('apiCreateBtn').addEventListener('click',()=>fillCreateForm().catch(error=>toast(error.message)));
function applyApiPreset() {
  const item=getApiExercise($('apiNewPreset').value,$('apiNewDomain').value);if(!item)return;
  $('apiNewTitle').value=item.title;$('apiNewDescription').value=item.description;$('apiNewMinutes').value=String(item.minutes);
}
$('apiNewPreset').addEventListener('change',applyApiPreset);
for (const id of ['apiNewDomain','apiNewLevel']) $(id).addEventListener('change',async()=>{
  const domainId = $('apiNewDomain').value, level = $('apiNewLevel').value;
  try {
    await preloadApiCatalogue(domainId);
    if ($('apiNewDomain').value !== domainId || $('apiNewLevel').value !== level) return;
    fillPresetSelect($('apiNewPreset'),domainId,true,level); $('apiNewPreset').value = getApiExercises(domainId,level)[0]?.id || 'custom'; applyApiPreset();
  } catch (error) { toast(error.message); }
});
$('apiCreateForm').addEventListener('submit',async event=>{
  event.preventDefault();if(!initialized||live.active)return;
  try{
    await requireSharingPermission();
    const title=$('apiNewTitle').value.trim(),description=$('apiNewDescription').value.trim(),domainId=$('apiNewDomain').value,selected=getApiExercise($('apiNewPreset').value,domainId);
    const data=validateApiPayload({version:1,kind:'api-task',task:{id:uuid(),title,description,minutes:Number($('apiNewMinutes').value),exerciseId:selected&&description===selected.description?selected.id:null,domainId,...(getDomain(domainId)?.imported?{domainSnapshot:normalizeDomainSnapshot(getDomain(domainId))}:{}),level:$('apiNewLevel').value}});$('apiCreateDialog').close();await showShare(data,{created:true,autoCopy:true});
  }catch(error){toast(error.message);}
});
$('apiCopyBtn').addEventListener('click',()=>copyShareLink().catch(error=>toast(error.message)));
$('apiExportAnswerBtn').addEventListener('click',()=>download('api-lab-answer.json',JSON.stringify(payload(),null,2),'application/json;charset=utf-8'));
$('apiOpenTaskBtn').addEventListener('click',()=>{const url=$('apiShareUrl').value;if(url.startsWith(location.origin)){saveNow();location.href=url;}});
$('apiDownloadAnswerBtn').addEventListener('click',()=>{if(currentShare)download('api-lab-answer.json',JSON.stringify(currentShare,null,2),'application/json;charset=utf-8');});
$('apiDownloadBtn').addEventListener('click',()=>download(`openapi.${answer.format}`,$('apiSource').value,answer.format==='json'?'application/json;charset=utf-8':'application/yaml;charset=utf-8'));
$('apiImportBtn').addEventListener('click',()=>{if(!editable())return;$('apiFileInput').value='';$('apiFileInput').click();});
$('apiFileInput').addEventListener('change',event=>importFile(event.target.files[0]));
$('apiFormatSelect').addEventListener('change',()=>reformat($('apiFormatSelect').value));$('apiFormatBtn').addEventListener('click',()=>reformat());
$('apiInsertBtn').addEventListener('click',insertMethod);$('apiValidateBtn').addEventListener('click',parseNow);
$('apiHelpBtn').addEventListener('click',()=>dialog('apiHelpDialog'));
$('apiPreviewHelpBtn').addEventListener('click',()=>dialog('apiHelpDialog'));
$('apiUseExampleBtn').addEventListener('click',async()=>{
  if(!editable())return;$('apiHelpDialog').close();
  const session=answer,sessionStartedAt=answer.startedAt,sessionTaskId=task.id;
  if(!await confirmAction('Вставить учебный пример?','Текущий контракт будет заменён примером API задач. Это памятка по синтаксису.','Вставить'))return;
  if(!editable()||answer!==session||answer.startedAt!==sessionStartedAt||task.id!==sessionTaskId)return;
  $('apiSource').value=API_HELP_EXAMPLE;answer.format='yaml';updateControls();onEdit();
});
$('apiExpandBtn').addEventListener('click',()=>{const expanded=$('apiEditorPreview').classList.toggle('expanded');$('apiExpandBtn').setAttribute('aria-expanded',String(expanded));$('apiExpandBtn').textContent=expanded?'Показать редактор':'Развернуть';});
$('apiBriefToggle').addEventListener('click', () => { const visible = $('apiBrief').classList.toggle('visible'); $('apiBriefToggle').setAttribute('aria-expanded', String(visible)); });
$('apiAcceptConfirm').addEventListener('click',()=>resolveConfirm(true));$('apiCancelConfirm').addEventListener('click',()=>resolveConfirm(false));$('apiConfirmDialog').addEventListener('cancel',()=>resolveConfirm(false));
document.querySelectorAll('[data-api-close]').forEach(button=>button.addEventListener('click',()=>{const d=button.closest('dialog');if(d.id==='apiConfirmDialog')resolveConfirm(false);else d.close();}));
document.querySelectorAll('dialog').forEach(d=>d.addEventListener('click',event=>{
  if(event.target!==d)return;const rect=d.getBoundingClientRect();if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom){if(d.id==='apiConfirmDialog')resolveConfirm(false);else d.close();}
}));
window.addEventListener('pagehide',()=>{saveNow();clearTimeout(autoFormatTimer);clearTimeout(parseWatchdog);worker?.terminate();worker=null;});
window.addEventListener('hashchange',()=>{saveNow();location.reload();});
window.addEventListener('pageshow',event=>{if(event.persisted){parseNow();tick();}});
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')saveNow();else tick();});
let routeLoaded = false;
try { if(!await live.connectFromUrl())await loadRoute(); routeLoaded = true; }
catch(error) {
  if ([401,403].includes(error.status)) {
    const login = new URL('/learning', location.origin); login.searchParams.set('returnTo', location.pathname + location.search + location.hash); location.replace(login.href);
  }
  $('apiSaveStatus').textContent = error.message;
  $('apiModeBanner').hidden = false; $('apiModeBanner').textContent = error.message;
  for (const id of ['apiStartBtn','apiFinishBtn','apiResumeBtn','apiCreateBtn','apiQuickShareBtn','apiDownloadBtn']) $(id).disabled = true;
  toast(error.message);
}
if (routeLoaded) { initialized=true;applyTask();live.ready();setInterval(tick,1000); }

document.addEventListener('sharing-permissions', () => { if (initialized) updateControls(); });

import { compactLabHeader } from './compact-lab-header.js';
import './ui-affordances.js';
import './account-menu.js';
compactLabHeader();
import { DOMAINS, getDomain } from './domains.js';
import { MODULES, getExercises, getExercise, buildExercise, getLegacyStarter } from './assessment-catalog.js';
import { GRADES, isGrade, gradeTitle } from './grades.js';
import { EMPTY_BPMN_CANVAS, isUntouchedLabStarter } from './lab-defaults.js';
import { MAX_LAB_SOURCE, plain, parseData, formatData, formatMarkdown, inspectIntegration, validateMessage, inspectState, transitionState, statePlantUml, inspectMarkdown } from './lab-engines.js';
import { resolveDiagramFormat, formatPlantUml, inspectPlantUmlEnvelope } from './diagram-formats.js';
import { renderPlantUml, plantUmlAvailable, PLANTUML_UNAVAILABLE_MESSAGE } from './plantuml-renderer.js';
import { renderLegacyDiagram, formatLegacyDiagram, legacyDiagramHelp } from './legacy-mermaid.js';
import { SEQUENCE_HELP } from './sequence-lab.js';
import { ARCHITECTURE_HELP } from './architecture-syntax.js';
import { REASONING_LABS, REASONING_HELP, reasoningSection, inspectReasoningDocument } from './reasoning-labs.js';
import { requireSharingPermission } from './account-permissions.js';
import { P2_LABS, P2_HELP, getCustomerScenario, p2Section } from './p2-labs.js';
import { normalizeCustomerData, inspectP2Document, inspectDataFlow } from './p2-engines.js';
import { appendNeuralTurn, customerModelHistory, isNeuralTranscript } from './customer-transcript.js';
import { requestCustomerReply } from './customer-chat.js';
import { fetchLabExercises } from './lab-catalog-client.js';
import { resolveStageExercise } from './stage-exercise.js';
import { mountBrokerSimulator } from './broker-ui.js';
import { brokerHelp } from './broker-help.js';

import { bootstrapRuntimeCatalog } from './runtime-catalog.js';
await bootstrapRuntimeCatalog();
import { labAvailable } from './deployment-policy.js';

const $ = id => document.getElementById(id);
const supported = ['sequence', 'requirements', 'review', 'integration', 'state', 'bpmn', 'architecture', 'broker', ...REASONING_LABS, ...P2_LABS];
const isReasoning = () => REASONING_LABS.includes(lab);
const params = new URLSearchParams(location.search), embedded = params.get('embed') === '1';
document.body.classList.toggle('is-embedded', embedded);
let lab = supported.includes(params.get('lab')) ? params.get('lab') : 'sequence';
let domainId = params.get('domain') ?? 'bookstore';
let level = isGrade(params.get('level')) ? params.get('level') : 'middle';
let catalogRequest = 0, remoteExercises = null, catalogReady = embedded;
let exercise, frozenDomain = null, state = { source: '', notes: '', startedAt: null, finishedAt: null, data: {} };
let externalReadOnly = embedded, configured = false, applying = false, serverClockOffset = 0;
let bridgeDeadline = null, deadlineLocked = false, deadlineTimer;
let bridgeStage = '', bridgeAttempt = 0, saveTimer, renderTimer, toastTimer, renderVersion = 0;
let customerRequest = null, brokerController = null;
let integrationResult, stateResult, modeler, modelerLoading, modelerApplying = false, lastBpmnSource = null, bpmnDirty = false, changeSerial = 0;
let bpmnImportChain = Promise.resolve();
let diagramController = null, renderedDiagramVersion = 0;
let currentSimulation = { current: '', log: [] };
const dataFields = { labMessage: 'example', labScenarios: 'scenarios', labPatch: 'patch', labNfr: 'nfr', labAccess: 'access', labFlowSchema: 'flowSchema', labCustomerQuestion: 'customerQuestion' };
const moduleMeta = id => (Array.isArray(MODULES) ? MODULES.find(x => x.id === id) : MODULES[id]) || { id, title: `${id} Lab` };
const deadlineAt = () => embedded ? bridgeDeadline : P2_LABS.includes(lab) && state.startedAt != null && !exercise?.untimed ? state.startedAt + (Number(exercise?.minutes) || 20) * 60000 : null;
const timeExpired = () => deadlineAt() != null && state.startedAt != null && state.finishedAt == null && now() >= deadlineAt();
const editable = () => embedded ? configured && !externalReadOnly && state.startedAt != null && state.finishedAt == null && (bridgeDeadline == null || now() < bridgeDeadline) : !externalReadOnly && !!state.startedAt && !state.finishedAt && !timeExpired();
const now = () => Date.now() + serverClockOffset;
const node = (tag, cls, text) => { const el = document.createElement(tag); if (cls) el.className = cls; if (text !== undefined) el.textContent = String(text); return el; };
const option = (value, label) => { const el = node('option', '', label); el.value = value; return el; };
const clone = value => JSON.parse(JSON.stringify(value));
const diagramFormat = () => lab === 'data-flow' ? 'plantuml' : resolveDiagramFormat(lab, state.source, state.data);

function updateDiagramFormat() {
  if (!['sequence', 'architecture', 'data-flow'].includes(lab)) return;
  const format = diagramFormat();
  state.data.diagramFormat = format;
  $('labFileName').textContent = `${lab}.${format === 'plantuml' ? 'puml' : 'mmd'}`;
  $('labEditorTitle').textContent = format === 'plantuml' ? 'Код PlantUML' : 'Код Mermaid · сохранённый формат';
  $('labPreviewTitle').textContent = `${lab === 'data-flow' ? 'Поток данных' : lab === 'architecture' ? 'Архитектурная схема' : 'Диаграмма взаимодействий'} · ${format === 'plantuml' ? 'PlantUML' : 'Mermaid'}`;
}

function toast(message) { $('labToast').textContent = message; $('labToast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('labToast').hidden = true; }, 4500); }
function storageKey() { return `sa-lab:v2:${lab}:${domainId}:${exercise?.id || level}`; }
function post(type, data = {}) { if (embedded && parent !== window) parent.postMessage({ type, stageId: bridgeStage, attempt: bridgeAttempt, ...data }, location.origin); }
function getArtifact() {
  if (lab === 'customer') state.data.customer = normalizeCustomerData(state.data.customer, domainId, level);
  if (['sequence', 'architecture', 'data-flow'].includes(lab)) state.data.diagramFormat = diagramFormat();
  return { source: state.source, notes: state.notes, startedAt: state.startedAt, finishedAt: state.finishedAt, data: clone(state.data) };
}
function saveDraft() {
  clearTimeout(saveTimer);
  if (!exercise || (!embedded && !catalogReady)) return;
  if (!embedded) {
    try { localStorage.setItem(storageKey(), JSON.stringify({ version: 1, editorVersion: 2, lab, domainId, exerciseId: exercise.id, artifact: getArtifact(), savedAt: Date.now() })); $('labSaveState').textContent = 'Черновик сохранён на устройстве'; }
    catch { $('labSaveState').textContent = 'Не удалось сохранить. Скачайте ответ'; }
  } else $('labSaveState').textContent = externalReadOnly ? 'Режим просмотра' : 'Изменения передаются в сессию';
  if (!applying && (!embedded || editable())) post('lab:change', { artifact: getArtifact() });
}
function changed({ render = true } = {}) {
  if (applying) return;
  changeSerial++;
  clearTimeout(saveTimer); saveTimer = setTimeout(saveDraft, 220);
  if (render) scheduleRender();
  updateCodeInfo();
}
function scheduleRender(delay = 450) {
  clearTimeout(renderTimer); renderVersion++; diagramController?.abort();
  $('labExportSvg').disabled = true;
  renderTimer = setTimeout(() => renderPreview(), delay);
}
function setSource(value, { notify = false } = {}) { state.source = String(value ?? '').slice(0, MAX_LAB_SOURCE); $('labSource').value = state.source; updateCodeInfo(); if (notify) changed(); else scheduleRender(0); brokerController?.render(); }
function updateCodeInfo() { const count = state.source.split('\n').length; $('labCodeInfo').textContent = `${count} строк · ${state.source.length} символов`; $('labLineNumbers').textContent = Array.from({ length: Math.min(count, 5000) }, (_, i) => i + 1).join('\n'); $('labLineNumbers').style.transform = `translateY(-${$('labSource').scrollTop}px)`; updateDiagramFormat(); }
function applyArtifact(artifact, { quiet = true } = {}) {
  const a = plain(artifact) ? artifact : {};
  const customer = lab === 'customer' ? normalizeCustomerData(a.data?.customer, domainId, level) : null;
  customerRequest?.controller.abort(); customerRequest = null;
  applying = true;
  state = { source: typeof a.source === 'string' ? a.source.slice(0, MAX_LAB_SOURCE) : '', notes: typeof a.notes === 'string' ? a.notes.slice(0, 12000) : '', startedAt: Number.isFinite(a.startedAt) ? a.startedAt : null, finishedAt: Number.isFinite(a.finishedAt) ? a.finishedAt : null, data: plain(a.data) ? clone(a.data) : {} };
  for (const [id, key] of Object.entries(dataFields)) $(id).value = typeof state.data[key] === 'string' ? state.data[key] : '';
  $('labNotes').value = state.notes;
  if (lab === 'customer') { state.data.customer = customer; renderCustomer(); }
  setSource(state.source);
  applying = false;
  updateLocks(); tick();
  if (!quiet) changed();
}

function fillExercises(requestedId, snapshot) {
  const requested = snapshot || ((!embedded && remoteExercises) ? remoteExercises.find(item => item.id === requestedId) : getExercise(lab, domainId, requestedId));
  if (isGrade(requested?.level)) level = requested.level;
  const all = (!embedded && remoteExercises ? remoteExercises : getExercises(lab, domainId)).filter(item => item.level === level);
  const items = requested && !all.some(item => item.id === requested.id) ? [requested, ...all] : all;
  $('labExercise').replaceChildren(...items.map(item => option(item.id, item.title)));
  exercise = requested || items[0];
  if (!exercise) throw new Error('Нет доступного задания для выбранной области и грейда.');
  $('labExercise').value = exercise.id;
  if (isGrade(exercise.level)) { level = exercise.level; $('labLevel').value = level; }
}
function updateTask() {
  const meta = moduleMeta(lab), domain = frozenDomain || getDomain(domainId);
  if (!domain || !exercise) throw new Error('Предметная область или задание недоступны.');
  if (lab !== 'broker' && brokerController) { brokerController.dispose(); brokerController = null; }
  $('labModule').value = lab; $('labDomain').value = domainId; $('labLevel').value = level;
  $('labNavCurrent').textContent = meta.title;
  $('labKind').textContent = meta.title + ' · ' + gradeTitle(level); $('labTitle').textContent = exercise.title;
  $('labGradeDescription').textContent = GRADES.find(grade => grade.id === level)?.description || '';
  $('labDescription').textContent = exercise.description; $('labDuration').textContent = exercise.untimed ? 'Без ограничения времени' : `${exercise.minutes} мин`;
  $('labDomainDescription').textContent = domain.summary;
  $('labDomainRules').replaceChildren(...domain.rules.map(rule => node('li', '', rule)));
  $('labChecklist').replaceChildren(...(exercise.checklist || []).map(item => node('li', '', item)));
  $('labEmbeddedDomainTitle').textContent = domain.title;
  $('labEmbeddedDomainDescription').textContent = domain.summary;
  $('labEmbeddedDomainRules').replaceChildren(...domain.rules.map(rule => node('li', '', rule)));
  $('labEmbeddedChecklist').replaceChildren(...(exercise.checklist || []).map(item => node('li', '', item)));
  $('labChangeRequest').textContent = exercise.changeRequest || 'Обсудите, как решение изменится при росте нагрузки и отказе одной зависимости.';
  $('labCaseMaterials').hidden = !(isReasoning() || ['observability', 'data-flow'].includes(lab));
  $('labCustomerTools').hidden = lab !== 'customer';
  $('labFlowTools').hidden = lab !== 'data-flow';
  if (lab === 'customer') renderCustomer();
  $('labCaseMaterialsList').replaceChildren(...(exercise.caseMaterials || []).map(material => {
    const details = node('details', 'sa-case-material'); details.open = true;
    details.append(node('summary', '', material.title), node('pre', '', material.source));
    return details;
  }));
  document.title = `${meta.title} — ${domain.title}`;
  const labels = {
    sequence: ['sequence.puml', 'Код PlantUML', 'Диаграмма взаимодействий · PlantUML'],
    requirements: ['requirements.md', 'Требования и сценарии', 'Документ'],
    review: ['review.md', 'Проблемы, последствия, исправления', 'Материалы для ревью'],
    integration: ['asyncapi.yaml', 'Контракт AsyncAPI 3', 'Каналы и сообщения'],
    broker: ['broker.json', 'Состояние симуляции · JSON', 'Kafka и RabbitMQ · учебный симулятор'],
    state: ['states.json', 'Состояния и переходы · JSON', 'Жизненный цикл · PlantUML'],
    bpmn: ['process.bpmn', 'BPMN XML', 'Процесс · визуальный редактор'],
    architecture: ['architecture.puml', 'Код PlantUML', 'Архитектурная схема · PlantUML'],
    debug: ['investigation.md', 'Факты, гипотезы и проверки', 'Документ расследования'],
    'test-design': ['test-cases.md', 'Тест-кейсы и покрытие правил', 'Документ тест-дизайна'],
    'change-impact': ['change-impact.md', 'Матрица влияния и внедрение', 'Документ анализа изменений'],
    customer: ['customer-requirements.md', 'Подтверждённые правила и критерии приёмки', 'Итог разговора'],
    observability: ['observability.md', 'Свидетельства, гипотезы и сигналы', 'Анализ наблюдений'],
    'data-flow': ['data-flow.puml', 'Код PlantUML', 'Поток данных · PlantUML'],
  }[lab];
  $('labFileName').textContent = labels[0]; $('labEditorTitle').textContent = labels[1]; $('labPreviewTitle').textContent = labels[2];
  $('labIntegrationTools').hidden = lab !== 'integration'; $('labStateTools').hidden = lab !== 'state'; $('labReviewTools').hidden = lab !== 'review';
  $('labSection').hidden = !['requirements', 'review', 'customer', 'observability', ...REASONING_LABS].includes(lab); $('labFit').hidden = lab !== 'bpmn'; $('labExportSvg').hidden = !['sequence', 'state', 'bpmn', 'architecture', 'data-flow'].includes(lab);
  $('labSection').textContent = lab === 'test-design' ? 'Добавить кейс' : 'Добавить раздел';
  $('labEditors').classList.toggle('sa-bpmn-source', lab === 'bpmn');
  $('labBpmn').hidden = lab !== 'bpmn'; $('labPreview').hidden = lab === 'bpmn';
  if (lab !== 'bpmn' && modeler) { modeler.destroy(); modeler = null; lastBpmnSource = null; bpmnDirty = false; }
  integrationResult = null; stateResult = null;
}
async function openExercise(requestedId, { restore = true } = {}) {
  const request = ++catalogRequest;
  if (!embedded) {
    clearTimeout(saveTimer); clearTimeout(renderTimer); diagramController?.abort();
    const requested = getExercise(lab, domainId, requestedId);
    if (requested) level = requested.level;
    catalogReady = false; externalReadOnly = true; remoteExercises = null; updateLocks();
    $('labSaveState').textContent = 'Загружаем задания…';
    try {
      const items = await fetchLabExercises(lab, { domainId, grade: level });
      if (request !== catalogRequest) return;
      if (!Array.isArray(items) || !items.length) throw new Error('В каталоге нет заданий для выбранного уровня.');
      if (requestedId && !items.some(item => item.id === requestedId)) throw new Error('Задание скрыто или больше недоступно для нового выбора. Сохранённые работы доступны в учебном разделе.');
      remoteExercises = items; catalogReady = true; externalReadOnly = false;
    } catch (error) {
      if (request !== catalogRequest) return;
      $('labSaveState').textContent = 'Каталог недоступен';
      $('labTitle').textContent = 'Не удалось открыть задание';
      $('labDescription').textContent = error.message || 'Проверьте вход в аккаунт и обновите страницу.';
      $('labExercise').replaceChildren(option('', 'Нет доступного задания'));
      diagnostics([error.message || 'Каталог недоступен.']); updateLocks(); return;
    }
  }
  fillExercises(requestedId); updateTask();
  let artifact = null, editorVersion = 0, draftStorageUnavailable = false;
  if (restore && !embedded) {
    let raw;
    try { raw = localStorage.getItem(storageKey()); } catch { draftStorageUnavailable = true; }
    try {
      if (raw?.length < 500000) { const saved = JSON.parse(raw); if (saved?.lab === lab && saved.domainId === domainId && saved.exerciseId === exercise.id) { artifact = saved.artifact; editorVersion = saved.editorVersion || 0; } }
    } catch { /* Corrupt drafts do not prevent opening a new exercise. */ }
  }
  if (isUntouchedLabStarter(artifact, getLegacyStarter(lab, domainId, exercise.id), editorVersion)) artifact = null;
  applyArtifact(artifact ?? ((lab === 'broker' || exercise.id.startsWith('custom-')) ? { source: exercise.starter } : null));
  if (!embedded) $('labSaveState').textContent = draftStorageUnavailable ? 'Задание загружено; сохранение на устройстве недоступно' : plain(artifact) ? 'Черновик восстановлен' : 'Задание загружено';
  if (!embedded) { const url = new URL(location.href); url.searchParams.set('lab', lab); url.searchParams.set('domain', domainId); url.searchParams.set('level', level); url.searchParams.set('exercise', exercise.id); history.replaceState(null, '', url); }
}
function tick() {
  const total = (Number(exercise?.minutes) || 20) * 60000;
  const elapsed = state.startedAt ? Math.max(0, (state.finishedAt || now()) - state.startedAt) : 0;
  const remaining = Math.ceil(Math.max(0, embedded && bridgeDeadline != null && state.startedAt ? bridgeDeadline - (state.finishedAt || now()) : total - elapsed) / 1000);
  const locked = timeExpired();
  if (locked !== deadlineLocked) { deadlineLocked = locked; updateLocks(); }
  const shown = exercise?.untimed ? Math.floor(elapsed / 1000) : remaining;
  $('labTimer').textContent = `${Math.floor(shown / 60).toString().padStart(2, '0')}:${(shown % 60).toString().padStart(2, '0')}`;
  $('labTimer').classList.toggle('urgent', !exercise?.untimed && remaining < 120 && !!state.startedAt && !state.finishedAt);
  if (remaining === 0 && state.startedAt && !state.finishedAt && !embedded && !P2_LABS.includes(lab)) $('labMode').textContent = 'Время задания вышло. Можно завершить ответ или продолжить обсуждение; редактор остаётся доступен.';
}
function updateLocks() {
  const canEdit = editable();
  brokerController?.render();
  if (!canEdit && customerRequest) customerRequest.controller.abort();
  for (const id of ['labSource', 'labNotes', ...Object.keys(dataFields)]) $(id).readOnly = !canEdit;
  for (const id of ['labFormat', 'labImport', 'labSection', 'labValidateMessage']) $(id).disabled = !canEdit;
  $('labCustomerAsk').disabled = !labAvailable('customer') || !canEdit || !!customerRequest || (state.data.customer?.turns?.length || 0) >= 40;
  $('labCustomerAsk').textContent = customerRequest ? 'Заказчик отвечает…' : 'Отправить';
  $('labCustomerTranscript').setAttribute('aria-busy', String(!!customerRequest));
  for (const button of $('labCustomerTopics').querySelectorAll('button')) button.disabled = !labAvailable('customer') || !canEdit || !!customerRequest || (state.data.customer?.turns?.length || 0) >= 40;
  $('labFlowValidate').disabled = !canEdit; $('labFlowFormat').disabled = !canEdit;
  $('labMessageSchema').disabled = !canEdit; $('labAutoformat').disabled = !canEdit;
  for (const id of ['labModule', 'labDomain', 'labLevel', 'labExercise']) $(id).disabled = embedded || !!state.startedAt;
  $('labStart').hidden = !!state.startedAt; $('labStart').disabled = externalReadOnly;
  for (const id of ['labExport','labExportSource','labPrint','labShare']) $(id).disabled = !embedded && !catalogReady;
  $('labReset').disabled = externalReadOnly || !state.startedAt; $('labFinish').disabled = externalReadOnly || !state.startedAt || !!state.finishedAt;
  $('labResume').hidden = !state.finishedAt; $('labResume').disabled = externalReadOnly;
  $('labBpmn').classList.toggle('is-readonly', !canEdit);
  if (!canEdit && modeler) {
    for (const [service, method] of [['directEditing', 'cancel'], ['dragging', 'cancel'], ['contextPad', 'close'], ['popupMenu', 'close']]) {
      try { modeler.get(service, false)?.[method]?.(); } catch { /* An already closed editing gesture needs no cleanup. */ }
    }
  }
  $('labMode').classList.toggle('finished', !!state.finishedAt);
  $('labMode').textContent = embedded ? (!configured ? 'Подключение к этапу собеседования…' : canEdit ? 'Этап запущен. Изменения передаются интервьюеру.' : state.finishedAt ? 'Этап завершён. Решение открыто для просмотра.' : deadlineLocked ? 'Время задания вышло. Ввод заблокирован до продления интервьюером.' : 'Режим просмотра. Редактирование доступно кандидату после запуска этапа.') : state.finishedAt ? 'Задание завершено. Ответ сохранён. Можно скачать его или продолжить работу.' : deadlineLocked ? 'Время задания вышло. Ввод заблокирован; завершите и скачайте ответ.' : canEdit ? 'Задание начато. Изменения сохраняются в этом браузере.' : 'Изучите условие. Редактор откроется после нажатия «Начать задание».';
  if (!embedded && !catalogReady) $('labMode').textContent = 'Задание недоступно. Выберите другую лабораторию, предметную область или грейд. Сохранённые работы остаются в учебном разделе.';
  for (const button of $('labStateEvents').querySelectorAll('button')) button.disabled = !canEdit || !stateResult || !!stateResult.errors.length;
  for (const checkbox of $('labGuardOptions').querySelectorAll('input')) checkbox.disabled = !canEdit;
  $('labSimulationReset').disabled = !canEdit;
}
function renderCustomer() {
  const scenario = getCustomerScenario(domainId, level);
  if (!scenario) return;
  const data = normalizeCustomerData(state.data.customer, domainId, level);
  $('labCustomerIntroduction').textContent = exercise?.customerIntroduction || scenario.introduction;
  $('labCustomerCount').textContent = `${data.turns.length} / 40 вопросов`;
  $('labCustomerTopics').replaceChildren(...scenario.topics.map(topic => {
    const asked = data.turns.some(turn => turn.topicId === topic.id);
    const button = node('button', 'button outline', `${asked ? '✓ ' : ''}${topic.title}`);
    button.type = 'button'; button.dataset.topic = topic.id;
    button.disabled = !labAvailable('customer') || !editable() || !!customerRequest || data.turns.length >= 40;
    button.addEventListener('click', () => submitCustomer(topic.id)); return button;
  }));
  $('labCustomerTranscript').replaceChildren(...(data.turns.length ? data.turns.map(turn => {
    const item = node('li');
    item.append(node('strong', '', `Q${turn.id} · Вы`), node('p', '', turn.question), node('span', 'p2-answer-label', isNeuralTranscript(data) && turn.provider === 'ollama' ? 'Заказчик · локальная нейросеть' : 'Прежний учебный сценарий'), node('p', '', turn.answer));
    return item;
  }) : [node('li', 'sa-secondary', 'После старта задайте заказчику вопрос. Весь диалог сохраняется вместе с решением.')]));
  const revealed = scenario.topics.filter(topic => data.turns.some(turn => turn.topicId === topic.id));
  $('labCustomerFactsCount').textContent = isNeuralTranscript(data) ? `Ссылки на ответы: ${data.turns.length}` : `Факты прежнего сценария: ${data.confirmedFactIds.length}`;
  $('labCustomerFacts').replaceChildren(...(isNeuralTranscript(data) ? data.turns.map(turn => node('li', '', `Q${turn.id}: ${turn.question}`)) : revealed.map(topic => { const turn = data.turns.find(turn => turn.topicId === topic.id); return node('li', '', `Q${turn.id} · ${topic.title}: ${topic.answer}`); })));
  $('labCustomerModel').textContent = !labAvailable('customer') ? 'Нейросеть отключена в этом пилоте · сохранённый диалог доступен для просмотра' : data.model ? 'Локальная нейросеть · ' + data.model : 'Локальная нейросеть · диалог сохраняется вместе с решением';
}
async function submitCustomer(topicId) {
  if (!labAvailable('customer')) { $('labCustomerStatus').textContent = 'Нейросеть отключена в этом пилоте. Сохранённое решение доступно для просмотра.'; return; }
  if (!editable() || lab !== 'customer' || customerRequest) return;
  const scenario = getCustomerScenario(domainId, level);
  const question = topicId ? scenario.topics.find(topic => topic.id === topicId)?.question : $('labCustomerQuestion').value.trim();
  if (!question || question.length > 1200) { $('labCustomerStatus').textContent = 'Введите вопрос длиной от 1 до 1200 символов.'; return; }
  const current = normalizeCustomerData(state.data.customer, domainId, level);
  if (current.turns.length >= 40) { $('labCustomerStatus').textContent = 'Достигнут лимит 40 вопросов. Скачайте ответ или начните новую попытку.'; return; }
  const request = { controller: new AbortController(), lab, domainId, exerciseId: exercise.id, startedAt: state.startedAt, stageId: bridgeStage, attempt: bridgeAttempt };
  customerRequest = request; updateLocks();
  $('labCustomerStatus').textContent = 'Заказчик обдумывает вопрос…';
  try {
    const reply = await requestCustomerReply({ domainId, exerciseId: exercise.id, message: question, history: customerModelHistory(current) }, { stageId: bridgeStage, attempt: bridgeAttempt, signal: request.controller.signal });
    if (customerRequest !== request || request.controller.signal.aborted || !editable() || lab !== request.lab || domainId !== request.domainId || exercise.id !== request.exerciseId || state.startedAt !== request.startedAt || bridgeStage !== request.stageId || bridgeAttempt !== request.attempt) return;
    state.data.customer = appendNeuralTurn(normalizeCustomerData(state.data.customer, domainId, level), reply, { domainId, grade: level, question, topicId });
    if (!topicId && $('labCustomerQuestion').value.trim() === question) { state.data.customerQuestion = ''; $('labCustomerQuestion').value = ''; }
    renderCustomer(); changed(); saveDraft();
    $('labCustomerStatus').textContent = `Q${state.data.customer.turns.at(-1).id}: ответ получен. Диалог входит в сохраняемое решение.`;
    $('labCustomerTranscript').lastElementChild?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch (error) {
    if (customerRequest === request) $('labCustomerStatus').textContent = !editable() ? 'Ввод закрыт. Запрос к заказчику отменён; вопрос остался в черновике.' : error.message || 'Не удалось подключиться к локальной модели.';
  } finally { if (customerRequest === request) { customerRequest = null; updateLocks(); } }
}
function validateFlow() {
  const result = inspectDataFlow(state.data.flowSchema || '', state.source);
  $('labFlowResult').replaceChildren(...(result.errors.length ? result.errors.slice(0, 20).map(message => node('p', 'sa-error', message)) : [node('p', 'sa-valid', `Структура связана: ${result.nodes.length} узлов · ${result.edges.length} потоков. Проверьте бизнес-смысл по F1–F3.`)]), ...result.warnings.slice(0, 12).map(message => node('p', 'sa-warning', message)));
  return result;
}
function start() { if (embedded || externalReadOnly) return; if (!state.startedAt) state.startedAt = now(); state.finishedAt = null; updateLocks(); tick(); changed({ render: false }); $('labSource').focus(); }
function finish() { if (embedded || externalReadOnly || !state.startedAt || state.finishedAt) return; state.finishedAt = now(); updateLocks(); tick(); changed({ render: false }); saveDraft(); toast('Задание завершено. Ответ можно скачать.'); }
function reset() { if (embedded || externalReadOnly) return; state.startedAt = null; state.finishedAt = null; updateLocks(); tick(); changed({ render: false }); toast('Время сброшено. Решение сохранено; редактор откроется после нового старта.'); }
function setReadOnly(value) { externalReadOnly = !!value; updateLocks(); }

function diagnostics(errors = [], warnings = [], success = 'Структура читается. Обсудите полноту решения с интервьюером.') {
  const elements = [];
  if (!errors.length) elements.push(node('p', 'sa-valid', success));
  elements.push(...errors.slice(0, 30).map(t => node('p', 'sa-error', `Ошибка: ${t}`)), ...warnings.slice(0, 12).map(t => node('p', 'sa-warning', t)));
  $('labValidation').replaceChildren(...elements);
}
function markdown(source, target) {
  const wrap = node('div', 'sa-document'), lines = source.split('\n'); let code = null, list = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) { if (code) { wrap.append(node('pre', '', code.join('\n'))); code = null; } else code = []; list = null; continue; }
    if (code) { code.push(line); continue; }
    if (!line.trim()) { list = null; continue; }
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) { wrap.append(node(`h${heading[1].length}`, '', heading[2])); list = null; continue; }
    if (line.includes('|') && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] || '')) {
      const table = node('table'); const parseCells = text => text.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(x => x.trim());
      const header = node('tr'); header.append(...parseCells(line).map(x => node('th', '', x))); const thead = node('thead'); thead.append(header); table.append(thead); i++;
      const tbody = node('tbody'); while (i + 1 < lines.length && lines[i + 1].includes('|') && lines[i + 1].trim()) { const row = node('tr'); row.append(...parseCells(lines[++i]).map(x => node('td', '', x))); tbody.append(row); } table.append(tbody); wrap.append(table); list = null; continue;
    }
    const li = line.match(/^\s*(?:[-*]|\d+\.)\s+(.+)$/);
    if (li) { if (!list) { list = node(/^\s*\d/.test(line) ? 'ol' : 'ul'); wrap.append(list); } list.append(node('li', '', li[1])); continue; }
    list = null; wrap.append(node('p', '', line));
  }
  if (code) wrap.append(node('pre', '', code.join('\n')));
  if (!wrap.childNodes.length) wrap.append(node('p', '', 'Напишите решение в редакторе. Здесь появится документ.'));
  target.append(wrap);
}
function cleanSvg(svgText) {
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  if (doc.querySelector('parsererror') || doc.documentElement.localName !== 'svg') throw new Error('Не удалось прочитать SVG.');
  for (const el of doc.querySelectorAll('script,foreignObject,iframe,object,embed')) el.remove();
  for (const el of doc.querySelectorAll('*')) for (const attr of [...el.attributes]) {
    // PlantUML's built-in C4 icons are small raster sprites. Allow only PNG data
    // with its file signature; SVG data URLs and external images remain blocked.
    const localPng = el.localName === 'image' && /href$/i.test(attr.name) && attr.value.length < 1500000 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(attr.value);
    if (/^on/i.test(attr.name) || (/href$/i.test(attr.name) && !attr.value.startsWith('#') && !localPng) || /(?:javascript:|https?:|@import)/i.test(attr.value) || (attr.name === 'style' && /url\(\s*["']?(?!#)/i.test(attr.value))) el.removeAttributeNode(attr);
  }
  for (const style of doc.querySelectorAll('style')) if (/@import|url\(\s*["']?(?!#)/i.test(style.textContent)) style.remove();
  return document.importNode(doc.documentElement, true);
}
function unavailableDiagramPreview({ errors = [], warnings = [] } = {}) {
  const message = PLANTUML_UNAVAILABLE_MESSAGE + (['sequence', 'architecture'].includes(lab) ? ' Для предпросмотра можно использовать Mermaid.' : '');
  $('labPreview').replaceChildren(node('p', 'sa-secondary', message));
  $('labPreview').classList.remove('has-diagram');
  $('labExportSvg').disabled = true;
  renderedDiagramVersion = 0;
  diagnostics(errors, [...warnings, message], 'Исходный код и комментарии доступны для работы.');
}
async function diagram(source, version, format = diagramFormat()) {
  if (!source.trim()) { $('labPreview').replaceChildren(node('div', 'sa-empty', 'Опишите участников и связи. Диаграмма появится рядом с кодом.')); return; }
  if (source.length > 50000 || source.split('\n').length > 1200) throw new Error('Диаграмма ограничена 50 000 символами и 1200 строками.');
  let result;
  if (format === 'plantuml') {
    const envelope = inspectPlantUmlEnvelope(source);
    if (envelope.errors.length) throw new Error(envelope.errors.join(' '));
    result = await renderPlantUml(source, { signal: diagramController?.signal, dark: document.documentElement.dataset.theme === 'dark' });
  } else {
    result = await renderLegacyDiagram(lab, source, `sa_diagram_${version}_${Date.now()}`, { dark: document.documentElement.dataset.theme === 'dark' });
  }
  if (version !== renderVersion) return;
  $('labPreview').replaceChildren(cleanSvg(result.svg)); $('labPreview').classList.add('has-diagram');
  renderedDiagramVersion = version; $('labExportSvg').disabled = false;
}
function renderIntegration(result) {
  const mount = $('labPreview'); mount.replaceChildren(); mount.classList.remove('has-diagram');
  const title = node('h2', '', result.spec?.info?.title || 'Контракт сообщений'); mount.append(title);
  const group = node('div', 'sa-contract-group'); group.append(node('h3', '', 'Операции'));
  if (!result.operations.length) group.append(node('p', 'sa-secondary', 'Добавьте operations с action: send или receive и ссылкой на канал.'));
  for (const operation of result.operations) { const card = node('div', 'sa-contract-card'); card.append(node('strong', '', `${operation.action || '?'} · ${operation.id}`), node('p', '', `Канал: ${operation.address}`)); if (operation.summary) card.append(node('p', '', operation.summary)); group.append(card); } mount.append(group);
  const messageGroup = node('div', 'sa-contract-group'); messageGroup.append(node('h3', '', 'Сообщения'));
  for (const message of result.messages) { const details = node('details', 'sa-contract-card'); details.append(node('summary', '', `${message.channelAddress || message.channelId} · ${message.title}`), node('pre', '', JSON.stringify(message.payload ?? {}, null, 2))); messageGroup.append(details); } mount.append(messageGroup);
  const selected = $('labMessageSchema').value || state.data.messageId;
  $('labMessageSchema').replaceChildren(...result.messages.map(message => option(message.id, `${message.title} · ${message.channelId}`)));
  if (result.messages.some(message => message.id === selected)) $('labMessageSchema').value = selected;
  if (!result.messages.length) $('labMessageSchema').append(option('', 'Сначала опишите сообщение с payload'));
}
function renderStateTools(result) {
  const model = result.model, simulation = plain(state.data.simulation) ? clone(state.data.simulation) : { current: model.initial, log: [] };
  if (!model.states.some(s => s.id === simulation.current)) simulation.current = model.initial;
  if (!Array.isArray(simulation.log)) simulation.log = [];
  currentSimulation = simulation;
  const name = model.states.find(s => s.id === simulation.current)?.label || simulation.current || '—';
  $('labStateCurrent').textContent = `Текущее состояние: ${name}`;
  const guardChecked = new Set([...$('labGuardOptions').querySelectorAll('input:checked')].map(input => input.value));
  const guards = [...new Set(model.transitions.filter(t => t.from === simulation.current).map(t => t.guard).filter(Boolean))];
  $('labGuardOptions').replaceChildren(...guards.map(guard => { const label = node('label'), box = node('input'); box.type = 'checkbox'; box.value = guard; box.checked = guardChecked.has(guard); box.disabled = !editable(); label.append(box, node('span', '', guard)); return label; }));
  const events = [...new Set(model.transitions.map(t => t.event).filter(Boolean))];
  $('labStateEvents').replaceChildren(...events.map(event => { const button = node('button', 'button outline', event); button.type = 'button'; button.disabled = !editable() || !!result.errors.length; button.addEventListener('click', () => simulate(event)); return button; }));
  if (!events.length) $('labStateEvents').append(node('p', 'sa-secondary', 'Добавьте переходы с event, чтобы запустить симуляцию.'));
  $('labStateLog').replaceChildren(...simulation.log.slice(-40).map(item => node('li', '', typeof item === 'string' ? item : String(item))));
}
function simulate(event) {
  if (!editable() || !stateResult || stateResult.errors.length) return;
  const simulation = clone(currentSimulation), guards = [...$('labGuardOptions').querySelectorAll('input:checked')].map(input => input.value);
  const outcome = transitionState(stateResult.model, simulation.current, event, guards);
  if (outcome.error) { $('labStateResult').textContent = outcome.error; simulation.log.push(`${simulation.current} + ${event}: отказ — ${outcome.error}`); }
  else { const previous = simulation.current; simulation.current = outcome.state; $('labStateResult').textContent = `Переход выполнен.${outcome.action ? ` Действие: ${outcome.action}` : ''}`; simulation.log.push(`${previous} + ${event} → ${outcome.state}${outcome.action ? ` · ${outcome.action}` : ''}`); }
  simulation.log = simulation.log.slice(-40); state.data.simulation = simulation; renderStateTools(stateResult); changed();
}
async function getModeler() {
  if (modeler) return modeler;
  if (modelerLoading) return modelerLoading;
  modelerLoading = (async () => {
    if (!globalThis.BpmnJS) await new Promise((resolve, reject) => { const script = document.createElement('script'); script.src = new URL('./vendor/bpmn/bpmn-modeler.js',import.meta.url).href; script.onload = resolve; script.onerror = () => reject(new Error('Не удалось загрузить BPMN-редактор.')); document.head.append(script); });
    if (lab !== 'bpmn') return null;
    modeler = new globalThis.BpmnJS({ container: $('labBpmn') });
    modeler.get('eventBus').on('commandStack.preExecute', 2000, () => { if (!modelerApplying && !editable()) throw new Error('Сначала начните задание.'); });
    modeler.on('commandStack.changed', async () => {
      if (modelerApplying || !editable() || !modeler) return;
      bpmnDirty = true;
      const current = modeler, serial = ++changeSerial;
      try { const { xml } = await current.saveXML({ format: true }); if (current !== modeler || serial !== changeSerial) return; lastBpmnSource = xml; setSource(xml); changed({ render: false }); diagnostics([], [], 'BPMN-модель обновлена. Сохраняются элементы и расположение.'); }
      catch (error) { diagnostics([error.message]); }
    });
    return modeler;
  })().finally(() => { modelerLoading = null; });
  return modelerLoading;
}
async function renderBpmn(version) {
  const current = await getModeler(); if (!current || version !== renderVersion) return;
  const source = state.source;
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error('DOCTYPE и внешние сущности XML не поддерживаются.');
  if (source === lastBpmnSource) return;
  const work = bpmnImportChain.catch(() => {}).then(async () => {
    if (version !== renderVersion || current !== modeler) return;
    modelerApplying = true;
    try { const { warnings } = await current.importXML(source.trim() ? source : EMPTY_BPMN_CANVAS); if (version !== renderVersion || current !== modeler) return; lastBpmnSource = source; bpmnDirty = false; current.get('canvas').zoom('fit-viewport'); diagnostics([], warnings.slice(0, 12).map(w => String(w.message)), source.trim() ? 'BPMN 2.0 загружен. После старта можно добавлять элементы на поле.' : 'Пустое поле BPMN. После старта добавьте первый элемент из палитры; XML появится после вашего действия.'); }
    finally { modelerApplying = false; }
  });
  bpmnImportChain = work;
  return work;
}
async function renderPreview() {
  clearTimeout(renderTimer); diagramController?.abort(); diagramController = new AbortController(); const version = ++renderVersion;
  $('labExportSvg').disabled = true;
  try {
    if (lab === 'broker') {
      if (!brokerController) brokerController = mountBrokerSimulator($('labPreview'), { getSource: () => state.source, setSource: next => setSource(next, { notify: true }), isLocked: () => !editable(), getContextKey: () => JSON.stringify([domainId, exercise?.id, bridgeStage, bridgeAttempt]) });
      brokerController.render(); diagnostics([], [], 'Учебная симуляция доставки сообщений. Изменения и журнал сохраняются вместе с решением.'); return;
    }
    if (lab === 'bpmn') { await renderBpmn(version); if (version === renderVersion) $('labExportSvg').disabled = !modeler; return; }
    $('labPreview').classList.remove('has-diagram');
    const previewUnavailable = !plantUmlAvailable() && (lab === 'state' || ['sequence', 'architecture', 'data-flow'].includes(lab) && diagramFormat() === 'plantuml');
    if (previewUnavailable && lab !== 'state') {
      const result = lab === 'data-flow' && state.source.trim() ? validateFlow() : {};
      unavailableDiagramPreview(result);
      return;
    }
    if (!state.source.trim() && lab !== 'review') {
      $('labPreview').replaceChildren(node('p', 'sa-secondary', 'Здесь появится ваше решение. Начните задание и введите код или текст; примеры доступны в справке.'));
      if (lab === 'state') { stateResult = null; renderStateTools({ model: { initial: '', states: [], transitions: [] }, errors: [] }); }
      if (lab === 'integration') { integrationResult = null; $('labMessageSchema').replaceChildren(option('', 'Сначала опишите сообщение с payload')); $('labMessageResult').replaceChildren(); }
      if (previewUnavailable) { unavailableDiagramPreview(); return; }
      diagnostics([], [], 'Редактор пуст. Решение ещё не введено.'); return;
    }
    if (['sequence', 'architecture', 'data-flow'].includes(lab)) {
      $('labPreview').replaceChildren(node('p', 'sa-secondary', 'Строим диаграмму…'));
      $('labPreview').setAttribute('aria-busy', 'true');
      diagnostics([], [], 'Проверяем код и строим диаграмму…');
      await diagram(state.source, version, lab === 'data-flow' ? 'plantuml' : diagramFormat());
      if (version === renderVersion && lab === 'data-flow') { const result = validateFlow(); diagnostics(result.errors, result.warnings, 'PlantUML построен; JSON-схема и связи согласованы. Бизнес-смысл оценивается отдельно.'); }
      else if (version === renderVersion) diagnostics([], [], `${diagramFormat() === 'plantuml' ? 'PlantUML' : 'Mermaid'}: диаграмма построена. Проверьте сценарии и ответственность участников.`);
    }
    else if (['requirements', 'review', 'customer', 'observability', ...REASONING_LABS].includes(lab)) {
      $('labPreview').replaceChildren();
      if (lab === 'review') {
        $('labPreview').append(node('span', 'sa-review-label', 'Исходные материалы · содержат ошибки для анализа'));
        for (const material of exercise.reviewMaterials || []) { const details = node('details', 'sa-review-material'); details.open = true; details.append(node('summary', '', material.title), node('pre', '', material.source)); $('labPreview').append(details); }
        $('labPreview').append(node('h3', '', 'Ваше ревью'));
      }
      markdown(state.source, $('labPreview'));
      const result = ['customer', 'observability'].includes(lab) ? inspectP2Document(state.source, lab, exercise, state.data.customer) : isReasoning() ? inspectReasoningDocument(state.source, lab) : inspectMarkdown(state.source, lab);
      diagnostics([], state.source.trim() ? result.warnings : [], state.source.trim() ? `${result.headings.length} разделов · ${result.words} слов. Подсказки проверяют наличие тем по словам; правильность решения оценивает интервьюер.` : 'Материалы для анализа открыты. Введите свои замечания после начала задания.');
    } else if (lab === 'integration') { integrationResult = inspectIntegration(state.source); renderIntegration(integrationResult); diagnostics(integrationResult.errors, integrationResult.warnings, 'Структурная проверка AsyncAPI 3 пройдена. Полная проверка спецификации и бизнес-логики не выполняется.'); }
    else if (lab === 'state') {
      stateResult = inspectState(state.source); renderStateTools(stateResult);
      if (previewUnavailable) { unavailableDiagramPreview(stateResult); return; }
      $('labPreview').replaceChildren(node('p', 'sa-secondary', stateResult.errors.length ? 'Исправьте модель, чтобы построить диаграмму состояний.' : 'Строим диаграмму состояний…'));
      if (!stateResult.errors.length) { $('labPreview').setAttribute('aria-busy', 'true'); await diagram(statePlantUml(stateResult.model, currentSimulation.current), version, 'plantuml'); }
      if (version === renderVersion) diagnostics(stateResult.errors, stateResult.warnings, `PlantUML · ${stateResult.model.states.length} состояний · ${stateResult.model.transitions.length} переходов. Условия симулятора отмечаются вручную.`);
    }
  } catch (error) {
    if (version === renderVersion) {
      if (['sequence', 'architecture', 'data-flow', 'state'].includes(lab)) $('labPreview').replaceChildren(node('p', 'sa-secondary', 'Диаграмма появится, когда код будет готов. Ваш текст сохраняется и при ошибках.'));
      diagnostics([String(error.message || error).slice(0, 1500)]);
    }
  } finally { if (version === renderVersion) $('labPreview').removeAttribute('aria-busy'); }
}

async function formatSource({ silent = false } = {}) {
  if (!editable()) return;
  if (!state.source.trim()) { if (!silent) toast('Редактор пуст — форматировать пока нечего.'); return; }
  const sourceAtStart = state.source, stageAtStart = bridgeStage, attemptAtStart = bridgeAttempt, serialAtStart = changeSerial;
  try {
    let formatted;
    if (lab === 'integration') formatted = formatData(state.source, 'yaml');
    else if (['state', 'broker'].includes(lab)) formatted = formatData(state.source, 'json');
    else if (['requirements', 'review', 'customer', 'observability', ...REASONING_LABS].includes(lab)) formatted = formatMarkdown(state.source);
    else if (lab === 'bpmn') { await renderPreview(); if (lastBpmnSource !== state.source) throw new Error('Сначала исправьте XML.'); formatted = (await modeler.saveXML({ format: true })).xml; }
    else if (diagramFormat() === 'plantuml') {
      formatted = formatPlantUml(sourceAtStart);
      // Check the actual engine before applying whitespace changes. Invalid or
      // incomplete drafts remain exactly as typed and continue to be saved.
      if (plantUmlAvailable()) {
        await renderPlantUml(sourceAtStart);
        if (formatted !== sourceAtStart) await renderPlantUml(formatted);
      }
    } else formatted = await formatLegacyDiagram(lab, sourceAtStart);
    if (!editable() || serialAtStart !== changeSerial || sourceAtStart !== state.source || stageAtStart !== bridgeStage || attemptAtStart !== bridgeAttempt) return;
    if (formatted !== state.source) { const start = $('labSource').selectionStart; setSource(formatted, { notify: true }); $('labSource').setSelectionRange(Math.min(start, formatted.length), Math.min(start, formatted.length)); }
    if (!silent) toast(['sequence', 'architecture', 'data-flow'].includes(lab) && diagramFormat() === 'plantuml' && !plantUmlAvailable() ? 'Отступы отформатированы. Проверка построением временно недоступна.' : 'Форматирование применено.');
  } catch (error) { if (!silent) toast(`Форматирование: ${String(error.message).slice(0, 250)}`); }
}
function download(content, name, type = 'text/plain;charset=utf-8') { const blob = new Blob([content], { type }), url = URL.createObjectURL(blob), a = node('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
async function exportSvg() {
  try {
    if (lab === 'bpmn') { if (!modeler) throw new Error('BPMN ещё не загружен.'); const { svg } = await modeler.saveSVG(); download(new XMLSerializer().serializeToString(cleanSvg(svg)), `${lab}-${domainId}.svg`, 'image/svg+xml'); }
    else { const svg = $('labPreview').querySelector('svg'); if (!svg || renderedDiagramVersion !== renderVersion) throw new Error('Дождитесь построения текущей диаграммы.'); download(new XMLSerializer().serializeToString(svg), `${lab}-${domainId}.svg`, 'image/svg+xml'); }
  } catch (error) { toast(error.message); }
}

/** Freeze before collecting a final snapshot so no delayed edit follows finish. */
async function snapshotCommand(command) {
  clearTimeout(saveTimer); saveTimer = undefined;
  const stageId = bridgeStage, attempt = bridgeAttempt, snapshotLab = lab;
  if (command.lock === true) {
    externalReadOnly = true;
    changeSerial++;
    updateLocks();
  }
  const serial = changeSerial;
  const artifact = getArtifact(), currentModeler = modeler;
  // An unparsed XML edit (including invalid XML) is the candidate's current work.
  // Never replace it with an older canvas. For visual edits, serialize the model
  // directly instead of waiting for the asynchronous commandStack listener.
  const captureCanvas = snapshotLab === 'bpmn' && currentModeler && state.source === lastBpmnSource && (!!state.source.trim() || bpmnDirty);
  if (captureCanvas) {
    try {
      await bpmnImportChain.catch(() => {});
      if (stageId !== bridgeStage || attempt !== bridgeAttempt || snapshotLab !== lab || currentModeler !== modeler || (command.lock === true && serial !== changeSerial)) return;
      const { xml } = await currentModeler.saveXML({ format: true });
      if (typeof xml === 'string') artifact.source = xml;
    } catch { /* Preserve the current source if serialization is unavailable. */ }
  }
  if (stageId !== bridgeStage || attempt !== bridgeAttempt || snapshotLab !== lab || (command.lock === true && serial !== changeSerial)) return;
  post('lab:snapshot', { requestId: command.requestId, stageId, attempt, artifact });
}

const HELP = {
  broker: brokerHelp(''),
  ...P2_HELP,
  ...REASONING_HELP,
  sequence: SEQUENCE_HELP,
  architecture: ARCHITECTURE_HELP,
  requirements: ['Документ поддерживает заголовки Markdown, списки, таблицы и блоки кода. Разделяйте подтверждённые правила и допущения. Числа для NFR должны иметь условия измерения.', '# Требования к заметкам\n\n## Уточняющие вопросы\n- Кто может читать общую заметку?\n\n## Бизнес-правила\n- Автор может изменить название своей заметки.\n\n## Основной сценарий\n1. Автор открывает заметку.\n2. Меняет название и сохраняет.\n\n## Исключения\n- Заметка удалена другим действием.\n\n## Критерии приёмки\n- Дано: заметка принадлежит автору. Когда автор меняет название, новое название видно при повторном открытии.\n\n## Допущения\n- Совместное редактирование за рамками упражнения.'],
  review: ['Исходные материалы специально содержат проблемы. Выделите существенные риски, объясните последствия и предложите исправления. Исправленный код можно записать ниже редактора.', '# Ревью\n\n## Проблема\nВ требовании разрешён список тегов, но контракт принимает единственное значение.\n\n## Последствия\nКлиент не может передать несколько тегов без потери данных.\n\n## Приоритет\nВысокий: основной сценарий не реализуется.\n\n## Исправление\nСогласовать массив tags и ограничения уникальности и длины.'],
  integration: ['AsyncAPI 3: канал в channels, направление send/receive в operations, схема сообщения в payload. Проверка примера поддерживает основные ограничения JSON Schema. Внешние ссылки не загружаются.', 'asyncapi: 3.0.0\ninfo:\n  title: События заметок\n  version: 1.0.0\nchannels:\n  notes:\n    address: notes.created\n    messages:\n      created:\n        payload:\n          type: object\n          required: [eventId, noteId]\n          properties:\n            eventId:\n              type: string\n            noteId:\n              type: string\noperations:\n  receiveNote:\n    action: receive\n    channel:\n      $ref: "#/channels/notes"'],
  state: ['Модель вводится в JSON, диаграмма состояний строится в PlantUML. states — состояния с уникальными id; final: true отмечает конечное состояние. transitions — from, to, event и текстовые guard/action. В симуляторе отметьте выполненные условия; JavaScript не исполняется.', '{\n  "initial": "draft",\n  "states": [\n    { "id": "draft", "label": "Черновик" },\n    { "id": "published", "label": "Опубликовано", "final": true }\n  ],\n  "transitions": [\n    { "from": "draft", "to": "published", "event": "Опубликовать", "guard": "Название заполнено", "action": "Записать время публикации" }\n  ]\n}'],
  bpmn: ['После старта используйте палитру слева на поле: события, задачи, шлюзы и участники. Контекстное меню выбранного элемента добавляет продолжение. Можно работать на визуальном поле или править BPMN 2.0 XML в редакторе исходника. XML отражает модель и расположение; после корректного изменения исходника обновляется поле. Ctrl/⌘ + Z отменяет действие в поддерживаемом редактором контексте. Кнопка «Вписать» показывает весь процесс.', 'Процесс: начальное событие → задача → шлюз → альтернативные ветви → конечное событие.\n\nПул — участник взаимодействия.\nДорожка — ответственность внутри участника.\nПоток управления связывает действия внутри процесса.\nПоток сообщений показывает обмен между участниками.\n\nДобавьте ожидание и обработку исключения согласно условию.'],
};


function armDeadline() {
  clearTimeout(deadlineTimer);
  if (!embedded || bridgeDeadline == null || state.startedAt == null || state.finishedAt != null) return;
  deadlineTimer = setTimeout(() => { deadlineLocked = true; updateLocks(); tick(); }, Math.max(0, bridgeDeadline - now()));
}
function updateBridgeMode(payload = {}) {
  if (!configured || payload.stageId !== bridgeStage || payload.attempt !== bridgeAttempt) return;
  if (Number.isFinite(payload.serverNow)) serverClockOffset = payload.serverNow - Date.now();
  bridgeDeadline = Number.isFinite(payload.deadlineAt) ? payload.deadlineAt : null;
  externalReadOnly = payload.role !== 'candidate' || payload.readOnly !== false;
  deadlineLocked = bridgeDeadline != null && state.startedAt != null && state.finishedAt == null && now() >= bridgeDeadline;
  updateLocks(); tick(); armDeadline();
}

function configure(payload = {}) {
  catalogRequest++;
  clearTimeout(saveTimer); clearTimeout(renderTimer); diagramController?.abort(); renderVersion++; changeSerial++;
  applying = true; externalReadOnly = true; configured = false;
  if (!supported.includes(payload.lab)) throw new Error('Лаборатория этапа не поддерживается.');
  const selected = resolveStageExercise(payload);
  lab = payload.lab; domainId = payload.domainId; level = selected.level; frozenDomain = payload.domainSnapshot || null;
  fillExercises(payload.exerciseId, selected);
  bridgeDeadline = Number.isFinite(payload.deadlineAt) ? payload.deadlineAt : null;
  bridgeStage = String(payload.stageId || payload.taskId || ''); bridgeAttempt = payload.attempt ?? 0;
  if (Number.isFinite(payload.serverNow)) serverClockOffset = payload.serverNow - Date.now();
  updateTask();
  const artifact = plain(payload.artifact) ? { ...payload.artifact } : (lab === 'broker' || exercise.id.startsWith('custom-')) ? { source: exercise.starter } : {};
  if (payload.startedAt !== undefined) artifact.startedAt = payload.startedAt;
  if (payload.finishedAt !== undefined) artifact.finishedAt = payload.finishedAt;
  applyArtifact(artifact);
  configured = true; externalReadOnly = payload.role !== 'candidate' || payload.readOnly !== false; applying = false; updateLocks(); tick(); armDeadline();
  post('lab:configured', { artifact: getArtifact() });
}

$('labModule').append(...supported.filter(labAvailable).map(id => option(id, moduleMeta(id).title)));
if (!labAvailable(lab)) { const unavailable = option(lab, moduleMeta(lab).title + ' · недоступен в пилоте'); unavailable.disabled = true; $('labModule').append(unavailable); }
$('labDomain').append(...DOMAINS.map(domain => option(domain.id, domain.title)));
$('labLevel').replaceChildren(...GRADES.map(grade => option(grade.id, grade.title))); $('labLevel').value = level;
for (const [id, assign] of [['labModule', value => { lab = value; }], ['labDomain', value => { domainId = value; }], ['labLevel', value => { level = value; }]]) $(id).addEventListener('change', event => { if (state.startedAt || embedded) return; saveDraft(); assign(event.target.value); openExercise(); });
$('labExercise').addEventListener('change', event => { if (state.startedAt || embedded) return; saveDraft(); openExercise(event.target.value); });
$('labSource').addEventListener('input', () => { if (!editable()) return; state.source = $('labSource').value; changed(); });
$('labSource').addEventListener('scroll', () => { $('labLineNumbers').style.transform = `translateY(-${$('labSource').scrollTop}px)`; });
$('labSource').addEventListener('blur', () => { sourceTabNavigation = false; if ($('labAutoformat').checked) formatSource({ silent: true }); });
$('labSource').addEventListener('paste', () => { if (editable() && $('labAutoformat').checked) setTimeout(() => formatSource({ silent: true }), 0); });
let sourceTabNavigation = false;
$('labSource').addEventListener('keydown', event => {
  if (!editable()) return;
  if (event.key === 'Escape') { sourceTabNavigation = true; return; }
  if (event.key === 'Tab' && (sourceTabNavigation || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey)) { sourceTabNavigation = false; return; }
  sourceTabNavigation = false;
  if (event.key === 'Tab') { event.preventDefault(); const el = event.currentTarget; el.setRangeText('  ', el.selectionStart, el.selectionEnd, 'end'); state.source = el.value; changed(); }
  else if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey) { const el = event.currentTarget, line = el.value.slice(0, el.selectionStart).split('\n').at(-1), indentation = line.match(/^\s*/)[0]; if (indentation || /[:{[]\s*$/.test(line)) { event.preventDefault(); el.setRangeText(`\n${indentation}${/[:{[]\s*$/.test(line) ? '  ' : ''}`, el.selectionStart, el.selectionEnd, 'end'); state.source = el.value; changed(); } }
});
document.addEventListener('keydown', event => { if (event.altKey && event.shiftKey && event.key.toLowerCase() === 'f') { event.preventDefault(); formatSource(); } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); renderPreview(); } });
$('labNotes').addEventListener('input', () => { if (editable()) { state.notes = $('labNotes').value; changed({ render: false }); } });
for (const [id, key] of Object.entries(dataFields)) $(id).addEventListener('input', () => { if (editable()) { state.data[key] = $(id).value; changed({ render: id === 'labFlowSchema' }); } });
$('labCustomerAsk').addEventListener('click', () => submitCustomer());
$('labCustomerQuestion').addEventListener('keydown', event => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); submitCustomer(); } });
$('labFlowValidate').addEventListener('click', () => { if (editable()) validateFlow(); });
$('labFlowFormat').addEventListener('click', () => { if (!editable()) return; try { const formatted = formatData(state.data.flowSchema || '', 'json'); state.data.flowSchema = formatted; $('labFlowSchema').value = formatted; changed(); } catch (error) { toast(error.message); } });
$('labStart').addEventListener('click', start); $('labFinish').addEventListener('click', finish); $('labReset').addEventListener('click', reset); $('labResume').addEventListener('click', () => { if (!embedded && !externalReadOnly && state.startedAt) { state.finishedAt = null; updateLocks(); changed({ render: false }); tick(); } });
$('labFormat').addEventListener('click', () => formatSource()); $('labRefresh').addEventListener('click', renderPreview); $('labExportSvg').addEventListener('click', exportSvg);
$('labFit').addEventListener('click', () => modeler?.get('canvas').zoom('fit-viewport'));
$('labExport').addEventListener('click', () => download(JSON.stringify({ version: 1, kind: 'sa-lab-answer', lab, domainId, level, exerciseId: exercise.id, title: exercise.title, description: exercise.description, minutes: exercise.minutes, artifact: getArtifact() }, null, 2), `${lab}-${domainId}-answer.json`, 'application/json'));
$('labExportSource').addEventListener('click', () => download(state.source, $('labFileName').textContent));
$('labImport').addEventListener('click', () => { if (editable()) $('labFile').click(); });
$('labFile').addEventListener('change', async event => {
  const file = event.target.files?.[0]; event.target.value = ''; if (!file || !editable()) return;
  const serial = changeSerial, stageId = bridgeStage, attempt = bridgeAttempt;
  try { if (file.size > 500000) throw new Error('Файл должен быть меньше 500 КБ.'); const source = await file.text(); if (!editable() || serial !== changeSerial || stageId !== bridgeStage || attempt !== bridgeAttempt) return; let answer; try { answer = JSON.parse(source); } catch { /* A source file may be YAML, PlantUML, Mermaid, Markdown or XML. */ }
    if (answer?.kind === 'sa-lab-answer') { if (answer.lab !== lab || answer.domainId !== domainId || (P2_LABS.includes(lab) && answer.exerciseId !== exercise.id)) throw new Error('Ответ относится к другой лаборатории или области. Выберите её перед импортом.'); const next = { ...answer.artifact, startedAt: state.startedAt, finishedAt: state.finishedAt }; applyArtifact(next, { quiet: false }); }
    else {
      if (source.length > MAX_LAB_SOURCE) throw new Error('Слишком большой исходный код.');
      if (['sequence', 'architecture'].includes(lab) && /\.(?:puml|plantuml)$/i.test(file.name)) state.data.diagramFormat = 'plantuml';
      else if (['sequence', 'architecture'].includes(lab) && /\.mmd$/i.test(file.name)) state.data.diagramFormat = 'mermaid';
      setSource(source, { notify: true });
    }
    toast('Файл открыт.');
  } catch (error) { toast(error.message); }
});
$('labSection').addEventListener('click', () => { if (!editable()) return; const section = p2Section(lab) || reasoningSection(lab) || (lab === 'review' ? '\n\n## Проблема\n\n## Последствия\n\n## Приоритет\n\n## Исправление\n' : '\n\n## Дополнительный сценарий\n\n### Условие\n\n### Действия\n\n### Критерий приёмки\n'); setSource(state.source.trimEnd() + section, { notify: true }); $('labSource').focus(); $('labSource').setSelectionRange(state.source.length, state.source.length); });
$('labMessageSchema').addEventListener('change', () => { if (editable()) { state.data.messageId = $('labMessageSchema').value; changed({ render: false }); } });
$('labValidateMessage').addEventListener('click', () => {
  if (!editable()) return;
  try {
    integrationResult = inspectIntegration(state.source);
    // The source may have changed less than one preview debounce ago. Refresh
    // message options from this exact document before resolving the selection.
    renderIntegration(integrationResult);
    diagnostics(integrationResult.errors, integrationResult.warnings, 'Структурная проверка AsyncAPI 3 пройдена. Полная проверка спецификации и бизнес-логики не выполняется.');
    const message = integrationResult.messages.find(m => m.id === $('labMessageSchema').value);
    if (!message || message.payload === undefined || message.payload === null) throw new Error('Выберите сообщение с описанной схемой payload.');
    if (state.data.messageId !== message.id) { state.data.messageId = message.id; changed({ render: false }); }
    const example = JSON.parse($('labMessage').value), result = validateMessage(example, message.payload, integrationResult.spec);
    $('labMessageResult').replaceChildren(...(result.errors.length ? result.errors.map(t => node('p', 'sa-error', t)) : [node('p', 'sa-valid', 'Пример соответствует поддерживаемым ограничениям схемы.')]), ...result.warnings.map(t => node('p', 'sa-warning', t)));
  }
  catch (error) { $('labMessageResult').replaceChildren(node('p', 'sa-error', error.message)); }
});
$('labSimulationReset').addEventListener('click', () => { if (!editable() || !stateResult) return; state.data.simulation = { current: stateResult.model.initial, log: [] }; $('labStateResult').textContent = 'Симуляция сброшена. Модель сохранена.'; renderStateTools(stateResult); changed(); });
$('labHelp').addEventListener('click', () => { const help = lab === 'broker' ? brokerHelp(state.source) : ['sequence', 'architecture'].includes(lab) && diagramFormat() === 'mermaid' ? legacyDiagramHelp(lab) : HELP[lab]; $('labHelpTitle').textContent = `${moduleMeta(lab).title}: синтаксис`; $('labHelpText').textContent = help[0]; $('labHelpCode').textContent = help[1]; $('labHelpDialog').showModal(); });
document.querySelectorAll('[data-lab-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
$('labShare').addEventListener('click', async () => { try { await requireSharingPermission(); const url = new URL('./lab.html', location.href); url.search = new URLSearchParams({ lab, domain: domainId, level, exercise: exercise.id }); $('labShareUrl').value = url.href; $('labCopyStatus').textContent = ''; $('labShareDialog').showModal(); } catch(error) { toast(error.message); } });
$('labCopyLink').addEventListener('click', async () => { try { await requireSharingPermission(); } catch(error) { toast(error.message); return; } try { await navigator.clipboard.writeText($('labShareUrl').value); $('labCopyStatus').textContent = 'Ссылка скопирована.'; } catch { $('labShareUrl').focus(); $('labShareUrl').select(); $('labCopyStatus').textContent = 'Выделена ссылка. Скопируйте её вручную.'; } });
$('labPrint').addEventListener('click', async () => {
  document.getElementById('labPrintDocument')?.remove();
  const report = node('article', 'sa-print-document'); report.id = 'labPrintDocument';
  report.append(node('h1', '', exercise.title), node('p', '', `${moduleMeta(lab).title} · ${getDomain(domainId).title}`), node('h2', '', 'Условие'), node('p', '', exercise.description));
  const elapsed = state.startedAt ? Math.max(0, (state.finishedAt || now()) - state.startedAt) : 0;
  report.append(node('p', '', `Статус: ${state.finishedAt ? 'завершено' : state.startedAt ? 'в работе' : 'не начато'} · затрачено ${Math.floor(elapsed / 60000)} мин ${Math.floor(elapsed / 1000) % 60} с`));
  for (const material of exercise.reviewMaterials || []) report.append(node('h2', '', material.title), node('pre', '', material.source));
  for (const material of exercise.caseMaterials || []) report.append(node('h2', '', material.title), node('pre', '', material.source));
  if (['sequence', 'architecture'].includes(lab)) report.append(node('p', '', `Формат диаграммы: ${diagramFormat() === 'plantuml' ? 'PlantUML' : 'Mermaid'}`));
  try { const svg = lab === 'bpmn' && modeler ? cleanSvg((await modeler.saveSVG()).svg) : renderedDiagramVersion === renderVersion ? $('labPreview').querySelector('svg')?.cloneNode(true) : null; if (svg) { report.append(node('h2', '', 'Диаграмма'), svg); } } catch { /* The full source remains in the report even if the diagram is incomplete. */ }
  report.append(node('h2', '', 'Решение'), node('pre', '', state.source));
  if (state.notes) report.append(node('h2', '', 'Комментарий'), node('p', '', state.notes));
  if (lab === 'customer') {
    report.append(node('h2', '', 'Журнал учебного заказчика'));
    for (const turn of normalizeCustomerData(state.data.customer, domainId, level).turns) report.append(node('h3', '', `Q${turn.id}`), node('p', '', turn.question), node('p', '', turn.answer));
  }
  const labels = { flowSchema: 'JSON-схема потока данных', example: 'Пример сообщения JSON', scenarios: 'Отказы и восстановление', patch: 'Исправленный фрагмент', nfr: 'Нефункциональные требования', access: 'Права доступа' };
  for (const [key, title] of Object.entries(labels)) if (state.data[key]) report.append(node('h2', '', title), node('pre', '', state.data[key]));
  if (Array.isArray(state.data.simulation?.log) && state.data.simulation.log.length) report.append(node('h2', '', 'Журнал симуляции'), node('pre', '', state.data.simulation.log.join('\n')));
  document.body.append(report); window.print();
});
window.addEventListener('pagehide', saveDraft);
window.addEventListener('message', event => {
  if (!embedded || event.origin !== location.origin || event.source !== parent || !plain(event.data)) return;
  if (event.data.type === 'interview:configure') { try { configure(event.data.payload); } catch (error) { externalReadOnly = true; configured = false; updateLocks(); post('lab:error', { message: error.message }); } }
  else if (event.data.type === 'interview:mode') updateBridgeMode(event.data.payload);
  else if (event.data.type === 'interview:artifact') { if (event.data.stageId && event.data.stageId !== bridgeStage) return; applyArtifact(event.data.artifact); }
  else if (event.data.type === 'interview:command' && event.data.command === 'snapshot') void snapshotCommand(event.data);
});
window.InterviewLabAdapter = { configure, getArtifact, applyArtifact, setReadOnly, start, finish, reset };
if (!embedded) openExercise(params.get('exercise'), { restore: true });
else updateLocks();
setInterval(tick, 1000);
// Rebuild the preview palette without changing the source, draft, clocks or
// simulation state. BPMN responds through canvas-scoped CSS only.
window.addEventListener('analyst:theme-change', () => {
  if (['sequence', 'architecture', 'data-flow', 'state'].includes(lab) && state.source.trim()) scheduleRender(0);
});
post('lab:ready', { lab });

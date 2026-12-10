import { availableModules, availableProfile, labAvailable } from './deployment-policy.js';
import { bindFrameEscape } from './ui-affordances.js';
import './account-menu.js';
import { installCustomerChatBridge } from './customer-chat.js';
import { mountWorkReview } from './work-review.js';
import { ReviewMutation } from './work-review-state.js';
import { SubmissionClient } from './submission-client.js';
import { SelectionCatalog } from './selection-catalog.js';
import { loadAccountTemplates, saveAccountTemplates, removeAccountTemplate, hasLegacyTemplates, importLegacyTemplates } from './template-store.js';
import { MODULES, DOMAINS, getExercise, getModule } from './assessment-catalog.js';
import { InterviewClient, readInterviewLink, apiRequest } from './interview-client.js';
import { InterviewOutbox } from './interview-outbox.js';
import { GRADES, isGrade, gradeTitle } from './grades.js';
import { candidateSaveState, stageTiming, restorableArtifact, CandidateFrameState } from './candidate-workspace.js';
import { stageDeadline, stageTimeExpired } from './stage-time.js';
import { canUsePersonalPractice } from './role-permissions.js';
import { requireSharingPermission, refreshSharingPermissions, canShareAssignments, sharingState } from './account-permissions.js';

import { bootstrapRuntimeCatalog, installRoomCatalog } from './runtime-catalog.js';
await bootstrapRuntimeCatalog();

const $ = id => document.getElementById(id);
const clone = value => JSON.parse(JSON.stringify(value));
const uuid = () => crypto.randomUUID();
const levelNames = Object.fromEntries(GRADES.map(grade => [grade.id, grade.title]));
const labSymbols = { er: 'ER', sql: 'SQL', api: 'API', sequence: 'SEQ', requirements: 'REQ', review: 'REV', integration: 'EVT', state: 'ST', bpmn: 'BPMN', architecture: 'ARC', debug: 'DBG', 'test-design': 'TEST', 'change-impact': 'DIFF', customer: 'ASK', observability: 'OBS', 'data-flow': 'FLOW', broker: 'MQ' };
const date = value => value ? new Date(value).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Moscow' }) : '—';
const duration = seconds => { const n = Math.max(0, Math.floor(seconds || 0)); return String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0'); };
const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'text') node.textContent = value;
    else if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) if (child != null) node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  return node;
}
function options(select, items, selected) { select.replaceChildren(...items.map(item => new Option(item.title, item.id))); if (selected != null) select.value = selected; }
let toastTimer;
function toast(message) { $('interviewToast').textContent = message; $('interviewToast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('interviewToast').hidden = true; }, 5000); }
function download(name, text, type = 'application/json;charset=utf-8') { const href = URL.createObjectURL(new Blob([text], { type })); const link = el('a', { href, download: name }); link.click(); setTimeout(() => URL.revokeObjectURL(href), 1000); }
function showError(error) { const message = String(error.message || error); if (client) { $('roomError').textContent = message; $('roomError').hidden = false; } else $('builderStatus').textContent = message; toast(message); }
function safely(fn) { return async event => { try { await fn(event); } catch (error) { showError(error); } }; }
async function copyInput(id) { await requireSharingPermission(); const input = $(id); try { await navigator.clipboard.writeText(input.value); toast('Ссылка скопирована'); } catch { input.focus(); input.select(); toast('Ссылка выделена. Нажмите Ctrl+C или ⌘C.'); } }
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
document.querySelectorAll('[data-copy]').forEach(button => button.addEventListener('click', safely(() => copyInput(button.dataset.copy))));
for (const id of ['practiceDomain', 'builderDomain', 'roomDomain']) options($(id), DOMAINS, 'bookstore');
for (const id of ['practiceLevel', 'builderLevel']) options($(id), GRADES, 'middle');

const selectionCatalog = new SelectionCatalog();
function visibleExercises(lab, domainId, level, context = '') { return selectionCatalog.get(lab, domainId, level, context); }
function loadSelections(labs, domainId, options) { return selectionCatalog.load(labs, domainId, options); }
let builderStages = [], cardsSerial = 0, builderBusy = false, builderEpoch = 0;
let builderDomainId = $('builderDomain').value, builderLevelId = $('builderLevel').value;
const builderIdentity = () => sharingState.user?.id + ':' + sharingState.user?.role;
// Changing a catalog selection is atomic: editing/reordering cannot race its read.
async function changeBuilder(prepare) {
  if (builderBusy) return false;
  if (!canShareAssignments(sharingState.user)) throw new Error('Войдите как собеседующий, преподаватель или администратор.');
  const epoch = ++builderEpoch, identity = builderIdentity();
  const form = $('builderForm'), controls = [...form.querySelectorAll('button,input,select,textarea')].map(control => [control, control.disabled]);
  builderBusy = true; form.setAttribute('aria-busy', 'true');
  controls.forEach(([control]) => { control.disabled = true; });
  $('builderStatus').textContent = 'Обновляем доступные задания…';
  try {
    const commit = await prepare();
    if (epoch !== builderEpoch || identity !== builderIdentity()) throw new Error('Учётная запись изменилась. Выберите задание заново.');
    commit(); $('builderStatus').textContent = ''; return true;
  } catch (error) {
    $('builderDomain').value = builderDomainId; $('builderLevel').value = builderLevelId;
    renderBuilder(); throw error;
  } finally {
    builderBusy = false; form.removeAttribute('aria-busy');
    controls.forEach(([control, disabled]) => { if (control.isConnected) control.disabled = disabled; });
    $('addStage').disabled = builderStages.length >= 10;
  }
}

function stageFrom(lab, minutes, level = $('builderLevel').value, domainId = $('builderDomain').value) {
  const exercise = visibleExercises(lab, domainId, level)[0];
  if (!exercise) throw new Error('Для выбранных лаборатории, области и грейда нет доступных заданий. Выберите другой вариант.');
  return { id: uuid(), lab, exerciseId: exercise.id, title: exercise.title, description: exercise.description, minutes: minutes || exercise.minutes, level: exercise.level, ...(lab === 'sql' ? { dialect: 'postgres' } : {}) };
}
const PROFILES = {
  core: [['requirements', 10], ['er', 15], ['api', 15], ['sequence', 20]],
  data: [['requirements', 10], ['sql', 20], ['review', 15], ['state', 15]],
  integration: [['api', 15], ['sequence', 20], ['integration', 20], ['architecture', 20]],
  process: [['requirements', 15], ['bpmn', 20], ['state', 15]],
  reasoning: [['requirements', 10], ['debug', 20], ['test-design', 15], ['change-impact', 20]],
  p2: [['customer', 20], ['observability', 25], ['data-flow', 25]],
  all: availableModules(MODULES).slice(0, 10).map(module => [module.id, module.id === 'review' || module.id === 'state' ? 15 : 20]),
};
if (!labAvailable('customer')) {
  const reduced = $('profileSelect').querySelector('option[value="p2"]');
  if (reduced) reduced.textContent = 'Диагностика и потоки данных · 50 мин';
}
async function applyProfile() {
  const profile = availableProfile(PROFILES[$('profileSelect').value] || []), domainId = $('builderDomain').value, level = $('builderLevel').value;
  if (!profile.length) throw new Error('В этом сценарии нет доступных лабораторий. Выберите другой сценарий.');
  return changeBuilder(async () => {
    await loadSelections(profile.map(([lab]) => lab), domainId, { refresh: true });
    const stages = profile.map(([lab, minutes]) => stageFrom(lab, minutes, level, domainId));
    return () => { builderStages = stages; builderDomainId = domainId; builderLevelId = level; renderBuilder(); };
  });
}
async function renderCards() {
  const serial = ++cardsSerial;
  const domainId = $('practiceDomain').value, level = $('practiceLevel').value;
  $('practiceGradeDescription').textContent = GRADES.find(grade => grade.id === level)?.description || '';
  if (sharingState.user) {
    $('labCards').setAttribute('aria-busy', 'true');
    try { await loadSelections(availableModules(MODULES).map(item => item.id), domainId, { refresh: true }); }
    catch (error) { if (serial === cardsSerial) { $('labCards').removeAttribute('aria-busy'); $('labCards').replaceChildren(el('p', { class: 'muted', role: 'status', text: 'Не удалось загрузить доступные задания. Обновите страницу.' })); } return; }
    if (serial !== cardsSerial) return;
  }
  $('labCards').removeAttribute('aria-busy');
  $('labCards').replaceChildren(...availableModules(MODULES).map(module => {
    const url = window.AnalystNavigation.pageUrl(['er', 'sql', 'api'].includes(module.id) ? module.id : 'lab'); url.searchParams.set('domain', domainId);
    url.searchParams.set('level', level);
    const exercise = visibleExercises(module.id, domainId, level)[0]; if (exercise) url.searchParams.set('exercise', exercise.id);
    if (!['er', 'sql', 'api'].includes(module.id)) url.searchParams.set('lab', module.id);
    return el('a', { class: 'lab-card', href: url.href, onclick: safely(async event => {
      event.preventDefault(); const user = await refreshSharingPermissions();
      if (!user) { location.assign('/learning?returnTo=%2Finterview'); return; }
      await loadSelections([module.id], domainId, { refresh: true });
      const current = visibleExercises(module.id, domainId, level).find(item => item.id === exercise?.id);
      if (!current) throw new Error('Это задание больше недоступно. Обновите каталог или выберите другой грейд.');
      if (canUsePersonalPractice(user)) {
        const run = await apiRequest('/api/learning/practice', { method: 'POST', body: { lab: module.id, domainId, level, exerciseId: exercise.id } });
        location.assign(run.url);
      } else location.assign(url.href);
    }) }, el('div', { class: 'lab-card-top' }, el('h3', { text: module.title }), el('span', { class: 'module-symbol', text: labSymbols[module.id] })), el('p', { text: module.description }), el('small', { text: gradeTitle(level) + (exercise ? ' · ' + (canUsePersonalPractice(sharingState.user) ? 'личная практика · ' : exercise.minutes + ' мин · ') + exercise.title : sharingState.user ? ' · Нет доступных заданий' : ' · Войдите для выбора задания') }));
  }));
}
function updateHubRoute() {
  const builder = location.hash === '#builder' && !client;
  document.body.classList.toggle('builder-route', builder);
  const links = document.querySelectorAll('.interview-header nav a');
  for (const link of links) {
    link.removeAttribute('aria-current');
    if ((builder && link.hash === '#builder') || (!builder && link.id === 'catalogNavLink' && !client)) link.setAttribute('aria-current', 'page');
  }
  const notice = $('builderAccessNotice');
  notice.hidden = !builder || !sharingState.loaded || canShareAssignments(sharingState.user);
}
// Account bootstrap may finish before this listener is installed.
let selectionIdentity = builderIdentity();
document.addEventListener('sharing-permissions', () => {
  if (client?.snapshot && room?.accountBound) {
    if (sharingState.loaded && sharingState.user?.id !== room.accountUserId) client.invalidateIdentity();
    else void client.refresh().catch(showError);
  } const identity = sharingState.user?.id + ':' + sharingState.user?.role; if (identity !== selectionIdentity) { selectionIdentity = identity; selectionCatalog.clear(); builderEpoch++; builderStages = []; $('interviewTitle').value = 'Собеседование системного аналитика'; if ($('templatesDialog').open) $('templatesDialog').close(); $('templateList').replaceChildren(); renderBuilder(); } if (!client) { void renderCards(); if (canShareAssignments(sharingState.user) && !builderStages.length) void applyProfile().catch(showError); } updateHubRoute(); });
// Returning to the page rechecks mutable visibility without replacing a draft.
async function refreshSelectionViews() {
  if (client && room && !isObserver() && !room.readOnly && !room.state.everStarted && room.config.allowTaskChoice) {
    const activeClient = client, roomId = room.id, domainId = room.config.domainId;
    await loadSelections(room.config.stages.map(stage => stage.lab), domainId, { room: roomId, token: client.token, refresh: true });
    if (client === activeClient && room?.id === roomId && room.config.domainId === domainId) { stageListSignature = ''; renderStageList(); }
  } else if (!client && sharingState.user) {
    await renderCards();
    if (canShareAssignments(sharingState.user) && builderStages.length && !builderBusy) {
      const identity = builderIdentity(), domainId = builderDomainId;
      await loadSelections(builderStages.map(stage => stage.lab), domainId, { refresh: true });
      if (identity === builderIdentity() && domainId === builderDomainId && !builderBusy) renderBuilder();
    }
  }
}
for (const name of ['focus', 'pageshow', 'analyst:catalog-changed']) window.addEventListener(name, () => { if (!document.hidden) void refreshSelectionViews().catch(showError); });
// Focus must verify the active account even inside the sharing-check throttle.
// Submitted viewers refresh only their immutable endpoint through their client.
for (const name of ['focus', 'pageshow']) window.addEventListener(name, () => { if (!document.hidden && client && room?.accountBound) void client.refresh().catch(showError); });
addEventListener('hashchange', updateHubRoute);
function renderBuilder() {
  $('stageBuilder').replaceChildren(...builderStages.map((stage, index) => {
    const moduleSelect = el('select', { 'aria-label': 'Лаборатория этапа ' + (index + 1) }); options(moduleSelect, availableModules(MODULES), stage.lab);
    const levelSelect = el('select', { 'aria-label': 'Грейд этапа ' + (index + 1) }); options(levelSelect, GRADES, stage.level);
    const taskSelect = el('select', { 'aria-label': 'Задание этапа ' + (index + 1) });
    options(taskSelect, visibleExercises(stage.lab, $('builderDomain').value, stage.level).map(item => ({ id: item.id, title: item.title })), stage.exerciseId);
    if (!taskSelect.value) { taskSelect.append(new Option(stage.exerciseId ? 'Задание недоступно · выберите другое' : 'Своё условие', stage.exerciseId || 'custom')); taskSelect.value = stage.exerciseId || 'custom'; }
    const minutes = el('input', { type: 'number', min: 1, max: 180, value: stage.minutes, 'aria-label': 'Минуты этапа ' + (index + 1), title: 'Своё время задания: от 1 до 180 минут', step: 1, required: true });
    moduleSelect.addEventListener('change', safely(() => {
      const lab = moduleSelect.value, domainId = $('builderDomain').value;
      return changeBuilder(async () => {
        await loadSelections([lab], domainId, { refresh: true });
        const next = { ...stageFrom(lab, undefined, stage.level, domainId), id: stage.id };
        return () => { builderStages = builderStages.map(item => item.id === stage.id ? next : item); renderBuilder(); };
      });
    }));
    levelSelect.addEventListener('change', safely(() => {
      const level = levelSelect.value, domainId = $('builderDomain').value;
      return changeBuilder(async () => {
        await loadSelections([stage.lab], domainId, { refresh: true });
        const next = { ...stageFrom(stage.lab, undefined, level, domainId), id: stage.id, ...(stage.dialect ? { dialect: stage.dialect } : {}) };
        return () => { builderStages = builderStages.map(item => item.id === stage.id ? next : item); renderBuilder(); };
      });
    }));
    taskSelect.addEventListener('change', () => { const next = visibleExercises(stage.lab, $('builderDomain').value).find(item => item.id === taskSelect.value); if (next) { Object.assign(stage, { exerciseId: next.id, title: next.title, description: next.description, minutes: next.minutes, level: next.level }); renderBuilder(); } });
    minutes.addEventListener('input', () => { stage.minutes = Number(minutes.value); renderTotal(); });
    const controls = el('div', { class: 'row-controls' });
    controls.append(el('button', { type: 'button', text: 'Выше', disabled: index === 0, onclick: () => { [builderStages[index - 1], builderStages[index]] = [builderStages[index], builderStages[index - 1]]; renderBuilder(); } }));
    controls.append(el('button', { type: 'button', text: 'Ниже', disabled: index === builderStages.length - 1, onclick: () => { [builderStages[index + 1], builderStages[index]] = [builderStages[index], builderStages[index + 1]]; renderBuilder(); } }));
    controls.append(el('button', { type: 'button', text: 'Убрать', disabled: builderStages.length === 1, onclick: () => { builderStages.splice(index, 1); renderBuilder(); } }));
    const title = el('input', { value: stage.title, maxLength: ['er','sql','api'].includes(stage.lab) ? 100 : 160, 'aria-label': 'Название этапа', oninput: event => { stage.title = event.target.value; } });
    const brief = el('textarea', { value: stage.description, rows: 5, maxLength: ['er','sql','api'].includes(stage.lab) ? 6000 : 12000, 'aria-label': 'Условие этапа', oninput: event => { stage.description = event.target.value; } });
    const details = el('details', {}, el('summary', { text: 'Условие и настройки этапа' }), el('label', { text: 'Название' }, title), el('label', { text: 'Условие' }, brief));
    if (stage.lab === 'sql') {
      const dialect = el('select'); options(dialect, [{ id: 'postgres', title: 'PostgreSQL' }, { id: 'sqlite', title: 'SQLite' }], stage.dialect || 'postgres'); dialect.addEventListener('change', () => { stage.dialect = dialect.value; });
      details.append(el('label', { text: 'Диалект' }, dialect));
    }
    return el('div', { class: 'builder-stage' }, el('div', { class: 'builder-stage-row' }, el('span', { class: 'stage-number', text: index + 1 }), el('label', { text: 'Модуль' }, moduleSelect), el('label', { text: 'Грейд' }, levelSelect), el('label', { text: 'Задание' }, taskSelect), el('label', { text: 'Минуты' }, minutes), controls), details);
  }));
  renderTotal(); $('addStage').disabled = builderStages.length >= 10;
}
function renderTotal() { $('builderTotal').textContent = builderStages.length + ' этапов · ' + builderStages.reduce((sum, stage) => sum + (stage.minutes || 0), 0) + ' мин'; }
function builderConfig() {
  if (builderBusy) throw new Error('Дождитесь загрузки заданий.');
  if (!builderStages.length || builderStages.some(stage => !Number.isInteger(stage.minutes) || stage.minutes < 1 || stage.minutes > 180)) throw new Error('Время каждого этапа — целое число от 1 до 180 минут.');
  return { title: $('interviewTitle').value.trim(), domainId: $('builderDomain').value, allowDomainChoice: $('allowDomainChoice').checked, allowTaskChoice: $('allowTaskChoice').checked, reportRetentionDays: Number($('reportRetention').value), stages: clone(builderStages) };
}
async function useConfig(config) {
  if (!config || !DOMAINS.some(domain => domain.id === config.domainId) || !Array.isArray(config.stages) || config.stages.length < 1 || config.stages.length > 10 || config.stages.some(stage => !getModule(stage.lab) || typeof stage.title !== 'string' || typeof stage.description !== 'string' || !Number.isInteger(stage.minutes) || stage.minutes < 1 || stage.minutes > 180)) throw new Error('Файл не содержит поддерживаемого шаблона собеседования.');
  return changeBuilder(async () => {
    await loadSelections(config.stages.map(stage => stage.lab), config.domainId, { refresh: true });
    return () => {
      $('interviewTitle').value = String(config.title || 'Собеседование').slice(0,160); $('builderDomain').value = config.domainId; $('allowDomainChoice').checked = !!config.allowDomainChoice; $('allowTaskChoice').checked = !!config.allowTaskChoice;
      $('reportRetention').value = String([0,1,7,30].includes(config.reportRetentionDays) ? config.reportRetentionDays : 7);
      builderStages = config.stages.map(stage => ({ ...stage, id: uuid(), level: visibleExercises(stage.lab, config.domainId).find(item => item.id === stage.exerciseId)?.level || (isGrade(stage.level) ? stage.level : 'middle') }));
      $('builderLevel').value = builderStages[0].level; builderDomainId = config.domainId; builderLevelId = builderStages[0].level;
      renderBuilder(); location.hash = 'builder';
    };
  });
}
function renderTemplates() {
  const ownerId = sharingState.user?.id;
  const values = loadAccountTemplates(localStorage, ownerId);
  const checkOwner = async () => { const user = await requireSharingPermission(); if (user.id !== ownerId) throw new Error('Учётная запись изменилась. Откройте список шаблонов заново.'); return user; };
  $('templateList').replaceChildren(...values.map(entry => el('div', { class: 'template-item' }, el('div', {}, el('strong', { text: entry.config.title }), el('small', { text: date(entry.savedAt) + ' · ' + entry.config.stages.length + ' этапов' })), el('button', { class: 'button outline', text: 'Применить', onclick: safely(async () => { await checkOwner(); await useConfig(entry.config); $('templatesDialog').close(); }) }), el('button', { class: 'button ghost', text: 'Удалить', onclick: safely(async () => { await checkOwner(); removeAccountTemplate(localStorage, ownerId, entry); renderTemplates(); }) }))));
  if (!values.length) $('templateList').append(el('p', { class: 'muted', text: 'У вашей учётной записи пока нет сохранённых шаблонов в этом браузере.' }));
  if (hasLegacyTemplates(localStorage)) $('templateList').append(el('div', { class: 'template-legacy' },
    el('p', { class: 'muted', text: 'Прежние шаблоны этого браузера хранятся отдельно. Если это ваши шаблоны, импортируйте копию в текущую учётную запись.' }),
    el('button', { type: 'button', class: 'button outline', text: 'Импортировать прежние шаблоны этого браузера', onclick: safely(async () => { await checkOwner(); importLegacyTemplates(localStorage, ownerId); renderTemplates(); toast('Прежние шаблоны скопированы в вашу учётную запись на этом устройстве.'); }) })));
}
$('practiceDomain').addEventListener('change', renderCards);
$('practiceLevel').addEventListener('change', renderCards);
$('builderDomain').addEventListener('change', safely(() => {
  const domainId = $('builderDomain').value;
  return changeBuilder(async () => {
    await loadSelections(builderStages.map(stage => stage.lab), domainId, { refresh: true });
    const stages = builderStages.map(stage => ({ ...stageFrom(stage.lab, stage.minutes, stage.level, domainId), id: stage.id, ...(stage.dialect ? { dialect: stage.dialect } : {}) }));
    return () => { builderStages = stages; builderDomainId = domainId; renderBuilder(); };
  });
}));
$('builderLevel').addEventListener('change', safely(() => {
  const level = $('builderLevel').value, domainId = $('builderDomain').value;
  return changeBuilder(async () => {
    await loadSelections(builderStages.map(stage => stage.lab), domainId, { refresh: true });
    const stages = builderStages.map(stage => ({ ...stageFrom(stage.lab, stage.minutes, level, domainId), id: stage.id, ...(stage.dialect ? { dialect: stage.dialect } : {}) }));
    return () => { builderStages = stages; builderLevelId = level; renderBuilder(); };
  });
}));
$('applyProfile').addEventListener('click', safely(applyProfile));
$('addStage').addEventListener('click', safely(() => {
  const domainId = $('builderDomain').value, level = $('builderLevel').value;
  return changeBuilder(async () => {
    await loadSelections(['sequence'], domainId, { refresh: true });
    const stage = stageFrom('sequence', undefined, level, domainId);
    return () => { if (builderStages.length < 10) builderStages.push(stage); renderBuilder(); };
  });
}));
$('linkTtl').addEventListener('change', () => { $('customTtlField').hidden = $('linkTtl').value !== 'custom'; });
$('saveTemplate').addEventListener('click', safely(async () => { const user = await requireSharingPermission(); const list = loadAccountTemplates(localStorage, user.id); list.unshift({ savedAt: Date.now(), config: builderConfig() }); saveAccountTemplates(localStorage, user.id, list); toast('Шаблон сохранён для вашей учётной записи на этом устройстве'); }));
$('loadTemplate').addEventListener('click', safely(async () => { await requireSharingPermission(); renderTemplates(); $('templatesDialog').showModal(); }));
$('exportTemplate').addEventListener('click', safely(async () => { await requireSharingPermission(); download('interview-template.json', JSON.stringify({ version: 2, config: builderConfig() }, null, 2)); }));
$('importTemplateBtn').addEventListener('click', safely(async () => { await requireSharingPermission(); $('importTemplate').value = ''; $('importTemplate').click(); }));
$('importTemplate').addEventListener('change', safely(async () => { await requireSharingPermission(); const file = $('importTemplate').files[0]; if (!file) return; if (file.size > 200000) throw new Error('Шаблон слишком большой.'); const value = JSON.parse(await file.text()); await useConfig(value.config || value); $('templatesDialog').close(); }));
$('builderForm').addEventListener('submit', safely(async event => {
  event.preventDefault(); await requireSharingPermission(); const config = builderConfig(); const minutes = Number($('linkTtl').value === 'custom' ? $('customTtl').value : $('linkTtl').value);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10080) throw new Error('Срок ссылки — целое число от 5 до 10 080 минут.');
  $('createInterview').disabled = true; $('builderStatus').textContent = 'Создаём сессию…';
  try {
    const created = await apiRequest('/api/interviews', { method: 'POST', body: { config, ttlSeconds: minutes * 60 } });
    for (const [role, field] of [['candidate','candidateUrl'], ['observer','observerUrl']]) { const url = window.AnalystNavigation.pageUrl('catalog'); url.searchParams.set('room', created.id); url.hash = new URLSearchParams({ access: created[role + 'Token'] }).toString(); $(field).value = url.href; }
    $('openObserver').href = $('observerUrl').value; $('linksExpiry').textContent = 'Кандидат может работать до ' + date(created.expiresAt) + '. Отчёт доступен интервьюеру до ' + date(created.reportExpiresAt) + ' МСК.';
    $('builderStatus').textContent = ''; $('linksDialog').showModal();
  } finally { $('createInterview').disabled = false; }
}));

let client = null, room = null, selectedStageId = null, following = true, choicesDirty = false;
let frameKey = '', frameReady = false, frameConfiguredKey = '', frameSignature = '', lastFrameArtifact = null;
let stageListSignature = '', qaSignature = '', historySignature = '', rubricSignature = '';
let assessmentDirty = false, draftAssessment = null, assessmentBaseline = null, assessmentConfigBaseline = null, openHistory = null, actionBusy = false, framePaused = false;
let snapshotResolve = null, draftTimer = null, saveRunning = false, conflictBlocked = false, activeFlush = null;
const pending = new Map(); let outbox = null;
const submissionMutation = new ReviewMutation(apiRequest);
const submissionPanel = mountWorkReview($('workSubmission'), { getIdentity: () => room?.accountUserId + ':' + room?.role, verifyIdentity: verifyWorkspaceIdentity, onSubmit: submitAccountWork, onChanged: async () => { if (client && !client.snapshot) await client.refresh(); } });
let connectionError = false, connectionMessage = '', workspaceExpanded = false, fullscreenFocus = null;
const warnedAttempts = new Set(), frozenDeadlines = new Set();
let timeoutCapture = null, uncapturedConflict = false;
const frameDocument = new CandidateFrameState();
const draftVersion = (id = selectedStageId, state = room?.state.stages[id]) => pending.get(id)?.version ?? frameDocument.baseline(id, state?.attempt, state?.version);
function persistPending(options = {}) {
  if (!outbox || room?.role !== 'candidate') return;
  try { outbox.persist(pending, room.expiresAt, { ...options, accountUserId: room.accountBound ? room.accountUserId : null }); }
  catch { connection('Не удалось сохранить локальный черновик. Скачайте решение.', true); }
}
function findRecovery() {
  try {
    outbox = new InterviewOutbox({ roomId: client.id, now: () => client.now() });
    for (const [id, draft] of outbox.recover(room)) pending.set(id, draft);
    $('draftRecovery').hidden = !pending.size; conflictBlocked = pending.size > 0; if (conflictBlocked) configureFrame(true);
  } catch (error) { connection(error.message || 'Не удалось прочитать локальный черновик.', true); }
}
function currentStage() { return room?.config.stages.find(stage => stage.id === selectedStageId); }
function currentState() { return room?.state.stages[selectedStageId]; }
function isObserver() { return room?.role === 'observer'; }
function canAssessWork() { return isObserver() && !client?.snapshot && (!room.readOnly || (room.accountBound && room.review?.locked)); }
function canWrite(stageId = selectedStageId) { const state = room?.state.stages[stageId], stage = room?.config.stages.find(item => item.id === stageId); return room?.role === 'candidate' && !room.readOnly && state?.startedAt != null && state.finishedAt == null && !stageTimeExpired(stage, state, client.now()); }
function waitingForTime(stageId) { const state = room?.state.stages[stageId], stage = room?.config.stages.find(item => item.id === stageId); const deadline = stageDeadline(stage, state); return deadline != null && client.now() >= deadline; }
function hasWritablePending() { return [...pending.keys()].some(id => canWrite(id)); }
function refreshSaveStatus() {
  const status = candidateSaveState({ online: navigator.onLine && !(connectionError && /соединения|не ответил вовремя/.test(connectionMessage)), conflict: conflictBlocked, pending: pending.size, saving: saveRunning, error: connectionError });
  if (status.state === 'saving' && pending.size && [...pending.keys()].some(waitingForTime)) { status.state = 'paused'; status.label = 'Время вышло: черновик на устройстве'; }
  for (const id of ['connectionStatus', 'editorSaveStatus']) {
    const node = $(id); node.textContent = isObserver() && id === 'connectionStatus' ? (connectionMessage || 'Подключено') : status.label;
    node.dataset.state = status.state; node.classList.toggle('error', ['offline','conflict','error'].includes(status.state));
    node.title = connectionError ? connectionMessage : status.state === 'offline' ? 'Сервер не подтвердил получение последних изменений. Не закрывайте страницу; при необходимости скачайте черновик.' : status.state === 'saved' ? 'Сервер подтвердил получение последних изменений.' : 'Дождитесь подтверждения сервера.';
  }
}
function connection(message, error) { connectionMessage = message; connectionError = !!error; refreshSaveStatus(); }
function stageStatus(state, stage = currentStage()) { return state.finishedAt ? 'Завершён' : stageTimeExpired(stage, state, client.now()) ? 'Время вышло' : state.startedAt ? 'В работе' : 'Не начат'; }
function starterFor(stage) {
  const selected = stage.exerciseSnapshot || getExercise(stage.lab, room.config.domainId, stage.exerciseId);
  return selected && (stage.lab === 'broker' || selected.id.startsWith('custom-')) ? selected.starter || '' : '';
}
function updateFrameMode() {
  if (!frameReady || !currentStage() || !room) return;
  const state = currentState();
  $('stageFrame').contentWindow.postMessage({ type: 'interview:mode', payload: {
    stageId: selectedStageId, attempt: state.attempt, role: room.role,
    readOnly: !!timeoutCapture || !!snapshotResolve || framePaused || conflictBlocked || !canWrite(),
    startedAt: state.startedAt, finishedAt: state.finishedAt, deadlineAt: stageDeadline(currentStage(), state), serverNow: client.now(),
  } }, location.origin);
}
function configureFrame(force = false) {
  updateFrameMode();
  if (!frameReady || !currentStage() || !room || timeoutCapture || snapshotResolve) return;
  const stage = currentStage(), state = currentState();
  const draft = pending.get(stage.id);
  if (!force && !isObserver() && (draft || conflictBlocked || uncapturedConflict)) return;
  const p = { ...stage, stageId: stage.id, taskId: room.id + '-' + stage.id, domainId: room.config.domainId, ...(room.config.domainSnapshot ? { domainSnapshot: room.config.domainSnapshot } : {}), artifact: draft && force && !conflictBlocked ? draft.artifact : state.artifact, starter: starterFor(stage), readOnly: framePaused || conflictBlocked || !canWrite(), role: room.role, startedAt: state.startedAt, finishedAt: state.finishedAt, deadlineAt: stageDeadline(stage, state), attempt: state.attempt, serverNow: client.now() };
  if (!force && frameDocument.preserves(p)) return;
  const signature = JSON.stringify({ ...p, serverNow: 0 });
  if (!force && signature === frameSignature) return;
  frameSignature = signature; frameConfiguredKey = stage.id; lastFrameArtifact = p.artifact; frameDocument.configured(p, draft?.version ?? state.version);
  $('stageFrame').contentWindow.postMessage({ type: 'interview:configure', payload: p }, location.origin);
}
async function showFrame() {
  const stage = currentStage(); if (!stage) return;
  const key = stage.id + ':' + stage.lab + ':' + room.config.domainId + ':' + stage.exerciseId;
  if (key === frameKey) { configureFrame(); return; }
  frameKey = key; frameDocument.clear(); frameReady = false; frameSignature = ''; frameConfiguredKey = ''; lastFrameArtifact = null; $('editorLoading').hidden = false;
  const url = window.AnalystNavigation.pageUrl(['er', 'sql', 'api'].includes(stage.lab) ? stage.lab : 'lab');
  url.searchParams.set('embed','1'); url.searchParams.set('domain',room.config.domainId);
  if (stage.exerciseId) url.searchParams.set('exercise',stage.exerciseId);
  url.searchParams.set('level',stage.level);
  if (stage.dialect) url.searchParams.set('dialect',stage.dialect);
  if (!['er','sql','api'].includes(stage.lab)) url.searchParams.set('lab',stage.lab);
  if (client.token) {
    const activeClient=client,roomId=room.id;
    try {
      const grant=await apiRequest('/api/interviews/'+roomId+'/shell-access',{token:client.token,method:'POST',body:{lab:stage.lab}});
      if(client!==activeClient||room?.id!==roomId||frameKey!==key)return;
      if(grant.url!=='/guest-lab/'+roomId+'/'+stage.lab)throw new Error('Не удалось открыть редактор этой комнаты.');
      url.pathname=grant.url;
    } catch(error) {
      if(client===activeClient&&frameKey===key){frameKey='';showError(error);}
      return;
    }
  }
  $('stageFrame').src = url.href;
}
async function captureFrame({ lock = false } = {}) {
  if (!frameReady || !currentStage()) throw new Error('Редактор ещё загружается. Дождитесь его появления и повторите действие.');
  return new Promise((resolve, reject) => {
    const requestId = uuid();
    const timer = setTimeout(() => { if (snapshotResolve?.id === requestId) snapshotResolve = null; reject(new Error('Редактор не передал решение. Этап остаётся открытым — повторите действие.')); }, 5000);
    snapshotResolve = { id: requestId, stageId: frameDocument.payload?.stageId ?? selectedStageId, attempt: frameDocument.payload?.attempt ?? currentState().attempt, resolve: artifact => { clearTimeout(timer); snapshotResolve = null; resolve(artifact); } };
    $('stageFrame').contentWindow.postMessage({ type: 'interview:command', command: 'snapshot', requestId, lock }, location.origin);
  });
}
addEventListener('message', event => {
  if (!room || event.origin !== location.origin || event.source !== $('stageFrame').contentWindow || !event.data || typeof event.data !== 'object') return;
  const data = event.data;
  if (data.type === 'lab:ready') { frameReady = true; $('editorLoading').hidden = true; configureFrame(true); return; }
  if (data.type === 'lab:error') { showError(new Error(data.message)); return; }
  if (!['lab:change','lab:snapshot'].includes(data.type) || !data.artifact || !currentStage()) return;
  if (data.type === 'lab:snapshot') {
    if (data.requestId === snapshotResolve?.id && (!data.stageId || data.stageId === snapshotResolve.stageId) && (data.attempt == null || data.attempt === snapshotResolve.attempt)) snapshotResolve.resolve(data.artifact);
    return;
  }
  if (data.stageId && data.stageId !== selectedStageId) return;
  if (data.attempt != null && data.attempt !== currentState().attempt) return;
  lastFrameArtifact = data.artifact;
  if (!canWrite() || frameConfiguredKey !== selectedStageId) return;
  const bytes = new TextEncoder().encode(JSON.stringify(data.artifact)).length;
  if (bytes > 250000) { showError(new Error('Решение больше 250 КБ. Скачайте его и сократите объём перед синхронизацией.')); return; }
  if (JSON.stringify(data.artifact) === JSON.stringify(pending.get(selectedStageId)?.artifact ?? currentState().artifact)) return;
  pending.set(selectedStageId, { artifact: data.artifact, attempt: currentState().attempt, version: draftVersion(), savedAt: Date.now() });
  persistPending(); connection('Сохраняем изменения…', false);
  clearTimeout(draftTimer); if (!conflictBlocked) draftTimer = setTimeout(() => flushPending().catch(showError), 350);
});
function flushPending() {
  if (activeFlush) return activeFlush;
  clearTimeout(draftTimer);
  activeFlush = (async () => { do { await performFlush(); } while (hasWritablePending()); })().finally(() => { activeFlush = null; });
  return activeFlush;
}
async function captureConflictDraft() {
  const configured = frameDocument.payload;
  if (!frameReady || !configured || configured.role !== 'candidate' || configured.stageId !== selectedStageId || snapshotResolve || timeoutCapture) return false;
  const stageId = configured.stageId, attempt = configured.attempt, version = draftVersion(stageId, { attempt, version: room.state.stages[stageId]?.version });
  try {
    const artifact = await captureFrame({ lock: true });
    pending.set(stageId, { artifact, attempt, version, savedAt: Date.now() }); persistPending(); uncapturedConflict = false; return true;
  } catch (error) { uncapturedConflict = true; showError(error); /* The locked iframe keeps its unsent text for another capture attempt. */ return false; }
}
async function performFlush() {
  if (conflictBlocked) throw new Error('Сначала проверьте восстановленный черновик. Можно скачать его или оставить серверный вариант.');
  saveRunning = true;
  try {
    for (const [stageId, draft] of [...pending.entries()]) {
      if (room.state.stages[stageId].attempt === draft.attempt && waitingForTime(stageId)) continue;
      if (!canWrite(stageId) || room.state.stages[stageId].attempt !== draft.attempt) { conflictBlocked = true; $('draftRecovery').hidden = false; throw new Error('Попытка уже изменена. Черновик сохранён отдельно.'); }
      const run = draft.artifact?.extra?.lastRun;
      const expectedVersion = draft.version ?? room.state.stages[stageId].version;
      await client.mutate('save', { stageId, artifact: draft.artifact, expectedAttempt: draft.attempt, expectedStageVersion: expectedVersion, ...(run?.finishedAt && run.finishedAt !== room.state.stages[stageId].artifact?.extra?.lastRun?.finishedAt ? { checkpoint: 'run' } : {}) });
      frameDocument.acknowledged(stageId, draft.attempt, expectedVersion + 1);
      if (pending.get(stageId) === draft) pending.delete(stageId);
      else if (pending.get(stageId)?.attempt === draft.attempt) pending.get(stageId).version = expectedVersion + 1;
      persistPending(); refreshSaveStatus();
    }
  } catch (error) { persistPending(); connection(error.message, true); if (error.status === 409 || /другой вкладке|Попытка/.test(error.message)) { conflictBlocked = true; $('draftRecovery').hidden = false; uncapturedConflict = true; updateFrameMode(); await captureConflictDraft(); } throw error; }
  finally { saveRunning = false; refreshSaveStatus(); updateFrameMode(); if (hasWritablePending() && !conflictBlocked && navigator.onLine) { clearTimeout(draftTimer); draftTimer = setTimeout(() => flushPending().catch(error => connection(error.message, true)), 3500); } }
}
async function switchStage(id) {
  if (id === selectedStageId || actionBusy) return;
  if (conflictBlocked) throw new Error('Сначала скачайте или восстановите локальный черновик либо оставьте серверный вариант.');
  let canReconfigure = false;
  actionBusy = true; renderStage();
  try {
    if (!isObserver() && waitingForTime(selectedStageId) && !(await freezeTimedEditor())) throw new Error('Редактор не передал итоговый черновик. Повторите действие, чтобы не потерять последние изменения.');
    if (timeoutCapture) await timeoutCapture;
    if (canWrite()) {
      framePaused = true;
      const artifact = await captureFrame({ lock: true }); canReconfigure = true;
      if (artifact) pending.set(selectedStageId, { artifact, attempt: currentState().attempt, version: draftVersion() });
      persistPending(); await flushPending();
    }
    if (assessmentDirty && isObserver()) await saveAssessment();
    if (isObserver() || room.readOnly) { selectedStageId = id; following = false; resetSignatures(); renderRoom(room, 'local'); }
    else { await client.mutate('current-stage', { stageId: id }); selectedStageId = id; resetSignatures(); renderRoom(room, 'local'); }
  } finally { actionBusy = false; framePaused = false; renderStage(); if (canReconfigure && !conflictBlocked) configureFrame(true); else updateFrameMode(); }
}
function resetSignatures() { qaSignature = historySignature = rubricSignature = stageListSignature = ''; }
function renderStageList() {
  const selectable = !room.state.everStarted && !room.readOnly && !isObserver();
  const choiceGrades = new Map(choicesDirty ? [...document.querySelectorAll('[data-stage-grade]')].map(select => [select.dataset.stageGrade, select.value]) : []);
  const choiceTasks = new Map(choicesDirty ? [...document.querySelectorAll('[data-stage-choice]')].map(select => [select.dataset.stageChoice, select.value]) : []);
  if (selectable && room.config.allowTaskChoice) {
    const labs = room.config.stages.map(stage => stage.lab);
    if (labs.some(lab => !selectionCatalog.has(lab, room.config.domainId, room.id))) {
      void loadSelections(labs, room.config.domainId, { room: room.id, token: client.token }).then(() => { stageListSignature = ''; renderStageList(); }).catch(error => { $('roomError').textContent = error.message; $('roomError').hidden = false; });
    }
  }
  const signature = JSON.stringify([actionBusy, room.config, room.state.stages && Object.entries(room.state.stages).map(([id,s]) => [id,s.attempt,s.startedAt,s.finishedAt,s.deadlineAt,stageTimeExpired(room.config.stages.find(stage => stage.id === id),s,client.now())]), selectedStageId, room.role, room.state.everStarted]);
  if (signature === stageListSignature) return; stageListSignature = signature;
  $('stageList').replaceChildren(...room.config.stages.map((stage,index) => {
    const state = room.state.stages[stage.id]; const wrapper = el('div');
    wrapper.append(el('button', { class: 'stage-item' + (stage.id === selectedStageId ? ' active' : '') + (state.finishedAt ? ' completed' : ''), disabled: actionBusy, 'aria-current': stage.id === selectedStageId ? 'step' : 'false', onclick: safely(() => switchStage(stage.id)) }, el('b', { text: (state.finishedAt ? '✓ ' : '') + (index + 1) + '. ' + getModule(stage.lab).title }), el('small', { text: gradeTitle(stage.level) + ' · ' + stageStatus(state, stage) + ' · ' + (stage.untimed ? 'без таймера' : stage.minutes + ' мин') })));
    if (selectable && room.config.allowTaskChoice) {
      const select = el('select', { class: 'stage-choice', 'aria-label': 'Задание для ' + getModule(stage.lab).title }); select.dataset.stageChoice = stage.id;
      const grade = el('select', { class: 'stage-choice', 'aria-label': 'Грейд для ' + getModule(stage.lab).title }); options(grade, GRADES, choiceGrades.get(stage.id) || stage.level); grade.dataset.stageGrade = stage.id;
      const fill = selected => { const items = visibleExercises(stage.lab, room.config.domainId, grade.value, room.id); if (selected === stage.exerciseId && grade.value === stage.level && !items.some(item => item.id === selected)) items.unshift({ id: selected, title: stage.title + ' · текущее задание' }); options(select, items.length ? items : [{ id: '', title: 'Нет доступных заданий' }], selected); };
      fill(choiceTasks.get(stage.id) || stage.exerciseId); if (!select.value) select.selectedIndex = 0;
      grade.addEventListener('change', () => { fill(null); choicesDirty = true; });
      select.addEventListener('change', () => { choicesDirty = true; }); wrapper.append(grade, select);
    }
    return wrapper;
  }));
}
function renderRoom(next, source) {
  if (next.config?.domainSnapshot || next.config?.stages?.some(stage => stage.exerciseSnapshot)) installRoomCatalog(next.config);
  const previous = room; room = next;
  if (!room.state) return;
  if (!selectedStageId || (!timeoutCapture && !snapshotResolve && isObserver() && following && !assessmentDirty)) selectedStageId = room.state.currentStageId;
  if (!room.state.stages[selectedStageId]) selectedStageId = room.config.stages[0].id;
  $('roomTitle').textContent = room.config.title; document.title = room.config.title + ' · Analyst Lab';
  $('roomRole').textContent = isObserver() ? 'ПАНЕЛЬ ИНТЕРВЬЮЕРА' : 'РАБОЧЕЕ МЕСТО КАНДИДАТА';
  $('roomMeta').textContent = ((room.config.domainSnapshot || DOMAINS.find(domain => domain.id === room.config.domainId))?.title || room.config.domainId) + ' · ' + room.config.stages.length + ' этапов · ' + (room.accountBound ? 'Работа сохранена в учётной записи' : room.expired ? 'Сессия завершена, доступен отчёт' : 'Ссылка до ' + date(room.expiresAt) + ' МСК');
  const choice = !isObserver() && !room.state.everStarted && !room.readOnly && (room.config.allowDomainChoice || room.config.allowTaskChoice);
  $('candidateChoices').hidden = !choice; $('roomDomain').disabled = !room.config.allowDomainChoice;
  if (!choicesDirty) $('roomDomain').value = room.config.domainId;
  $('expiryNote').textContent = room.accountBound ? 'Продолжите эту работу из учебного раздела на любом устройстве после входа.' : 'Кандидат: до ' + date(room.expiresAt) + (isObserver() ? '. Отчёт: до ' + date(room.reportExpiresAt) : '');
  $('followCandidate').hidden = !isObserver(); $('followCandidate').textContent = following ? 'Следуем за кандидатом' : 'Следовать за кандидатом';
  const personAt = isObserver() ? room.presence?.candidateAt : room.presence?.observerAt;
  $('presenceNote').textContent = (isObserver() ? 'Кандидат' : 'Интервьюер') + (personAt && client.now() - personAt < 20000 ? ' на связи' : personAt ? ' был на связи ' + date(personAt) : ' ещё не подключился');
  renderStageList(); renderStage(); renderQA(); renderHistory(); renderAssessment(); showFrame();
  submissionPanel.update(room.accountBound && !client.snapshot ? { runId: room.id, actorKey: room.accountUserId + ':' + room.role, actorId: room.accountUserId, review: room.review, submissionReady: !conflictBlocked && room.config.stages.every(stage => { const state = room.state.stages[stage.id]; return state.startedAt != null && (state.artifact != null || (stage.id === selectedStageId && canWrite())); }) } : null);
  $('submissionSnapshotNotice').hidden = !client.snapshot;
  if (client.snapshot) { $('submissionSnapshotTitle').textContent = 'Сдача №' + (client.submission?.number || '') + ' · ' + date(client.submittedAt) + ' · только чтение'; $('submissionCurrentLink').href = '/interview?' + new URLSearchParams({ room: room.id, account: '1' }); $('historyTab').hidden = true; $('historyPanel').hidden = true; $('followCandidate').hidden = true; }
  if (hasWritablePending() && !activeFlush && !conflictBlocked && !timeoutCapture) { clearTimeout(draftTimer); draftTimer = setTimeout(() => flushPending().catch(showError), 0); }
  if (source === 'expired') { $('roomError').textContent = 'Срок доступа завершён. Редактирование отключено.'; $('roomError').hidden = false; }
  else if (previous?.config.domainId !== room.config.domainId) $('roomError').hidden = true;
}
function renderStage() {
  const stage = currentStage(), state = currentState(); if (!stage) return;
  $('stageModule').textContent = getModule(stage.lab).title + ' · ' + levelNames[stage.level]; $('stageTitle').textContent = stage.title; $('stageDescription').textContent = stage.description;
  $('attemptLabel').textContent = 'Попытка ' + state.attempt;
  const index = room.config.stages.findIndex(item => item.id === stage.id);
  const completed = room.config.stages.filter(item => room.state.stages[item.id].finishedAt != null).length;
  $('stageProgress').textContent = 'Этап ' + (index + 1) + ' из ' + room.config.stages.length + ' · завершено ' + completed + ' · осталось ' + (room.config.stages.length - completed);
  $('previousStage').disabled = actionBusy || index === 0;
  $('nextStage').disabled = actionBusy || index === room.config.stages.length - 1;
  $('askQuestion').hidden = isObserver() || room.readOnly;
  $('restoreHistory').hidden = !restorableArtifact(openHistory, room, selectedStageId, client.now());
  refreshSaveStatus();
  const candidate = !isObserver() && !room.readOnly;
  $('startStage').hidden = !candidate || !!state.startedAt; $('finishStage').hidden = !candidate || !state.startedAt || !!state.finishedAt;
  $('finishStageFullscreen').hidden = $('finishStage').hidden; $('finishStageFullscreen').disabled = actionBusy || room.readOnly;
  $('resetStage').hidden = !candidate || !state.startedAt || waitingForTime(stage.id) || room.review?.status === 'changes_requested'; $('resumeStage').hidden = !candidate || !state.finishedAt || waitingForTime(stage.id);
  $('stageTimeForm').hidden = !isObserver() || room.readOnly || stage.untimed === true;
  $('stageTimeMinutes').disabled = !!state.finishedAt || actionBusy; $('applyStageTime').disabled = !!state.finishedAt || actionBusy;
  $('stageTimeInputLabel').textContent = state.startedAt == null ? 'Время задания, минут' : 'Добавить минут';
  $('applyStageTime').textContent = state.startedAt == null ? 'Установить время' : 'Добавить время';
  const timeFormKey = stage.id + ':' + state.attempt + ':' + (state.startedAt == null ? stage.minutes : 'active');
  if ($('stageTimeMinutes').dataset.key !== timeFormKey) { $('stageTimeMinutes').dataset.key = timeFormKey; $('stageTimeMinutes').value = state.startedAt == null ? stage.minutes : 5; }
  $('stageTimeHelp').textContent = state.finishedAt ? 'Этап завершён.' : state.startedAt == null ? 'От 1 до 180 минут. Отсчёт начнётся после запуска курсантом.' : room.accountBound ? 'После добавления времени редактор курсанта разблокируется автоматически.' : 'После истечения времени редактор разблокируется автоматически. Продление ограничено сроком ссылки.';
  for (const id of ['startStage','finishStage','resetStage','resumeStage','checkpointStage']) $(id).disabled = actionBusy || room.readOnly || (id === 'checkpointStage' && (!state.startedAt || waitingForTime(stage.id)));
  const conditions = room.state.conditions.filter(item => item.stageId === stage.id);
  $('stageConditions').replaceChildren(...conditions.map(item => el('div', { class: 'condition-card' }, el('b', { text: 'Изменение условия · ' + date(item.createdAt) }), item.text)));
  renderStageList(); tick();
}
function tick() {
  if (!room || !currentStage()) return;
  const state = currentState(), stage = currentStage();
  const { elapsed, remaining, warning, expired } = stageTiming(stage, state, client.now());
  $('stageTime').textContent = stage.untimed ? duration(elapsed) : duration(state.finishedAt ? elapsed : Math.ceil(Math.max(0, remaining)));
  $('editorTime').textContent = $('stageTime').textContent;
  $('editorTime').title = state.finishedAt ? 'Затрачено на этап' : 'Осталось на этап';
  $('stageTimeLabel').textContent = stage.untimed ? 'без ограничения времени' : state.finishedAt ? 'затрачено' : !state.startedAt ? 'на выполнение' : remaining <= 0 ? 'время истекло' : 'осталось';
  document.querySelector('.stage-clock').classList.toggle('overdue', !!state.startedAt && !state.finishedAt && remaining <= 0);
  $('timeExpired').hidden = !expired || !!room.review?.locked || !!client.snapshot;
  $('timeExpiredText').textContent = isObserver() ? 'Время задания вышло. Ввод курсанта заблокирован. Добавьте время, чтобы продолжить работу.' : 'Время задания вышло. Ввод заблокирован. Попросите интервьюера добавить время. Непереданный ответ можно скачать как черновик.';
  $('downloadTimedAnswer').hidden = isObserver() || !pending.has(stage.id);
  updateFrameMode();
  if (!isObserver() && expired && !room.readOnly && !client.snapshot) freezeTimedEditor();
  if (!isObserver() && waitingForTime(stage.id)) { $('resetStage').hidden = true; $('resumeStage').hidden = true; $('restoreHistory').hidden = true; }
  if (client.snapshot) { $('stageTime').textContent = duration(elapsed); $('editorTime').textContent = $('stageTime').textContent; $('stageTimeLabel').textContent = 'на момент сдачи'; }
  const warn = !isObserver() && !room.readOnly && warning;
  $('timeWarning').hidden = !warn;
  if (warn) {
    const key = stage.id + ':' + state.attempt + ':' + state.startedAt + ':' + stageDeadline(stage, state);
    if (!warnedAttempts.has(key)) { warnedAttempts.add(key); toast('До конца этапа осталось не больше двух минут. Завершите решение и проверьте сохранение.'); }
  }
}
async function freezeTimedEditor() {
  const stage = currentStage(), state = currentState();
  const key = stage.id + ':' + state.attempt + ':' + stageDeadline(stage, state);
  if (timeoutCapture) return timeoutCapture;
  if (frozenDeadlines.has(key) || !frameReady) return true;
  if (snapshotResolve || conflictBlocked) return false;
  const stageId = stage.id, attempt = state.attempt, snapshotVersion = draftVersion(stage.id, state);
  let captured = false;
  timeoutCapture = (async () => {
    try {
      const artifact = await captureFrame({ lock: true }); captured = true;
      if (room.state.stages[stageId]?.attempt !== attempt) {
        pending.set(stageId, { artifact, attempt, version: snapshotVersion, savedAt: Date.now() }); persistPending();
        conflictBlocked = true; $('draftRecovery').hidden = false; return false;
      }
      if (JSON.stringify(artifact) !== JSON.stringify(room.state.stages[stageId].artifact)) {
        pending.set(stageId, { artifact, attempt, version: draftVersion(stageId), savedAt: Date.now() }); persistPending();
      }
      frozenDeadlines.add(key); return true;
    } catch (error) { frozenDeadlines.delete(key); showError(error); return false; }
    finally {
      timeoutCapture = null; if (captured && !conflictBlocked) configureFrame(true); else updateFrameMode(); refreshSaveStatus();
      if (hasWritablePending() && !conflictBlocked) flushPending().catch(showError);
    }
  })();
  return timeoutCapture;
}
function renderQA() {
  const relevant = ['questions','hints','conditions'].map(key => room.state[key].filter(item => item.stageId === selectedStageId));
  const signature = JSON.stringify([selectedStageId, room.role, room.readOnly, relevant]);
  if (signature === qaSignature) return; qaSignature = signature;
  const answers = new Map([...$('questionList').querySelectorAll('[data-answer]')].map(input => [input.dataset.answer, input.value]));
  $('questionList').replaceChildren(...relevant[0].map(question => {
    const card = el('article', { class: 'qa-card' }, el('b', { text: 'Вопрос кандидата' }), el('p', { text: question.text }), el('time', { text: date(question.createdAt) }));
    if (question.answer) card.append(el('div', { class: 'answer' }, el('b', { text: 'Ответ интервьюера' }), el('p', { text: question.answer })));
    if (isObserver() && !room.readOnly) {
      const input = el('textarea', { rows: 2, maxLength: 6000, value: answers.get(question.id) ?? question.answer ?? '', placeholder: 'Ответ на уточнение', required: true, 'aria-label': 'Ответ интервьюера на вопрос' }); input.dataset.answer = question.id;
      const form = el('form', {}, input, el('button', { type: 'submit', class: 'button outline', text: question.answer ? 'Обновить ответ' : 'Ответить' }));
      form.addEventListener('submit', safely(async event => { event.preventDefault(); await client.mutate('answer', { questionId: question.id, text: input.value.trim() }); })); card.append(form);
    }
    return card;
  }));
  if (!relevant[0].length) $('questionList').append(el('p', { class: 'muted', text: 'Уточняющих вопросов по этому этапу пока нет.' }));
  $('questionForm').hidden = isObserver() || room.readOnly;
  const unanswered = relevant[0].filter(question => !question.answer).length;
  document.querySelector('[data-panel="qa"]').textContent = 'Вопросы и условия' + (unanswered ? ' · без ответа: ' + unanswered : '');
  $('interviewerActions').hidden = !isObserver() || room.readOnly;
  $('hintList').replaceChildren(...relevant[1].map(hint => el('article', { class: 'hint-card' }, el('b', { text: 'Подсказка интервьюера' }), el('p', { text: hint.text }), el('time', { text: date(hint.createdAt) }))));
  if (isObserver()) {
    const material = room.materials?.[selectedStageId]; const mount = $('interviewerMaterials'); mount.replaceChildren();
    if (material) {
      mount.append(el('p', { text: material.assessorNote || '' }));
      if (material.hints?.length) {
        mount.append(el('h3', { text: 'Вопросы для обсуждения' }));
        for (const hint of material.hints) mount.append(el('p', {}, hint, ' ', el('button', { class: 'text-button', text: 'Вставить', onclick: () => { $('hintText').value = hint; $('hintText').focus(); } })));
      }
      for (const finding of material.reviewFindings || []) mount.append(el('div', { class: 'qa-card' }, el('b', { text: finding.problem }), el('p', { text: 'Последствия: ' + finding.consequence }), el('p', { text: 'Возможное исправление: ' + finding.repair })));
    }
  }
}
function renderHistory() {
  const list = (room.history || []).filter(item => item.stageId === selectedStageId);
  const signature = JSON.stringify(list); if (signature === historySignature) return; historySignature = signature;
  const names = { 'revision-return': 'Возврат на доработку', 'set-time': 'Настроено время задания', 'extend-time': 'Интервьюер добавил время', autosave: 'Автосохранение версии', start: 'Начало этапа', save: 'Контрольная версия', periodic: 'Автосохранение версии', auto: 'Автосохранение версии', run: 'Запуск SQL', checkpoint: 'Сохранена версия', manual: 'Сохранена версия', finish: 'Завершение этапа', reset: 'Перед сбросом времени', resume: 'Продолжение этапа' };
  $('historyList').replaceChildren(...list.map(item => el('div', { class: 'history-card' }, el('div', {}, el('strong', { text: names[item.reason] || 'Версия решения' }), el('small', { text: date(item.createdAt) + ' · попытка ' + item.attempt })), el('button', { class: 'button outline', text: 'Открыть', 'aria-label': 'Открыть версию от ' + date(item.createdAt) + ', попытка ' + item.attempt, onclick: safely(async () => {
    openHistory = await client.getHistory(item.id);
    $('historyTitle').textContent = names[item.reason] || 'Версия решения'; $('historyMeta').textContent = date(item.createdAt) + ' · попытка ' + item.attempt;
    $('historyCode').textContent = JSON.stringify(openHistory, null, 2); $('restoreHistory').hidden = !restorableArtifact(openHistory, room, selectedStageId, client.now()); $('historyDialog').showModal();
  }) }))));
  if (!list.length) $('historyList').append(el('p', { class: 'muted', text: 'История появится после начала этапа.' }));
}
function renderAssessment() {
  $('assessmentTab').hidden = !isObserver();
  if (!isObserver()) return;
  const rubric = room.rubrics?.[selectedStageId];
  $('assessmentGrade').textContent = rubric?.gradeExpectation || gradeTitle(currentStage().level);
  const signature = JSON.stringify([selectedStageId, rubric, room.assessment, room.config, room.readOnly]);
  if (signature === rubricSignature || assessmentDirty) return; rubricSignature = signature;
  assessmentBaseline = clone(room.assessment || {});
  assessmentConfigBaseline = clone(room.config);
  draftAssessment = clone(room.assessment || { stages: {}, summary: '' }); draftAssessment.stages ||= {};
  const stage = draftAssessment.stages[selectedStageId] || { scores: {}, evidence: {}, notes: '' };
  $('rubricList').replaceChildren(...(rubric?.criteria || []).map(criterion => {
    const select = el('select', { 'aria-label': 'Оценка: ' + criterion.title, disabled: !canAssessWork() });
    options(select, [{ id: '', title: 'Не проверялось' }, { id: '0', title: '0 · Не решено' }, { id: '1', title: '1 · Частично' }, { id: '2', title: '2 · Достаточно' }, { id: '3', title: '3 · Уверенно' }], stage.scores?.[criterion.id] == null ? '' : String(stage.scores[criterion.id]));
    select.dataset.score = criterion.id; select.addEventListener('change', () => { assessmentDirty = true; following = false; $('assessmentStatus').textContent = 'Есть несохранённые оценки'; });
    const evidence = el('textarea', { rows: 2, maxLength: 4000, value: stage.evidence?.[criterion.id] || '', placeholder: 'Основание: фрагмент решения или ответ кандидата', readOnly: !canAssessWork(), 'aria-label': 'Основание оценки: ' + criterion.title });
    evidence.dataset.evidence = criterion.id; evidence.addEventListener('input', () => { assessmentDirty = true; following = false; $('assessmentStatus').textContent = 'Есть несохранённые оценки'; });
    return el('div', { class: 'rubric-row' }, el('div', { class: 'rubric-heading' }, el('h3', { text: criterion.title }), select), el('p', { text: criterion.description }), evidence);
  }));
  if (!rubric?.criteria?.length) $('rubricList').append(el('p', { class: 'muted', text: 'Для собственного задания используйте комментарий с наблюдаемыми критериями.' }));
  $('assessorNotes').value = stage.notes || ''; $('assessorSummary').value = draftAssessment.summary || '';
  $('assessorNotes').readOnly = $('assessorSummary').readOnly = !canAssessWork(); $('saveAssessment').disabled = !canAssessWork();
}
async function saveAssessment() {
  if (!isObserver() || !canAssessWork()) return;
  const data = clone(draftAssessment || room.assessment || { stages: {}, summary: '' }); data.stages ||= {};
  const stage = { scores: {}, evidence: {}, notes: $('assessorNotes').value };
  for (const field of $('rubricList').querySelectorAll('[data-score]')) stage.scores[field.dataset.score] = field.value === '' ? null : Number(field.value);
  for (const field of $('rubricList').querySelectorAll('[data-evidence]')) stage.evidence[field.dataset.evidence] = field.value;
  data.stages[selectedStageId] = stage; data.summary = $('assessorSummary').value;
  $('saveAssessment').disabled = true;
  try { await client.mutate('assessment', { assessment: data, assessmentBaseline: assessmentBaseline || room.assessment, assessmentConfigBaseline: assessmentConfigBaseline || room.config }); assessmentDirty = false; draftAssessment = clone(data); rubricSignature = ''; renderAssessment(); $('assessmentStatus').textContent = 'Оценка сохранена'; }
  finally { $('saveAssessment').disabled = !room || !canAssessWork(); }
}
for (const id of ['assessorNotes','assessorSummary']) $(id).addEventListener('input', () => { assessmentDirty = true; following = false; $('assessmentStatus').textContent = 'Есть несохранённые оценки'; });
$('saveAssessment').addEventListener('click', safely(saveAssessment));
document.querySelectorAll('[data-panel]').forEach(button => button.addEventListener('click', () => {
  for (const tab of document.querySelectorAll('[data-panel]')) { const active = tab === button; tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active)); $(tab.dataset.panel + 'Panel').hidden = !active; }
}));
async function verifyWorkspaceIdentity() {
  const active = client, expected = room?.accountUserId;
  if (!active || !expected) throw new Error('Откройте сохранённую работу после входа.');
  const actor = await refreshSharingPermissions();
  if (!actor || client !== active || actor.id !== expected || room?.accountUserId !== expected) {
    active.invalidateIdentity();
    throw new Error('Учётная запись изменилась. Откройте работу из учебного раздела.');
  }
}
async function submitAccountWork({ expectedVersion, comment }) {
  if (!client || client.snapshot || !room?.accountBound || room.role !== 'candidate') throw new Error('Сдать можно только собственное назначенное домашнее задание.');
  if (actionBusy || snapshotResolve || conflictBlocked || uncapturedConflict) throw new Error('Сначала завершите сохранение или разберите локальный черновик.');
  actionBusy = true; framePaused = true; renderStage();
  const workId = room.id, identity = room.accountUserId;
  let synchronized = false;
  try {
    await verifyWorkspaceIdentity();
    if (timeoutCapture) await timeoutCapture;
    if (canWrite()) {
      const stageId = selectedStageId, attempt = frameDocument.payload?.attempt ?? currentState().attempt, version = draftVersion(stageId);
      let artifact;
      try { artifact = await captureFrame({ lock: true }); }
      catch (reason) { uncapturedConflict = true; conflictBlocked = true; $('draftRecovery').hidden = false; throw reason; }
      if (JSON.stringify(artifact) !== JSON.stringify(room.state.stages[stageId]?.artifact)) pending.set(stageId, { artifact, attempt, version });
      persistPending();
      if (room.state.stages[stageId]?.attempt !== attempt) { conflictBlocked = true; $('draftRecovery').hidden = false; throw new Error('Попытка изменилась во время сохранения. Локальный ответ сохранён отдельно; сдача не выполнена.'); }
    }
    await flushPending();
    await client.queue;
    if (pending.size || uncapturedConflict || conflictBlocked) throw new Error('Есть неподтверждённый локальный ответ. Сначала сохраните его после продления времени или скачайте черновик. Сдача не выполнена.');
    if (client.identityInvalidated || room.id !== workId || room.accountUserId !== identity) throw new Error('Учётная запись изменилась. Откройте работу из учебного раздела.');
    synchronized = true;
    const result = await submissionMutation.send(`/api/learning/works/${encodeURIComponent(workId)}/submit`, { expectedRevision: room.revision, expectedVersion, expectedActorId: identity, comment });
    await client.refresh();
    return result;
  } catch (reason) {
    // Keep an uncertain response and local text separate; never replay an action
    // automatically or replace the iframe with a different server draft.
    persistPending();
    if (synchronized && !pending.size && !uncapturedConflict && !client.identityInvalidated) { try { await client.refresh(); } catch { /* The form retains its text for a manual refresh. */ } }
    throw reason;
  } finally { actionBusy = false; framePaused = false; renderStage(); updateFrameMode(); }
}
async function stageAction(action) {
  if (actionBusy || !currentStage()) return;
  if (conflictBlocked) throw new Error('Сначала скачайте или восстановите локальный черновик либо оставьте серверный вариант.');
  let canReconfigure = false;
  actionBusy = true; renderStage(); $('roomError').hidden = true;
  try {
    let captured;
    if (!isObserver() && waitingForTime(selectedStageId) && !(await freezeTimedEditor())) throw new Error('Редактор не передал итоговый черновик. Повторите действие, чтобы не потерять последние изменения.');
    if (timeoutCapture) await timeoutCapture;
    if (canWrite()) {
      framePaused = true;
      captured = await captureFrame({ lock: true }); canReconfigure = true;
      if (captured) pending.set(selectedStageId, { artifact: captured, attempt: currentState().attempt, version: draftVersion() });
      persistPending();
      await flushPending();
    }
    const fields = { stageId: selectedStageId, expectedAttempt: currentState().attempt };
    if (Number.isSafeInteger(currentState().version)) fields.expectedStageVersion = currentState().version;
    if (action === 'finish' && captured) fields.artifact = captured;
    await client.mutate(action, fields); canReconfigure = true;
    frameSignature = ''; configureFrame(true);
    if (action === 'reset') toast('Время сброшено. Решение сохранено, предыдущая попытка доступна в истории.');
  } finally { actionBusy = false; framePaused = false; renderStage(); if (canReconfigure && !conflictBlocked) configureFrame(true); else updateFrameMode(); }
}
for (const [id, action] of [['startStage','start'],['finishStage','finish'],['finishStageFullscreen','finish'],['resumeStage','resume'],['resetStage','reset'],['checkpointStage','checkpoint']]) $(id).addEventListener('click', safely(() => stageAction(action)));
$('followCandidate').addEventListener('click', safely(async () => { if (assessmentDirty) await saveAssessment(); following = true; selectedStageId = room.state.currentStageId; resetSignatures(); renderRoom(room, 'local'); }));
$('roomDomain').addEventListener('change', () => { choicesDirty = true; });
$('applyChoices').addEventListener('click', safely(async () => {
  const choices = Object.fromEntries([...document.querySelectorAll('[data-stage-choice]')].map(select => [select.dataset.stageChoice, select.value]));
  const domainId = $('roomDomain').value;
  // A new domain needs its own valid exercise ids; preserve difficulty by module.
  if (domainId !== room.config.domainId) for (const stage of room.config.stages) {
    const selectedGrade = [...document.querySelectorAll('[data-stage-grade]')].find(select => select.dataset.stageGrade === stage.id)?.value || stage.level;
    await loadSelections([stage.lab], domainId, { room: room.id, token: client.token, refresh: true });
    const selected = visibleExercises(stage.lab, domainId, selectedGrade, room.id)[0];
    if (!selected) throw new Error('В выбранной области нет доступного задания для «' + getModule(stage.lab).title + '».');
    choices[stage.id] = selected.id;
  }
  await client.mutate('choose', { domainId, ...(room.config.allowTaskChoice ? { choices } : {}) });
  choicesDirty = false; frameKey = ''; resetSignatures(); renderRoom(room, 'local'); toast('Выбор сохранён');
}));
$('stageTimeForm').addEventListener('submit', safely(async event => {
  event.preventDefault();
  if (!isObserver() || room.readOnly || actionBusy) return;
  const minutes = Number($('stageTimeMinutes').value);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 180) throw new Error('Укажите целое число от 1 до 180 минут.');
  actionBusy = true; renderStage();
  try { if (assessmentDirty) await saveAssessment(); await client.mutate(currentState().startedAt == null ? 'set-time' : 'extend-time', { stageId: selectedStageId, minutes, expectedAttempt: currentState().attempt }); toast('Время задания обновлено'); }
  finally { actionBusy = false; renderStage(); }
}));
$('downloadTimedAnswer').addEventListener('click', safely(async () => { if (!(await freezeTimedEditor())) throw new Error('Не удалось получить последние изменения из редактора. Повторите скачивание.'); download('interview-timed-draft.json', JSON.stringify({ roomId: room.id, stageId: selectedStageId, artifact: pending.get(selectedStageId)?.artifact ?? currentState().artifact }, null, 2)); }));
$('questionForm').addEventListener('submit', safely(async event => { event.preventDefault(); const text = $('questionText').value.trim(); if (!text) return; await client.mutate('question', { stageId: selectedStageId, text }); $('questionText').value = ''; }));
$('hintForm').addEventListener('submit', safely(async event => { event.preventDefault(); const text = $('hintText').value.trim(); if (!text) return; await client.mutate('hint', { stageId: selectedStageId, text }); $('hintText').value = ''; }));
$('conditionForm').addEventListener('submit', safely(async event => { event.preventDefault(); const text = $('conditionText').value.trim(); if (!text) return; await client.mutate('condition', { stageId: selectedStageId, text }); $('conditionText').value = ''; }));
$('suggestCondition').addEventListener('click', () => { $('conditionText').value = room.materials?.[selectedStageId]?.changeRequest || 'Измените одно ограничение задачи и объясните последствия для данных, контракта и сценариев.'; $('conditionText').focus(); });
$('historyDownload').addEventListener('click', safely(async () => {
  const historyId = openHistory?.id;
  if (!historyId || !room || client?.identityInvalidated) return;
  if (isObserver() || room.accountBound) openHistory = await client.getHistory(historyId);
  if (!openHistory || client.identityInvalidated) return;
  download('interview-version.json', JSON.stringify(openHistory,null,2));
}));
$('recoverDraft').addEventListener('click', safely(async () => {
  if (uncapturedConflict && !(await captureConflictDraft())) throw new Error('Редактор не передал итоговый черновик. Повторите восстановление, чтобы не потерять последние изменения.');
  const entries = [...pending.entries()];
  if (entries.some(([id, draft]) => !canWrite(id) || draft.attempt !== room.state.stages[id].attempt)) throw new Error('Восстановление возможно только в той же активной попытке. Скачайте черновик, чтобы сохранить его отдельно.');
  conflictBlocked = false;
  for (const [id,draft] of entries) draft.version = room.state.stages[id].version;
  configureFrame(true); await flushPending(); $('draftRecovery').hidden = true;
}));
$('downloadDraft').addEventListener('click', safely(async () => { if (uncapturedConflict && !(await captureConflictDraft())) throw new Error('Не удалось получить последние изменения из редактора. Повторите скачивание.'); download('interview-unsent-draft.json', JSON.stringify({ roomId: client.id, savedAt: new Date().toISOString(), stages: [...pending.entries()] },null,2)); }));
$('discardDraft').addEventListener('click', () => { pending.clear(); conflictBlocked = false; uncapturedConflict = false; persistPending(); $('draftRecovery').hidden = true; configureFrame(true); refreshSaveStatus(); });

const fullscreenInert = new Map();
function updateWorkspaceMode() {
  $('editorWorkspace').classList.toggle('expanded', workspaceExpanded);
  $('toggleFullscreen').textContent = workspaceExpanded ? 'Выйти из полноэкранного режима' : 'На весь экран';
  $('toggleFullscreen').setAttribute('aria-pressed', String(workspaceExpanded));
  document.body.classList.toggle('workspace-expanded', workspaceExpanded);
  // The CSS fullscreen fallback needs the same keyboard boundary as native
  // fullscreen. Keep each pre-existing inert state so exiting restores it.
  if (workspaceExpanded) {
    let active = $('editorWorkspace');
    while (active?.parentElement && active.parentElement !== document.documentElement) {
      for (const sibling of active.parentElement.children) if (sibling !== active && !['SCRIPT', 'STYLE', 'DIALOG'].includes(sibling.tagName)) {
        if (!fullscreenInert.has(sibling)) fullscreenInert.set(sibling, sibling.inert);
        sibling.inert = true;
      }
      active = active.parentElement;
    }
  } else {
    for (const [element, inert] of fullscreenInert) element.inert = inert;
    fullscreenInert.clear();
  }
}
async function exitWorkspace() {
  if (document.fullscreenElement === $('editorWorkspace')) await document.exitFullscreen();
  workspaceExpanded = false; updateWorkspaceMode(); fullscreenFocus?.focus();
}
$('toggleFullscreen').addEventListener('click', safely(async () => {
  if (workspaceExpanded) return exitWorkspace();
  fullscreenFocus = document.activeElement; workspaceExpanded = true; updateWorkspaceMode();
  try { if ($('editorWorkspace').requestFullscreen) await $('editorWorkspace').requestFullscreen(); }
  catch { /* The expanded workspace also works without the browser Fullscreen API. */ }
  $('toggleFullscreen').focus();
}));
addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && workspaceExpanded) { workspaceExpanded = false; updateWorkspaceMode(); fullscreenFocus?.focus(); } });
addEventListener('keydown', event => { if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open]') && workspaceExpanded && !document.fullscreenElement) exitWorkspace().catch(showError); });
bindFrameEscape($('stageFrame'), () => workspaceExpanded && !document.fullscreenElement && !document.querySelector('dialog[open]'), () => { exitWorkspace().catch(showError); });
for (const [id, delta] of [['previousStage', -1], ['nextStage', 1]]) $(id).addEventListener('click', safely(() => {
  const index = room.config.stages.findIndex(stage => stage.id === selectedStageId);
  const target = room.config.stages[index + delta]; if (target) return switchStage(target.id);
}));
$('askQuestion').addEventListener('click', safely(async () => {
  if (workspaceExpanded) await exitWorkspace();
  document.querySelector('[data-panel="qa"]').click(); $('questionText').focus(); $('questionForm').scrollIntoView({ block: 'center', behavior: 'smooth' });
}));
$('restoreHistory').addEventListener('click', () => { $('restoreHistoryDialog').showModal(); });
$('confirmRestoreHistory').addEventListener('click', safely(async () => {
  const restored = restorableArtifact(openHistory, room, selectedStageId, client.now());
  if (!restored || actionBusy || conflictBlocked) throw new Error('Восстановление доступно только для текущего задания в активном этапе.');
  let canReconfigure = false;
  actionBusy = true; renderStage(); $('confirmRestoreHistory').disabled = true;
  try {
    framePaused = true;
    const captured = await captureFrame({ lock: true }); canReconfigure = true;
    pending.set(selectedStageId, { artifact: captured, attempt: currentState().attempt, version: draftVersion() });
    persistPending(); await flushPending();
    await client.mutate('checkpoint', { stageId: selectedStageId, expectedAttempt: currentState().attempt, expectedStageVersion: currentState().version });
    pending.set(selectedStageId, { artifact: restored, attempt: currentState().attempt, version: currentState().version, savedAt: Date.now() });
    persistPending(); connection('Сохраняется…', false); await flushPending();
    $('restoreHistoryDialog').close(); $('historyDialog').close(); toast('Версия восстановлена. Предыдущее решение сохранено в истории.');
  } finally { actionBusy = false; framePaused = false; $('confirmRestoreHistory').disabled = false; frameSignature = ''; renderStage(); if (canReconfigure && !conflictBlocked) configureFrame(true); else updateFrameMode(); }
}));

function artifactText(artifact) {
  if (!artifact) return 'Решение ещё не сохранено.';
  const answer = artifact.snapshot?.answer;
  if (answer) return answer.code ?? answer.sql ?? answer.source ?? JSON.stringify(answer,null,2);
  return artifact.source ?? JSON.stringify(artifact.data ?? artifact,null,2);
}
function reportData() {
  return { version: 2, exportedAt: new Date().toISOString(), id: room.id, role: room.role, title: room.config.title, createdAt: room.createdAt, expiresAt: room.expiresAt, reportExpiresAt: room.reportExpiresAt, config: room.config, state: room.state, history: room.history,
    ...(isObserver() ? { assessment: room.assessment, rubrics: room.rubrics } : {}) };
}
function reportBody() {
  let html = '<h1>' + escape(room.config.title) + '</h1><p>' + escape((room.config.domainSnapshot || DOMAINS.find(domain => domain.id === room.config.domainId))?.title || room.config.domainId) + ' · ' + escape(date(room.createdAt)) + '</p><p>Сессия ' + escape(room.id) + '. Экспорт: ' + escape(date(Date.now())) + '.</p>';
  if (isObserver() && room.assessment?.summary) html += '<h2>Вывод интервьюера</h2><p style="white-space:pre-wrap">' + escape(room.assessment.summary) + '</p>';
  for (const stage of room.config.stages) {
    const state = room.state.stages[stage.id], evaluation = room.assessment?.stages?.[stage.id], rubric = room.rubrics?.[stage.id];
    html += '<section class="report-stage"><h2>' + escape(getModule(stage.lab).title + ' · ' + stage.title) + '</h2><p>' + escape(gradeTitle(stage.level) + ' · ' + stageStatus(state, stage) + ' · попытка ' + state.attempt + ' · лимит ' + stage.minutes + ' мин') + '</p><p>Начало: ' + escape(date(state.startedAt)) + '. Завершение: ' + escape(date(state.finishedAt)) + '. Время: ' + duration(state.startedAt ? ((state.finishedAt || client.now()) - state.startedAt) / 1000 : 0) + '.</p>';
    if (stageDeadline(stage, state)) html += '<p>Срок выполнения: ' + escape(date(stageDeadline(stage, state))) + '. Продлений: ' + (state.timeGrants?.length || 0) + '.</p>';
    html += '<h3>Условие</h3><p>' + escape(stage.description) + '</p><h3>Решение</h3><pre>' + escape(artifactText(state.artifact)) + '</pre>';
    const notes = state.artifact?.snapshot?.answer?.notes || state.artifact?.notes;
    if (notes) html += '<h3>Комментарий кандидата</h3><p>' + escape(notes) + '</p>';
    if (state.artifact?.data && Object.keys(state.artifact.data).length) html += '<h3>Дополнительные данные решения</h3><pre>' + escape(JSON.stringify(state.artifact.data,null,2)) + '</pre>';
    const run = state.artifact?.extra?.lastRun;
    if (run) html += '<h3>Последний запуск SQL</h3><pre>' + escape(JSON.stringify(run,null,2)) + '</pre>';
    for (const question of room.state.questions.filter(item => item.stageId === stage.id)) html += '<h3>Уточнение</h3><p>' + escape(question.text) + '</p><p><b>Ответ:</b> ' + escape(question.answer || 'Ответ пока не дан') + '</p>';
    for (const hint of room.state.hints.filter(item => item.stageId === stage.id)) html += '<h3>Подсказка</h3><p>' + escape(hint.text) + '</p>';
    for (const condition of room.state.conditions.filter(item => item.stageId === stage.id)) html += '<h3>Изменение условия</h3><p>' + escape(condition.text) + '</p>';
    if (isObserver()) {
      if (rubric?.gradeExpectation) html += '<p><b>Ожидания по грейду:</b> ' + escape(rubric.gradeExpectation) + '</p>';
      html += '<h3>Оценка интервьюера</h3><table><thead><tr><th>Критерий</th><th>Оценка</th><th>Основание</th></tr></thead><tbody>';
      for (const criterion of rubric?.criteria || []) html += '<tr><td>' + escape(criterion.title) + '</td><td>' + escape(evaluation?.scores?.[criterion.id] == null ? 'Не проверялось' : evaluation.scores[criterion.id]) + '</td><td>' + escape(evaluation?.evidence?.[criterion.id] || '') + '</td></tr>';
      html += '</tbody></table>';
      if (evaluation?.notes) html += '<p>' + escape(evaluation.notes) + '</p>';
    }
    html += '</section>';
  }
  html += '<p>Шкала: 0 — не решено; 1 — частично; 2 — достаточно; 3 — уверенно. Не проверявшиеся навыки не оцениваются. Результат описывает выполнение выбранных заданий.</p>';
  return html;
}
function reportDocument() { return '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escape(room.config.title) + '</title><style>body{font:16px/1.6 system-ui,sans-serif;color:#252b42;max-width:1000px;padding:35px;margin:auto;overflow-wrap:anywhere}h1{font-size:30px}h2{font-size:24px}.report-stage{border-top:1px solid #ddd;padding:20px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 monospace;padding:16px;background:#f3f5f9}p{white-space:pre-wrap}table{border-collapse:collapse;width:100%;font-size:14px}td,th{border:1px solid #ddd;text-align:left;padding:9px}@media print{body{padding:0}.report-stage{break-inside:auto}h2,h3{break-after:avoid}tr{break-inside:avoid}}</style></head><body>' + reportBody() + '</body></html>'; }
async function prepareReport() {
  if (!room || client?.identityInvalidated) throw new Error('Доступ к отчёту изменился. Откройте работу из учебного раздела.');
  if (pending.size && !conflictBlocked) await flushPending();
  if (assessmentDirty && isObserver()) await saveAssessment();
  // A poll can be skipped while another request is active and may intentionally
  // retain a candidate's own offline draft. Private reports require a fresh GET.
  if (isObserver() || room?.accountBound) await client.refresh();
  else await client.poll();
  if (!room || client.identityInvalidated) throw new Error('Доступ к отчёту изменился. Откройте работу из учебного раздела.');
}
$('reportBtn').addEventListener('click', safely(async () => { await prepareReport(); $('reportContent').innerHTML = reportBody(); $('reportDialog').showModal(); }));
$('downloadReportJson').addEventListener('click', safely(async () => { await prepareReport(); download('interview-report.json', JSON.stringify(reportData(),null,2)); }));
$('downloadReportHtml').addEventListener('click', safely(async () => { await prepareReport(); download('interview-report.html', reportDocument(), 'text/html;charset=utf-8'); }));
$('printReport').addEventListener('click', safely(async () => { await prepareReport(); $('reportContent').innerHTML = reportBody(); window.print(); }));
addEventListener('offline', () => { persistPending(); refreshSaveStatus(); });
addEventListener('online', () => { if (client && !client.snapshot && !conflictBlocked) { flushPending().catch(showError); client.poll(); } });
addEventListener('pagehide', () => { persistPending({ closed: true }); client?.close(); });
addEventListener('pageshow', event => { if (event.persisted && client) { client.closed = !!client.snapshot; client.load().catch(showError); } });
addEventListener('beforeunload', event => { if (pending.size || assessmentDirty || uncapturedConflict) { persistPending(); event.preventDefault(); event.returnValue = ''; } });
document.addEventListener('account:before-logout', event => {
  event.detail.waitUntil((async () => {
    if (!client) return;
    persistPending();
    if (actionBusy) throw new Error('Дождитесь завершения текущего действия, затем выйдите из аккаунта.');
    if (assessmentDirty) throw new Error('Сохраните оценку и заметки перед выходом из аккаунта.');
    if (timeoutCapture) await timeoutCapture;
    if (canWrite() && !waitingForTime(selectedStageId)) {
      framePaused = true;
      try {
        const artifact = await captureFrame({ lock: true });
        if (JSON.stringify(artifact) !== JSON.stringify(currentState()?.artifact)) {
          pending.set(selectedStageId, { artifact, attempt: currentState().attempt, version: draftVersion() }); persistPending();
        }
        await flushPending();
      } finally { framePaused = false; updateFrameMode(); }
    }
    if (pending.size || uncapturedConflict) throw new Error('Ответ ещё не подтверждён сервером. Сохраните или скачайте черновик перед выходом.');
    await client.queue;
  })());
});
document.addEventListener('account:logged-out', () => client?.close());
setInterval(tick, 1000);
installCustomerChatBridge($('stageFrame'), () => ({ room: client?.id, token: client?.token, domainId: room?.config.domainId,
  stageId: selectedStageId, lab: currentStage()?.lab, exerciseId: currentStage()?.exerciseId,
  attempt: currentState()?.attempt, role: room?.role, writable: !framePaused && !conflictBlocked && canWrite() }));
void renderCards(); updateHubRoute();
try {
  const link = readInterviewLink(location.href);
  if (link) {
    $('catalogNavLink').removeAttribute('aria-current');
    $('homeView').hidden = true; $('roomView').hidden = false;
    const snapshotId = new URL(location.href).searchParams.get('submission');
    if (snapshotId && (!link.account || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(snapshotId))) throw new Error('Для просмотра сданной версии откройте её из учебного раздела после входа.');
    const WorkClient = snapshotId ? SubmissionClient : InterviewClient;
    client = new WorkClient({ ...link, ...(snapshotId ? { submissionId: snapshotId } : {}), onUpdate: renderRoom, onStatus: connection, onIdentityChange: () => {
      persistPending(); pending.clear(); assessmentDirty = false;
      submissionPanel.reset(); submissionMutation.reset(); room = null; openHistory = null; draftAssessment = null; assessmentBaseline = null; assessmentConfigBaseline = null;
      $('reportContent').replaceChildren(); $('historyCode').textContent = '';
      $('interviewerMaterials').replaceChildren(); $('rubricList').replaceChildren();
      $('assessorNotes').value = ''; $('assessorSummary').value = '';
      lastFrameArtifact = null; frameDocument.clear();
      $('stageFrame').src = 'about:blank';
      for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
      document.body.hidden = true;
      location.replace('/learning?notice=account-changed');
    } });
    await client.load();
    if (room.role === 'candidate' && !client.snapshot) findRecovery();
  }
} catch (error) {
  if (new URL(location.href).searchParams.has('room')) { $('homeView').hidden = true; $('roomView').hidden = false; $('roomError').textContent = error.message; $('roomError').hidden = false; }
  else showError(error);
}
// Account identity is shared with the learning section; secrets remain in HttpOnly cookies.
try {
  const { user } = await apiRequest('/api/account/me');
  const nav = document.querySelector('.interview-header nav');
  if (nav && user) {
    const learningLink = nav.querySelector('a[href="/learning"]');
    if (learningLink) { learningLink.textContent = 'Тренировки'; learningLink.title = user.name + ' · Тренировки'; }
  }
  if (room && !client.snapshot && !room.accountBound && room.role === 'candidate' && user?.role === 'student') {
    const claim = el('button', { class: 'button outline', text: 'Сохранить в мою учётную запись', onclick: safely(async () => {
      if (!confirm('Работа сохранится в вашем аккаунте. Обе прежние ссылки на интервью перестанут работать. Продолжить?')) return;
      if (conflictBlocked) throw new Error('Сначала проверьте и сохраните локальный черновик.');
      if (actionBusy) return;
      actionBusy = true; framePaused = true; claim.disabled = true;
      try {
        if (timeoutCapture) await timeoutCapture;
        if (waitingForTime(selectedStageId)) { if (!(await freezeTimedEditor())) throw new Error('Редактор не передал итоговый черновик. Повторите перенос, чтобы сохранить последние изменения.'); }
        else if (canWrite()) {
          const artifact = await captureFrame({ lock: true });
          pending.set(selectedStageId, { artifact, attempt: currentState().attempt, version: draftVersion() }); persistPending();
        }
        await flushPending();
        if (pending.size || uncapturedConflict) throw new Error('Есть неподтверждённый черновик. Скачайте его или дождитесь продления времени перед переносом.');
        const saved = await apiRequest('/api/learning/claim', { method: 'POST', body: { id: client.id, token: client.token } });
        location.assign(saved.url);
      } finally { actionBusy = false; framePaused = false; claim.disabled = false; updateFrameMode(); }
    }) });
    $('expiryNote').after(claim);
  }
  if (!user && new URL(location.href).searchParams.get('account') === '1') {
    const target = location.pathname + location.search;
    $('roomError').append(' ', el('a', { href: '/learning?returnTo=' + encodeURIComponent(target), text: 'Войти и продолжить' }));
  }
} catch { /* Main interview access errors remain visible; account lookup is optional for guest links. */ }

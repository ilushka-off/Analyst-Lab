import { availableModules } from './deployment-policy.js';
/** Administrator curation is mutable server state, never a browser catalog cache. */
import { MODULES, DOMAINS } from './assessment-catalog.js';
import { GRADES, gradeTitle } from './grades.js';
import { apiRequest } from './interview-client.js';
import { subscribeRuntimeCatalog } from './runtime-catalog.js';
import { trainingExercisePreview } from './training-preview.js';

const $ = id => document.getElementById(id);
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}
function message(id, text) { const target = $(id); target.textContent = text || ''; target.hidden = !text; }
const keyOf = row => JSON.stringify([row.lab, row.domainId, row.id]);

export function mountLabCuration({ getUser }) {
  let rows = [], readController, serial = 0, epoch = 0, busy = false, loaded = false;
  const pending = new Set(), confirmed = new Map();
  const identity = () => getUser()?.role === 'admin' ? getUser().id : null;
  const fill = (id, items) => $(id).replaceChildren(...items.map(item => new Option(item.title, item.id)));
  fill('curationLab', availableModules(MODULES));
  fill('curationDomain', DOMAINS);
  subscribeRuntimeCatalog(() => {
    const select = $('curationDomain'), selected = select.value;
    const before = [...select.options].map(item => [item.value, item.textContent]);
    const after = DOMAINS.map(item => [item.id, item.title]);
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    fill('curationDomain', DOMAINS);
    if (DOMAINS.some(domain => domain.id === selected)) select.value = selected;
    else {
      reset();
      if (identity() && !$('catalogView').hidden) void load();
    }
  });
  fill('curationGrade', [{ id: '', title: 'Все грейды' }, ...GRADES]);

  function render(focusKey) {
    const restoreFocus = focusKey && (document.activeElement === document.body || $('curationList').contains(document.activeElement));
    const query = $('curationSearch').value.trim().toLocaleLowerCase('ru');
    const state = $('curationState').value;
    const filtered = rows.filter(row => (state === 'all' || row.hidden === (state === 'hidden'))
      && (!query || `${row.title}\n${row.description}`.toLocaleLowerCase('ru').includes(query)));
    const hidden = rows.filter(row => row.hidden).length;
    $('curationSummary').textContent = busy || !loaded ? '' : `Доступно: ${rows.length - hidden} · Скрыто: ${hidden} · В списке: ${filtered.length} из ${rows.length}`;
    const nodes = filtered.map(row => {
      const key = keyOf(row), card = element('article', 'curation-card');
      card.dataset.curationId = row.id; card.dataset.curationDomain = row.domainId;
      card.dataset.hidden = String(row.hidden);
      const body = element('div', 'curation-card-body');
      const meta = element('div', 'curation-meta');
      const badge = element('span', 'curation-badge' + (row.hidden ? ' is-hidden' : ''), row.hidden ? 'Скрыто' : 'Доступно');
      meta.append(badge, element('span', '', `${gradeTitle(row.level)} · ${row.minutes} мин.`));
      const title = element('h3', '', row.title);
      const details = element('details', 'curation-description');
      details.append(element('summary', '', 'Условие задания'), element('p', '', row.description));
      body.append(meta, title, details);
      const button = element('button', 'button outline curation-toggle', row.hidden ? 'Показать' : 'Скрыть');
      button.type = 'button'; button.dataset.curationToggle = '';
      button.setAttribute('aria-label', `${row.hidden ? 'Показать' : 'Скрыть'} задание «${row.title}»`);
      button.disabled = pending.has(key) || busy;
      if (pending.has(key)) { button.textContent = 'Сохраняем…'; button.setAttribute('aria-busy', 'true'); }
      button.addEventListener('click', () => void toggle(row));
      const actions = element('div', 'curation-actions');
      const previewPath = trainingExercisePreview(row, getUser());
      const previewBusy = pending.has(key) || busy;
      if (previewPath && !previewBusy) {
        const preview = element('a', 'button outline curation-preview', 'Открыть упражнение');
        preview.href = previewPath; preview.target = '_blank'; preview.rel = 'noopener noreferrer';
        preview.dataset.curationPreview = '';
        preview.setAttribute('aria-label', `Открыть упражнение «${row.title}»: предпросмотр в новой вкладке`);
        actions.append(preview);
      } else {
        const preview = element('button', 'button outline curation-preview', 'Открыть упражнение');
        preview.type = 'button'; preview.disabled = true;
        preview.dataset.curationPreview = '';
        preview.setAttribute('aria-label', `Открыть упражнение «${row.title}»: ${previewBusy ? 'дождитесь сохранения' : row.hidden ? 'задание скрыто' : 'адрес недоступен'}`);
        actions.append(preview);
        if (!previewBusy) body.append(element('p', 'learning-muted', row.hidden
          ? 'Условие скрытого задания доступно в карточке. Для открытия упражнения включите задание.'
          : 'Адрес упражнения недоступен. Обновите список заданий.'));
      }
      actions.append(button); card.append(body, actions);
      if (key === focusKey) button.dataset.restoreFocus = '';
      return card;
    });
    if (!nodes.length && !busy && loaded) nodes.push(element('p', 'learning-empty', rows.length ? 'По этим фильтрам заданий нет. Измените поиск или видимость.' : 'В этой лаборатории и предметной области заданий пока нет.'));
    $('curationList').replaceChildren(...nodes);
    if (restoreFocus) ($('curationList').querySelector('[data-restore-focus]') || $('curationSummary')).focus();
  }

  function reset() {
    epoch++; serial++; readController?.abort(); rows = []; pending.clear(); confirmed.clear(); busy = false; loaded = false;
    $('curationList').replaceChildren(); $('curationList').removeAttribute('aria-busy');
    $('curationSummary').textContent = '';
    $('curationRefresh').disabled = false;
    message('curationError', ''); message('curationStatus', '');
    $('curationSearch').value = ''; $('curationState').value = 'all';
  }

  async function load({ keepMessage = false } = {}) {
    const accountId = identity();
    if (!accountId) { reset(); return false; }
    const request = ++serial, requestEpoch = epoch;
    readController?.abort(); readController = new AbortController();
    const params = new URLSearchParams({ includeHidden: '1', domain: $('curationDomain').value });
    if ($('curationGrade').value) params.set('grade', $('curationGrade').value);
    const path = `/api/labs/${encodeURIComponent($('curationLab').value)}/exercises?${params}`;
    busy = true; loaded = false; rows = []; render();
    $('curationList').setAttribute('aria-busy', 'true'); $('curationRefresh').disabled = true;
    message('curationError', '');
    if (!keepMessage) message('curationStatus', 'Загружаем актуальную видимость заданий…');
    try {
      const result = await apiRequest(path, { signal: readController.signal });
      if (request !== serial || requestEpoch !== epoch || accountId !== identity()) return false;
      if (!Array.isArray(result.exercises)) throw new Error('Сервер вернул неполный список заданий. Обновите страницу.');
      // An earlier read can finish after a successful change. Never show an
      // older visibility version than one this account has just confirmed.
      rows = result.exercises.map(row => {
        const latest = confirmed.get(keyOf(row));
        return latest && latest.visibilityVersion > row.visibilityVersion ? { ...row, ...latest } : row;
      });
      loaded = true;
      if (!keepMessage) message('curationStatus', '');
      return true;
    } catch (error) {
      if (request !== serial || requestEpoch !== epoch || accountId !== identity()) return false;
      message('curationError', [401, 403].includes(error.status) ? 'Доступ изменился. Войдите в учётную запись администратора заново.' : error.message);
      if (!keepMessage) message('curationStatus', '');
      return false;
    } finally {
      if (request === serial && requestEpoch === epoch && accountId === identity()) {
        busy = false; $('curationList').removeAttribute('aria-busy'); $('curationRefresh').disabled = false; render();
      }
    }
  }

  async function toggle(row) {
    const accountId = identity(), key = keyOf(row), requestEpoch = epoch;
    if (!accountId || busy || pending.has(key)) return;
    pending.add(key); message('curationError', ''); message('curationStatus', 'Сохраняем видимость задания…'); render(key);
    const selection = `${row.lab}:${row.domainId}:${$('curationGrade').value}`;
    try {
      const result = await apiRequest(`/api/labs/${encodeURIComponent(row.lab)}/exercises/${encodeURIComponent(row.id)}/visibility`, {
        method: 'PATCH', body: { domainId: row.domainId, hidden: !row.hidden, expectedVersion: row.visibilityVersion },
      });
      if (requestEpoch !== epoch || accountId !== identity()) return;
      const currentSelection = `${$('curationLab').value}:${$('curationDomain').value}:${$('curationGrade').value}`;
      confirmed.set(key, { hidden: result.hidden, visibilityVersion: result.visibilityVersion, visibilityUpdatedAt: result.visibilityUpdatedAt });
      if (selection === currentSelection) rows = rows.map(item => keyOf(item) === key ? { ...item, hidden: result.hidden, visibilityVersion: result.visibilityVersion, visibilityUpdatedAt: result.visibilityUpdatedAt } : item);
      message('curationStatus', `«${row.title}»: ${result.hidden ? 'скрыто из выбора новых работ' : 'снова доступно для новых работ'}.`);
      window.dispatchEvent(new CustomEvent('analyst:catalog-changed', { detail: { lab: row.lab, domainId: row.domainId, exerciseId: row.id } }));
    } catch (error) {
      if (requestEpoch !== epoch || accountId !== identity()) return;
      if ([401, 403].includes(error.status)) {
        rows = []; loaded = false;
        message('curationError', 'Право управления заданиями изменилось. Войдите заново.'); message('curationStatus', '');
      } else {
        const refreshed = await load({ keepMessage: true });
        if (requestEpoch !== epoch || accountId !== identity()) return;
        message('curationStatus', '');
        message('curationError', error.status === 409
          ? 'Видимость изменена в другой вкладке. Список обновлён; проверьте состояние перед повторным действием.'
          : `${error.message}${refreshed ? ' Актуальное состояние загружено заново.' : ''}`);
      }
    } finally {
      if (requestEpoch === epoch && accountId === identity()) { pending.delete(key); render(selection === `${$('curationLab').value}:${$('curationDomain').value}:${$('curationGrade').value}` ? key : null); }
    }
  }

  for (const id of ['curationLab', 'curationDomain', 'curationGrade']) $(id).addEventListener('change', () => void load());
  for (const id of ['curationState', 'curationSearch']) $(id).addEventListener('input', () => render());
  $('curationRefresh').addEventListener('click', () => void load());
  window.addEventListener('focus', () => { if (identity() && !$('catalogView').hidden && !pending.size) void load(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && identity() && !$('catalogView').hidden && !pending.size) void load(); });
  return { reset, open: () => load() };
}

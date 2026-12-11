import { authFetch } from './auth-client.js';
import { MODULES } from './assessment-catalog.js';
import { deploymentPolicy } from './deployment-policy.js';
import { gradeTitle } from './grades.js';

export const MAX_CATALOG_UPLOAD_BYTES = 450000;
export async function catalogUploadFromFile(file) {
  if (!file || typeof file.name !== 'string' || typeof file.arrayBuffer !== 'function') throw new Error('Выберите файл пакета.');
  const format = file.name.split('.').pop().toLowerCase();
  if (format === 'xlsx' && !deploymentPolicy().xlsx) throw new Error('В этой установке импорт XLSX временно отключён. Используйте JSON или CSV.');
  if (!['json', 'csv', 'xlsx'].includes(format)) throw new Error('Выберите JSON, CSV или XLSX. Старый формат XLS не поддерживается.');
  if (!Number.isFinite(file.size) || file.size > MAX_CATALOG_UPLOAD_BYTES || file.size < 1) throw new Error('Выберите непустой файл размером до 450 КБ.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length !== file.size || bytes.length < 1) throw new Error('Не удалось полностью прочитать файл. Выберите его снова.');
  if (bytes.length > MAX_CATALOG_UPLOAD_BYTES) throw new Error('Файл превышает 450 КБ.');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return { format, fileName: file.name.slice(0, 128), content: btoa(binary) };
}

const $ = id => document.getElementById(id);
function node(tag, text, className) { const result = document.createElement(tag); if (text != null) result.textContent = text; if (className) result.className = className; return result; }
function message(id, text, error = false) { const target = $(id); target.textContent = text || ''; target.hidden = !text; target.className = error ? 'learning-error' : 'learning-muted'; }

export function mountCatalogImport({ getUser, api, verifyIdentity, onChanged }) {
  let epoch = 0, selection = 0, loadSerial = 0, upload = null, validation = null, busy = false, packageRows = [];
  const identity = () => getUser()?.role === 'admin' ? getUser().id : null;
  const current = (generation, account) => generation === epoch && account === identity();
  function controls() {
    const xlsx = deploymentPolicy().xlsx;
    $('catalogImportFile').accept = xlsx ? '.json,.csv,.xlsx' : '.json,.csv';
    const label = document.querySelector('label[for="catalogImportFile"]');
    if (label) label.textContent = xlsx ? 'Файл пакета · JSON, XLSX или CSV' : 'Файл пакета · JSON или CSV';
    for (const button of document.querySelectorAll('[data-catalog-template="xlsx"]')) { button.hidden = !xlsx; button.disabled = !xlsx || busy; }
    $('catalogImportFile').disabled = busy; $('catalogImportValidate').disabled = busy || !upload; $('catalogImportPublish').disabled = busy || !validation?.valid || !upload; $('catalogImportsRefresh').disabled = busy; for (const button of document.querySelectorAll('[data-catalog-template]')) button.disabled = busy || (button.dataset.catalogTemplate === 'xlsx' && !xlsx); }
  function clearPreview() { validation = null; $('catalogImportPreview').replaceChildren(); $('catalogImportErrors').replaceChildren(); $('catalogImportErrors').hidden = true; controls(); }
  function reset() { epoch++; selection++; upload = null; busy = false; packageRows = []; $('catalogImportFile').value = ''; $('catalogImportsList').replaceChildren(); clearPreview(); message('catalogImportFileStatus', ''); message('catalogImportStatus', ''); message('catalogImportsStatus', ''); }
  function renderErrors(errors) { const list = $('catalogImportErrors'); list.replaceChildren(...errors.map(error => node('li', typeof error === 'string' ? error : `${error.path || 'Пакет'}: ${error.message || 'Проверьте значение.'}`))); list.hidden = !errors.length; }
  function renderPreview(value) {
    const preview = value.preview || {}, host = $('catalogImportPreview'); host.replaceChildren();
    host.append(node('h3', preview.packageId || 'Предпросмотр пакета'), node('p', `Новых областей: ${preview.counts?.domains ?? preview.domains?.length ?? 0}. Заданий: ${preview.counts?.exercises ?? preview.exercises?.length ?? 0}.`, 'learning-muted'));
    if (value.idempotent) host.append(node('p', 'Этот пакет уже опубликован с тем же содержимым. Повторная публикация не создаст копии.', 'learning-muted'));
    for (const domain of preview.domains || []) { const card = node('article', null, 'catalog-import-domain'); card.append(node('strong', domain.title), node('code', domain.id), node('p', domain.summary || '', 'learning-muted')); const details = document.createElement('details'); details.append(node('summary', 'Сущности и правила области'), node('p', (domain.entities || []).join('\n'), 'learning-preline'), node('p', (domain.rules || []).join('\n'), 'learning-preline')); card.append(details); host.append(card); }
    if (preview.exercises?.length) {
      const wrapper = node('div', null, 'catalog-import-table-wrap'), table = node('table', null, 'catalog-import-table'), head = document.createElement('thead'), row = document.createElement('tr');
      for (const title of ['Задание', 'Лаборатория', 'Область', 'Грейд', 'Минуты']) row.append(node('th', title)); head.append(row); table.append(head);
      const body = document.createElement('tbody');
      for (const exercise of preview.exercises) {
        const row = document.createElement('tr'), title = document.createElement('td'); title.append(node('strong', exercise.title), node('code', exercise.id));
        const details = document.createElement('details'); details.append(node('summary', 'Условие и стартовый документ'), node('p', exercise.description || '', 'learning-preline'), node('pre', exercise.starter || '')); for (const material of [...(exercise.caseMaterials || []), ...(exercise.reviewMaterials || [])]) details.append(node('h4', material.title), node('pre', material.source)); title.append(details); row.append(title);
        for (const value of [MODULES.find(module => module.id === exercise.lab)?.title || exercise.lab, (preview.domains || []).find(domain => domain.id === exercise.domainId)?.title || exercise.domainId, gradeTitle(exercise.level), String(exercise.minutes)]) row.append(node('td', value)); body.append(row);
      }
      table.append(body); wrapper.append(table); host.append(wrapper);
    }
  }
  async function load() {
    const account = identity(), generation = epoch, serial = ++loadSerial;
    if (!account) { reset(); return; }
    try { const result = await api('/api/catalog/imports'); if (!current(generation, account) || serial !== loadSerial) return; packageRows = result.packages || []; renderPackages(); return true; }
    catch (error) { if (current(generation, account) && serial === loadSerial) message('catalogImportsStatus', error.message, true); return false; }
  }
  function renderPackages() {
    const host = $('catalogImportsList'); host.replaceChildren();
    for (const pack of packageRows) {
      const card = node('article', null, 'learning-card catalog-import-package'), detail = document.createElement('div'); detail.append(node('h3', pack.packageId), node('p', `${pack.archived ? 'В архиве' : 'В каталоге'} · Областей: ${pack.domainCount} · Заданий: ${pack.exerciseCount}`, 'learning-muted'));
      const button = node('button', pack.archived ? 'Вернуть в каталог' : 'Архивировать пакет', 'button outline'); button.type = 'button'; button.disabled = busy; button.setAttribute('aria-label', `${pack.archived ? 'Вернуть в каталог' : 'Архивировать'} пакет ${pack.packageId}`);
      button.addEventListener('click', () => void changePackage(pack)); card.append(detail, button); host.append(card);
    }
    if (!packageRows.length) host.append(node('p', 'Импортированных пакетов пока нет. Скачайте шаблон и добавьте свои области и задания.', 'learning-empty'));
  }
  async function changePackage(pack) {
    const account = identity(), generation = epoch;
    if (!account || busy) return;
    let committed = false;
    busy = true; controls(); renderPackages(); message('catalogImportsStatus', '');
    const success = pack.archived ? 'Пакет снова доступен для новых тренировок.' : 'Пакет убран из новых тренировок. Сохранённые работы остаются доступны.';
    try {
      await verifyIdentity(true); if (!current(generation, account)) return;
      const result = await api('/api/catalog/imports/' + encodeURIComponent(pack.packageId), { method: 'PATCH', body: { archived: !pack.archived, expectedVersion: pack.version } });
      if (!current(generation, account)) return;
      committed = true;
      packageRows = packageRows.map(row => row.packageId === pack.packageId ? result.package : row); renderPackages();
      await onChanged(); if (!current(generation, account)) return;
      const loaded = await load(); if (!current(generation, account)) return;
      message('catalogImportsStatus', success + (loaded ? '' : ' Список не обновился. Нажмите «Обновить список».'));
    } catch (error) {
      if (!current(generation, account)) return;
      if (committed) message('catalogImportsStatus', success + ' Не удалось обновить каталог. Обновите страницу.');
      else {
        const loaded = await load(); if (!current(generation, account)) return;
        message('catalogImportsStatus', error.status === 409 ? 'Состояние пакета изменилось. ' + (loaded ? 'Список обновлён, повторите действие.' : 'Список не обновился. Нажмите «Обновить список».') : error.message, true);
      }
    } finally { if (current(generation, account)) { busy = false; controls(); renderPackages(); } }
  }
  $('catalogImportFile').addEventListener('change', () => {
    const selected = ++selection, generation = epoch, account = identity(), file = $('catalogImportFile').files?.[0]; upload = null; clearPreview(); message('catalogImportStatus', '');
    if (!file || !account) { message('catalogImportFileStatus', ''); return; }
    message('catalogImportFileStatus', 'Читаем файл…');
    void catalogUploadFromFile(file).then(value => { if (!current(generation, account) || selected !== selection) return; upload = value; message('catalogImportFileStatus', `${file.name} · ${file.size.toLocaleString('ru-RU')} байт`); controls(); }).catch(error => { if (current(generation, account) && selected === selection) message('catalogImportFileStatus', error.message, true); });
  });
  $('catalogImportValidate').addEventListener('click', () => void validate());
  async function validate() {
    const generation = epoch, account = identity(); if (!upload || busy || !account) return;
    busy = true; clearPreview(); controls(); message('catalogImportStatus', 'Проверяем пакет…');
    try { await verifyIdentity(true); if (!current(generation, account)) return; const result = await api('/api/catalog/imports/validate', { method: 'POST', body: upload }); if (!current(generation, account)) return; validation = result; renderErrors(result.errors || []); if (result.valid) { renderPreview(result); message('catalogImportStatus', 'Пакет проверен. Просмотрите области и задания, затем опубликуйте.'); } else message('catalogImportStatus', 'Исправьте указанные ошибки в файле и загрузите его снова.', true); }
    catch (error) { if (current(generation, account)) message('catalogImportStatus', error.message, true); }
    finally { if (current(generation, account)) { busy = false; controls(); } }
  }
  $('catalogImportPublish').addEventListener('click', () => void publish());
  async function publish() {
    const generation = epoch, account = identity(); if (!upload || !validation?.valid || busy || !account) return;
    let committed = false, success = '';
    busy = true; controls(); message('catalogImportStatus', 'Публикуем пакет…');
    try {
      await verifyIdentity(true); if (!current(generation, account)) return;
      const result = await api('/api/catalog/imports', { method: 'POST', body: upload });
      if (!current(generation, account)) return;
      committed = true; validation = null;
      success = result.idempotent ? (result.published ? 'Пакет с этим содержимым уже опубликован. Копии не созданы.' : 'Пакет с этим содержимым уже есть в архиве. Верните его в каталог в списке ниже.') : 'Пакет опубликован. Задания доступны студентам в каталоге тренировок.';
      packageRows = [result.package, ...packageRows.filter(row => row.packageId !== result.package.packageId)]; renderPackages();
      await onChanged(); if (!current(generation, account)) return;
      const loaded = await load(); if (!current(generation, account)) return;
      message('catalogImportStatus', success + (loaded ? '' : ' Список не обновился. Нажмите «Обновить список».'));
    } catch (error) {
      if (current(generation, account)) message('catalogImportStatus', committed ? success + ' Не удалось обновить каталог. Обновите страницу.' : error.message, !committed);
    } finally { if (current(generation, account)) { busy = false; controls(); renderPackages(); } }
  }
  $('catalogImportsRefresh').addEventListener('click', () => void load());
  for (const button of document.querySelectorAll('[data-catalog-template]')) button.addEventListener('click', () => void downloadTemplate(button.dataset.catalogTemplate));
  async function downloadTemplate(format) {
    const account = identity(), generation = epoch; if (!account || busy || (format === 'xlsx' && !deploymentPolicy().xlsx)) return;
    try { await verifyIdentity(true); if (!current(generation, account)) return; const response = await authFetch('/api/catalog/imports/template?format=' + encodeURIComponent(format), { method: 'GET', credentials: 'same-origin', cache: 'no-store' }, { expectedActorId: account }); if (!response.ok) throw new Error('Не удалось скачать шаблон. Повторите позже.'); const blob = await response.blob(); if (!current(generation, account)) return; const url = URL.createObjectURL(blob), anchor = document.createElement('a'); anchor.href = url; anchor.download = 'catalog-template.' + format; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
    catch (error) { if (current(generation, account)) message('catalogImportStatus', error.message, true); }
  }
  controls();
  return { reset, open: load };
}

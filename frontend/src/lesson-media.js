import { DEFAULT_MEDIA_LIMITS, MEDIA_ACCEPT, formatMediaSize, mediaFileType, mediaLimits, mediaPlayback, mediaProcessingText, mediaStatusTitle, mediaUploadForm, safeMediaContentUrl, safeMediaUploadUrl, validateMediaFile } from './media-utils.js';
import { mountMediaPlayer } from './media-player.js';

const pending = asset => ['pending_upload', 'processing'].includes(asset.status);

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

function errorText(error) {
  if (error?.name === 'AbortError') return 'Загрузка отменена.';
  if (error instanceof TypeError) return 'Не удалось передать файл. Проверьте соединение и повторите загрузку.';
  return error?.message || 'Не удалось загрузить материалы. Повторите действие.';
}

/** A panel owns its upload and polling; a lesson/account switch disposes both. */
export function mountLessonMedia(container, { lessonId, user, getUser, api, manage = false, onManage, onAccessError } = {}) {
  let disposed = false, busy = false, pollTimer = null, loadSerial = 0, limits = { ...DEFAULT_MEDIA_LIMITS }, activeUpload = null, activeController = null;
  const actor = user ? { id: user.id, role: user.role } : null;
  const staff = !!actor && ['teacher', 'admin'].includes(actor.role);
  const mayManage = staff && manage && !!lessonId;
  const cards = new Map();
  const players = new Set();
  const current = () => !disposed && container.isConnected && actor?.id === getUser?.()?.id && actor?.role === getUser?.()?.role;
  const panel = node('section', { class: 'lesson-media', 'aria-label': 'Документы и видео урока' });
  const feedback = node('p', { class: 'learning-error', role: 'alert', hidden: true });
  const summary = node('p', { class: 'learning-muted', text: lessonId ? 'Загружаем материалы…' : 'Сначала сохраните урок. После этого здесь можно добавить документы и видео.' });
  const list = node('div', { class: 'lesson-media-list' });
  const heading = node('div', { class: 'lesson-media-heading' }, node('div', {}, node('h3', { text: 'Документы и видео' }), node('p', { class: 'learning-muted', text: 'Материалы доступны после входа и проверки доступа к уроку.' })));
  const refresh = node('button', { type: 'button', class: 'button outline', text: 'Обновить материалы', disabled: !lessonId });
  refresh.addEventListener('click', () => void load(true));
  const headingActions = node('div', { class: 'lesson-media-actions' }, refresh);
  if (staff && !manage && onManage) headingActions.append(node('button', { type: 'button', class: 'button outline', text: 'Управлять материалами', onclick: onManage }));
  heading.append(headingActions);
  panel.append(heading, summary, feedback, list);
  let input, uploadButton, cancelButton, progress, uploadStatus, uploadHint;
  if (staff && manage) {
    input = node('input', { type: 'file', accept: MEDIA_ACCEPT, disabled: !lessonId, 'aria-label': 'Документ или видео для урока' });
    uploadButton = node('button', { type: 'submit', class: 'button primary', text: 'Загрузить файл', disabled: !lessonId });
    cancelButton = node('button', { type: 'button', class: 'button outline', text: 'Отменить загрузку', hidden: true });
    progress = node('progress', { class: 'lesson-media-progress', hidden: true, 'aria-label': 'Передача файла' });
    uploadStatus = node('p', { class: 'learning-muted', role: 'status', 'aria-live': 'polite' });
    uploadHint = node('p', { class: 'learning-hint', text: limitText() });
    const form = node('form', { class: 'lesson-media-upload' }, node('label', {}, 'Добавить файл', input), uploadHint, node('div', { class: 'lesson-media-actions' }, uploadButton, cancelButton), progress, uploadStatus);
    form.addEventListener('submit', event => { event.preventDefault(); void uploadFile(); });
    cancelButton.addEventListener('click', () => { if (!busy) return; activeController?.abort(); });
    panel.insertBefore(form, list);
  }
  container.replaceChildren(panel);

  function limitText() {
    const value = mediaLimits(limits);
    return `PDF, TXT, MD — до ${formatMediaSize(value.maxDocumentBytes)}; MP4 и WebM — до ${formatMediaSize(value.maxVideoBytes)}. Файл появится у студентов после проверки.`;
  }
  function showError(error) {
    if (!current()) return;
    feedback.hidden = false; feedback.textContent = errorText(error);
    if ([401, 403, 404].includes(error?.status)) {
      clearTimeout(pollTimer);
      clearCards();
      summary.textContent = error.status === 401 ? 'Войдите снова, чтобы открыть материалы.' : 'Материалы этого урока больше недоступны.';
      input && (input.disabled = true); uploadButton && (uploadButton.disabled = true);
      onAccessError?.(error, lessonId);
    }
  }
  function clearCards() {
    for (const card of cards.values()) stopPlayback(card.element);
    cards.clear(); list.replaceChildren();
  }
  function stopPlayback(root) {
    for (const player of players) if (root.contains(player.element)) { player.dispose(); players.delete(player); }
    for (const video of root.querySelectorAll('video')) { video.pause(); video.removeAttribute('src'); video.load(); }
  }
  function setBusy(value) {
    busy = value;
    if (input) input.disabled = value || !lessonId;
    if (uploadButton) uploadButton.disabled = value || !lessonId;
    if (cancelButton) cancelButton.hidden = !value;
    if (progress) progress.hidden = !value;
  }
  function renderAsset(asset) {
    const type = mediaFileType(asset.name);
    const element = node('article', { class: 'lesson-media-card', 'data-media-id': asset.id });
    const title = node('div', {}, node('h4', { text: asset.name || 'Материал урока' }), node('p', { class: 'lesson-media-meta', text: `${type?.title || (asset.kind === 'video' ? 'Видео' : 'Документ')} · ${formatMediaSize(asset.size)}` }));
    const status = node('span', { class: 'lesson-media-status ' + (asset.status === 'ready' ? 'ready' : asset.status === 'rejected' ? 'rejected' : 'pending'), text: mediaStatusTitle(asset) });
    element.append(node('div', { class: 'lesson-media-card-head' }, title, status));
    const content = asset.status === 'ready' ? safeMediaContentUrl(asset.id, asset.contentUrl, location.origin) : null;
    const playback = asset.status === 'ready' && asset.kind === 'video' ? mediaPlayback(asset.id, asset.playback, asset.contentUrl, location.origin) : null;
    const actions = node('div', { class: 'lesson-media-actions' });
    if (content || playback) {
      if (asset.kind === 'video' && ['video/mp4', 'video/webm'].includes(asset.mimeType)) {
        const player = mountMediaPlayer({ id: asset.id, name: asset.name, playback: asset.playback, contentUrl: asset.contentUrl, isCurrent: current });
        players.add(player); element.append(player.element);
      } else {
        actions.append(node('a', { class: 'button outline', href: content, target: '_blank', rel: 'noopener noreferrer', text: 'Просмотреть', 'aria-label': 'Просмотреть ' + asset.name }));
      }
      if (content) actions.append(node('a', { class: 'button outline', href: content + '?download=1', text: 'Скачать', 'aria-label': 'Скачать ' + asset.name }));
    } else if (asset.status === 'ready') {
      element.append(node('p', { class: 'learning-error', text: 'Не удалось открыть ссылку на материал. Обновите список.', role: 'alert' }));
    }
    if (asset.status === 'ready' && asset.scanStatus === 'clean') element.append(node('p', { class: 'lesson-media-scan', text: 'Антивирусная проверка пройдена.' }));
    if (asset.status === 'processing') element.append(node('p', { class: 'learning-muted', text: mediaProcessingText(asset) }));
    if (asset.status === 'pending_upload') element.append(node('p', { class: 'learning-muted', text: 'Передача файла ещё не завершена. Незавершённую загрузку можно убрать и повторить.' }));
    if (asset.status === 'rejected') element.append(node('p', { class: 'learning-error', text: typeof asset.error === 'string' ? asset.error : 'Файл не прошёл проверку. Загрузите корректный файл повторно.' }));
    if (mayManage) {
      const remove = node('button', { type: 'button', class: 'button ghost', text: asset.status === 'pending_upload' ? 'Убрать загрузку' : 'Удалить', 'aria-label': 'Удалить ' + asset.name });
      remove.addEventListener('click', () => void removeAsset(asset, remove));
      actions.append(remove);
    }
    if (actions.childElementCount) element.append(actions);
    return element;
  }
  function renderAssets(assets) {
    const shown = staff ? assets : assets.filter(asset => asset.status === 'ready');
    const retained = new Set();
    for (const asset of shown) {
      if (typeof asset.id !== 'string') continue;
      retained.add(asset.id);
      const signature = JSON.stringify(asset);
      let existing = cards.get(asset.id);
      if (existing?.signature !== signature) {
        if (existing) { stopPlayback(existing.element); existing.element.remove(); }
        existing = { signature, element: renderAsset(asset) }; cards.set(asset.id, existing);
      }
      // Move only if order changed: polling another upload must not reset video playback.
      const position = [...retained].length - 1;
      if (list.children[position] !== existing.element) list.insertBefore(existing.element, list.children[position] || null);
    }
    for (const [id, existing] of cards) if (!retained.has(id)) { stopPlayback(existing.element); existing.element.remove(); cards.delete(id); }
    const noun = { one: 'материал', few: 'материала', many: 'материалов', other: 'материала' }[new Intl.PluralRules('ru').select(shown.length)];
    summary.textContent = shown.length ? `${shown.length} ${noun}` : staff ? 'Добавьте документы и видео в редакторе урока.' : 'В этом уроке пока нет документов и видео.';
  }
  async function load(manual = false) {
    if (!lessonId || !current()) return;
    const serial = ++loadSerial;
    clearTimeout(pollTimer);
    if (manual) { refresh.disabled = true; feedback.hidden = true; }
    try {
      const result = await api('/api/media/lessons/' + encodeURIComponent(lessonId));
      if (!current() || serial !== loadSerial) return;
      limits = result.limits || limits;
      if (uploadHint) uploadHint.textContent = limitText();
      const assets = Array.isArray(result.assets) ? result.assets : [];
      renderAssets(assets);
      if (assets.some(pending)) pollTimer = setTimeout(() => void load(), 2500);
    } catch (error) { if (serial === loadSerial) showError(error); }
    finally { if (current() && serial === loadSerial) refresh.disabled = false; }
  }
  async function removeAsset(asset, button) {
    if (!current() || button.disabled) return;
    if (busy && activeUpload === asset.id) { showError(new Error('Сначала отмените текущую загрузку.')); return; }
    if (!window.confirm(`Убрать «${asset.name}» из урока? Доступ к этому материалу прекратится.`)) return;
    button.disabled = true; feedback.hidden = true;
    try { await api('/api/media/' + encodeURIComponent(asset.id), { method: 'DELETE', body: {} }); await load(); }
    catch (error) { showError(error); }
    finally { if (button.isConnected) button.disabled = false; }
  }
  async function uploadFile() {
    if (!mayManage || busy || !current()) return;
    const file = input.files?.[0];
    let details;
    try { details = validateMediaFile(file, limits); }
    catch (error) { showError(error); return; }
    feedback.hidden = true; cancelButton.disabled = false; setBusy(true); activeController = new AbortController(); activeUpload = null;
    let completed = false;
    try {
      uploadStatus.textContent = 'Подготавливаем загрузку…';
      const created = await api('/api/media/uploads', { method: 'POST', body: { lessonId, name: details.name, size: details.size, mimeType: details.mimeType } });
      if (!current()) return;
      activeUpload = created.id;
      if (activeController.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const form = mediaUploadForm(created.upload, file);
      uploadStatus.textContent = `Передаём «${details.name}» (${formatMediaSize(details.size)})…`;
      const sent = await fetch(safeMediaUploadUrl(created.upload.url), { method: 'POST', credentials: 'omit', body: form, signal: activeController.signal, redirect: 'error', referrerPolicy: 'no-referrer' });
      if (!sent.ok) throw new Error('Хранилище не приняло файл. Проверьте размер и повторите загрузку.');
      if (!current()) return;
      if (activeController.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      cancelButton.disabled = true;
      uploadStatus.textContent = 'Передача завершена. Отправляем файл на проверку…';
      await api('/api/media/uploads/' + encodeURIComponent(activeUpload) + '/complete', { method: 'POST', body: {} });
      completed = true;
      if (!current()) return;
      input.value = '';
      uploadStatus.textContent = 'Файл передан. После проверки он появится у студентов.';
      await load();
    } catch (error) {
      if (current()) { showError(error); uploadStatus.textContent = error?.name === 'AbortError' ? 'Загрузка отменена. Можно выбрать файл снова.' : 'Файл не опубликован. Повторите загрузку.'; }
    } finally {
      const abandoned = activeUpload;
      activeUpload = null; activeController = null;
      if (!completed && abandoned && current()) {
        try { await api('/api/media/' + encodeURIComponent(abandoned), { method: 'DELETE', body: {} }); } catch { /* The server also expires unfinished upload sessions. */ }
        await load();
      }
      if (current()) setBusy(false); else busy = false;
    }
  }
  if (lessonId) void load();
  return {
    lessonId, actor, isBusy: () => busy, refresh: () => load(),
    dispose() { disposed = true; loadSerial++; clearTimeout(pollTimer); activeController?.abort(); stopPlayback(panel); container.replaceChildren(); },
  };
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export const MEDIA_FILE_TYPES = Object.freeze({
  pdf: { mimeType: 'application/pdf', kind: 'document', title: 'PDF' },
  txt: { mimeType: 'text/plain', kind: 'document', title: 'Текст' },
  md: { mimeType: 'text/markdown', kind: 'document', title: 'Markdown' },
  mp4: { mimeType: 'video/mp4', kind: 'video', title: 'MP4' },
  webm: { mimeType: 'video/webm', kind: 'video', title: 'WebM' },
});

export const DEFAULT_MEDIA_LIMITS = Object.freeze({ maxVideoBytes: 200 * 1024 * 1024, maxDocumentBytes: 25 * 1024 * 1024, maxLessonFiles: 50 });
export const MEDIA_ACCEPT = Object.keys(MEDIA_FILE_TYPES).map(extension => '.' + extension).join(',');

export function mediaFileType(name) {
  if (typeof name !== 'string') return null;
  const extension = name.split('.').pop()?.toLowerCase();
  return Object.hasOwn(MEDIA_FILE_TYPES, extension) ? MEDIA_FILE_TYPES[extension] : null;
}

export function formatMediaSize(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size < 0) return 'Размер неизвестен';
  if (size < 1024) return `${Math.round(size)} Б`;
  if (size < 1024 * 1024) return `${(size / 1024).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} КБ`;
  return `${(size / 1024 / 1024).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} МБ`;
}

export function mediaLimits(value = {}) {
  const result = { ...DEFAULT_MEDIA_LIMITS };
  for (const key of Object.keys(result)) if (Number.isSafeInteger(value?.[key]) && value[key] > 0) result[key] = value[key];
  return result;
}

export function validateMediaFile(file, limits = {}) {
  if (!file || typeof file.name !== 'string' || !file.name.trim()) throw new Error('Выберите файл для загрузки.');
  if (/[\u0000-\u001f\u007f-\u009f/\\]/.test(file.name) || [...file.name].length > 180) throw new Error('Имя файла — до 180 символов, без слешей и управляющих символов.');
  const type = mediaFileType(file.name);
  if (!type) throw new Error('Поддерживаются PDF, TXT, MD, MP4 и WebM.');
  if (Array.isArray(limits.allowedTypes) && !limits.allowedTypes.includes(type.mimeType)) throw new Error('Этот формат файла не разрешён для загрузки.');
  if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new Error('Нельзя загрузить пустой файл.');
  const maximum = mediaLimits(limits)[type.kind === 'video' ? 'maxVideoBytes' : 'maxDocumentBytes'];
  if (file.size > maximum) throw new Error(`Файл слишком большой. Максимум для ${type.kind === 'video' ? 'видео' : 'документа'} — ${formatMediaSize(maximum)}.`);
  return { name: file.name, size: file.size, mimeType: type.mimeType, kind: type.kind };
}

export function safeMediaContentUrl(id, value, origin) {
  if (typeof id !== 'string' || !UUID.test(id) || typeof value !== 'string' || !value || /[\s\\]/.test(value)) return null;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin || url.username || url.password || url.search || url.hash || url.pathname !== '/api/media/' + id + '/content') return null;
    return url.pathname;
  } catch { return null; }
}

/** HLS resources are immutable application paths, never bearer S3 URLs. */
export function safeMediaHlsUrl(id, value, origin, { masterOnly = false } = {}) {
  if (typeof id !== 'string' || !UUID.test(id) || typeof value !== 'string' || !value || /[\s\\%]/.test(value)) return null;
  try {
    const url = new URL(value, origin);
    const prefix = '/api/media/' + id + '/hls/';
    if (url.origin !== origin || url.username || url.password || url.search || url.hash || !url.pathname.startsWith(prefix)) return null;
    const relative = url.pathname.slice(prefix.length);
    if (masterOnly ? relative !== 'master.m3u8' : !/^(?:[A-Za-z0-9_-]+\/){0,3}[A-Za-z0-9_-]+\.(?:m3u8|ts|m4s|mp4)$/.test(relative)) return null;
    // URL normalisation must not hide a traversal before the allowlist check.
    const raw = value.replace(/^[a-z][a-z\d+.-]*:\/\/[^/]+/i, '');
    if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(raw)) return null;
    return url.pathname;
  } catch { return null; }
}

export function mediaPlayback(id, playback, contentUrl, origin) {
  if (playback?.kind === 'hls') {
    const url = safeMediaHlsUrl(id, playback.url, origin, { masterOnly: true });
    return url ? { kind: 'hls', url } : null;
  }
  if (playback && playback.kind !== 'file') return null;
  const url = safeMediaContentUrl(id, playback?.url || contentUrl, origin);
  return url ? { kind: 'file', url } : null;
}

export function mediaHlsRequest(id, url, origin, parameters = {}) {
  const path = safeMediaHlsUrl(id, url, origin);
  if (!path) throw new TypeError('HLS resource is outside this lesson asset');
  const headers = new Headers(parameters.headers);
  for (const name of ['Authorization', 'Cookie', 'X-Analyst-Media-Relay']) headers.delete(name);
  return new Request(origin + path, { ...parameters, method: 'GET', body: undefined, headers,
    mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' });
}

export function mediaStatusTitle(asset) {
  if (asset.status === 'ready') return 'Готово';
  if (asset.status === 'pending_upload') return 'Ожидает загрузки';
  if (asset.scanStatus === 'infected') return 'Опасный файл';
  if (asset.scanStatus === 'unavailable') return 'Проверка недоступна';
  if (asset.status === 'rejected') return 'Отклонён';
  return { scanning: 'Проверяем антивирусом', validating: 'Проверяем формат', transcoding: 'Готовим видео', uploading: 'Сохраняем материал' }[asset.processingPhase] || 'Проверяем файл';
}

export function mediaProcessingText(asset) {
  if (asset.scanStatus === 'unavailable') return 'Проверка безопасности временно недоступна. Файл остаётся в карантине; обработчик повторит проверку.';
  return {
    scanning: 'Антивирус проверяет файл. До завершения проверки материал недоступен студентам.',
    validating: 'Проверяем формат и содержимое файла.',
    transcoding: 'Готовим видео для просмотра. Это может занять несколько минут.',
    uploading: 'Сохраняем проверенный материал и подготовленные версии видео.',
  }[asset.processingPhase] || 'Проверяем безопасность и формат. Файл появится в уроке после завершения обработки.';
}

export function safeMediaUploadUrl(value) {
  if (typeof value !== 'string' || /[\u0000-\u0020\u007f\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || url.hash || !['https:', 'http:'].includes(url.protocol) || (url.protocol === 'http:' && !loopback)) return null;
    return url.href;
  } catch { return null; }
}

export function mediaUploadForm(upload, file) {
  if (upload?.method !== 'POST' || !safeMediaUploadUrl(upload.url) || !upload.fields || typeof upload.fields !== 'object' || Array.isArray(upload.fields)) throw new Error('Сервер вернул некорректные параметры загрузки. Обновите материалы и повторите действие.');
  const fields = Object.entries(upload.fields);
  if (!fields.length || fields.length > 32 || fields.some(([key, value]) => key.toLowerCase() === 'file' || typeof value !== 'string' || value.length > 16000 || /[\u0000-\u001f\u007f]/.test(key))) throw new Error('Сервер вернул некорректные параметры загрузки.');
  const form = new FormData();
  for (const [key, value] of fields) form.append(key, value);
  // S3 requires the file field after all policy/signature fields.
  form.append('file', file, file.name);
  return form;
}

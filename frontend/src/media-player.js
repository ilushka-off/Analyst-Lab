import { mediaHlsRequest, mediaPlayback } from './media-utils.js';

let library;
const loadLibrary = () => library ||= import('./vendor/hls/hls.min.mjs');

/** One player owns its network requests, media source and quality controls. */
export function mountMediaPlayer({ id, name, playback, contentUrl, isCurrent = () => true, origin = location.origin, loadHls = loadLibrary } = {}) {
  let disposed = false, failed = false, hls = null;
  const element = document.createElement('div'); element.className = 'lesson-media-player';
  const video = document.createElement('video');
  video.className = 'lesson-media-video'; video.controls = true; video.preload = 'metadata'; video.playsInline = true;
  video.setAttribute('aria-label', 'Видео: ' + (name || 'Материал урока'));
  const tools = document.createElement('div'); tools.className = 'lesson-media-player-tools'; tools.hidden = true;
  const qualityLabel = document.createElement('label'); qualityLabel.className = 'lesson-media-quality'; qualityLabel.textContent = 'Качество';
  const quality = document.createElement('select'); quality.setAttribute('aria-label', 'Качество видео: ' + (name || 'Материал урока'));
  qualityLabel.append(quality); tools.append(qualityLabel);
  const hint = document.createElement('p'); hint.className = 'learning-muted lesson-media-playback-hint';
  const error = document.createElement('p'); error.className = 'learning-error'; error.setAttribute('role', 'alert'); error.hidden = true;
  element.append(video, tools, hint, error);
  const active = () => !disposed && !failed && isCurrent();
  function option(value, text) { const result = document.createElement('option'); result.value = String(value); result.textContent = text; return result; }
  function fail(message) {
    if (!active()) return;
    failed = true;
    error.hidden = false; error.textContent = message;
    hls?.stopLoad(); hls?.destroy(); hls = null;
    video.pause(); video.removeAttribute('src'); video.load(); tools.hidden = true;
  }
  video.addEventListener('error', () => fail('Не удалось воспроизвести видео. Обновите материалы и проверьте доступ к уроку.'));
  quality.addEventListener('change', () => {
    if (!active()) { dispose(); return; }
    const next = Number(quality.value);
    if (!hls || !Number.isInteger(next) || next < -1 || next >= hls.levels.length) return;
    hls.currentLevel = next;
  });
  const source = mediaPlayback(id, playback, contentUrl, origin);
  if (!source) {
    error.hidden = false; error.textContent = 'Не удалось открыть ссылку на видео. Обновите список материалов.';
  } else if (source.kind === 'file') {
    video.src = source.url;
    hint.textContent = 'Видео загружено ранее. Если формат не поддерживается браузером, скачайте файл.';
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = source.url;
    hint.textContent = 'Качество видео выбирается браузером автоматически.';
  } else {
    hint.textContent = 'Подготавливаем плеер…';
    void loadHls().then(({ default: Hls, FetchLoader }) => {
      if (!active()) return;
      if (!Hls.isSupported()) { fail('Этот браузер не поддерживает потоковое видео. Можно скачать исходный файл.'); return; }
      hls = new Hls({ enableWorker: false, lowLatencyMode: false, loader: FetchLoader,
        backBufferLength: 30, maxBufferLength: 30, maxMaxBufferLength: 60, maxBufferSize: 32 * 1024 * 1024,
        capLevelToPlayerSize: true,
        fetchSetup(context, parameters) {
          if (!active()) return Promise.reject(new Error('Media player was disposed'));
          try { return mediaHlsRequest(id, context.url, origin, parameters); }
          catch (cause) { return Promise.reject(cause); }
        },
      });
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!active()) return;
        quality.replaceChildren(option(-1, 'Авто'));
        hls.levels.forEach((level, index) => {
          const height = Number(level.height);
          quality.append(option(index, Number.isInteger(height) && height > 0 && height <= 4320 ? height + 'p' : 'Вариант ' + (index + 1)));
        });
        quality.value = '-1'; tools.hidden = hls.levels.length < 2;
        hint.textContent = hls.levels.length > 1 ? 'Автоматическое качество учитывает скорость соединения. Его можно выбрать вручную.' : 'Видео готово к просмотру.';
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!active()) return;
        const code = data.response?.code || data.networkDetails?.status;
        if ([401, 403, 404].includes(code)) fail('Видео больше недоступно. Обновите урок или войдите снова.');
        else if (data.fatal) fail('Не удалось загрузить видео. Обновите материалы и повторите просмотр.');
      });
      hls.loadSource(source.url); hls.attachMedia(video);
    }).catch(() => fail('Не удалось загрузить плеер. Обновите страницу и повторите просмотр.'));
  }
  function dispose() {
    if (disposed) return;
    disposed = true; hls?.destroy(); hls = null;
    video.pause(); video.removeAttribute('src'); video.load();
  }
  return { element, video, dispose };
}

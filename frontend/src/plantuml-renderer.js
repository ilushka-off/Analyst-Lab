/** Browser-local PlantUML client. The engine is lazy-loaded in a disposable worker. */
import { BUILD_CAPABILITIES } from './build-capabilities.js';
import { deploymentPolicy } from './deployment-policy.js';

export const PLANTUML_UNAVAILABLE_MESSAGE = 'Предпросмотр PlantUML временно недоступен. Код можно редактировать, сохранять и скачивать.';
export const plantUmlAvailable = () => BUILD_CAPABILITIES.plantuml && deploymentPolicy().plantuml !== false;
const unavailable = () => new Error(PLANTUML_UNAVAILABLE_MESSAGE);
export const PLANTUML_LIMITS = Object.freeze({ sourceChars: 50000, sourceLines: 1200, svgChars: 4000000, svgSize: 8192, timeoutMs: 20000 });

const C4_INCLUDE = /^!include(?:_once|_many)?\s+<C4\/C4(?:_Context|_Container|_Component|_Deployment|_Dynamic|_Sequence)?>\s*(?:'.*)?$/i;

/** Fail before loading the engine; worker resource loaders enforce the same policy. */
export function validatePlantUmlSource(value) {
  if (typeof value !== 'string') throw new Error('Исходный код PlantUML должен быть текстом.');
  if (value.length > PLANTUML_LIMITS.sourceChars || value.split(/\r\n|\r|\n/).length > PLANTUML_LIMITS.sourceLines) {
    throw new Error('Диаграмма слишком большая: максимум 50 000 символов и 1 200 строк.');
  }
  if (!value.trim()) return value;
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  const active = [];
  let blockComment = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (blockComment) { if (line.includes("'/")) blockComment = false; continue; }
    if (line.startsWith("/'")) { blockComment = !line.slice(2).includes("'/"); continue; }
    if (!line || line.startsWith("'")) continue;
    active.push(line);
    if (/^!include/i.test(line) && !C4_INCLUDE.test(line)) {
      throw new Error('Можно подключать только встроенную библиотеку C4: например, !include <C4/C4_Container>. Внешние и локальные файлы не загружаются.');
    }
    if (/^!theme\b.*\bfrom\b/i.test(line) || /^!(?:import|path|unquoted\s+(?:include|import))\b/i.test(line) || /%(?:load_[a-z_]+|file_exists|getenv)\s*\(/i.test(line)) {
      throw new Error('Загрузка внешних ресурсов в PlantUML отключена. Используйте встроенные темы и C4.');
    }
    if (/<(?:img|image)\s*[:\s]/i.test(line)) {
      throw new Error('Внешние изображения в диаграммах не поддерживаются. Используйте элементы PlantUML или встроенные значки.');
    }
  }
  if (!/^@startuml(?:\s+.+)?\s*$/i.test(active[0] || '') || !/^@enduml\s*(?:'.*)?$/i.test(active.at(-1) || '')) {
    throw new Error('Начните диаграмму с @startuml и завершите строкой @enduml.');
  }
  if (active.filter(line => /^@start/i.test(line)).length !== 1 || active.filter(line => /^@end/i.test(line)).length !== 1) {
    throw new Error('В одном решении должна быть одна диаграмма между @startuml и @enduml.');
  }
  return value;
}

const tasks = new Map();
const queue = [];
const cache = new Map();
let current = null;
let worker = null;
let ready = null;
let rejectReady = null;
let loadingTimer = null;
let sequence = 0;

function abortError() { return new DOMException('Построение диаграммы отменено.', 'AbortError'); }
function resetWorker() {
  clearTimeout(loadingTimer);
  loadingTimer = null;
  rejectReady?.(abortError());
  rejectReady = null;
  worker?.terminate();
  worker = null;
  ready = null;
}
function finish(task, error, result) {
  clearTimeout(task.timer);
  tasks.delete(task.key);
  if (current === task) current = null;
  for (const client of task.clients) {
    client.signal?.removeEventListener('abort', client.abort);
    if (error) client.reject(error); else client.resolve(result);
  }
  task.clients.clear();
  if (!error) {
    cache.set(task.key, result);
    while (cache.size > 4) cache.delete(cache.keys().next().value);
  }
  startNext();
}
function startWorker() {
  if (ready) return ready;
  if (typeof Worker === 'undefined') return Promise.reject(new Error('Для PlantUML нужен браузер с поддержкой Web Worker. Обновите браузер; исходный код сохранён.'));
  let instance;
  try { instance = new Worker(new URL('./plantuml-worker.js', import.meta.url), { type: 'module', name: 'analyst-lab-plantuml' }); }
  catch { return Promise.reject(new Error('Браузер не разрешил запуск PlantUML. Проверьте настройки браузера и повторите построение.')); }
  worker = instance;
  ready = new Promise((resolve, reject) => {
    rejectReady = reject;
    loadingTimer = setTimeout(() => {
      if (worker !== instance) return;
      const error = new Error('Не удалось загрузить PlantUML за 20 секунд. Повторите построение диаграммы.');
      reject(error); resetWorker();
    }, PLANTUML_LIMITS.timeoutMs);
    instance.onmessage = ({ data }) => {
      if (worker !== instance) return;
      if (data?.type === 'ready') { clearTimeout(loadingTimer); loadingTimer = null; rejectReady = null; resolve(); return; }
      if (data?.type === 'init-error') { reject(new Error(data.message || 'Не удалось запустить PlantUML.')); resetWorker(); return; }
      if (!current || data?.id !== current.id) return;
      if (data.type === 'result') finish(current, null, { svg: data.svg, diagnostics: [] });
      else if (data.type === 'error') finish(current, new Error(data.message || 'Не удалось построить диаграмму PlantUML.'));
    };
    instance.onerror = event => {
      if (worker !== instance) return;
      const error = new Error('Движок PlantUML остановлен. Измените диаграмму или повторите построение.');
      reject(error); resetWorker();
      if (current) finish(current, error);
      event.preventDefault?.();
    };
  });
  // warmPlantUml callers may deliberately ignore the optional preload.
  ready.catch(() => {});
  return ready;
}
function startNext() {
  if (current) return;
  let next;
  while (queue.length && !next) {
    const candidate = queue.shift();
    if (tasks.has(candidate.key) && candidate.clients.size) next = candidate;
  }
  if (!next) return;
  current = next;
  next.timer = setTimeout(() => {
    if (current !== next) return;
    resetWorker();
    finish(next, new Error('Построение диаграммы заняло слишком много времени. Упростите её и попробуйте снова; исходный код сохранён.'));
  }, next.timeoutMs);
  startWorker().then(() => {
    if (current === next && worker) worker.postMessage({ type: 'render', id: next.id, source: next.source, dark: next.dark });
  }).catch(error => { if (current === next) finish(next, error); });
}

/** Same-source calls share work; aborting one consumer cannot cancel another. */
export function renderPlantUml(source, { signal, timeoutMs = PLANTUML_LIMITS.timeoutMs, dark = false } = {}) {
  if (!plantUmlAvailable()) return Promise.reject(unavailable());
  try { validatePlantUmlSource(source); } catch (error) { return Promise.reject(error); }
  if (signal?.aborted) return Promise.reject(abortError());
  if (!source.trim()) return Promise.resolve({ svg: '', diagnostics: [] });
  const key = `${dark ? 1 : 0}\n${source}`;
  if (cache.has(key)) {
    const result = cache.get(key); cache.delete(key); cache.set(key, result);
    return Promise.resolve(result);
  }
  let task = tasks.get(key);
  if (!task) {
    task = { id: ++sequence, key, source, dark: !!dark, clients: new Set(), timeoutMs: Math.max(1000, Math.min(60000, Number(timeoutMs) || PLANTUML_LIMITS.timeoutMs)) };
    tasks.set(key, task); queue.push(task);
  }
  return new Promise((resolve, reject) => {
    const client = { resolve, reject, signal, abort: null };
    client.abort = () => {
      signal?.removeEventListener('abort', client.abort);
      task.clients.delete(client);
      reject(abortError());
      if (task.clients.size) return;
      tasks.delete(task.key);
      clearTimeout(task.timer);
      if (current === task) { current = null; resetWorker(); }
      startNext();
    };
    task.clients.add(client);
    signal?.addEventListener('abort', client.abort, { once: true });
    startNext();
  });
}

export function warmPlantUml() { return plantUmlAvailable() ? startWorker() : Promise.reject(unavailable()); }
export function disposePlantUml() {
  resetWorker();
  current = null;
  queue.length = 0;
  for (const task of tasks.values()) {
    clearTimeout(task.timer);
    for (const client of task.clients) {
      client.signal?.removeEventListener('abort', client.abort);
      client.reject(abortError());
    }
  }
  tasks.clear();
  cache.clear();
}

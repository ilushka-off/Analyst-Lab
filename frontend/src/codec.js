/** Versioned, browser-local links for ER Lab. Links contain data, never code to execute. */
import { isDomainId } from './domains.js';
import { isGrade } from './grades.js';
import { normalizeDomainSnapshot } from './catalog-registry.js';

const MAX_TOKEN = 200000;
const MAX_BYTES = 500000;
const MAX_TIMESTAMP = 4133980800000; // 2101-01-01 UTC
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label}: ожидается объект.`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${label}: недопустимый тип объекта.`);
  }
  return value;
}

function text(value, label, max, {required = false, trim = false} = {}) {
  if (typeof value !== 'string') throw new Error(`${label}: ожидается текст.`);
  if (value.length > max) throw new Error(`${label}: максимум ${max.toLocaleString('ru-RU')} символов.`);
  const normalized = trim ? value.trim() : value;
  if (required && !normalized.trim()) throw new Error(`${label}: заполните значение.`);
  return normalized;
}

function timestamp(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMESTAMP) {
    throw new Error(`${label}: недопустимое время.`);
  }
  return value;
}

/** Copy only supported fields. A task NEVER carries a candidate answer or a solution. */
export function validatePayload(payload) {
  record(payload, 'Данные ссылки');
  if (payload.version !== 1) throw new Error('Эта версия ссылки не поддерживается.');
  if (payload.kind !== 'task' && payload.kind !== 'answer') throw new Error('Неизвестный тип ссылки.');
  const sourceTask = record(payload.task, 'Задание');
  const domainId = sourceTask.domainId === undefined ? 'bookstore' : sourceTask.domainId;
  const domainSnapshot = sourceTask.domainSnapshot === undefined ? undefined : normalizeDomainSnapshot(sourceTask.domainSnapshot, domainId);
  if (sourceTask.domainSnapshot !== undefined && !domainSnapshot) throw new Error('Некорректный снимок предметной области.');
  if (!isDomainId(domainId) && !domainSnapshot) throw new Error('Предметная область задания не поддерживается.');
  const id = text(sourceTask.id, 'Идентификатор задания', 120, {required: true});
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Идентификатор задания содержит недопустимые символы.');
  const title = text(sourceTask.title, 'Название задания', 100, {required: true, trim: true});
  const description = text(sourceTask.description, 'Условие задания', 6000, {required: true, trim: true});
  const duration = sourceTask.duration;
  if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 1 || duration > 180) {
    throw new Error('Время задания должно быть целым числом от 1 до 180 минут.');
  }
  const normalized = {version: 1, kind: payload.kind, task: {id, title, description, duration, domainId}};
  if (domainSnapshot) normalized.task.domainSnapshot = domainSnapshot;
  if (sourceTask.level !== undefined) {
    if (!isGrade(sourceTask.level)) throw new Error('Грейд задания не поддерживается.');
    normalized.task.level = sourceTask.level;
  }
  if (sourceTask.exerciseId !== undefined) {
    let exerciseId = sourceTask.exerciseId;
    if (exerciseId !== null && (typeof exerciseId !== 'string' || exerciseId.length > 100 || !/^[A-Za-z0-9_-]+$/.test(exerciseId))) throw new Error('Некорректный идентификатор ER-упражнения.');
    const assignedDomain = typeof exerciseId === 'string' ? /^er-(bookstore|booking|delivery|learning|warehouse)-/.exec(exerciseId)?.[1] : null;
    if (assignedDomain && assignedDomain !== domainId) exerciseId = null;
    normalized.task.exerciseId = exerciseId;
  }
  if (payload.kind === 'task') return normalized;

  const sourceAnswer = record(payload.answer, 'Ответ');
  const code = text(sourceAnswer.code, 'Код схемы', 100000);
  const notes = text(sourceAnswer.notes === undefined ? '' : sourceAnswer.notes, 'Пояснения', 4000);
  const startedAt = timestamp(sourceAnswer.startedAt, 'Начало работы');
  const finishedAt = timestamp(sourceAnswer.finishedAt, 'Завершение работы');
  if (startedAt !== null && finishedAt !== null && finishedAt < startedAt) {
    throw new Error('Время завершения не может быть раньше начала.');
  }
  const sourcePositions = record(sourceAnswer.positions === undefined ? {} : sourceAnswer.positions, 'Позиции таблиц');
  const entries = Object.entries(sourcePositions);
  if (entries.length > 100) throw new Error('В ссылке может быть не более 100 позиций таблиц.');
  const positions = Object.fromEntries(entries.map(([name, value]) => {
    // Object.fromEntries defines own data properties, including names such as __proto__.
    if (!name || name.length > 1000) throw new Error('Недопустимое имя таблицы в сохранённых позициях.');
    record(value, 'Позиция таблицы');
    for (const axis of ['x', 'y']) {
      if (typeof value[axis] !== 'number' || !Number.isFinite(value[axis]) || Math.abs(value[axis]) > 10000) {
        throw new Error('Координаты таблицы должны быть числами от −10 000 до 10 000.');
      }
    }
    return [name, {x: value.x, y: value.y}];
  }));
  normalized.answer = {code, notes, startedAt, finishedAt, positions};
  return normalized;
}

/** Domain is part of the namespace even when two tasks reuse the same id. */
export function taskStorageKey(task) {
  const normalized = validatePayload({ version: 1, kind: 'task', task }).task;
  return `erlab:attempt:${normalized.domainId}:${normalized.id}`;
}

function toBase64(bytes) {
  let binary = '';
  const chunkSize = 32768;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64(encoded) {
  if (encoded.length % 4 === 1) throw new Error('Повреждённая ссылка: неверная длина данных.');
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(encoded.length / 4) * 4, '=');
  let binary;
  try { binary = atob(padded); }
  catch { throw new Error('Повреждённая ссылка: неверная кодировка.'); }
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function readBounded(stream, limit = MAX_BYTES) {
  const reader = stream.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        try { await reader.cancel(); } catch { /* preserve the size error */ }
        throw new Error('Данные ссылки слишком большие: превышен предел распаковки.');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function streamOf(bytes) {
  return new ReadableStream({start(controller) { controller.enqueue(bytes); controller.close(); }});
}

export async function encodePayload(payload) {
  const normalized = validatePayload(payload);
  const bytes = encoder.encode(JSON.stringify(normalized));
  if (bytes.byteLength > MAX_BYTES) throw new Error('Данные слишком большие для ссылки. Сохраните результат файлом.');
  let prefix = 'j.', encodedBytes = bytes;
  if (typeof CompressionStream === 'function') {
    try {
      const compressed = await readBounded(streamOf(bytes).pipeThrough(new CompressionStream('gzip')));
      if (compressed.length < bytes.length) { prefix = 'z.'; encodedBytes = compressed; }
    } catch { /* A browser without gzip support can still share ordinary JSON links. */ }
  }
  const token = prefix + toBase64(encodedBytes);
  if (token.length > MAX_TOKEN) throw new Error('Ссылка слишком длинная. Сохраните результат файлом.');
  return token;
}

export async function decodePayload(token) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN) {
    throw new Error('Ссылка слишком длинная или имеет неверный формат.');
  }
  if (!/^[jz]\.[A-Za-z0-9_-]+$/.test(token)) throw new Error('Неверный формат ссылки на задание или ответ.');
  let bytes = fromBase64(token.slice(2));
  if (token.startsWith('z.')) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('Этот браузер не поддерживает распаковку ссылки. Откройте её в современном браузере.');
    }
    try { bytes = await readBounded(streamOf(bytes).pipeThrough(new DecompressionStream('gzip'))); }
    catch (error) {
      if (error instanceof Error && error.message.includes('предел распаковки')) throw error;
      throw new Error('Не удалось распаковать ссылку: данные повреждены.');
    }
  }
  if (bytes.byteLength > MAX_BYTES) throw new Error('Данные ссылки слишком большие.');
  let parsed;
  try { parsed = JSON.parse(decoder.decode(bytes)); }
  catch { throw new Error('Не удалось прочитать ссылку: повреждён текст задания.'); }
  return validatePayload(parsed);
}

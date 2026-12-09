import { validatePayload } from './codec.js';
import { isDomainId } from './domains.js';
import { normalizeDomainSnapshot } from './catalog-registry.js';

const MAX_TOKEN = 200000;
const MAX_BYTES = 500000;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error(`${label}: ожидается объект.`);
  }
  return value;
}

/** Return only public wire-format fields; task links never carry a solution. */
export function validateApiPayload(payload) {
  record(payload, 'Данные ссылки');
  if (payload.version !== 1) throw new Error('Эта версия API-ссылки не поддерживается.');
  if (!['api-task', 'api-answer'].includes(payload.kind)) throw new Error('Неизвестный тип API-ссылки.');
  const task = record(payload.task, 'Задание');
  let exerciseId = task.exerciseId === undefined ? null : task.exerciseId;
  if (exerciseId !== null && (typeof exerciseId !== 'string' || exerciseId.length > 100 || !/^[A-Za-z0-9_-]+$/.test(exerciseId))) {
    throw new Error('Некорректный идентификатор API-упражнения.');
  }
  // Historic booking links predate domains; profile remains a legacy bookstore exercise.
  const domainId = task.domainId === undefined ? (isDomainId(exerciseId) ? exerciseId : 'bookstore') : task.domainId;
  const domainSnapshot = task.domainSnapshot === undefined ? undefined : normalizeDomainSnapshot(task.domainSnapshot, domainId);
  if (task.domainSnapshot !== undefined && !domainSnapshot) throw new Error('Некорректный снимок предметной области.');
  if (!isDomainId(domainId) && !domainSnapshot) throw new Error('Предметная область API-задания не поддерживается.');
  if ((isDomainId(exerciseId) && exerciseId !== domainId) || (exerciseId === 'profile' && domainId !== 'bookstore')) exerciseId = null;
  const assignedDomain = typeof exerciseId === 'string' ? /^api-(bookstore|booking|delivery|learning|warehouse)-/.exec(exerciseId)?.[1] : null;
  if (assignedDomain && assignedDomain !== domainId) exerciseId = null;
  const isAnswer = payload.kind === 'api-answer';
  let answer, format;
  if (isAnswer) {
    answer = record(payload.answer, 'Ответ');
    if (typeof answer.source !== 'string') throw new Error('Контракт API: ожидается текст.');
    if (answer.source.length > 100000) throw new Error('Контракт API: максимум 100 000 символов.');
    format = answer.format === undefined ? 'yaml' : answer.format;
    if (format !== 'yaml' && format !== 'json') throw new Error('Формат контракта должен быть yaml или json.');
  }

  // Share the established text limits and timestamp checks without changing ER/SQL formats.
  const checked = validatePayload({
    version: 1,
    kind: isAnswer ? 'answer' : 'task',
    task: { id: task.id, title: task.title, description: task.description, duration: task.minutes, domainId, ...(domainSnapshot ? { domainSnapshot } : {}), ...(task.level !== undefined ? { level: task.level } : {}) },
    ...(isAnswer ? { answer: {
      code: answer.source,
      notes: answer.notes,
      startedAt: answer.startedAt,
      finishedAt: answer.finishedAt,
      positions: {},
    } } : {}),
  });
  const normalized = {
    version: 1,
    kind: payload.kind,
    task: {
      id: checked.task.id,
      title: checked.task.title,
      description: checked.task.description,
      minutes: checked.task.duration,
      exerciseId,
      domainId: checked.task.domainId,
    },
  };
  if (domainSnapshot) normalized.task.domainSnapshot = domainSnapshot;
  if (checked.task.level !== undefined) normalized.task.level = checked.task.level;
  if (isAnswer) normalized.answer = {
    source: checked.answer.code,
    format,
    notes: checked.answer.notes,
    startedAt: checked.answer.startedAt,
    finishedAt: checked.answer.finishedAt,
  };
  return normalized;
}

export function apiTaskStorageKey(task) {
  const normalized = validateApiPayload({ version: 1, kind: 'api-task', task }).task;
  return `apilab:v1:${normalized.domainId}:${normalized.id}`;
}

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64(value) {
  if (value.length % 4 === 1) throw new Error('Повреждённая API-ссылка: неверная длина данных.');
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '='));
    return Uint8Array.from(binary, char => char.charCodeAt(0));
  } catch { throw new Error('Повреждённая API-ссылка: неверная кодировка.'); }
}

function streamOf(bytes) {
  return new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
}

async function readBounded(stream) {
  const reader = stream.getReader(), chunks = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BYTES) {
        try { await reader.cancel(); } catch { /* Preserve the quota error. */ }
        throw new Error('API-ссылка превышает предел распаковки.');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

export async function encodeApiPayload(payload) {
  const bytes = encoder.encode(JSON.stringify(validateApiPayload(payload)));
  if (bytes.length > MAX_BYTES) throw new Error('Данные слишком большие для API-ссылки. Скачайте ответ файлом.');
  let prefix = 'j.', encodedBytes = bytes;
  if (typeof CompressionStream === 'function') {
    try {
      const compressed = await readBounded(streamOf(bytes).pipeThrough(new CompressionStream('gzip')));
      if (compressed.length < bytes.length) { prefix = 'z.'; encodedBytes = compressed; }
    } catch { /* Gzip is optional; ordinary JSON remains supported. */ }
  }
  const token = prefix + toBase64(encodedBytes);
  if (token.length > MAX_TOKEN) throw new Error('API-ссылка слишком длинная. Скачайте ответ файлом.');
  return token;
}

export async function decodeApiPayload(token) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN) throw new Error('API-ссылка слишком длинная или имеет неверный формат.');
  if (!/^[jz]\.[A-Za-z0-9_-]+$/.test(token)) throw new Error('Неверный формат API-ссылки.');
  let bytes = fromBase64(token.slice(2));
  if (token.startsWith('z.')) {
    if (typeof DecompressionStream !== 'function') throw new Error('Этот браузер не поддерживает распаковку. Откройте API-ссылку в современном браузере.');
    try { bytes = await readBounded(streamOf(bytes).pipeThrough(new DecompressionStream('gzip'))); }
    catch (error) {
      if (error instanceof Error && error.message.includes('предел распаковки')) throw error;
      throw new Error('Не удалось распаковать API-ссылку: данные повреждены.');
    }
  }
  if (bytes.length > MAX_BYTES) throw new Error('Данные API-ссылки слишком большие.');
  let payload;
  try { payload = JSON.parse(decoder.decode(bytes)); }
  catch { throw new Error('Не удалось прочитать API-ссылку: повреждён текст задания.'); }
  return validateApiPayload(payload);
}

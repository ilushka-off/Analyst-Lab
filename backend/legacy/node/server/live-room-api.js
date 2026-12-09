import { securityClientIp } from './security-context.js';
import { AccountError } from './account-service.js';
import { requireSharePermission, requireStaffAccount, shareAuthorizationSql } from './share-permissions.js';

/** Shared interview rooms. Capabilities are independent, random and stored hashed. */
export const DEFAULT_ROOM_TTL_SECONDS = 3 * 60 * 60;
export const MIN_ROOM_TTL_SECONDS = 5 * 60;
export const MAX_ROOM_TTL_SECONDS = 7 * 24 * 60 * 60;
export const ROOM_LIFETIME = DEFAULT_ROOM_TTL_SECONDS * 1000;
export const MAX_STATE_BYTES = 1000000;
const MAX_BODY_BYTES = 1050000;
const encoder = new TextEncoder();
const labs = new Set(['er', 'sql', 'api']);
const domains = new Set(['bookstore', 'booking', 'delivery', 'learning', 'warehouse']);
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const identifier = /^[A-Za-z0-9_-]+$/;
const kinds = { er: ['task', 'answer'], sql: ['sql-task', 'sql-answer'], api: ['api-task', 'api-answer'] };

class ApiError extends Error {
  constructor(status, message, details = {}) { super(message); this.status = status; this.details = details; }
}
const fail = (message, status = 400) => { throw new ApiError(status, message); };
function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label}: ожидается объект.`);
  return value;
}
function text(value, label, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) fail(`${label}: недопустимый текст или превышен лимит ${max} символов.`);
  return value;
}
function stamp(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value <= 0 || value > 4133980800000) fail('Недопустимое время работы.');
  return value;
}
function boundedJson(value, limit, label) {
  const queue = [{ value, depth: 0 }]; let nodes = 0;
  while (queue.length) {
    const item = queue.pop();
    if (++nodes > 50000 || item.depth > 32) fail(`${label}: слишком сложная структура.`);
    if (item.value && typeof item.value === 'object') for (const nested of Object.values(item.value)) queue.push({ value: nested, depth: item.depth + 1 });
  }
  const json = JSON.stringify(value);
  if (encoder.encode(json).byteLength > limit) fail(`${label}: превышен размер передаваемых данных.`, 413);
  return json;
}
function exercise(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 100 || !identifier.test(value)) fail('Некорректное упражнение.');
  return value;
}

/** Keep the existing public task shapes; unknown fields and solutions are dropped. */
export function normalizeTask(lab, value) {
  if (!labs.has(lab)) fail('Лаборатория не поддерживается.');
  const payload = record(value, 'Задание');
  if (payload.version !== 1 || payload.kind !== kinds[lab][0]) fail('Ожидается ссылка на задание, без решения.');
  const source = record(payload.task, 'Условие');
  const id = text(source.id, 'Идентификатор', 120, true);
  if (!identifier.test(id)) fail('Некорректный идентификатор задания.');
  const title = text(source.title, 'Название', 100, true).trim();
  const description = text(source.description, 'Условие', 6000, true).trim();
  const duration = lab === 'er' ? source.duration : source.minutes;
  if (!Number.isInteger(duration) || duration < 1 || duration > 180) fail('Время задания — от 1 до 180 минут.');
  let domain = source.domainId ?? 'bookstore';
  if (lab === 'sql') {
    if (typeof payload.dataset !== 'string' || !payload.dataset.endsWith('-v1')) fail('Учебная база не поддерживается.');
    domain = payload.dataset.slice(0, -3);
  }
  if (!domains.has(domain)) fail('Предметная область не поддерживается.');
  if (lab === 'er') return { version: 1, kind: 'task', task: { id, title, description, duration, domainId: domain } };
  const task = { id, title, description, minutes: duration, exerciseId: exercise(source.exerciseId) };
  if (lab === 'api') return { version: 1, kind: 'api-task', task: { ...task, domainId: domain } };
  const dialect = payload.dialect ?? 'sqlite';
  if (!['sqlite', 'postgres'].includes(dialect)) fail('Диалект SQL не поддерживается.');
  return { version: 1, kind: 'sql-task', dataset: payload.dataset, domain, dialect, task };
}

function normalizeExtra(lab, extra) {
  if (lab !== 'sql' || extra === null || extra === undefined) return null;
  record(extra, 'Результаты SQL');
  if (extra.lastRun === null || extra.lastRun === undefined) return { lastRun: null };
  const run = record(extra.lastRun, 'Запуск SQL');
  if (!['query', 'check', 'preview'].includes(run.kind) || !['running', 'success', 'error'].includes(run.status)) fail('Некорректное состояние SQL-запуска.');
  if (!Array.isArray(run.results) || run.results.length > 3) fail('Можно передать до трёх наборов результатов SQL.');
  const results = run.results.map(result => {
    record(result, 'Таблица результата');
    if (!Array.isArray(result.columns) || result.columns.length > 40 || !Array.isArray(result.values) || result.values.length > 100) fail('Результат трансляции ограничен 100 строками и 40 столбцами.');
    const columns = result.columns.map(name => text(name, 'Имя столбца', 500));
    const values = result.values.map(row => {
      if (!Array.isArray(row) || row.length !== columns.length) fail('Строка результата не соответствует столбцам.');
      return row.map(cell => {
        if (cell === null || typeof cell === 'boolean' || (typeof cell === 'number' && Number.isFinite(cell))) return cell;
        return text(cell, 'Ячейка результата', 2000);
      });
    });
    if (!Number.isSafeInteger(result.rowCount) || result.rowCount < values.length || typeof result.truncated !== 'boolean') fail('Некорректный размер результата.');
    return { columns, values, rowCount: result.rowCount, truncated: result.truncated };
  });
  const normalized = { lastRun: { kind: run.kind, sql: text(run.sql, 'Выполненный SQL', 100000), status: run.status, results } };
  if (run.sqlTruncated !== undefined) {
    if (typeof run.sqlTruncated !== 'boolean') fail('Некорректный признак сокращения SQL.');
    normalized.lastRun.sqlTruncated = run.sqlTruncated;
  }
  if (run.modified !== undefined) {
    if (!Number.isSafeInteger(run.modified) || run.modified < 0) fail('Некорректное число изменённых строк.');
    normalized.lastRun.modified = run.modified;
  }
  if (run.error !== undefined) normalized.lastRun.error = text(run.error, 'Ошибка SQL', 6000);
  if (run.durationMs !== undefined) {
    if (typeof run.durationMs !== 'number' || !Number.isFinite(run.durationMs) || run.durationMs < 0 || run.durationMs > 86400000) fail('Некорректная длительность запроса.');
    normalized.lastRun.durationMs = run.durationMs;
  }
  if (run.finishedAt !== undefined) normalized.lastRun.finishedAt = stamp(run.finishedAt);
  boundedJson(normalized, 400000, 'Результаты SQL');
  return normalized;
}

export function normalizeState(lab, state, taskPayload) {
  boundedJson(state, MAX_STATE_BYTES, 'Состояние сессии');
  record(state, 'Состояние');
  const snapshot = record(state.snapshot, 'Ответ');
  if (snapshot.version !== 1 || snapshot.kind !== kinds[lab][1]) fail('Тип ответа не соответствует лаборатории.');
  const incomingTask = normalizeTask(lab, { ...snapshot, kind: kinds[lab][0] });
  if (JSON.stringify(incomingTask) !== JSON.stringify(taskPayload)) fail('Задание, область и SQL-диалект внутри сессии менять нельзя.');
  const source = record(snapshot.answer, 'Решение');
  const answer = { notes: text(source.notes ?? '', 'Комментарий', 4000), startedAt: stamp(source.startedAt), finishedAt: stamp(source.finishedAt) };
  if (answer.finishedAt && (!answer.startedAt || answer.finishedAt < answer.startedAt)) fail('Некорректные отметки времени.');
  if (lab === 'er') {
    answer.code = text(source.code, 'Код модели', 100000);
    const entries = Object.entries(record(source.positions ?? {}, 'Позиции таблиц'));
    if (entries.length > 100) fail('Слишком много позиций таблиц.');
    answer.positions = Object.fromEntries(entries.map(([name, point]) => {
      text(name, 'Имя таблицы', 1000, true); record(point, 'Позиция');
      for (const axis of ['x', 'y']) if (typeof point[axis] !== 'number' || !Number.isFinite(point[axis]) || Math.abs(point[axis]) > 10000) fail('Некорректные координаты таблицы.');
      return [name, { x: point.x, y: point.y }];
    }));
  } else if (lab === 'sql') answer.sql = text(source.sql, 'SQL', 100000);
  else {
    answer.source = text(source.source, 'Контракт API', 100000);
    answer.format = source.format ?? 'yaml';
    if (!['yaml', 'json'].includes(answer.format)) fail('Формат API — YAML или JSON.');
  }
  return { snapshot: { ...taskPayload, kind: kinds[lab][1], answer }, extra: normalizeExtra(lab, state.extra) };
}

async function hash(value) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('');
}
function token() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
function reply(value, status = 200, additionalHeaders = {}) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store', 'Vary': 'Authorization', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...additionalHeaders } });
}
async function body(request, max = MAX_BODY_BYTES) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) fail('Передавайте JSON.', 415);
  const length = Number(request.headers.get('content-length'));
  if (length > max) fail('Слишком большой запрос.', 413);
  if (!request.body) fail('Пустой запрос.');
  const reader = request.body.getReader(), chunks = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > max) { await reader.cancel(); fail('Слишком большой запрос.', 413); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('Не удалось прочитать JSON.'); }
}
function publicRoom(row, role, now, includeState = true) {
  return { id: row.id, lab: row.lab, role, taskPayload: JSON.parse(row.task_json), revision: row.revision,
    ...(includeState ? { state: row.state_json ? JSON.parse(row.state_json) : null } : {}),
    createdAt: row.created_at, expiresAt: row.expires_at, updatedAt: row.updated_at, serverNow: now,
    presence: { candidateAt: row.candidate_seen_at, observerAt: row.observer_seen_at } };
}

/** Fetch-style handler shared by hosted D1 and local integration tests. */
export async function handleLiveRequest(request, env, { now = Date.now() } = {}) {
  try {
    const url = new URL(request.url), origin = request.headers.get('origin');
    if (origin && origin !== url.origin) fail('Запрос с другого сайта запрещён.', 403);
    if (request.headers.get('sec-fetch-site') === 'cross-site') fail('Откройте сессию на сайте лаборатории.', 403);
    if (!env.DB) fail('Синхронизация пока недоступна на этом сервере.', 503);
    // A session keeps reads on the primary; no stale replica after acknowledged writes.
    const db = env.DB.withSession ? env.DB.withSession('first-primary') : env.DB;
    const match = url.pathname.match(/^\/api\/live\/rooms(?:\/([a-f0-9-]+)(\/presence)?)?\/?$/);
    if (!match) fail('Сессия не найдена.', 404);
    const [, id, presencePath] = match;
    if (!id) {
      if (request.method !== 'POST') return reply({ error: 'Используйте POST.' }, 405, { Allow: 'POST' });
      const creator = await requireSharePermission(request, env, { now });
      const input = record(await body(request, 110000), 'Запрос');
      const ttlSeconds = input.ttlSeconds === undefined ? DEFAULT_ROOM_TTL_SECONDS : input.ttlSeconds;
      if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < MIN_ROOM_TTL_SECONDS || ttlSeconds > MAX_ROOM_TTL_SECONDS) {
        fail('Срок действия ссылки — от 5 минут до 7 дней, целое число секунд.');
      }
      const expiresAt = now + ttlSeconds * 1000;
      boundedJson(input.taskPayload, 100000, 'Задание');
      const taskPayload = normalizeTask(input.lab, input.taskPayload);
      await db.batch([
        db.prepare('DELETE FROM live_rooms WHERE id IN (SELECT id FROM live_rooms WHERE expires_at <= ?1 LIMIT 1000)').bind(now),
        db.prepare('DELETE FROM live_room_limits WHERE id IN (SELECT id FROM live_room_limits WHERE expires_at <= ?1 LIMIT 1000)').bind(now),
      ]);
      const day = Math.floor(now / 86400000), ip = securityClientIp(request, env);
      const key = await hash(`${day}:${ip}`);
      const quota = await db.prepare('INSERT INTO live_room_limits (id,hits,expires_at) VALUES (?1,1,?2) ON CONFLICT(id) DO UPDATE SET hits=hits+1 RETURNING hits').bind(key, (day + 1) * 86400000).first();
      if (quota.hits > 60) fail('Лимит создания сессий на сегодня достигнут. Откройте уже созданную сессию.', 429);
      const total = await db.prepare('SELECT COUNT(*) AS count FROM live_rooms WHERE expires_at > ?1').bind(now).first();
      if (total.count >= 2000) fail('Сейчас создано слишком много активных сессий. Повторите позже.', 429);
      const roomId = crypto.randomUUID(), candidateToken = token(), observerToken = token();
      taskPayload.task.id = crypto.randomUUID();
      const inserted = await db.prepare('INSERT INTO live_rooms (id,lab,task_json,candidate_hash,observer_hash,created_at,expires_at,updated_at) SELECT ?1,?2,?3,?4,?5,?6,?7,?6 WHERE ' + shareAuthorizationSql('?8', '?9', '?6'))
        .bind(roomId, input.lab, JSON.stringify(taskPayload), await hash(candidateToken), await hash(observerToken), now, expiresAt, creator.tokenHash, creator.user.id).run();
      if (!inserted.meta?.changes) throw new AccountError(403, 'Сессия или права изменились. Ссылка не создана; войдите в аккаунт заново.');
      return reply({ id: roomId, lab: input.lab, taskPayload, createdAt: now, expiresAt, candidateToken, observerToken }, 201);
    }
    if (!idPattern.test(id)) fail('Сессия не найдена.', 404);
    const bearer = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    if (!bearer) fail('Откройте полную ссылку на сессию.', 401);
    let row = await db.prepare('SELECT * FROM live_rooms WHERE id = ?1').bind(id).first();
    if (!row) fail('Сессия не найдена или срок ссылки истёк.', 404);
    const digest = await hash(bearer);
    const role = digest === row.candidate_hash ? 'candidate' : digest === row.observer_hash ? 'observer' : null;
    if (!role) fail('Эта ссылка не даёт доступа к сессии.', 403);
    let staff = null;
    if (role === 'observer') {
      staff = await requireStaffAccount(request, env, { now });
      row = await db.prepare('SELECT * FROM live_rooms WHERE id=?1 AND observer_hash=?2 AND ' + shareAuthorizationSql('?3', '?4', '?5')).bind(id, digest, staff.tokenHash, staff.user.id, now).first();
      if (!row) fail('Сессия или права изменились. Откройте сессию из аккаунта преподавателя.', 403);
    }
    if (row.expires_at <= now) { await db.prepare('DELETE FROM live_rooms WHERE id = ?1 AND expires_at <= ?2').bind(id, now).run(); fail('Срок ссылки истёк. Создайте новое собеседование.', 410); }
    if (presencePath) {
      if (request.method !== 'POST') return reply({ error: 'Используйте POST.' }, 405, { Allow: 'POST' });
      await body(request, 1024);
      const column = role === 'candidate' ? 'candidate_seen_at' : 'observer_seen_at';
      const presence = await db.prepare(`UPDATE live_rooms SET ${column} = ?1 WHERE id = ?2` + (staff ? ' AND ' + shareAuthorizationSql('?3', '?4', '?1') : '')).bind(now, id, ...(staff ? [staff.tokenHash, staff.user.id] : [])).run();
      if (staff && !presence.meta?.changes) fail('Сессия или права изменились. Войдите в аккаунт заново.', 403);
      row[column] = now;
      return reply({ serverNow: now, presence: publicRoom(row, role, now, false).presence });
    }
    if (request.method === 'GET') {
      const since = url.searchParams.get('since');
      const unchanged = since !== null && /^\d+$/.test(since) && Number(since) === row.revision;
      return reply(publicRoom(row, role, now, !unchanged));
    }
    if (request.method !== 'PUT') return reply({ error: 'Используйте GET или PUT.' }, 405, { Allow: 'GET, PUT' });
    if (role !== 'candidate') fail('Ссылка наблюдателя разрешает только просмотр.', 403);
    const input = record(await body(request), 'Запрос');
    if (!Number.isSafeInteger(input.baseRevision) || input.baseRevision < 0 || typeof input.mutationId !== 'string' || !idPattern.test(input.mutationId)) fail('Некорректная версия изменения.');
    if (row.last_mutation_id === input.mutationId) return reply({ revision: row.revision, serverNow: now });
    if (input.baseRevision !== row.revision) throw new ApiError(409, 'В другой вкладке уже сохранено более новое решение. Ваш черновик сохранён локально.', publicRoom(row, role, now));
    const normalized = normalizeState(row.lab, input.state, JSON.parse(row.task_json));
    const json = boundedJson(normalized, MAX_STATE_BYTES, 'Состояние сессии');
    const result = await db.prepare('UPDATE live_rooms SET state_json=?1, revision=revision+1, last_mutation_id=?2, updated_at=?3, candidate_seen_at=?3 WHERE id=?4 AND revision=?5 AND expires_at>?3')
      .bind(json, input.mutationId, now, id, input.baseRevision).run();
    if (!result.meta?.changes) {
      const latest = await db.prepare('SELECT * FROM live_rooms WHERE id = ?1').bind(id).first();
      if (!latest || latest.expires_at <= now) fail('Срок ссылки истёк.', 410);
      if (latest.last_mutation_id === input.mutationId) return reply({ revision: latest.revision, serverNow: now });
      throw new ApiError(409, 'Решение изменилось в другой вкладке. Ваш черновик сохранён локально.', publicRoom(latest, role, now));
    }
    return reply({ revision: row.revision + 1, serverNow: now });
  } catch (error) {
    if (error instanceof ApiError || error instanceof AccountError) return reply({ error: error.message, ...error.details }, error.status);
    console.error('live-room request failed', error instanceof Error ? error.name : 'unknown');
    return reply({ error: 'Не удалось связаться с хранилищем сессий. Черновик остаётся на устройстве; повторите позже.' }, 503);
  }
}

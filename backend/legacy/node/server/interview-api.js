import { getRubric, getInterviewerMaterials, getAssessmentExercise } from './assessment-rubrics.js';
import { isGrade } from '../public/grades.js';
import { stageDeadline } from '../public/stage-time.js';
import { getAccount, requireSameOrigin, accountToken, hashAccountToken, AccountError } from './account-service.js';
import { securityClientIp } from './security-context.js';
import { requireSharePermission, requireStaffAccount, shareAuthorizationSql } from './share-permissions.js';

/** Durable multi-stage interviews. Browser editing and assessor material have separate capabilities. */
export const INTERVIEW_DEFAULT_TTL = 10800;
export const INTERVIEW_MIN_TTL = 300;
export const INTERVIEW_MAX_TTL = 604800;
export const MAX_ARTIFACT_BYTES = 250000;
export const MAX_INTERVIEW_STATE_BYTES = 1500000;
export const MAX_HISTORY = 100;
const MAX_BODY_BYTES = 650000;
const LABS = new Set(['er', 'sql', 'api', 'sequence', 'requirements', 'review', 'integration', 'state', 'bpmn', 'architecture', 'debug', 'test-design', 'change-impact', 'customer', 'observability', 'data-flow', 'broker']);
const DOMAINS = new Set(['bookstore', 'booking', 'delivery', 'learning', 'warehouse']);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const ID = /^[A-Za-z0-9_-]{1,120}$/;
const encoder = new TextEncoder();
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

class InterviewError extends Error {
  constructor(status, message, details = {}) { super(message); this.status = status; this.details = details; }
}
const fail = (message, status = 400) => { throw new InterviewError(status, message); };
const accountRole = (user, row) => !user ? null : user.id === row.owner_user_id ? 'candidate' : user.role === 'admin' || (user.role === 'teacher' && user.id === row.teacher_user_id) ? 'observer' : null;
function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label}: ожидается объект.`);
  return value;
}
function string(value, label, max = 6000, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) fail(`${label}: ожидается текст до ${max} символов.`);
  return value;
}
function identifier(value, label) {
  if (typeof value !== 'string' || !ID.test(value) || ['__proto__', 'constructor', 'prototype'].includes(value)) fail(`${label}: некорректный идентификатор.`);
  return value;
}
function integer(value, low, high, label) {
  if (!Number.isSafeInteger(value) || value < low || value > high) fail(`${label}: допустимо целое число от ${low} до ${high}.`);
  return value;
}
function boundedJson(value, limit, label, maxDepth = 24) {
  const pending = [{ value, depth: 0 }]; let nodes = 0;
  while (pending.length) {
    const item = pending.pop();
    if (++nodes > 40000 || item.depth > maxDepth) fail(`${label}: слишком сложная структура.`);
    if (item.value && typeof item.value === 'object') {
      for (const [key, nested] of Object.entries(item.value)) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) fail(`${label}: недопустимое имя поля.`);
        pending.push({ value: nested, depth: item.depth + 1 });
      }
    } else if (item.value !== null && !['string', 'number', 'boolean'].includes(typeof item.value)) fail(`${label}: недопустимое значение.`);
    else if (typeof item.value === 'number' && !Number.isFinite(item.value)) fail(`${label}: некорректное число.`);
  }
  const json = JSON.stringify(value);
  if (encoder.encode(json).byteLength > limit) fail(`${label}: превышен размер данных.`, 413);
  return json;
}
function stageConfig(value) {
  record(value, 'Этап');
  if (!LABS.has(value.lab)) fail('Лаборатория не поддерживается.');
  const legacy = ['er', 'sql', 'api'].includes(value.lab);
  const result = {
    id: identifier(value.id ?? crypto.randomUUID(), 'Этап'), lab: value.lab,
    exerciseId: value.exerciseId == null ? null : identifier(value.exerciseId, 'Упражнение'),
    title: string(value.title, 'Название этапа', legacy ? 100 : 160, true).trim(),
    description: string(value.description, 'Условие', legacy ? 6000 : 12000, true).trim(),
    minutes: integer(value.minutes ?? 20, 1, 180, 'Время этапа'),
    level: value.level ?? 'middle',
  };
  if (!isGrade(result.level)) fail('Неизвестный грейд задания. Выберите Junior, Middle, Middle+ или Senior.');
  if (value.dialect !== undefined) {
    if (!['postgres', 'sqlite'].includes(value.dialect)) fail('Неизвестный диалект SQL.');
    result.dialect = value.dialect;
  }
  return result;
}
export function normalizeInterviewConfig(value) {
  record(value, 'Настройки собеседования');
  if (!DOMAINS.has(value.domainId)) fail('Предметная область не поддерживается.');
  if (!Array.isArray(value.stages) || value.stages.length < 1 || value.stages.length > 10) fail('Добавьте от 1 до 10 этапов.');
  const stages = value.stages.map(stageConfig);
  // A catalog task carries its own grade; imported older templates may use a
  // former difficulty label. Custom tasks keep the explicitly selected grade.
  for (const stage of stages) {
    const exercise = stage.exerciseId ? getAssessmentExercise(stage.lab, value.domainId, stage.exerciseId) : null;
    if (exercise) stage.level = exercise.level;
  }
  if (new Set(stages.map(stage => stage.id)).size !== stages.length) fail('Идентификаторы этапов должны быть различны.');
  for (const key of ['allowDomainChoice', 'allowTaskChoice']) if (value[key] !== undefined && typeof value[key] !== 'boolean') fail('Настройки выбора должны быть логическими значениями.');
  const reportRetentionDays = value.reportRetentionDays ?? 7;
  if (![0, 1, 7, 30].includes(reportRetentionDays)) fail('Хранение отчёта: 0, 1, 7 или 30 дней.');
  const normalized = {
    title: string(value.title ?? 'Собеседование системного аналитика', 'Название', 160, true).trim(),
    domainId: value.domainId, allowDomainChoice: value.allowDomainChoice ?? false,
    allowTaskChoice: value.allowTaskChoice ?? false, reportRetentionDays, stages,
  };
  boundedJson(normalized, 180000, 'Настройки');
  return normalized;
}
function initialState(config) {
  return { currentStageId: config.stages[0].id, everStarted: false,
    stages: Object.fromEntries(config.stages.map(stage => [stage.id, { artifact: null, attempt: 1, version: 0, startedAt: null, finishedAt: null, updatedAt: null }])),
    questions: [], hints: [], conditions: [] };
}
async function hash(value) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))), byte => byte.toString(16).padStart(2, '0')).join('');
}
function token() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
function response(value, status = 200, extra = {}) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...extra } });
}
async function readBody(request, max = MAX_BODY_BYTES) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) fail('Передавайте JSON.', 415);
  if (Number(request.headers.get('content-length')) > max) fail('Слишком большой запрос.', 413);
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
  const data = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
  catch { fail('Не удалось прочитать JSON.'); }
}
async function all(statement) { return (await statement.all()).results ?? []; }
async function publicSession(db, row, role, now, includeState = true) {
  const config = JSON.parse(row.config_json), expired = !row.owner_user_id && row.expires_at <= now;
  const result = {
    id: row.id, role, revision: row.revision, config, createdAt: row.created_at, updatedAt: row.updated_at,
    expiresAt: row.owner_user_id ? null : row.expires_at, reportExpiresAt: row.owner_user_id ? null : row.report_expires_at, serverNow: now,
    ...(row.owner_user_id ? { accountBound: true, accountUserId: row.account_user_id } : {}),
    expired, readOnly: expired, presence: { candidateAt: row.candidate_seen_at, observerAt: row.observer_seen_at },
  };
  if (includeState) {
    result.state = JSON.parse(row.state_json);
    result.history = await all(db.prepare('SELECT id,stage_id AS stageId,attempt,reason,created_at AS createdAt FROM interview_history WHERE session_id=?1 ORDER BY created_at DESC,rowid DESC LIMIT 100').bind(row.id));
    if (role === 'observer') {
      result.assessment = JSON.parse(row.assessment_json);
      result.rubrics = Object.fromEntries(config.stages.map(stage => [stage.id, getRubric(stage.lab, config.domainId, stage.exerciseId, stage.level)]));
      result.materials = Object.fromEntries(config.stages.map(stage => [stage.id, getInterviewerMaterials(stage.lab, config.domainId, stage.exerciseId, stage.level)]));
    }
  }
  if (row.staff_authorization) await assertLegacyObserver(db, row.id, row.staff_authorization, now);
  return result;
}
async function assertLegacyObserver(db, id, staff, now) {
  const allowed = await db.prepare('SELECT 1 AS allowed FROM interview_sessions WHERE id=?1 AND owner_user_id IS NULL AND ' + shareAuthorizationSql('?2', '?3', '?4')).bind(id, staff.tokenHash, staff.user.id, now).first();
  if (!allowed) throw new AccountError(403, 'Сессия или права изменились. Откройте работу из аккаунта преподавателя.');
}
function getStage(config, state, id) {
  identifier(id, 'Этап');
  const definition = config.stages.find(stage => stage.id === id);
  if (!definition || !own(state.stages, id)) fail('Этап не найден.', 404);
  return { definition, current: state.stages[id] };
}
function artifact(value) {
  record(value, 'Решение'); boundedJson(value, MAX_ARTIFACT_BYTES, 'Решение');
  return value;
}
function normalizeAssessment(value, config) {
  record(value, 'Лист оценки');
  const stages = record(value.stages ?? {}, 'Оценки этапов');
  const normalized = { stages: {}, summary: string(value.summary ?? '', 'Итоговый комментарий', 12000) };
  if (value.decision !== undefined) normalized.decision = string(value.decision, 'Заключение интервьюера', 3000);
  for (const [stageId, assessment] of Object.entries(stages)) {
    if (!config.stages.some(stage => stage.id === stageId)) fail('Оценка относится к неизвестному этапу.');
    record(assessment, 'Оценка этапа');
    const scores = record(assessment.scores ?? {}, 'Баллы'), evidence = record(assessment.evidence ?? {}, 'Основания оценки');
    if (Object.keys(scores).length > 30 || Object.keys(evidence).length > 30) fail('Слишком много критериев.');
    const stage = { scores: {}, evidence: {}, notes: string(assessment.notes ?? '', 'Заметки интервьюера', 12000) };
    for (const [criterionId, score] of Object.entries(scores)) {
      identifier(criterionId, 'Критерий');
      if (score !== null) integer(score, 0, 3, 'Оценка');
      stage.scores[criterionId] = score;
    }
    for (const [criterionId, note] of Object.entries(evidence)) {
      identifier(criterionId, 'Критерий'); stage.evidence[criterionId] = string(note, 'Основание оценки', 4000);
    }
    normalized.stages[stageId] = stage;
  }
  boundedJson(normalized, 100000, 'Лист оценки', 12);
  return normalized;
}
function historyEntry(config, state, stageId, reason, now) {
  const { definition, current } = getStage(config, state, stageId);
  return { id: crypto.randomUUID(), stageId, attempt: current.attempt, reason, createdAt: now,
    snapshot: { domainId: config.domainId, task: definition, stage: structuredClone(current) } };
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
function resolveExercise(lab, domainId, exerciseId, level) {
  // The catalog is shared as data, while expected answers and reviewer hints stay server-only.
  const found = getAssessmentExercise(lab, domainId, exerciseId ?? level);
  if (!found || (exerciseId && found.id !== exerciseId && found.exerciseId !== exerciseId)) fail('Выберите существующее задание из каталога.');
  return found;
}
function applyChoice(config, state, input) {
  if (state.everStarted || Object.values(state.stages).some(stage => stage.startedAt !== null || stage.attempt > 1)) fail('Выбор доступен только до начала собеседования.', 409);
  const requestedDomain = input.domainId ?? config.domainId;
  if (!DOMAINS.has(requestedDomain)) fail('Неизвестная предметная область.');
  const domainChanged = requestedDomain !== config.domainId;
  if (domainChanged && !config.allowDomainChoice) fail('Интервьюер закрепил предметную область.', 403);
  const choices = input.choices === undefined ? {} : record(input.choices, 'Выбор заданий');
  if (Object.keys(choices).length && !config.allowTaskChoice) fail('Интервьюер закрепил задания.', 403);
  for (const id of Object.keys(choices)) getStage(config, state, id);
  const changedStageIds = [];
  const stages = config.stages.map(previous => {
    if (!domainChanged && !own(choices, previous.id)) return previous;
    const exerciseId = own(choices, previous.id) ? identifier(choices[previous.id], 'Задание') : null;
    const resolved = resolveExercise(previous.lab, requestedDomain, exerciseId, previous.level);
    const next = stageConfig({ ...previous, exerciseId: resolved.id ?? resolved.exerciseId, title: resolved.title,
      description: resolved.description, level: resolved.level ?? previous.level });
    if (domainChanged || JSON.stringify(previous) !== JSON.stringify(next)) changedStageIds.push(previous.id);
    return next;
  });
  config.domainId = requestedDomain; config.stages = stages;
  // No work has started, and initial previews may contain the old domain's template.
  for (const stage of Object.values(state.stages)) { stage.artifact = null; stage.version = 0; }
  return changedStageIds;
}
const CANDIDATE_ACTIONS = new Set(['start', 'finish', 'reset', 'resume', 'save', 'current-stage', 'choose', 'question', 'checkpoint']);
const OBSERVER_ACTIONS = new Set(['assessment', 'answer', 'hint', 'condition', 'checkpoint', 'set-time', 'extend-time']);

/** Account work has no invitation TTL. The stage timer remains authoritative. */
export async function createAccountInterview(db, { userId, teacherId = null, homeworkId = null, practiceKey = null, accountTokenHash, config: input, now = Date.now() }) {
  if (typeof accountTokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(accountTokenHash)) fail('Войдите в учётную запись заново.', 401);
  const config = normalizeInterviewConfig(input), id = crypto.randomUUID();
  if (practiceKey) for (const stage of config.stages) stage.untimed = true;
  const count = await db.prepare('SELECT COUNT(*) AS count FROM interview_sessions WHERE owner_user_id=?1').bind(userId).first();
  if (count.count >= 2000) fail('Достигнут лимит сохранённых работ.', 429);
  await db.prepare("INSERT OR IGNORE INTO interview_sessions (id,config_json,state_json,assessment_json,mutation_log_json,candidate_hash,observer_hash,created_at,expires_at,report_expires_at,updated_at,owner_user_id,teacher_user_id,homework_id,practice_key) SELECT ?1,?2,?3,'{}','[]',?4,?5,?6,?6,?6,?6,?7,?8,?9,?10 WHERE EXISTS (SELECT 1 FROM account_sessions s JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version WHERE s.token_hash=?11 AND s.expires_at>?6 AND u.id=?7 AND u.role='student')")
    .bind(id, JSON.stringify(config), JSON.stringify(initialState(config)), await hash(token()), await hash(token()), now, userId, teacherId, homeworkId, practiceKey, accountTokenHash).run();
  const row = await db.prepare("SELECT id FROM interview_sessions WHERE owner_user_id=?1 AND (homework_id=?2 OR practice_key=?3 OR id=?4) AND EXISTS (SELECT 1 FROM account_sessions s JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version WHERE s.token_hash=?5 AND s.expires_at>?6 AND u.id=?1 AND u.role='student')").bind(userId, homeworkId, practiceKey, id, accountTokenHash, now).first();
  if (!row) fail('Сессия или права изменились. Войдите в учётную запись заново.', 403);
  return row.id;
}

/** Fetch-style handler; database access also works with the local test fixture. */
export async function handleInterviewRequest(request, env, { now = Date.now() } = {}) {
  try {
    const url = new URL(request.url), origin = request.headers.get('origin');
    if ((origin && origin !== url.origin) || request.headers.get('sec-fetch-site') === 'cross-site') fail('Откройте собеседование на сайте лаборатории.', 403);
    if (!env.DB) fail('Хранилище собеседований недоступно.', 503);
    const db = env.DB.withSession ? env.DB.withSession('first-primary') : env.DB;
    const match = url.pathname.match(/^\/api\/interviews(?:\/([a-f0-9-]+)(?:\/(presence|history)(?:\/([a-f0-9-]+))?)?)?\/?$/);
    if (!match) fail('Собеседование не найдено.', 404);
    const [, id, resource, historyId] = match;
    if (!id) {
      if (request.method !== 'POST') return response({ error: 'Используйте POST.' }, 405, { Allow: 'POST' });
      const creator = await requireSharePermission(request, env, { now });
      const input = record(await readBody(request, 200000), 'Запрос');
      const config = normalizeInterviewConfig(input.config ?? input);
      const ttl = integer(input.ttlSeconds ?? INTERVIEW_DEFAULT_TTL, INTERVIEW_MIN_TTL, INTERVIEW_MAX_TTL, 'Срок действия ссылки');
      const expiresAt = now + ttl * 1000, reportExpiresAt = expiresAt + config.reportRetentionDays * 86400000;
      await db.batch([
        db.prepare('DELETE FROM interview_history WHERE id IN (SELECT h.id FROM interview_history h JOIN interview_sessions s ON s.id=h.session_id WHERE h.expires_at<=?1 AND s.owner_user_id IS NULL LIMIT 1000)').bind(now),
        db.prepare('DELETE FROM interview_sessions WHERE id IN (SELECT id FROM interview_sessions WHERE report_expires_at<=?1 AND owner_user_id IS NULL LIMIT 100)').bind(now),
        db.prepare('DELETE FROM live_room_limits WHERE id IN (SELECT id FROM live_room_limits WHERE expires_at<=?1 LIMIT 1000)').bind(now),
      ]);
      const day = Math.floor(now / 86400000), ip = securityClientIp(request, env);
      const quotaKey = await hash(`interview:${day}:${ip}`);
      const quota = await db.prepare('INSERT INTO live_room_limits (id,hits,expires_at) VALUES (?1,1,?2) ON CONFLICT(id) DO UPDATE SET hits=hits+1 RETURNING hits').bind(quotaKey, (day + 1) * 86400000).first();
      if (quota.hits > 60) fail('Лимит создания собеседований на сегодня достигнут.', 429);
      const count = await db.prepare('SELECT COUNT(*) AS count FROM interview_sessions WHERE report_expires_at>?1').bind(now).first();
      if (count.count >= 2000) fail('Сейчас создано слишком много собеседований. Повторите позже.', 429);
      const sessionId = crypto.randomUUID(), candidateToken = token(), observerToken = token();
      const inserted = await db.prepare('INSERT INTO interview_sessions (id,config_json,state_json,assessment_json,mutation_log_json,candidate_hash,observer_hash,created_at,expires_at,report_expires_at,updated_at) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?8 WHERE ' + shareAuthorizationSql('?11', '?12', '?8'))
        .bind(sessionId, JSON.stringify(config), JSON.stringify(initialState(config)), '{}', '[]', await hash(candidateToken), await hash(observerToken), now, expiresAt, reportExpiresAt, creator.tokenHash, creator.user.id).run();
      if (!inserted.meta?.changes) throw new AccountError(403, 'Сессия или права изменились. Ссылка не создана; войдите в аккаунт заново.');
      const row = await db.prepare('SELECT * FROM interview_sessions WHERE id=?1').bind(sessionId).first();
      return response({ ...await publicSession(db, row, 'observer', now), candidateToken, observerToken }, 201);
    }
    if (!UUID.test(id)) fail('Собеседование не найдено.', 404);
    const bearer = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    let row = await db.prepare('SELECT * FROM interview_sessions WHERE id=?1').bind(id).first();
    if (!row) fail('Собеседование не найдено или срок хранения истёк.', 404);
    let role, authorizedAccountHash = null, legacyObserver = null;
    if (row.owner_user_id) {
      const user = await getAccount(request, env, { now });
      if (!user) fail('Войдите в учётную запись, чтобы открыть работу.', 401);
      if (!['GET', 'HEAD'].includes(request.method)) requireSameOrigin(request);
      role = accountRole(user, row);
      authorizedAccountHash = await hashAccountToken(accountToken(request));
      row.account_user_id = user.id;
    } else {
      if (!bearer) fail('Откройте полную ссылку на собеседование.', 401);
      const digest = await hash(bearer);
      role = digest === row.candidate_hash ? 'candidate' : digest === row.observer_hash ? 'observer' : null;
    }
    if (!role) fail('Эта ссылка не даёт доступа к собеседованию.', 403);
    if (!row.owner_user_id && role === 'observer') {
      legacyObserver = await requireStaffAccount(request, env, { now });
      authorizedAccountHash = legacyObserver.tokenHash;
      row.account_user_id = legacyObserver.user.id;
      row.staff_authorization = legacyObserver;
      await assertLegacyObserver(db, id, legacyObserver, now);
    }
    if (!row.owner_user_id && row.report_expires_at <= now) {
      await db.batch([db.prepare('DELETE FROM interview_history WHERE session_id=?1').bind(id), db.prepare('DELETE FROM interview_sessions WHERE id=?1 AND report_expires_at<=?2').bind(id, now)]);
      fail('Срок хранения собеседования истёк.', 410);
    }
    if (!row.owner_user_id && role === 'candidate' && row.expires_at <= now) fail('Срок ссылки кандидата истёк.', 410);
    if (resource === 'presence') {
      if (historyId) fail('Страница не найдена.', 404);
      if (request.method !== 'POST') return response({ error: 'Используйте POST.' }, 405, { Allow: 'POST' });
      await readBody(request, 1024);
      const column = role === 'candidate' ? 'candidate_seen_at' : 'observer_seen_at';
      const updated = await db.prepare(`UPDATE interview_sessions SET ${column}=?1 WHERE id=?2 AND owner_user_id IS ?3 AND (owner_user_id IS NULL OR EXISTS (SELECT 1 FROM account_sessions s JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version WHERE s.token_hash=?4 AND s.expires_at>?1 AND u.id=?5 AND (u.id=interview_sessions.owner_user_id OR u.role='admin' OR (u.role='teacher' AND u.id=interview_sessions.teacher_user_id)))) AND (?6=0 OR ${shareAuthorizationSql('?4', '?5', '?1')})`).bind(now, id, row.owner_user_id ?? null, authorizedAccountHash, row.account_user_id ?? null, legacyObserver ? 1 : 0).run();
      if (!updated.meta?.changes) fail('Доступ к работе изменился. Войдите в учётную запись заново.', 403);
      row[column] = now;
      return response({ serverNow: now, presence: { candidateAt: row.candidate_seen_at, observerAt: row.observer_seen_at } });
    }
    if (resource === 'history') {
      if (request.method !== 'GET') return response({ error: 'Используйте GET.' }, 405, { Allow: 'GET' });
      if (!historyId || !UUID.test(historyId)) fail('Версия не найдена.', 404);
      const entry = legacyObserver
        ? await db.prepare('SELECT * FROM interview_history WHERE session_id=?1 AND id=?2 AND EXISTS(SELECT 1 FROM interview_sessions WHERE id=?1 AND owner_user_id IS NULL) AND ' + shareAuthorizationSql('?3', '?4', '?5')).bind(id, historyId, legacyObserver.tokenHash, legacyObserver.user.id, now).first()
        : await db.prepare('SELECT * FROM interview_history WHERE session_id=?1 AND id=?2').bind(id, historyId).first();
      if (legacyObserver) await assertLegacyObserver(db, id, legacyObserver, now);
      if (!entry) fail('Версия не найдена.', 404);
      return response({ id: entry.id, stageId: entry.stage_id, attempt: entry.attempt, reason: entry.reason, createdAt: entry.created_at, snapshot: JSON.parse(entry.snapshot_json) });
    }
    if (request.method === 'GET') {
      const unchanged = /^\d+$/.test(url.searchParams.get('since') ?? '') && Number(url.searchParams.get('since')) === row.revision;
      return response(await publicSession(db, row, role, now, !unchanged));
    }
    if (!['PATCH', 'PUT'].includes(request.method)) return response({ error: 'Используйте GET, PUT или PATCH.' }, 405, { Allow: 'GET, PUT, PATCH' });
    if (!row.owner_user_id && row.expires_at <= now) fail('Срок редактирования истёк. Отчёт доступен только для чтения.', 410);
    const input = record(await readBody(request), 'Изменение');
    boundedJson(input, MAX_BODY_BYTES, 'Изменение');
    const revision = input.revision ?? input.baseRevision;
    integer(revision, 0, Number.MAX_SAFE_INTEGER, 'Версия');
    if (typeof input.mutationId !== 'string' || !UUID.test(input.mutationId)) fail('Некорректный идентификатор изменения.');
    const allowed = role === 'candidate' ? CANDIDATE_ACTIONS : OBSERVER_ACTIONS;
    if (!allowed.has(input.action)) fail('По этой ссылке действие недоступно.', 403);
    const { revision: ignored, baseRevision: ignoredBase, ...operation } = input;
    const signature = await hash(JSON.stringify(canonical(operation)));
    let mutations = JSON.parse(row.mutation_log_json);
    const previousMutation = mutations.find(entry => entry.id === input.mutationId);
    if (row.owner_user_id && accountRole(await getAccount(request, env, { now }), row) !== role) fail('Сессия или права изменились. Войдите в учётную запись заново.', 403);
    if (previousMutation) {
      if (previousMutation.role !== role || previousMutation.signature !== signature) fail('Идентификатор уже использован для другого изменения.', 409);
      return response({ ...await publicSession(db, row, role, now), duplicate: true });
    }
    if (revision !== row.revision) throw new InterviewError(409, 'Собеседование изменилось. Обновите состояние и повторите изменение.', await publicSession(db, row, role, now));
    const config = JSON.parse(row.config_json), state = JSON.parse(row.state_json);
    let assessment = JSON.parse(row.assessment_json);
    const entries = [];
    const requiresStage = ['start', 'finish', 'reset', 'resume', 'save', 'current-stage', 'checkpoint', 'set-time', 'extend-time'].includes(input.action);
    const selected = requiresStage ? getStage(config, state, input.stageId) : null;
    if (selected && input.expectedAttempt !== undefined) {
      integer(input.expectedAttempt, 1, Number.MAX_SAFE_INTEGER, 'Номер попытки');
      if (input.expectedAttempt !== selected.current.attempt) throw new InterviewError(409, 'Попытка уже изменена. Сохраните локальный черновик и откройте текущую попытку.', await publicSession(db, row, role, now));
    }
    if (selected && input.expectedStageVersion !== undefined) {
      integer(input.expectedStageVersion, 0, Number.MAX_SAFE_INTEGER, 'Версия этапа');
      if (input.expectedStageVersion !== (selected.current.version ?? 0)) throw new InterviewError(409, 'Решение этапа изменилось. Сохраните локальный черновик и проверьте актуальную версию.', await publicSession(db, row, role, now));
    }
    const deadline = selected ? stageDeadline(selected.definition, selected.current) : null;
    if (role === 'candidate' && deadline != null && now >= deadline && ['save', 'reset', 'resume'].includes(input.action)) {
      throw new InterviewError(423, 'Время задания вышло. Попросите интервьюера добавить время. Черновик остаётся на устройстве.', { ...await publicSession(db, row, role, now), code: 'STAGE_TIME_EXPIRED' });
    }
    if (input.action === 'set-time') {
      if (selected.definition.untimed) fail('В личной практике нет ограничения времени.', 409);
      if (selected.current.startedAt !== null) fail('Задание уже начато. Используйте добавление времени.', 409);
      selected.definition.minutes = integer(input.minutes, 1, 180, 'Время задания');
      entries.push(historyEntry(config, state, input.stageId, 'set-time', now));
    } else if (input.action === 'extend-time') {
      if (selected.definition.untimed) fail('В личной практике нет ограничения времени.', 409);
      if (selected.current.startedAt === null || selected.current.finishedAt !== null) fail('Добавить время можно только начатому и незавершённому заданию.', 409);
      const minutes = integer(input.minutes, 1, 180, 'Дополнительные минуты');
      const grants = selected.current.timeGrants ?? [];
      if (grants.length >= 100) fail('Достигнут лимит продлений задания.');
      selected.current.deadlineAt = Math.min(row.owner_user_id ? Infinity : row.expires_at, Math.max(now, deadline) + minutes * 60000);
      selected.current.timeGrants = [...grants, { at: now, minutes, previousDeadlineAt: deadline, deadlineAt: selected.current.deadlineAt }];
      entries.push(historyEntry(config, state, input.stageId, 'extend-time', now));
    } else if (input.action === 'start') {
      if (selected.current.startedAt !== null) fail('Этап уже начат.', 409);
      if (Object.entries(state.stages).some(([stageId, stage]) => stageId !== input.stageId && stage.startedAt !== null && stage.finishedAt === null)) fail('Сначала завершите текущий этап.', 409);
      selected.current.startedAt = now; selected.current.finishedAt = null; selected.current.version = (selected.current.version ?? 0) + 1; state.everStarted = true; state.currentStageId = input.stageId;
      selected.current.deadlineAt = selected.definition.untimed ? null : Math.min(row.owner_user_id ? Infinity : row.expires_at, now + selected.definition.minutes * 60000); selected.current.timeGrants = [];
      entries.push(historyEntry(config, state, input.stageId, 'start', now));
    } else if (input.action === 'save') {
      if (selected.current.startedAt === null || selected.current.finishedAt !== null) fail('Нажмите «Начать задание», чтобы изменить решение.', 409);
      selected.current.artifact = artifact(input.artifact); selected.current.updatedAt = now; selected.current.version = (selected.current.version ?? 0) + 1;
      const reason = input.checkpoint === true ? 'manual' : input.checkpoint === 'run' ? 'run' : 'autosave';
      const latest = await db.prepare('SELECT created_at FROM interview_history WHERE session_id=?1 AND stage_id=?2 ORDER BY created_at DESC,rowid DESC LIMIT 1').bind(id, input.stageId).first();
      if (input.checkpoint || !latest || now - latest.created_at >= 30000) entries.push(historyEntry(config, state, input.stageId, reason, now));
    } else if (input.action === 'finish') {
      if (selected.current.startedAt === null || selected.current.finishedAt !== null) fail('Нет активного этапа для завершения.', 409);
      if (input.artifact !== undefined && (deadline == null || now < deadline)) selected.current.artifact = artifact(input.artifact);
      selected.current.finishedAt = now; selected.current.updatedAt = now; selected.current.version = (selected.current.version ?? 0) + 1;
      entries.push(historyEntry(config, state, input.stageId, 'finish', now));
    } else if (input.action === 'resume') {
      if (selected.current.startedAt === null || selected.current.finishedAt === null) fail('Этап ещё не завершён.', 409);
      if (Object.entries(state.stages).some(([stageId, stage]) => stageId !== input.stageId && stage.startedAt !== null && stage.finishedAt === null)) fail('Сначала завершите текущий этап.', 409);
      selected.current.finishedAt = null; selected.current.version = (selected.current.version ?? 0) + 1; state.currentStageId = input.stageId;
      entries.push(historyEntry(config, state, input.stageId, 'resume', now));
    } else if (input.action === 'reset') {
      entries.push(historyEntry(config, state, input.stageId, 'reset', now));
      selected.current.attempt += 1; selected.current.startedAt = null; selected.current.finishedAt = null; selected.current.updatedAt = now; selected.current.version = (selected.current.version ?? 0) + 1;
      selected.current.deadlineAt = null; selected.current.timeGrants = [];
    } else if (input.action === 'current-stage') {
      state.currentStageId = input.stageId;
    } else if (input.action === 'choose') {
      const changedStageIds = applyChoice(config, state, input);
      // Grades describe a concrete task, even when a teacher fills them before the timer starts.
      // Persist their removal in the same CAS update as the new assignments.
      if (assessment.stages) for (const stageId of changedStageIds) delete assessment.stages[stageId];
    } else if (input.action === 'checkpoint') {
      if (selected.current.startedAt === null) fail('Начните этап перед сохранением версии.', 409);
      entries.push(historyEntry(config, state, input.stageId, 'manual', now));
    } else if (input.action === 'question') {
      if (state.questions.length >= 100) fail('В сессии уже 100 вопросов.');
      const stageId = input.stageId ?? state.currentStageId; getStage(config, state, stageId);
      state.questions.push({ id: crypto.randomUUID(), stageId, text: string(input.text, 'Вопрос', 4000, true).trim(), createdAt: now, answer: null, answeredAt: null });
    } else if (input.action === 'answer') {
      const question = state.questions.find(item => item.id === input.questionId);
      if (!question) fail('Вопрос не найден.', 404);
      question.answer = string(input.text, 'Ответ', 6000, true).trim(); question.answeredAt = now;
    } else if (input.action === 'hint' || input.action === 'condition') {
      const key = input.action === 'hint' ? 'hints' : 'conditions';
      if (state[key].length >= 100) fail('Достигнут лимит сообщений.');
      const stageId = input.stageId ?? state.currentStageId; getStage(config, state, stageId);
      state[key].push({ id: crypto.randomUUID(), stageId, text: string(input.text, 'Сообщение', 6000, true).trim(), createdAt: now });
    } else if (input.action === 'assessment') {
      assessment = normalizeAssessment(input.assessment, config);
    }
    const stateJson = boundedJson(state, MAX_INTERVIEW_STATE_BYTES, 'Сессия');
    const configJson = boundedJson(config, 180000, 'Настройки');
    mutations = [...mutations, { id: input.mutationId, role, signature }].slice(-100);
    const newRevision = row.revision + 1;
    const presenceColumn = role === 'candidate' ? 'candidate_seen_at' : 'observer_seen_at';
    const accountUserId = row.account_user_id, authorizedOwner = row.owner_user_id ?? null;
    const commands = [db.prepare(`UPDATE interview_sessions SET config_json=?1,state_json=?2,assessment_json=?3,mutation_log_json=?4,revision=revision+1,last_mutation_id=?5,updated_at=?6,${presenceColumn}=?6 WHERE id=?7 AND revision=?8 AND (owner_user_id IS NOT NULL OR expires_at>?6) AND owner_user_id IS ?9 AND (owner_user_id IS NULL OR EXISTS (SELECT 1 FROM account_sessions s JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version WHERE s.token_hash=?10 AND s.expires_at>?6 AND u.id=?11 AND (u.id=interview_sessions.owner_user_id OR u.role='admin' OR (u.role='teacher' AND u.id=interview_sessions.teacher_user_id)))) AND (?12=0 OR ${shareAuthorizationSql('?10', '?11', '?6')})`)
      .bind(configJson, stateJson, JSON.stringify(assessment), JSON.stringify(mutations), input.mutationId, now, id, revision, row.owner_user_id ?? null, authorizedAccountHash, accountUserId ?? null, legacyObserver ? 1 : 0)];
    for (const entry of entries) commands.push(db.prepare('INSERT INTO interview_history (id,session_id,stage_id,attempt,reason,snapshot_json,created_at,expires_at) SELECT ?1,?2,?3,?4,?5,?6,?7,?8 WHERE EXISTS (SELECT 1 FROM interview_sessions WHERE id=?2 AND revision=?9 AND last_mutation_id=?10)')
      .bind(entry.id, id, entry.stageId, entry.attempt, entry.reason, boundedJson(entry.snapshot, MAX_ARTIFACT_BYTES + 60000, 'Версия'), now, row.report_expires_at, newRevision, input.mutationId));
    if (entries.length) commands.push(db.prepare('DELETE FROM interview_history WHERE session_id=?1 AND id NOT IN (SELECT id FROM interview_history WHERE session_id=?1 ORDER BY created_at DESC,rowid DESC LIMIT 100) AND EXISTS (SELECT 1 FROM interview_sessions WHERE id=?1 AND revision=?2 AND last_mutation_id=?3)').bind(id, newRevision, input.mutationId));
    const saved = await db.batch(commands);
    row = await db.prepare('SELECT * FROM interview_sessions WHERE id=?1').bind(id).first();
    if (row && (row.owner_user_id ?? null) !== authorizedOwner) fail('Доступ к работе изменился. Откройте её из учётной записи.', 403);
    if (!row || (!row.owner_user_id && row.expires_at <= now)) fail('Срок ссылки истёк.', 410);
    if (row.owner_user_id && accountRole(await getAccount(request, env, { now }), row) !== role) fail('Сессия или права изменились. Войдите в учётную запись заново.', 403);
    row.account_user_id = accountUserId;
    if (legacyObserver) { row.staff_authorization = legacyObserver; await assertLegacyObserver(db, id, legacyObserver, now); }
    if (!saved[0]?.meta?.changes) {
      const repeated = JSON.parse(row.mutation_log_json).find(entry => entry.id === input.mutationId && entry.role === role && entry.signature === signature);
      if (repeated) return response({ ...await publicSession(db, row, role, now), duplicate: true });
      throw new InterviewError(409, 'Собеседование изменилось. Ваше изменение не применено.', await publicSession(db, row, role, now));
    }
    return response(await publicSession(db, row, role, now));
  } catch (error) {
    if (error instanceof InterviewError || error instanceof AccountError) return response({ error: error.message, ...error.details }, error.status);
    console.error('interview request failed', error instanceof Error ? error.name : 'unknown');
    return response({ error: 'Хранилище временно недоступно. Сохраните локальный черновик и повторите.' }, 503);
  }
}

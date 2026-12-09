import { getAccount, requireSameOrigin, accountToken, hashAccountToken, AccountError } from './account-service.js';
import { createAccountInterview, normalizeInterviewConfig } from './interview-api.js';
import { buildExercise, getExercise } from '../public/assessment-catalog.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fail = (status, message) => { throw new AccountError(status, message); };
const reply = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store', Vary: 'Cookie', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' } });
const all = async statement => (await statement.all()).results ?? [];
function text(value, max, label, required = true) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) fail(400, `${label}: укажите текст до ${max} символов.`);
  return value.trim();
}
async function body(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) fail(415, 'Передавайте JSON.');
  const reader = request.body?.getReader(); if (!reader) fail(400, 'Пустой запрос.');
  const chunks = []; let size = 0;
  try { for (;;) { const { value, done } = await reader.read(); if (done) break; size += value.byteLength; if (size > 180000) { await reader.cancel(); fail(413, 'Слишком большой запрос.'); } chunks.push(value); } }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let value; try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { fail(400, 'Не удалось прочитать JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'Ожидается объект.'); return value;
}
function homeworkConfig(input, id) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, 'Некорректное домашнее задание.');
  const config = normalizeInterviewConfig({ title: input.title, domainId: input.domainId, stages: [{ ...input, id: 'work' }] });
  const stage = config.stages[0];
  if (stage.exerciseId && !getExercise(stage.lab, config.domainId, stage.exerciseId)) fail(400, 'Упражнение не найдено в выбранной лаборатории.');
  return { id, title: stage.title, description: stage.description, lab: stage.lab, domainId: config.domainId, level: stage.level, minutes: stage.minutes, exerciseId: stage.exerciseId };
}
function lessonInput(input) {
  const title = text(input.title, 160, 'Название урока'), content = text(input.body ?? '', 30000, 'Содержание урока', false), videoUrl = text(input.videoUrl ?? '', 2000, 'Видео', false);
  if (videoUrl) { let url; try { url = new URL(videoUrl); } catch { fail(400, 'Укажите HTTPS-ссылку на видео.'); } if (url.protocol !== 'https:' || url.username || url.password) fail(400, 'Укажите HTTPS-ссылку на видео.'); }
  if (typeof input.published !== 'boolean') fail(400, 'Укажите, опубликован ли урок.');
  if (!Array.isArray(input.homework) || input.homework.length > 10) fail(400, 'В уроке можно указать до 10 домашних заданий.');
  const homework = input.homework.map(item => { const id = item?.id ?? crypto.randomUUID(); if (!UUID.test(id)) fail(400, 'Некорректный идентификатор домашнего задания.'); return homeworkConfig(item, id); });
  if (new Set(homework.map(item => item.id)).size !== homework.length) fail(400, 'Домашние задания повторяются.');
  return { title, body: content, videoUrl, published: input.published, homework };
}
function progress(row) {
  const config = JSON.parse(row.config_json), state = JSON.parse(row.state_json), stages = Object.values(state.stages);
  return { id: row.id, revision: row.revision, title: config.title, lab: config.stages[0].lab, updatedAt: row.updated_at,
    startedAt: stages.find(stage => stage.startedAt != null)?.startedAt ?? null,
    finishedAt: stages.every(stage => stage.finishedAt != null) ? Math.max(...stages.map(stage => stage.finishedAt)) : null };
}
async function lessonView(db, row, user) {
  const homework = await all(db.prepare('SELECT * FROM learning_homework WHERE lesson_id=?1 ORDER BY position').bind(row.id));
  const runs = user.role === 'student' ? await all(db.prepare('SELECT * FROM interview_sessions WHERE owner_user_id=?1 AND homework_id IN (SELECT id FROM learning_homework WHERE lesson_id=?2)').bind(user.id, row.id)) : [];
  return { id: row.id, ownerId: row.owner_id, ownerName: row.owner_name ?? '', title: row.title, body: row.body, videoUrl: row.video_url, published: !!row.published, createdAt: row.created_at, updatedAt: row.updated_at,
    homework: homework.map(item => ({ id: item.id, title: item.title, description: item.description, lab: item.lab, domainId: item.domain_id, level: item.level, minutes: item.minutes, exerciseId: item.exercise_id, run: runs.find(run => run.homework_id === item.id) ? progress(runs.find(run => run.homework_id === item.id)) : null })) };
}
const runUrl = id => ({ id, url: '/interview?room=' + id + '&account=1' });

export async function handleLearningRequest(request, env, { now = Date.now() } = {}) {
  try {
    if (!env.DB) fail(503, 'Хранилище недоступно.');
    const db = env.DB.withSession ? env.DB.withSession('first-primary') : env.DB;
    const user = await getAccount(request, env, { now }); if (!user) fail(401, 'Войдите в учётную запись.');
    if (!['GET', 'HEAD'].includes(request.method)) requireSameOrigin(request);
    const actorTokenHash = !['GET', 'HEAD'].includes(request.method) ? await hashAccountToken(accountToken(request)) : null;
    const path = new URL(request.url).pathname.replace(/^\/api\/learning\/?/, '').replace(/\/$/, '');
    if (!path && request.method === 'GET') {
      const rows = await all(db.prepare('SELECT l.*,u.name AS owner_name FROM learning_lessons l JOIN account_users u ON u.id=l.owner_id WHERE (?1=\'student\' AND l.published=1) OR ?1=\'admin\' OR (?1=\'teacher\' AND l.owner_id=?2) ORDER BY l.updated_at DESC LIMIT 200').bind(user.role, user.id));
      const lessons = []; for (const row of rows) lessons.push(await lessonView(db, row, user));
      const owned = user.role === 'student' ? await all(db.prepare('SELECT * FROM interview_sessions WHERE owner_user_id=?1 AND homework_id IS NULL ORDER BY updated_at DESC LIMIT 200').bind(user.id)) : [];
      const submitted = user.role !== 'student' ? await all(db.prepare('SELECT s.*,u.name AS student_name,u.email AS student_email,h.title AS homework_title,l.title AS lesson_title FROM interview_sessions s JOIN account_users u ON u.id=s.owner_user_id JOIN learning_homework h ON h.id=s.homework_id JOIN learning_lessons l ON l.id=h.lesson_id WHERE ?1=\'admin\' OR s.teacher_user_id=?2 ORDER BY s.updated_at DESC LIMIT 500').bind(user.role, user.id)) : [];
      return reply({ user, lessons, practiceRuns: owned.map(progress), runs: submitted.map(row => ({ ...progress(row), studentName: row.student_name, studentEmail: row.student_email, homeworkTitle: row.homework_title, lessonTitle: row.lesson_title })) });
    }
    const lessonMatch = path.match(/^lessons(?:\/([a-f0-9-]+))?$/);
    if (lessonMatch && ['POST', 'PUT'].includes(request.method)) {
      if (!['teacher', 'admin'].includes(user.role)) fail(403, 'Создавать уроки может преподаватель.');
      const input = await body(request), value = lessonInput(input), id = lessonMatch[1] ?? crypto.randomUUID(), update = request.method === 'PUT';
      if (update !== !!lessonMatch[1] || !UUID.test(id)) fail(400, 'Некорректный адрес урока.');
      const old = update ? await db.prepare('SELECT * FROM learning_lessons WHERE id=?1').bind(id).first() : null;
      if (update && !old) fail(404, 'Урок не найден.');
      if (old && old.owner_id !== user.id && user.role !== 'admin') fail(403, 'Это урок другого преподавателя.');
      if (update && (!Number.isSafeInteger(input.expectedUpdatedAt) || old.updated_at !== input.expectedUpdatedAt)) fail(409, 'Урок изменён в другой вкладке. Сохраните свой текст и обновите страницу.');
      if (!update) { const count = await db.prepare('SELECT COUNT(*) AS count FROM learning_lessons WHERE owner_id=?1').bind(user.id).first(); if (count.count >= 100) fail(429, 'Достигнут лимит уроков преподавателя.'); }
      const previous = update ? await all(db.prepare('SELECT id FROM learning_homework WHERE lesson_id=?1').bind(id)) : [];
      for (const item of value.homework) {
        const found = await db.prepare('SELECT lesson_id FROM learning_homework WHERE id=?1').bind(item.id).first();
        if (found && found.lesson_id !== id) fail(403, 'Домашнее задание принадлежит другому уроку.');
      }
      const removed = previous.filter(item => !value.homework.some(next => next.id === item.id));
      for (const item of removed) if (await db.prepare('SELECT id FROM interview_sessions WHERE homework_id=?1 LIMIT 1').bind(item.id).first()) fail(409, 'Домашнее задание уже выполняют курсанты. Сохраните его в уроке; начатые работы сохраняют прежнее условие.');
      const stamp = Math.max(now, (old?.updated_at ?? 0) + 1), mutation = crypto.randomUUID();
      // Recheck the cookie session in the write itself: revocation may race the
      // body reader or the preceding catalogue/ownership lookups.
      const commands = [update ? db.prepare("UPDATE learning_lessons SET title=?1,body=?2,video_url=?3,published=?4,updated_at=?5,last_mutation_id=?6 WHERE id=?7 AND updated_at=?8 AND EXISTS (SELECT 1 FROM account_sessions s JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version WHERE s.token_hash=?9 AND s.expires_at>?10 AND u.id=?11 AND (u.role='admin' OR (u.role='teacher' AND u.id=learning_lessons.owner_id)))").bind(value.title, value.body, value.videoUrl, Number(value.published), stamp, mutation, id, input.expectedUpdatedAt, actorTokenHash, now, user.id)
        : db.prepare("INSERT INTO learning_lessons (id,owner_id,title,body,video_url,published,created_at,updated_at,last_mutation_id) SELECT ?1,?2,?3,?4,?5,?6,?7,?7,?8 WHERE EXISTS (SELECT 1 FROM account_sessions s JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version WHERE s.token_hash=?9 AND s.expires_at>?10 AND u.id=?2 AND u.role IN ('teacher','admin'))").bind(id, user.id, value.title, value.body, value.videoUrl, Number(value.published), stamp, mutation, actorTokenHash, now)];
      for (const item of removed) commands.push(db.prepare('DELETE FROM learning_homework WHERE id=?1 AND NOT EXISTS (SELECT 1 FROM interview_sessions WHERE homework_id=?1) AND EXISTS (SELECT 1 FROM learning_lessons WHERE id=?2 AND last_mutation_id=?3)').bind(item.id, id, mutation));
      value.homework.forEach((item, index) => commands.push(db.prepare('INSERT INTO learning_homework (id,lesson_id,title,description,lab,domain_id,level,minutes,exercise_id,position,created_at,updated_at) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11 WHERE EXISTS (SELECT 1 FROM learning_lessons WHERE id=?2 AND last_mutation_id=?12) ON CONFLICT(id) DO UPDATE SET title=excluded.title,description=excluded.description,lab=excluded.lab,domain_id=excluded.domain_id,level=excluded.level,minutes=excluded.minutes,exercise_id=excluded.exercise_id,position=excluded.position,updated_at=excluded.updated_at WHERE learning_homework.lesson_id=excluded.lesson_id')
        .bind(item.id, id, item.title, item.description, item.lab, item.domainId, item.level, item.minutes, item.exerciseId, index, stamp, mutation)));
      const result = await db.batch(commands);
      const currentUser = await getAccount(request, env, { now });
      if (!currentUser || currentUser.id !== user.id || currentUser.role !== user.role) fail(403, 'Сессия или права изменились. Войдите в учётную запись заново.');
      if (!result[0]?.meta?.changes) fail(409, 'Урок изменён в другой вкладке. Ваш черновик не применён.');
      const row = await db.prepare('SELECT l.*,u.name AS owner_name FROM learning_lessons l JOIN account_users u ON u.id=l.owner_id WHERE l.id=?1').bind(id).first();
      return reply({ id, lesson: await lessonView(db, row, user) }, update ? 200 : 201);
    }
    const start = path.match(/^homework\/([a-f0-9-]+)\/start$/);
    if ((start || path === 'practice') && request.method === 'POST') {
      if (user.role !== 'student') fail(403, 'Открыть личную работу может курсант.');
      const input = await body(request);
      if (start) {
        const existing = await db.prepare('SELECT id FROM interview_sessions WHERE owner_user_id=?1 AND homework_id=?2').bind(user.id, start[1]).first();
        if (existing) return reply(runUrl(existing.id));
        const item = await db.prepare('SELECT h.*,l.owner_id,l.published FROM learning_homework h JOIN learning_lessons l ON l.id=h.lesson_id WHERE h.id=?1').bind(start[1]).first();
        if (!item || !item.published) fail(404, 'Домашнее задание не опубликовано.');
        const config = { title: item.title, domainId: item.domain_id, stages: [{ id: 'work', title: item.title, description: item.description, lab: item.lab, level: item.level, minutes: item.minutes, exerciseId: item.exercise_id }] };
        return reply(runUrl(await createAccountInterview(db, { userId: user.id, teacherId: item.owner_id, homeworkId: item.id, accountTokenHash: actorTokenHash, config, now })), 201);
      }
      if (typeof input.lab !== 'string' || typeof input.domainId !== 'string' || typeof input.level !== 'string') fail(400, 'Выберите лабораторию, предметную область и грейд.');
      let exercise;
      try { exercise = input.exerciseId ? getExercise(input.lab, input.domainId, input.exerciseId) : buildExercise(input.lab, input.domainId, input.level); } catch { fail(400, 'Упражнение не найдено.'); }
      if (!exercise || exercise.level !== input.level) fail(400, 'Упражнение не найдено для выбранного грейда.');
      const config = { title: exercise.title, domainId: input.domainId, stages: [{ ...exercise, id: 'work', lab: input.lab, exerciseId: exercise.id, minutes: 180 }] };
      const practiceKey = JSON.stringify([input.lab, input.domainId, exercise.id]);
      const existing = await db.prepare('SELECT id FROM interview_sessions WHERE owner_user_id=?1 AND practice_key=?2').bind(user.id, practiceKey).first();
      if (existing) return reply(runUrl(existing.id));
      return reply(runUrl(await createAccountInterview(db, { userId: user.id, practiceKey, accountTokenHash: actorTokenHash, config, now })), 201);
    }
    if (path === 'claim' && request.method === 'POST') {
      if (user.role !== 'student') fail(403, 'Сохранить личную работу может курсант.');
      const input = await body(request); if (!UUID.test(input.id) || !/^[A-Za-z0-9_-]{43}$/.test(input.token ?? '')) fail(400, 'Нужна полная ссылка кандидата.');
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input.token)), digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
      const result = await db.prepare("UPDATE interview_sessions SET owner_user_id=?1,updated_at=?2,revision=revision+1 WHERE id=?3 AND owner_user_id IS NULL AND candidate_hash=?4 AND expires_at>?2 AND EXISTS (SELECT 1 FROM account_sessions s JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version WHERE s.token_hash=?5 AND s.expires_at>?2 AND u.id=?1 AND u.role='student')").bind(user.id, now, input.id, digest, actorTokenHash).run();
      if (!result.meta?.changes) fail(403, 'Эту работу нельзя перенести: проверьте ссылку кандидата и срок её действия.');
      return reply(runUrl(input.id));
    }
    return reply({ error: 'Действие не найдено.' }, 404);
  } catch (error) {
    if (Number.isInteger(error.status)) return reply({ error: error.message }, error.status);
    console.error('learning request failed', error instanceof Error ? error.name : 'unknown');
    return reply({ error: 'Хранилище временно недоступно. Повторите позже.' }, 503);
  }
}

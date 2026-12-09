import { seedShareActor, isObserverCapability } from './helpers/share-actor.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { handleAccountRequest } from '../backend/legacy/node/server/account-api.js';
import { handleLearningRequest } from '../backend/legacy/node/server/learning-api.js';
import { handleInterviewRequest } from '../backend/legacy/node/server/interview-api.js';

const NOW = 1796467200000;
const ORIGIN = 'http://localhost:8791';
const PASSWORD = 'Local-QA-only-password-42';
function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  for (const file of readdirSync(new URL('../backend/legacy/node/drizzle/', import.meta.url)).filter(file => file.endsWith('.sql')).sort()) sqlite.exec(readFileSync(new URL('../backend/legacy/node/drizzle/' + file, import.meta.url), 'utf8'));
  let transaction = Promise.resolve();
  const DB = {
    prepare(sql) {
      const make = params => ({
        bind(...values) { return make(values); },
        async first() { return sqlite.prepare(sql).get(...params) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...params) }; },
        async run() { const meta = sqlite.prepare(sql).run(...params); return { success: true, meta: { changes: Number(meta.changes) } }; },
      });
      return make([]);
    },
    async batch(statements) {
      const run = transaction.then(async () => {
        sqlite.exec('BEGIN');
        try { const values = []; for (const stmt of statements) values.push(await stmt.run()); sqlite.exec('COMMIT'); return values; }
        catch (error) { sqlite.exec('ROLLBACK'); throw error; }
      });
      transaction = run.catch(() => {}); return run;
    },
  };
  async function call(path, { method = 'GET', cookie, token, data, now = NOW, headers = {} } = {}) {
    if (method === 'POST' && path === '/api/interviews' && cookie === undefined) cookie = seedShareActor(sqlite, { now }).cookie;
    if (cookie === undefined && isObserverCapability(sqlite, 'interview_sessions', token)) cookie = seedShareActor(sqlite, { now }).cookie;
    const request = new Request(ORIGIN + path, { method, headers: {
      ...(!['GET', 'HEAD'].includes(method) ? { Origin: ORIGIN } : {}),
      ...(cookie ? { Cookie: cookie } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers,
    }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const handler = path.startsWith('/api/account') ? handleAccountRequest : path.startsWith('/api/learning') ? handleLearningRequest : handleInterviewRequest;
    const response = await handler(request, { DB }, { now });
    return { status: response.status, headers: response.headers, value: await response.json() };
  }
  async function login(email, now = NOW) {
    const result = await call('/api/account/login', { method: 'POST', data: { email, password: PASSWORD }, now });
    assert.equal(result.status, 200, JSON.stringify(result.value));
    const cookie = result.headers.get('set-cookie')?.split(';')[0]; assert.ok(cookie);
    return { user: result.value.user, cookie, email };
  }
  async function account(name, role = 'student') {
    const email = name + '@example.test';
    const escalation = await call('/api/account/register', { method: 'POST', data: { email, name, password: PASSWORD, role: 'admin' } });
    assert.equal(escalation.status, 400, 'public registration rejects privilege fields');
    const result = await call('/api/account/register', { method: 'POST', data: { email, name, password: PASSWORD } });
    assert.equal(result.status, 201, JSON.stringify(result.value));
    assert.equal(result.value.user.role, 'student', 'public registration cannot grant privileges');
    if (role !== 'student') {
      sqlite.prepare('UPDATE account_users SET role=?,auth_version=auth_version+1 WHERE id=?').run(role, result.value.user.id);
      sqlite.prepare('DELETE FROM account_sessions WHERE user_id=?').run(result.value.user.id);
    }
    return login(email);
  }
  return { sqlite, DB, call, account, login, close: () => sqlite.close() };
}
function successful(result) { assert.ok(result.status >= 200 && result.status < 300, JSON.stringify(result)); return result.value; }
function denied(result) { assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result)); }
const lesson = (overrides = {}) => ({
  title: 'Версии контракта', body: 'Изучите исходное условие и подготовьте решение.', videoUrl: 'https://example.test/lesson-video', published: true,
  homework: [{ title: 'Расследование сбоя', description: 'Сопоставьте логи, HTTP и событие, выделите факты и проверьте гипотезы.', lab: 'debug', domainId: 'booking', level: 'middle', minutes: 3 }], ...overrides,
});
async function addLesson(f, teacher, overrides = {}) {
  successful(await f.call('/api/learning/lessons', { method: 'POST', cookie: teacher.cookie, data: lesson(overrides) }));
  const home = successful(await f.call('/api/learning', { cookie: teacher.cookie }));
  const saved = home.lessons.find(item => item.title === (overrides.title || 'Версии контракта'));
  assert.ok(saved); assert.ok(saved.homework?.[0]?.id); return saved;
}
async function start(f, student, homeworkId) {
  const value = successful(await f.call('/api/learning/homework/' + homeworkId + '/start', { method: 'POST', cookie: student.cookie, data: {} }));
  assert.match(value.id, /^[a-f0-9-]{36}$/); assert.ok(value.url); assert.equal(new URL(value.url, ORIGIN).hash, ''); return value;
}
const mutate = (f, actor, id, action, fields, revision, now = NOW) => f.call('/api/interviews/' + id, { method: 'PUT', cookie: actor.cookie, now, data: { action, ...fields, revision, mutationId: crypto.randomUUID() } });

// Real cookie sessions and a SQLite adapter exercise the authorization boundary,
// rather than mocking getAccount or trusting user ids in request bodies.
test('learning accounts isolate lessons and answers, disable bearer access and retain observer privacy', async t => {
  const f = fixture(); t.after(f.close);
  denied(await f.call('/api/learning'));
  const teacher = await f.account('teacher', 'teacher'), otherTeacher = await f.account('other-teacher', 'teacher');
  const student = await f.account('student'), outsider = await f.account('outsider');
  denied(await f.call('/api/learning/lessons', { method: 'POST', cookie: student.cookie, data: lesson() }));
  const saved = await addLesson(f, teacher);
  const run = await start(f, student, saved.homework[0].id);
  const opened = successful(await f.call('/api/interviews/' + run.id, { cookie: student.cookie }));
  assert.equal(opened.role, 'candidate'); assert.equal(opened.accountBound, true); assert.equal(opened.accountUserId, student.user.id);
  assert.equal(opened.expiresAt, null); assert.equal(opened.reportExpiresAt, null);
  for (const key of ['assessment', 'rubrics', 'materials', 'candidateToken', 'observerToken']) assert.equal(opened[key], undefined);
  const observer = successful(await f.call('/api/interviews/' + run.id, { cookie: teacher.cookie }));
  assert.equal(observer.role, 'observer'); assert.ok(observer.rubrics); assert.ok(observer.materials);
  for (const actor of [outsider, otherTeacher]) {
    denied(await f.call('/api/interviews/' + run.id, { cookie: actor.cookie }));
    denied(await f.call('/api/interviews/' + run.id + '/presence', { method: 'POST', cookie: actor.cookie, data: {} }));
    const home = successful(await f.call('/api/learning', { cookie: actor.cookie }));
    assert.ok(!home.runs.some(item => item.id === run.id));
  }
  denied(await f.call('/api/interviews/' + run.id, { token: 'A'.repeat(43) }));
  denied(await f.call('/api/learning/lessons/' + saved.id, { method: 'PUT', cookie: otherTeacher.cookie, data: { ...lesson(), homework: saved.homework, expectedUpdatedAt: saved.updatedAt } }));
  const privateDraft = await addLesson(f, teacher, { title: 'Ещё не опубликовано', published: false });
  const learnerHome = successful(await f.call('/api/learning', { cookie: student.cookie }));
  assert.ok(!learnerHome.lessons.some(item => item.id === privateDraft.id));
  denied(await f.call('/api/learning/homework/' + privateDraft.homework[0].id + '/start', { method: 'POST', cookie: student.cookie, data: {} }));
});

test('owned runs use the same CAS, stage deadline and history guards on two devices', async t => {
  const f = fixture(); t.after(f.close);
  const teacher = await f.account('teacher', 'teacher'), student = await f.account('student'), outsider = await f.account('outsider');
  const saved = await addLesson(f, teacher);
  const run = await start(f, student, saved.homework[0].id);
  let room = successful(await f.call('/api/interviews/' + run.id, { cookie: student.cookie }));
  const stageId = room.config.stages[0].id;
  room = successful(await mutate(f, student, run.id, 'start', { stageId }, room.revision));
  const baseline = room.revision, version = room.state.stages[stageId].version;
  const first = await mutate(f, student, run.id, 'save', { stageId, expectedAttempt: 1, expectedStageVersion: version, artifact: { source: 'device A latest', notes: 'private candidate answer' }, checkpoint: true }, baseline, NOW + 1000);
  assert.equal(first.status, 200);
  const stale = await mutate(f, student, run.id, 'save', { stageId, expectedAttempt: 1, expectedStageVersion: version, artifact: { source: 'device B stale' } }, baseline, NOW + 2000);
  assert.equal(stale.status, 409); assert.equal(stale.value.state.stages[stageId].artifact.source, 'device A latest');
  assert.equal(stale.value.assessment, undefined); assert.equal(stale.value.materials, undefined);
  const checkpoint = first.value.history.find(item => item.reason === 'manual'); assert.ok(checkpoint);
  denied(await f.call('/api/interviews/' + run.id + '/history/' + checkpoint.id, { cookie: outsider.cookie }));
  const secondDevice = await f.login(student.email);
  const reopened = successful(await f.call('/api/interviews/' + run.id, { cookie: secondDevice.cookie }));
  assert.equal(reopened.state.stages[stageId].artifact.source, 'device A latest');
  const deadlineAt = reopened.state.stages[stageId].deadlineAt;
  const late = await mutate(f, secondDevice, run.id, 'save', { stageId, artifact: { source: 'late overwrite' } }, reopened.revision, deadlineAt);
  assert.equal(late.status, 423); assert.equal(late.value.state.stages[stageId].artifact.source, 'device A latest');
  denied(await mutate(f, secondDevice, run.id, 'extend-time', { stageId, minutes: 1 }, reopened.revision, deadlineAt));
  const grant = successful(await mutate(f, teacher, run.id, 'extend-time', { stageId, minutes: 1 }, reopened.revision, deadlineAt + 1000));
  assert.equal(grant.state.stages[stageId].attempt, 1); assert.equal(grant.state.stages[stageId].deadlineAt, deadlineAt + 61000);
  assert.equal(grant.expiresAt, null);
  const continued = successful(await mutate(f, secondDevice, run.id, 'save', { stageId, expectedStageVersion: reopened.state.stages[stageId].version, artifact: { source: 'continued on device B' } }, grant.revision, deadlineAt + 2000));
  assert.equal(continued.state.stages[stageId].artifact.source, 'continued on device B');
  const again = await start(f, student, saved.homework[0].id);
  assert.equal(again.id, run.id, 'reopening homework must not silently replace a saved attempt');
});

test('unsafe cookie requests require exact same origin and cannot transfer ownership through payload fields', async t => {
  const f = fixture(); t.after(f.close);
  const student = await f.account('student'), teacher = await f.account('teacher', 'teacher');
  const data = { lab: 'debug', domainId: 'booking', level: 'middle', ownerUserId: teacher.user.id, teacherUserId: teacher.user.id, role: 'observer' };
  for (const headers of [{ Origin: 'https://attacker.example' }, { Origin: 'null' }, { Origin: ORIGIN, 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await f.call('/api/learning/practice', { method: 'POST', cookie: student.cookie, data, headers })).status, 403);
  }
  const run = successful(await f.call('/api/learning/practice', { method: 'POST', cookie: student.cookie, data }));
  const room = successful(await f.call('/api/interviews/' + run.id, { cookie: student.cookie }));
  assert.equal(room.role, 'candidate'); assert.equal(room.accountUserId, student.user.id);
  denied(await f.call('/api/interviews/' + run.id, { cookie: teacher.cookie }));
  const fields = { action: 'start', stageId: room.config.stages[0].id, revision: room.revision, mutationId: crypto.randomUUID() };
  assert.equal((await f.call('/api/interviews/' + run.id, { method: 'PUT', cookie: student.cookie, data: fields, headers: { Origin: 'https://evil.localhost' } })).status, 403);
});

test('lesson updates keep assignment snapshots and cannot silently delete referenced homework', async t => {
  const f = fixture(); t.after(f.close);
  const teacher = await f.account('teacher', 'teacher'), student = await f.account('student');
  const saved = await addLesson(f, teacher);
  const run = await start(f, student, saved.homework[0].id);
  const before = successful(await f.call('/api/interviews/' + run.id, { cookie: student.cookie }));
  const modified = lesson({ expectedUpdatedAt: saved.updatedAt, title: saved.title, homework: [{ ...saved.homework[0], description: 'Новое условие для будущих назначений.', minutes: 8 }] });
  successful(await f.call('/api/learning/lessons/' + saved.id, { method: 'PUT', cookie: teacher.cookie, data: modified }));
  const after = successful(await f.call('/api/interviews/' + run.id, { cookie: student.cookie }));
  assert.deepEqual(after.config, before.config, 'editing curriculum must not overwrite an already assigned interview');
  const stale = await f.call('/api/learning/lessons/' + saved.id, { method: 'PUT', cookie: teacher.cookie, data: modified });
  assert.equal(stale.status, 409, 'two updates in the same millisecond still need distinct concurrency tokens');
  const current = successful(await f.call('/api/learning', { cookie: teacher.cookie })).lessons.find(item => item.id === saved.id);
  assert.equal((await f.call('/api/learning/lessons/' + saved.id, { method: 'PUT', cookie: teacher.cookie, data: lesson({ expectedUpdatedAt: current.updatedAt, homework: [] }) })).status, 409);
  successful(await f.call('/api/learning/lessons/' + saved.id, { method: 'PUT', cookie: teacher.cookie, data: lesson({ expectedUpdatedAt: current.updatedAt, published: false, homework: current.homework }) }));
  assert.ok(!successful(await f.call('/api/learning', { cookie: student.cookie })).lessons.some(item => item.id === saved.id));
  assert.equal(successful(await f.call('/api/interviews/' + run.id, { cookie: student.cookie })).id, run.id, 'unpublishing lessons must preserve already assigned work');
});

test('owned work survives guest TTL cleanup and a fresh account login after forty days', async t => {
  const f = fixture(); t.after(f.close);
  const student = await f.account('student');
  const run = successful(await f.call('/api/learning/practice', { method: 'POST', cookie: student.cookie, data: { lab: 'debug', domainId: 'booking', level: 'middle' } }));
  let room = successful(await f.call('/api/interviews/' + run.id, { cookie: student.cookie }));
  const stageId = room.config.stages[0].id;
  room = successful(await mutate(f, student, run.id, 'start', { stageId }, room.revision));
  room = successful(await mutate(f, student, run.id, 'save', { stageId, artifact: { source: 'permanent owned answer' }, checkpoint: true }, room.revision, NOW + 1000));
  const historyId = room.history.find(item => item.reason === 'manual').id;
  const later = NOW + 40 * 86400000;
  const guestConfig = { title: 'Guest cleanup trigger', domainId: 'booking', stages: [{ id: 'guest', lab: 'debug', title: 'Условие', description: 'Проверка очистки старых гостевых сессий.', minutes: 1, level: 'middle' }] };
  successful(await f.call('/api/interviews', { method: 'POST', data: { config: guestConfig, ttlSeconds: 300 }, now: later }));
  const fresh = await f.login(student.email, later);
  const reopened = successful(await f.call('/api/interviews/' + run.id, { cookie: fresh.cookie, now: later }));
  assert.equal(reopened.state.stages[stageId].artifact.source, 'permanent owned answer');
  assert.equal(reopened.readOnly, false); assert.equal(reopened.expiresAt, null);
  const historical = successful(await f.call('/api/interviews/' + run.id + '/history/' + historyId, { cookie: fresh.cookie, now: later }));
  assert.equal(historical.snapshot.stage.artifact.source, 'permanent owned answer');
});

test('claim requires the original candidate capability and then disables every legacy bearer', async t => {
  const f = fixture(); t.after(f.close);
  const student = await f.account('student'), outsider = await f.account('outsider');
  const guestConfig = { title: 'Imported interview', domainId: 'booking', stages: [{ id: 'one', lab: 'debug', title: 'Диагностика', description: 'Найдите причину инцидента и предложите проверку.', minutes: 3, level: 'middle' }] };
  const guest = successful(await f.call('/api/interviews', { method: 'POST', data: { config: guestConfig } }));
  const claim = token => f.call('/api/learning/claim', { method: 'POST', cookie: student.cookie, data: { id: guest.id, token } });
  denied(await claim(guest.observerToken));
  denied(await claim('A'.repeat(43)));
  successful(await claim(guest.candidateToken));
  const owned = successful(await f.call('/api/interviews/' + guest.id, { cookie: student.cookie }));
  assert.equal(owned.role, 'candidate'); assert.equal(owned.accountBound, true);
  for (const token of [guest.candidateToken, guest.observerToken]) {
    denied(await f.call('/api/interviews/' + guest.id, { token }));
    denied(await f.call('/api/interviews/' + guest.id, { cookie: outsider.cookie, token }));
  }
  const stolen = await f.call('/api/learning/claim', { method: 'POST', cookie: outsider.cookie, data: { id: guest.id, token: guest.candidateToken } });
  assert.ok([403, 409].includes(stolen.status), JSON.stringify(stolen));
  denied(await f.call('/api/interviews/' + guest.id, { cookie: outsider.cookie }));
  const contested = successful(await f.call('/api/interviews', { method: 'POST', data: { config: guestConfig } }));
  const claims = await Promise.all([student, outsider].map(actor => f.call('/api/learning/claim', { method: 'POST', cookie: actor.cookie, data: { id: contested.id, token: contested.candidateToken } })));
  assert.equal(claims.filter(result => result.status >= 200 && result.status < 300).length, 1, 'a guest capability may bind to only one account');
  assert.equal(claims.filter(result => [403, 409].includes(result.status)).length, 1);
});


test('concurrent homework starts and repeated personal practice reopen one owned assignment', async t => {
  const f = fixture(); t.after(f.close);
  const teacher = await f.account('teacher', 'teacher'), student = await f.account('student');
  const saved = await addLesson(f, teacher);
  const attempts = await Promise.all([start(f, student, saved.homework[0].id), start(f, student, saved.homework[0].id)]);
  assert.equal(attempts[0].id, attempts[1].id, 'a repeated click must not allocate a second assignment');
  const practice = { lab: 'test-design', domainId: 'booking', level: 'middle' };
  const first = successful(await f.call('/api/learning/practice', { method: 'POST', cookie: student.cookie, data: practice }));
  const repeated = successful(await f.call('/api/learning/practice', { method: 'POST', cookie: student.cookie, data: practice }));
  assert.equal(first.id, repeated.id);
  const different = successful(await f.call('/api/learning/practice', { method: 'POST', cookie: student.cookie, data: { ...practice, domainId: 'warehouse' } }));
  assert.notEqual(first.id, different.id);
});

test('personal practice remains writable beyond four hours without weakening homework deadlines', async t => {
  const f = fixture(); t.after(f.close);
  const student = await f.account('student');
  const run = successful(await f.call('/api/learning/practice', { method: 'POST', cookie: student.cookie, data: { lab: 'debug', domainId: 'booking', level: 'middle', untimed: false } }));
  let room = successful(await f.call('/api/interviews/' + run.id, { cookie: student.cookie }));
  const stageId = room.config.stages[0].id;
  assert.equal(room.config.stages[0].untimed, true);
  room = successful(await mutate(f, student, run.id, 'start', { stageId }, room.revision));
  assert.equal(room.state.stages[stageId].deadlineAt, null);
  const continued = successful(await mutate(f, student, run.id, 'save', { stageId, artifact: { source: 'continued after four hours' } }, room.revision, NOW + 4 * 3600000));
  assert.equal(continued.state.stages[stageId].artifact.source, 'continued after four hours');
});

test('claim revokes an already authorized legacy mutation without returning the newly owned report', async t => {
  const f = fixture(); t.after(f.close);
  const student = await f.account('student');
  const guestConfig = { title: 'Claim race', domainId: 'booking', stages: [{ id: 'one', lab: 'debug', title: 'Диагностика', description: 'Проверьте границы привязки аккаунта.', minutes: 3, level: 'middle' }] };
  const guest = successful(await f.call('/api/interviews', { method: 'POST', data: { config: guestConfig } }));
  const batch = f.DB.batch.bind(f.DB);
  let enter, release, paused = true;
  const entered = new Promise(resolve => { enter = resolve; });
  const barrier = new Promise(resolve => { release = resolve; });
  f.DB.batch = async statements => { if (paused) { paused = false; enter(); await barrier; } return batch(statements); };
  const oldObserver = f.call('/api/interviews/' + guest.id, { method: 'PUT', token: guest.observerToken, data: { action: 'hint', stageId: 'one', text: 'old capability request', revision: 0, mutationId: crypto.randomUUID() } });
  await entered;
  try {
    successful(await f.call('/api/learning/claim', { method: 'POST', cookie: student.cookie, data: { id: guest.id, token: guest.candidateToken } }));
    const current = successful(await f.call('/api/interviews/' + guest.id, { cookie: student.cookie }));
    let owned = successful(await mutate(f, student, guest.id, 'start', { stageId: 'one' }, current.revision));
    owned = successful(await mutate(f, student, guest.id, 'save', { stageId: 'one', artifact: { source: 'only visible after account binding' } }, owned.revision));
  } finally { release(); }
  const rejected = await oldObserver;
  denied(rejected);
  for (const key of ['state', 'assessment', 'materials', 'rubrics']) assert.equal(rejected.value[key], undefined);
  assert.ok(!JSON.stringify(rejected.value).includes('only visible after account binding'));
});

import { seedShareActor, isObserverCapability } from './helpers/share-actor.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { handleInterviewRequest, normalizeInterviewConfig, MAX_ARTIFACT_BYTES, INTERVIEW_DEFAULT_TTL, MAX_HISTORY } from '../backend/legacy/node/server/interview-api.js';
import { getRubric } from '../backend/legacy/node/server/assessment-rubrics.js';
import { MODULES, buildExercise } from '../frontend/src/assessment-catalog.js';
import { GRADE_IDS } from '../frontend/src/grades.js';

const NOW = 1796467200000;
const origin = 'https://labs.example.test';
function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../backend/legacy/node/drizzle/', import.meta.url)).filter(file => file.endsWith('.sql')).sort()) sqlite.exec(readFileSync(new URL(`../backend/legacy/node/drizzle/${file}`, import.meta.url), 'utf8'));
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
  async function call(path, { method = 'GET', token, data, now = NOW, headers = {} } = {}) {
    const needsStaff = (method === 'POST' && path === '') || isObserverCapability(sqlite, 'interview_sessions', token);
    const creator = needsStaff ? seedShareActor(sqlite, { now }) : null;
    const request = new Request(origin + '/api/interviews' + path, { method, headers: { ...(creator ? { Origin: origin, Cookie: creator.cookie } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const response = await handleInterviewRequest(request, { DB }, { now });
    return { status: response.status, headers: response.headers, value: await response.json() };
  }
  return { sqlite, DB, call, close: () => sqlite.close() };
}
const config = () => ({ title: 'Проверка аналитика', domainId: 'bookstore', allowDomainChoice: true, allowTaskChoice: true,
  stages: [
    { id: 'data', lab: 'er', exerciseId: null, title: 'Данные', description: 'Опишите заказ и его позиции.', minutes: 15, level: 'middle' },
    { id: 'sequence', lab: 'sequence', exerciseId: 'sequence-bookstore-middle', title: 'Повторы', description: 'Обработайте повтор запроса.', minutes: 20, level: 'middle' },
  ] });
async function create(f, overrides = {}) {
  const response = await f.call('', { method: 'POST', data: { config: config(), ...overrides } });
  assert.equal(response.status, 201, JSON.stringify(response.value)); return response.value;
}
const action = (f, room, action, extra = {}, { role = 'candidate', revision = room.revision, now = NOW, mutationId = crypto.randomUUID() } = {}) =>
  f.call('/' + room.id, { method: 'PUT', token: role === 'candidate' ? room.candidateToken : room.observerToken, now, data: { action, revision, mutationId, ...extra } });

test('observer sets custom task time before start, candidates cannot grant time and invalid values do not mutate', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f);
  for (const name of ['set-time', 'extend-time']) assert.equal((await action(f, room, name, { stageId: 'data', minutes: 7 })).status, 403);
  for (const minutes of [0, -1, 1.5, 181, '7']) assert.equal((await action(f, room, 'set-time', { stageId: 'data', minutes }, { role: 'observer' })).status, 400);
  const timed = await action(f, room, 'set-time', { stageId: 'data', minutes: 7 }, { role: 'observer' });
  assert.equal(timed.status, 200); assert.equal(timed.value.config.stages[0].minutes, 7);
  const started = await action(f, room, 'start', { stageId: 'data' }, { revision: 1 });
  assert.equal(started.value.state.stages.data.deadlineAt, NOW + 7 * 60000);
  assert.equal((await action(f, room, 'set-time', { stageId: 'data', minutes: 10 }, { role: 'observer', revision: 2 })).status, 409);
});

test('all labs reject late edits/reset, extend from current time and resume the same versioned answer', async t => {
  const f = fixture(); t.after(f.close);
  for (const { id: lab } of MODULES) {
    const cfg = config(); cfg.stages = [{ ...cfg.stages[0], lab, minutes: 1 }];
    const room = await create(f, { config: cfg });
    const fields = { stageId: 'data', expectedAttempt: 1 };
    await action(f, room, 'start', fields);
    const saved = await action(f, room, 'save', { ...fields, artifact: { source: 'confirmed' } }, { revision: 1, now: NOW + 59999 });
    assert.equal(saved.status, 200, lab);
    for (const name of ['save', 'reset']) {
      const late = await action(f, room, name, { ...fields, artifact: { source: 'late' } }, { revision: 2, now: NOW + 60000 });
      assert.equal(late.status, 423, lab + ':' + name); assert.equal(late.value.code, 'STAGE_TIME_EXPIRED');
      assert.equal(late.value.revision, 2); assert.equal(late.value.state.stages.data.artifact.source, 'confirmed');
      assert.equal(late.value.assessment, undefined);
    }
    const extendId = crypto.randomUUID();
    const extended = await action(f, room, 'extend-time', { ...fields, minutes: 2 }, { role: 'observer', revision: 2, now: NOW + 90000, mutationId: extendId });
    assert.equal(extended.status, 200); assert.equal(extended.value.state.stages.data.deadlineAt, NOW + 210000);
    assert.equal(extended.value.state.stages.data.attempt, 1); assert.equal(extended.value.state.stages.data.startedAt, NOW);
    assert.equal(extended.value.state.stages.data.version, 2, 'extension must not invalidate an unsent document version');
    assert.ok(extended.value.history.some(item => item.reason === 'extend-time'));
    const duplicate = await action(f, room, 'extend-time', { ...fields, minutes: 2 }, { role: 'observer', revision: 2, now: NOW + 95000, mutationId: extendId });
    assert.equal(duplicate.value.duplicate, true); assert.equal(duplicate.value.state.stages.data.timeGrants.length, 1);
    const resumed = await action(f, room, 'save', { ...fields, expectedStageVersion: 2, artifact: { source: 'continued' } }, { revision: 3, now: NOW + 100000 });
    assert.equal(resumed.status, 200); assert.equal(resumed.value.state.stages.data.artifact.source, 'continued');
    const finished = await action(f, room, 'finish', { ...fields, artifact: { source: 'late final overwrite' } }, { revision: 4, now: NOW + 210000 });
    assert.equal(finished.status, 200); assert.equal(finished.value.state.stages.data.artifact.source, 'continued');
    assert.equal((await action(f, room, 'resume', fields, { revision: 5, now: NOW + 211000 })).status, 423);
  }
});

test('old sessions get a fallback deadline and time extensions never prolong invitation access', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f, { ttlSeconds: 300 });
  const started = await action(f, room, 'start', { stageId: 'data' });
  const state = started.value.state; delete state.stages.data.deadlineAt;
  f.sqlite.prepare('UPDATE interview_sessions SET state_json=?').run(JSON.stringify(state));
  const extended = await action(f, room, 'extend-time', { stageId: 'data', minutes: 180 }, { role: 'observer', revision: 1, now: NOW + 1000 });
  assert.equal(extended.status, 200); assert.equal(extended.value.state.stages.data.deadlineAt, room.expiresAt);
  assert.equal(extended.value.expiresAt, room.expiresAt);
  assert.equal((await action(f, room, 'extend-time', { stageId: 'data', minutes: 1 }, { role: 'observer', revision: 2, now: room.expiresAt })).status, 410);
});

test('session creation normalizes config, hashes independent capabilities, and exposes reviewer material only to observer', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f);
  assert.match(room.id, /^[a-f0-9-]{36}$/);
  assert.notEqual(room.candidateToken, room.observerToken);
  assert.equal(room.expiresAt, NOW + INTERVIEW_DEFAULT_TTL * 1000);
  assert.equal(room.reportExpiresAt, room.expiresAt + 7 * 86400000);
  const stored = f.sqlite.prepare('SELECT * FROM interview_sessions').get();
  assert.match(stored.candidate_hash, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(stored).includes(room.candidateToken));
  assert.ok(room.rubrics.sequence); assert.ok(room.materials.sequence);
  const candidate = await f.call('/' + room.id, { token: room.candidateToken });
  for (const key of ['assessment', 'rubrics', 'materials', 'candidateToken', 'observerToken', 'candidate_hash', 'mutation_log_json']) assert.equal(Object.hasOwn(candidate.value, key), false, key);
  assert.equal(candidate.value.role, 'candidate');
  assert.equal(candidate.value.state.stages.data.startedAt, null);
  assert.match(candidate.headers.get('cache-control'), /no-store/);
});

test('missing, foreign and cross-origin capabilities are rejected', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f), other = await create(f);
  assert.equal((await f.call('/' + room.id)).status, 401);
  assert.equal((await f.call('/' + room.id, { token: other.candidateToken })).status, 403);
  assert.equal((await f.call('/' + room.id, { token: room.candidateToken, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await f.call('/' + room.id, { token: room.candidateToken, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
});

test('server starts and finishes stages, rejects editing before start and after finish', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f);
  assert.equal((await action(f, room, 'save', { stageId: 'data', artifact: { source: 'before' } })).status, 409);
  const started = await action(f, room, 'start', { stageId: 'data', startedAt: 123 }, { now: NOW + 100 });
  assert.equal(started.status, 200); assert.equal(started.value.state.stages.data.startedAt, NOW + 100);
  assert.equal((await action(f, room, 'start', { stageId: 'sequence' }, { revision: 1 })).status, 409);
  const saved = await action(f, room, 'save', { stageId: 'data', artifact: { source: 'Table book {}', notes: 'Коммент' } }, { revision: 1, now: NOW + 1000 });
  assert.equal(saved.status, 200); assert.equal(saved.value.state.stages.data.artifact.source, 'Table book {}');
  const finished = await action(f, room, 'finish', { stageId: 'data', artifact: { source: 'final' }, finishedAt: 9 }, { revision: 2, now: NOW + 5000 });
  assert.equal(finished.status, 200); assert.equal(finished.value.state.stages.data.finishedAt, NOW + 5000);
  assert.equal(finished.value.state.stages.data.artifact.source, 'final');
  assert.equal((await action(f, room, 'save', { stageId: 'data', artifact: {} }, { revision: 3 })).status, 409);
  assert.equal((await action(f, room, 'start', { stageId: 'sequence' }, { revision: 3 })).status, 200);
});

test('observer edits assessment, answers and hints but cannot modify candidate artifacts', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f);
  assert.equal((await action(f, room, 'start', { stageId: 'data' }, { role: 'observer' })).status, 403);
  const assessment = { stages: { data: { scores: { completeness: 2 }, evidence: { completeness: 'Есть позиции заказа.' }, notes: 'Приватная заметка.' } }, summary: 'Разобрать повторы', decision: 'Обсудить с командой' };
  const assessed = await action(f, room, 'assessment', { assessment }, { role: 'observer' });
  assert.equal(assessed.status, 200); assert.deepEqual(assessed.value.assessment, assessment);
  assert.equal((await action(f, room, 'assessment', { assessment }, { revision: 1 })).status, 403);
  const candidate = await f.call('/' + room.id, { token: room.candidateToken });
  assert.equal(candidate.value.assessment, undefined);
  assert.ok(!JSON.stringify(candidate.value).includes('Приватная заметка'));
  const question = await action(f, room, 'question', { text: 'Нужны ли возвраты?', stageId: 'data' }, { revision: 1 });
  assert.equal(question.status, 200);
  const answered = await action(f, room, 'answer', { questionId: question.value.state.questions[0].id, text: 'Возвраты за рамками.' }, { role: 'observer', revision: 2 });
  assert.equal(answered.value.state.questions[0].answer, 'Возвраты за рамками.');
  const hinted = await action(f, room, 'hint', { stageId: 'data', text: 'Посмотрите на состав заказа.' }, { role: 'observer', revision: 3 });
  assert.equal(hinted.value.state.hints.length, 1);
  assert.equal((await action(f, room, 'condition', { stageId: 'data', text: 'Теперь несколько складов.' }, { role: 'observer', revision: 4 })).status, 200);
  const stale = await action(f, room, 'question', { text: 'stale' }, { revision: 0 });
  assert.equal(stale.status, 409); assert.equal(stale.value.assessment, undefined); assert.equal(stale.value.materials, undefined);
});

test('CAS conflict cannot overwrite newer work; mutation retry is idempotent even after another writer', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f), mutationId = crypto.randomUUID();
  const start = await action(f, room, 'start', { stageId: 'data' }, { mutationId }); assert.equal(start.status, 200);
  const other = await action(f, room, 'hint', { stageId: 'data', text: 'Подсказка' }, { role: 'observer', revision: 1 }); assert.equal(other.status, 200);
  const retry = await action(f, room, 'start', { stageId: 'data' }, { mutationId });
  assert.equal(retry.status, 200); assert.equal(retry.value.revision, 2); assert.equal(retry.value.duplicate, true);
  assert.equal((await action(f, room, 'reset', { stageId: 'data' }, { revision: 2, mutationId })).status, 409);
  const saves = await Promise.all(['A', 'B'].map(source => action(f, room, 'save', { stageId: 'data', artifact: { source } }, { revision: 2 })));
  assert.deepEqual(saves.map(value => value.status).sort(), [200, 409]);
  const final = await f.call('/' + room.id, { token: room.candidateToken }); assert.equal(final.value.revision, 3);
});

test('reset preserves solution, archives complete task/time snapshot and creates a fresh timed attempt', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f);
  await action(f, room, 'start', { stageId: 'data' });
  await action(f, room, 'save', { stageId: 'data', artifact: { code: 'retained' } }, { revision: 1 });
  const reset = await action(f, room, 'reset', { stageId: 'data' }, { revision: 2, now: NOW + 10000 });
  assert.equal(reset.status, 200);
  const stage = reset.value.state.stages.data;
  assert.deepEqual(stage.artifact, { code: 'retained' }); assert.equal(stage.startedAt, null); assert.equal(stage.finishedAt, null); assert.equal(stage.attempt, 2);
  assert.equal(reset.value.expiresAt, room.expiresAt);
  const entry = reset.value.history.find(item => item.reason === 'reset');
  const history = await f.call(`/${room.id}/history/${entry.id}`, { token: room.candidateToken });
  assert.equal(history.status, 200); assert.equal(history.value.snapshot.task.title, 'Данные');
  assert.equal(history.value.snapshot.stage.startedAt, NOW); assert.equal(history.value.snapshot.stage.attempt, 1);
  assert.deepEqual(history.value.snapshot.stage.artifact, { code: 'retained' });
  assert.equal((await action(f, room, 'save', { stageId: 'data', artifact: {} }, { revision: 3 })).status, 409);
  assert.equal((await action(f, room, 'choose', { domainId: 'booking' }, { revision: 3 })).status, 409);
  const restarted = await action(f, room, 'start', { stageId: 'data' }, { revision: 3, now: NOW + 15000 });
  assert.equal(restarted.value.state.stages.data.startedAt, NOW + 15000);
  const staleAttempt = await action(f, room, 'save', { stageId: 'data', expectedAttempt: 1, artifact: { code: 'stale outbox' } }, { revision: 4, now: NOW + 16000 });
  assert.equal(staleAttempt.status, 409); assert.equal(staleAttempt.value.state.stages.data.attempt, 2);
  assert.equal(staleAttempt.value.state.stages.data.artifact.code, 'retained');
});

test('Sequence and Architecture source and format survive observer reads, reset and history with version protection', async t => {
  for (const [lab, diagramFormat, source] of [
    ['architecture', 'plantuml', '@startuml\ncomponent "Сервис" as Service\ndatabase "Данные" as Data\nService --> Data\n@enduml\n'],
    ['architecture', 'mermaid', 'flowchart TD\n  Service["Сервис"] --> Data["Данные"]\n'],
    ['sequence', 'plantuml', '@startuml\nactor "Пользователь" as User\nparticipant "Сервис" as Service\nUser -> Service : Запрос\nService --> User : Результат\n@enduml\n'],
    ['sequence', 'mermaid', 'sequenceDiagram\n  actor User as Пользователь\n  participant Service as Сервис\n  User->>Service: Запрос\n  Service-->>User: Результат\n'],
  ]) {
    const f = fixture(); t.after(f.close);
    const exercise = buildExercise(lab, 'bookstore', 'middle');
    const room = await create(f, { config: { ...config(), stages: [{
      id: lab, lab, exerciseId: exercise.id,
      title: exercise.title, description: exercise.description, minutes: exercise.minutes, level: exercise.level,
    }] } });
    const started = await action(f, room, 'start', { stageId: lab });
    assert.equal(started.status, 200);
    const artifact = { source, notes: 'Границы и допущения', startedAt: NOW, finishedAt: null,
      data: { diagramFormat, nfr: 'Ответ за 200 мс', access: 'Только владелец заказа' } };
    const saved = await action(f, room, 'save', {
      stageId: lab, artifact, expectedAttempt: 1, expectedStageVersion: 1,
    }, { revision: 1, now: NOW + 1000 });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.value.state.stages[lab].artifact, artifact);
    const observed = await f.call('/' + room.id, { token: room.observerToken, now: NOW + 2000 });
    assert.deepEqual(observed.value.state.stages[lab].artifact, artifact);
    assert.equal(observed.value.state.stages[lab].startedAt, NOW);

    const stale = await action(f, room, 'save', {
      stageId: lab, artifact: { source: 'stale', data: { diagramFormat: 'mermaid' } },
      expectedAttempt: 1, expectedStageVersion: 1,
    }, { revision: 2, now: NOW + 3000 });
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.value.state.stages[lab].artifact, artifact);

    const reset = await action(f, room, 'reset', {
      stageId: lab, expectedAttempt: 1, expectedStageVersion: 2,
    }, { revision: 2, now: NOW + 4000 });
    assert.equal(reset.status, 200);
    const current = reset.value.state.stages[lab];
    assert.equal(current.startedAt, null);
    assert.equal(current.finishedAt, null);
    assert.equal(current.attempt, 2);
    assert.deepEqual(current.artifact, artifact);
    const entry = reset.value.history.find(item => item.reason === 'reset');
    const history = await f.call('/' + room.id + '/history/' + entry.id, { token: room.observerToken, now: NOW + 5000 });
    assert.equal(history.status, 200);
    assert.deepEqual(history.value.snapshot.stage.artifact, artifact);
    assert.equal(history.value.snapshot.stage.startedAt, NOW);
    assert.equal(history.value.snapshot.stage.attempt, 1);
  }
});

test('resume reopens a finished stage without clearing work or original time', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f);
  await action(f, room, 'start', { stageId: 'data' });
  await action(f, room, 'finish', { stageId: 'data', artifact: { source: 'done' } }, { revision: 1, now: NOW + 5000 });
  const resumed = await action(f, room, 'resume', { stageId: 'data' }, { revision: 2, now: NOW + 10000 });
  assert.equal(resumed.status, 200); assert.equal(resumed.value.state.stages.data.startedAt, NOW);
  assert.equal(resumed.value.state.stages.data.finishedAt, null); assert.deepEqual(resumed.value.state.stages.data.artifact, { source: 'done' });
});

test('domain and task choices resolve only real catalog exercises before start and preserve stage boundaries', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f);
  const chosen = await action(f, room, 'choose', { domainId: 'booking', choices: { sequence: 'sequence-booking-senior' }, stages: [{ id: 'data', lab: 'sql', title: 'Easy' }] });
  assert.equal(chosen.status, 200, JSON.stringify(chosen.value));
  assert.equal(chosen.value.config.domainId, 'booking');
  assert.equal(chosen.value.config.stages[0].id, 'data'); assert.equal(chosen.value.config.stages[0].lab, 'er');
  assert.equal(chosen.value.config.stages[1].exerciseId, 'sequence-booking-senior');
  assert.equal(chosen.value.config.stages[1].minutes, 20);
  assert.equal((await action(f, room, 'choose', { choices: { sequence: 'invented-task' } }, { revision: 1 })).status, 400);
  assert.equal((await action(f, room, 'choose', { choices: { sequence: 'sequence-bookstore-middle' } }, { revision: 1 })).status, 400);
  const locked = await create(f, { config: { ...config(), allowDomainChoice: false, allowTaskChoice: false } });
  assert.equal((await action(f, locked, 'choose', { domainId: 'booking' })).status, 403);
  assert.equal((await action(f, locked, 'choose', { choices: { sequence: 'sequence-bookstore-senior' } })).status, 403);
});

test('changing an assigned task clears only its stored grade atomically; unchanged choices keep grades', async t => {
  const f = fixture(); t.after(f.close);
  const stages = [['data', 'er'], ['sequence', 'sequence']].map(([stageId, lab]) => {
    const exercise = buildExercise(lab, 'bookstore', 'middle');
    return { id: stageId, lab, exerciseId: exercise.id, title: exercise.title, description: exercise.description, minutes: exercise.minutes, level: exercise.level };
  });
  const room = await create(f, { config: { ...config(), stages } });
  const grade = notes => ({ scores: { reasoning: 2 }, evidence: { reasoning: notes }, notes });
  const assessment = { stages: { data: grade('Оценка ER'), sequence: grade('Оценка повтора') }, summary: 'Общая заметка' };
  assert.equal((await action(f, room, 'assessment', { assessment }, { role: 'observer' })).status, 200);
  const unchanged = await action(f, room, 'choose', { choices: { sequence: stages[1].exerciseId } }, { revision: 1 });
  assert.equal(unchanged.status, 200);
  let observed = await f.call('/' + room.id, { token: room.observerToken });
  assert.deepEqual(observed.value.assessment, assessment);
  const changed = await action(f, room, 'choose', { choices: { sequence: 'sequence-bookstore-senior' } }, { revision: 2 });
  assert.equal(changed.status, 200); assert.equal(changed.value.assessment, undefined);
  observed = await f.call('/' + room.id, { token: room.observerToken });
  assert.deepEqual(observed.value.assessment.stages, { data: assessment.stages.data });
  assert.equal(observed.value.config.stages[1].exerciseId, 'sequence-bookstore-senior');
  assert.equal(observed.value.assessment.summary, 'Общая заметка');
  assert.equal((await action(f, room, 'assessment', { assessment }, { role: 'observer', revision: 3 })).status, 200);
  const stale = await action(f, room, 'choose', { domainId: 'booking' }, { revision: 3 });
  assert.equal(stale.status, 409);
  observed = await f.call('/' + room.id, { token: room.observerToken });
  assert.equal(observed.value.config.domainId, 'bookstore'); assert.deepEqual(observed.value.assessment, assessment);
  assert.equal((await action(f, room, 'choose', { domainId: 'booking' }, { revision: 4 })).status, 200);
  const stored = f.sqlite.prepare('SELECT config_json,assessment_json FROM interview_sessions WHERE id=?').get(room.id);
  assert.equal(JSON.parse(stored.config_json).domainId, 'booking');
  assert.deepEqual(JSON.parse(stored.assessment_json), { stages: {}, summary: 'Общая заметка' });
});

test('TTL ends candidate access and all editing, retained observer report remains read-only then all records expire', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f, { ttlSeconds: 300, config: { ...config(), reportRetentionDays: 1 } });
  await action(f, room, 'start', { stageId: 'data' });
  assert.equal((await f.call('/' + room.id, { token: room.candidateToken, now: room.expiresAt })).status, 410);
  const report = await f.call('/' + room.id, { token: room.observerToken, now: room.expiresAt });
  assert.equal(report.status, 200); assert.equal(report.value.expired, true); assert.equal(report.value.readOnly, true);
  assert.equal((await action(f, room, 'assessment', { assessment: {} }, { role: 'observer', revision: 1, now: room.expiresAt })).status, 410);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM interview_history').get().n, 1);
  assert.equal((await f.call('/' + room.id, { token: room.observerToken, now: room.reportExpiresAt })).status, 410);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM interview_sessions').get().n, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM interview_history').get().n, 0);
  assert.equal((await f.call('/' + room.id, { token: room.observerToken, now: room.reportExpiresAt })).status, 404);
});

test('presence and unchanged polls do not mutate revision or extend TTL', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f);
  const presence = await f.call(`/${room.id}/presence`, { method: 'POST', token: room.candidateToken, data: {}, now: NOW + 900 });
  assert.equal(presence.status, 200); assert.equal(presence.value.presence.candidateAt, NOW + 900);
  const read = await f.call(`/${room.id}?since=0`, { token: room.observerToken });
  assert.equal(read.value.state, undefined); assert.equal(read.value.assessment, undefined); assert.equal(read.value.history, undefined);
  assert.equal(read.value.revision, 0); assert.equal(read.value.expiresAt, room.expiresAt);
});

test('history checkpoint frequency and bound keep old snapshots separate from current artifact', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f);
  await action(f, room, 'start', { stageId: 'data' }); let revision = 1;
  await action(f, room, 'save', { stageId: 'data', artifact: { source: 'first' } }, { revision: revision++, now: NOW + 100 });
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM interview_history').get().n, 1);
  await action(f, room, 'save', { stageId: 'data', artifact: { source: 'after30sec' } }, { revision: revision++, now: NOW + 30001 });
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM interview_history').get().n, 2);
  for (let i = 0; i < MAX_HISTORY + 2; i++) {
    const result = await action(f, room, 'checkpoint', { stageId: 'data' }, { revision: revision++, now: NOW + 31000 + i });
    assert.equal(result.status, 200);
  }
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM interview_history').get().n, MAX_HISTORY);
  const read = await f.call('/' + room.id, { token: room.candidateToken });
  assert.equal(read.value.state.stages.data.artifact.source, 'after30sec');
  assert.equal(read.value.history.length, MAX_HISTORY); assert.equal(read.value.history[0].snapshot, undefined);
});

test('history authorization is scoped to the session', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f), other = await create(f);
  const started = await action(f, room, 'start', { stageId: 'data' });
  const entry = started.value.history[0];
  assert.equal((await f.call(`/${other.id}/history/${entry.id}`, { token: other.observerToken })).status, 404);
  assert.equal((await f.call(`/${room.id}/history/${entry.id}`, { token: other.observerToken })).status, 403);
});

test('oversized and invalid payloads cannot replace saved work or consume revisions', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f);
  await action(f, room, 'start', { stageId: 'data' });
  const oversized = await action(f, room, 'save', { stageId: 'data', artifact: { source: 'x'.repeat(MAX_ARTIFACT_BYTES + 1) } }, { revision: 1 });
  assert.equal(oversized.status, 413);
  const negative = await action(f, room, 'assessment', { assessment: { stages: { data: { scores: { criterion: 99 } } } } }, { role: 'observer', revision: 1 });
  assert.equal(negative.status, 400);
  assert.equal((await f.call('/' + room.id, { token: room.candidateToken })).value.revision, 1);
  for (const ttlSeconds of [0, 299, 604801, '300', 300.1]) assert.equal((await f.call('', { method: 'POST', data: { config: config(), ttlSeconds } })).status, 400);
  assert.equal(f.sqlite.prepare('SELECT hits FROM live_room_limits').get().hits, 1);
});

test('configuration drops solution/assessment fields and rejects ambiguous identifiers', () => {
  const normalized = normalizeInterviewConfig({ ...config(), answer: 'secret', assessment: 'secret' });
  assert.equal(normalized.answer, undefined); assert.equal(normalized.assessment, undefined);
  assert.throws(() => normalizeInterviewConfig({ ...config(), stages: [config().stages[0], config().stages[0]] }), /различны/);
  assert.throws(() => normalizeInterviewConfig({ ...config(), stages: [{ ...config().stages[0], id: '__proto__' }] }), /идентификатор/);
  for (const lab of ['er', 'sql', 'api']) {
    assert.throws(() => normalizeInterviewConfig({ ...config(), stages: [{ ...config().stages[0], lab, title: 'x'.repeat(101) }] }), /100/);
    assert.throws(() => normalizeInterviewConfig({ ...config(), stages: [{ ...config().stages[0], lab, description: 'x'.repeat(6001) }] }), /6000/);
    assert.doesNotThrow(() => normalizeInterviewConfig({ ...config(), stages: [{ ...config().stages[0], lab, title: 'x'.repeat(100), description: 'x'.repeat(6000) }] }));
  }
  assert.doesNotThrow(() => normalizeInterviewConfig({ ...config(), stages: [{ ...config().stages[1], title: 'x'.repeat(160), description: 'x'.repeat(12000) }] }));
});

test('all thirteen modules resolve legitimate exercises across all five selectable domains', async t => {
  const f = fixture(); t.after(f.close);
  for (const level of GRADE_IDS) {
    for (let offset = 0; offset < MODULES.length; offset += 10) {
    const modules = MODULES.slice(offset, offset + 10);
    const stages = modules.map(module => {
      const exercise = buildExercise(module.id, 'bookstore', level);
      return { id: module.id, lab: module.id, exerciseId: exercise.id, title: exercise.title, description: exercise.description, minutes: exercise.minutes, level: exercise.level };
    });
    const room = await create(f, { config: { ...config(), stages } });
    assert.equal(Object.keys(room.rubrics).length, modules.length);
    assert.ok(room.config.stages.every(stage => stage.level === level));
    assert.ok(Object.values(room.state.stages).every(stage => stage.artifact === null));
    let revision = 0;
    for (const domainId of ['booking', 'delivery', 'learning', 'warehouse', 'bookstore']) {
      const changed = await action(f, room, 'choose', { domainId }, { revision: revision++ });
      assert.equal(changed.status, 200, JSON.stringify(changed.value));
      assert.equal(changed.value.config.domainId, domainId);
      assert.equal(changed.value.rubrics, undefined);
      for (const stage of changed.value.config.stages) {
        const expected = buildExercise(stage.lab, domainId, level);
        assert.equal(stage.exerciseId, expected.id);
        assert.equal(stage.level, level);
        assert.equal(stage.description, expected.description);
        assert.equal(changed.value.state.stages[stage.id].version, 0);
      }
    }
    }
  }
});

test('Middle+ selection persists, changes the task before start, and remains private in assessor guidance', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f);
  const chosen = buildExercise('sequence', 'bookstore', 'middle_plus');
  const changed = await action(f, room, 'choose', { choices: { sequence: chosen.id } });
  assert.equal(changed.status, 200); assert.equal(changed.value.config.stages[1].level, 'middle_plus');
  assert.equal(changed.value.config.stages[1].description, chosen.description);
  assert.equal(changed.value.materials, undefined); assert.equal(changed.value.rubrics, undefined);
  const observer = await f.call('/' + room.id, { token: room.observerToken });
  assert.equal(observer.value.rubrics.sequence.grade, 'middle_plus');
  assert.ok(observer.value.rubrics.sequence.gradeExpectation);
  await action(f, room, 'start', { stageId: 'sequence' }, { revision: 1 });
  const rejected = await action(f, room, 'choose', { choices: { sequence: 'sequence-bookstore-senior' } }, { revision: 2 });
  assert.equal(rejected.status, 409);
  for (const level of ['lead', 'middle+', '__proto__']) assert.throws(() => normalizeInterviewConfig({ ...config(), stages: [{ ...config().stages[0], level }] }), /грейд/);
  const matching = normalizeInterviewConfig({ ...config(), stages: [{ ...config().stages[1], exerciseId: chosen.id, level: 'junior' }] });
  assert.equal(matching.stages[0].level, 'middle_plus');
});

test('stored SQL assignment grade remains consistent in observer rubrics without rewriting legacy work', async t => {
  const f = fixture(); t.after(f.close);
  const exercise = buildExercise('sql', 'bookstore', 'middle_plus');
  const room = await create(f, { config: { ...config(), stages: [{
    id: 'sql', lab: 'sql', exerciseId: exercise.id, title: exercise.title,
    description: exercise.description, minutes: exercise.minutes, level: 'senior', dialect: 'postgres',
  }] } });
  // Newly created/imported configurations use today's canonical catalog grade.
  assert.equal(room.config.stages[0].level, 'middle_plus');
  assert.equal(room.rubrics.sql.grade, 'middle_plus');

  // Simulate an existing session created when this same SQL task was graded Senior.
  const legacyConfig = structuredClone(room.config);
  legacyConfig.stages[0].level = 'senior';
  legacyConfig.stages[0].description = 'Сохранённое условие прежней версии: ' + exercise.description;
  const legacyState = structuredClone(room.state);
  legacyState.everStarted = true;
  Object.assign(legacyState.stages.sql, {
    startedAt: NOW - 20000, finishedAt: NOW - 1000, version: 3,
    artifact: { source: 'SELECT 42 AS saved_answer;', notes: 'Ранее сохранённое решение' },
  });
  const assessment = { stages: { sql: { scores: {}, evidence: {}, notes: 'Сохранённая приватная оценка' } }, summary: 'Итог прежней сессии' };
  f.sqlite.prepare('UPDATE interview_sessions SET config_json=?1,state_json=?2,assessment_json=?3 WHERE id=?4')
    .run(JSON.stringify(legacyConfig), JSON.stringify(legacyState), JSON.stringify(assessment), room.id);
  const readStored = () => f.sqlite.prepare('SELECT config_json,state_json,assessment_json,revision FROM interview_sessions WHERE id=?1').get(room.id);
  const before = readStored();
  const observer = await f.call('/' + room.id, { token: room.observerToken });
  assert.equal(observer.status, 200);
  assert.deepEqual(observer.value.config, legacyConfig);
  assert.deepEqual(observer.value.state, legacyState);
  assert.deepEqual(observer.value.assessment, assessment);
  assert.equal(observer.value.rubrics.sql.exerciseId, exercise.id);
  assert.equal(observer.value.rubrics.sql.grade, 'senior');
  assert.equal(observer.value.rubrics.sql.gradeTitle, 'Senior');
  assert.match(observer.value.rubrics.sql.gradeExpectation, /^Senior/);
  assert.deepEqual(observer.value.rubrics.sql.criteria, getRubric('sql', 'bookstore', 'senior').criteria);
  assert.match(observer.value.materials.sql.assessorNote, /^Senior/);
  const candidate = await f.call('/' + room.id, { token: room.candidateToken });
  assert.equal(candidate.status, 200);
  assert.equal(candidate.value.config.stages[0].level, 'senior');
  assert.deepEqual(candidate.value.state, legacyState);
  for (const key of ['assessment', 'rubrics', 'materials']) assert.equal(Object.hasOwn(candidate.value, key), false, key);
  assert.deepEqual(readStored(), before);
  // Reading legacy sessions never reclassifies the exercise for future sessions.
  assert.equal(getRubric('sql', 'bookstore', exercise.id).grade, 'middle_plus');
  assert.equal(getRubric('sql', 'bookstore', exercise.id, 'unsupported').grade, 'middle_plus');
});

test('per-stage version guards stale edits even when global revision has been rebased', async t => {
  const f = fixture(); t.after(f.close); const room = await create(f);
  const started = await action(f, room, 'start', { stageId: 'data', expectedStageVersion: 0 });
  assert.equal(started.value.state.stages.data.version, 1);
  const saved = await action(f, room, 'save', { stageId: 'data', expectedStageVersion: 1, artifact: { source: 'newer' } }, { revision: 1 });
  assert.equal(saved.value.state.stages.data.version, 2);
  const assessed = await action(f, room, 'assessment', { assessment: {} }, { role: 'observer', revision: 2 });
  assert.equal(assessed.value.state.stages.data.version, 2);
  for (const name of ['save', 'finish', 'reset', 'checkpoint']) {
    const stale = await action(f, room, name, { stageId: 'data', expectedAttempt: 1, expectedStageVersion: 1, artifact: { source: 'stale' } }, { revision: 3 });
    assert.equal(stale.status, 409); assert.equal(stale.value.state.stages.data.artifact.source, 'newer');
    assert.equal(stale.value.state.stages.data.version, 2);
  }
  const finished = await action(f, room, 'finish', { stageId: 'data', expectedStageVersion: 2 }, { revision: 3 });
  assert.equal(finished.value.state.stages.data.version, 3);
  const resumed = await action(f, room, 'resume', { stageId: 'data', expectedStageVersion: 3 }, { revision: 4 });
  assert.equal(resumed.value.state.stages.data.version, 4);
  const reset = await action(f, room, 'reset', { stageId: 'data', expectedStageVersion: 4 }, { revision: 5 });
  assert.equal(reset.value.state.stages.data.version, 5); assert.equal(reset.value.state.stages.data.attempt, 2);
});

test('reasoning labs preserve candidate documents, checkpoints, dialogue and private assessment across the full lifecycle', async t => {
  const f = fixture(); t.after(f.close);
  for (const lab of ['debug', 'test-design', 'change-impact']) {
    const exercise = buildExercise(lab, 'booking', 'middle_plus');
    const room = await create(f, { config: { ...config(), domainId: 'booking', stages: [{ id: lab, lab, exerciseId: exercise.id, title: exercise.title, description: exercise.description, minutes: exercise.minutes, level: exercise.level }] } });
    assert.equal(room.state.stages[lab].artifact, null, 'candidate editor must start empty');
    assert.equal(room.rubrics[lab].criteria.length, 5);
    assert.equal(room.rubrics[lab].grade, 'middle_plus');
    assert.equal(room.materials[lab].hints.length, 3);
    let revision = room.revision;
    const mutate = async (name, data = {}, role = 'candidate') => {
      const result = await action(f, room, name, { stageId: lab, ...data }, { revision, role, now: NOW + revision * 1000 });
      assert.equal(result.status, 200, JSON.stringify(result.value)); revision = result.value.revision; return result.value;
    };
    const draft = { source: '## Наблюдения\n\ncorrelationId=booking-42\n\n## Проверка\n\nДва параллельных запроса: один успех, один конфликт.', notes: 'Допущение требует уточнения.', startedAt: NOW, finishedAt: null, data: { nfr: 'Проверить время ответа.', access: 'Только владелец.' } };
    await mutate('start');
    const saved = await mutate('save', { artifact: draft, checkpoint: true, expectedAttempt: 1, expectedStageVersion: 1 });
    assert.deepEqual(saved.state.stages[lab].artifact, draft);
    assert.equal(saved.rubrics, undefined); assert.equal(saved.materials, undefined);
    const checkpoint = saved.history.find(item => item.reason === 'manual');
    assert.ok(checkpoint);
    const historyPath = `/${room.id}/history/${checkpoint.id}`;
    const historical = await f.call(historyPath, { token: room.candidateToken });
    assert.deepEqual(historical.value.snapshot.stage.artifact, draft);
    assert.equal(historical.value.snapshot.task.lab, lab);
    const question = await mutate('question', { text: 'Какой результат ожидается при конфликте?' });
    const questionId = question.state.questions[0].id;
    await mutate('answer', { questionId, text: 'Одна операция успешна; вторая получает конфликт.' }, 'observer');
    await mutate('assessment', { assessment: { stages: { [lab]: { scores: { evidence: 2 }, evidence: { evidence: 'Есть конкретный сценарий.' }, notes: 'Закрытая оценка QA' } }, summary: '', decision: '' } }, 'observer');
    const observer = await f.call('/' + room.id, { token: room.observerToken });
    assert.deepEqual(observer.value.state.stages[lab].artifact, draft);
    assert.ok(observer.value.assessment.stages[lab]);
    const edited = { ...draft, source: 'Случайно удалённый фрагмент' };
    await mutate('save', { artifact: edited });
    const restored = await mutate('save', { artifact: historical.value.snapshot.stage.artifact, checkpoint: true });
    assert.deepEqual(restored.state.stages[lab].artifact, draft);
    const finished = await mutate('finish', { artifact: draft });
    assert.ok(finished.state.stages[lab].finishedAt > NOW);
    assert.equal((await action(f, room, 'save', { stageId: lab, artifact: edited }, { revision })).status, 409);
    await mutate('resume');
    const reset = await mutate('reset');
    assert.equal(reset.state.stages[lab].attempt, 2);
    assert.equal(reset.state.stages[lab].startedAt, null);
    assert.deepEqual(reset.state.stages[lab].artifact, draft);
    const candidate = await f.call('/' + room.id, { token: room.candidateToken });
    assert.equal(candidate.value.state.questions[0].answer, 'Одна операция успешна; вторая получает конфликт.');
    assert.equal(candidate.value.assessment, undefined); assert.equal(candidate.value.rubrics, undefined); assert.equal(candidate.value.materials, undefined);
    const privateStrings = [room.rubrics[lab].criteria[0].description, room.materials[lab].assessorNote, 'Закрытая оценка QA'];
    for (const secret of privateStrings) {
      assert.ok(!JSON.stringify(candidate.value).includes(secret));
      assert.ok(!JSON.stringify(historical.value).includes(secret));
    }
  }
});

test('legacy deadlines reject forged timing fields and a rejected delivery can succeed only after an observer grant', async t => {
  const f = fixture(); t.after(f.close);
  const cfg = config(); cfg.stages[0].minutes = 1;
  const room = await create(f, { config: cfg });
  const started = await action(f, room, 'start', { stageId: 'data' });
  const legacyState = started.value.state;
  delete legacyState.stages.data.deadlineAt;
  delete legacyState.stages.data.timeGrants;
  f.sqlite.prepare('UPDATE interview_sessions SET state_json=?').run(JSON.stringify(legacyState));
  const mutationId = crypto.randomUUID();
  const forged = { stageId: 'data', expectedAttempt: 1, expectedStageVersion: 1, artifact: { source: 'unsent after deadline', deadlineAt: NOW + 999999 }, deadlineAt: NOW + 999999, startedAt: NOW + 60000, minutes: 180, timeGrants: [{ minutes: 180 }] };
  const rejected = await action(f, room, 'save', forged, { revision: 1, now: NOW + 60000, mutationId });
  assert.equal(rejected.status, 423);
  assert.equal(rejected.value.state.stages.data.artifact, null);
  assert.equal(rejected.value.state.stages.data.startedAt, NOW);
  assert.equal(rejected.value.config.stages[0].minutes, 1);
  assert.equal(rejected.value.revision, 1);
  const grant = await action(f, room, 'extend-time', { stageId: 'data', minutes: 1 }, { role: 'observer', revision: 1, now: NOW + 70000 });
  assert.equal(grant.status, 200);
  assert.equal(grant.value.state.stages.data.deadlineAt, NOW + 130000);
  assert.equal(grant.value.state.stages.data.timeGrants[0].previousDeadlineAt, NOW + 60000);
  const delivered = await action(f, room, 'save', forged, { revision: 2, now: NOW + 70001, mutationId });
  assert.equal(delivered.status, 200);
  assert.equal(delivered.value.state.stages.data.deadlineAt, NOW + 130000);
  assert.equal(delivered.value.state.stages.data.artifact.source, forged.artifact.source);
  assert.equal(delivered.value.state.stages.data.attempt, 1);
  const replay = await action(f, room, 'save', forged, { revision: 2, now: NOW + 130000, mutationId });
  assert.equal(replay.status, 200); assert.equal(replay.value.duplicate, true);
  assert.equal(replay.value.revision, 3);
});

test('competing time grants use CAS, do not overwrite new work and cannot retarget another attempt', async t => {
  const f = fixture(); t.after(f.close);
  const cfg = config(); cfg.stages[0].minutes = 1;
  const room = await create(f, { config: cfg });
  await action(f, room, 'start', { stageId: 'data' });
  const grantId = crypto.randomUUID();
  const extension = { stageId: 'data', minutes: 2, expectedAttempt: 1 };
  const simultaneous = await Promise.all([
    action(f, room, 'save', { stageId: 'data', artifact: { source: 'latest' }, expectedStageVersion: 1 }, { revision: 1, now: NOW + 1000 }),
    action(f, room, 'extend-time', extension, { role: 'observer', revision: 1, now: NOW + 1000, mutationId: grantId }),
  ]);
  assert.deepEqual(simultaneous.map(result => result.status).sort(), [200, 409]);
  let latest = (await f.call('/' + room.id, { token: room.candidateToken })).value;
  if (simultaneous[0].status === 409) {
    const result = await action(f, room, 'save', { stageId: 'data', artifact: { source: 'latest' }, expectedStageVersion: 1 }, { revision: latest.revision, now: NOW + 1001 });
    assert.equal(result.status, 200); latest = result.value;
  } else {
    const result = await action(f, room, 'extend-time', extension, { role: 'observer', revision: latest.revision, now: NOW + 1001, mutationId: grantId });
    assert.equal(result.status, 200); latest = result.value;
  }
  assert.equal(latest.state.stages.data.artifact.source, 'latest');
  assert.equal(latest.state.stages.data.deadlineAt, NOW + 180000);
  assert.equal(latest.state.stages.data.timeGrants.length, 1);
  const duplicate = await action(f, room, 'extend-time', extension, { role: 'observer', revision: 1, now: NOW + 2000, mutationId: grantId });
  assert.equal(duplicate.status, 200); assert.equal(duplicate.value.duplicate, true);
  assert.equal(duplicate.value.state.stages.data.timeGrants.length, 1);
  const reset = await action(f, room, 'reset', { stageId: 'data' }, { revision: latest.revision, now: NOW + 3000 });
  assert.equal(reset.status, 200);
  const restarted = await action(f, room, 'start', { stageId: 'data' }, { revision: reset.value.revision, now: NOW + 4000 });
  assert.equal(restarted.status, 200);
  assert.equal(restarted.value.state.stages.data.attempt, 2);
  assert.deepEqual(restarted.value.state.stages.data.timeGrants, []);
  const staleGrant = await action(f, room, 'extend-time', extension, { role: 'observer', revision: restarted.value.revision, now: NOW + 5000 });
  assert.equal(staleGrant.status, 409);
  assert.equal(staleGrant.value.state.stages.data.deadlineAt, NOW + 64000);
  assert.equal(staleGrant.value.state.stages.data.artifact.source, 'latest');
});

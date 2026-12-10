import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { DOMParser } from '@xmldom/xmldom';
import { canShareAssignments } from '../frontend/src/role-permissions.js';
import { handleInterviewRequest } from '../backend/legacy/node/server/interview-api.js';
import { handleLiveRequest } from '../backend/legacy/node/server/live-room-api.js';
import { handleLearningRequest } from '../backend/legacy/node/server/learning-api.js';
import { DUMMY_PASSWORD_HASH, hashAccountToken } from '../backend/legacy/node/server/account-service.js';

const NOW = 1796467200000, ORIGIN = 'http://localhost:8080';
function fixture() {
  const sqlite = new DatabaseSync(':memory:'); sqlite.exec('PRAGMA foreign_keys=ON');
  for (const file of readdirSync(new URL('../backend/legacy/node/drizzle/', import.meta.url)).filter(file => file.endsWith('.sql')).sort()) sqlite.exec(readFileSync(new URL('../backend/legacy/node/drizzle/' + file, import.meta.url), 'utf8'));
  let transaction = Promise.resolve(), beforeWrite = null;
  const DB = {
    prepare(sql) {
      const make = params => ({
        bind(...values) { return make(values); },
        async first() { return sqlite.prepare(sql).get(...params) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...params) }; },
        async run() { if (beforeWrite) beforeWrite(sql); const meta = sqlite.prepare(sql).run(...params); return { success: true, meta: { changes: Number(meta.changes) } }; },
      }); return make([]);
    },
    async batch(statements) {
      const work = transaction.then(async () => { sqlite.exec('BEGIN'); try { const values = []; for (const statement of statements) values.push(await statement.run()); sqlite.exec('COMMIT'); return values; } catch (error) { sqlite.exec('ROLLBACK'); throw error; } });
      transaction = work.catch(() => {}); return work;
    },
  };
  async function actor(role) {
    const id = crypto.randomUUID(), token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    sqlite.prepare('INSERT INTO account_users(id,email,password_hash,name,role,auth_version,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?)').run(id, id + '@example.test', DUMMY_PASSWORD_HASH, 'Sharing QA', role, NOW, NOW);
    sqlite.prepare('INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(?,?,0,?,?)').run(await hashAccountToken(token), id, NOW, NOW + 86400000);
    return { id, cookie: 'analyst_session=' + token };
  }
  async function call(path, { method = 'GET', actor, token, data, headers = {}, omitOrigin = false } = {}) {
    const request = new Request(ORIGIN + path, { method, headers: { ...(!['GET', 'HEAD'].includes(method) && !omitOrigin ? { Origin: ORIGIN } : {}), ...(actor ? { Cookie: actor.cookie } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const handler = path.startsWith('/api/live') ? handleLiveRequest : path.startsWith('/api/learning') ? handleLearningRequest : handleInterviewRequest;
    const response = await handler(request, { DB, SECURITY_CLIENT_IP: '127.0.0.1' }, { now: NOW });
    return { status: response.status, headers: response.headers, value: await response.json() };
  }
  return { sqlite, call, actor, beforeWrite: hook => { beforeWrite = hook; }, close: () => sqlite.close() };
}
const config = () => ({ title: 'Проверка прав', domainId: 'booking', stages: [{ id: 'one', title: 'Условие', description: 'Выполните диагностическое задание.', lab: 'debug', level: 'middle', minutes: 3 }] });
const liveTask = { version: 1, kind: 'task', task: { id: 'share-qa', title: 'Модель', description: 'Опишите данные.', duration: 3, domainId: 'bookstore' } };
const creations = () => [['/api/interviews', { config: config() }, 'interview_sessions'], ['/api/live/rooms', { lab: 'er', taskPayload: liveTask }, 'live_rooms']];

// Exercise the real handlers and real cookie lookup, not a mock role argument.
test('teacher, interviewer and admin roles permit assignment sharing', () => {
  for (const role of ['teacher', 'interviewer', 'admin']) assert.equal(canShareAssignments({ role }), true);
  for (const value of [null, undefined, {}, { role: 'student' }, { role: 'observer' }, { role: 'owner' }, { role: 'Teacher' }, 'admin']) assert.equal(canShareAssignments(value), false);
});

test('fresh client permissions close stale sharing dialogs after account demotion and fail closed offline', async t => {
  const saved = new Map(['document', 'fetch', 'CustomEvent'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => { for (const [key, descriptor] of saved) descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]; });
  const field = { value: 'http://localhost:8080/#private-link' };
  const dialog = { open: true, close() { this.open = false; }, querySelectorAll: () => [field] };
  const events = [], requests = [];
  globalThis.document = { visibilityState: 'hidden', documentElement: { dataset: {} }, addEventListener() {}, dispatchEvent: event => events.push(event.detail), querySelectorAll: () => [dialog] };
  globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.detail = options.detail; } };
  let user = { id: 'one', role: 'teacher' }, offline = false;
  globalThis.fetch = async (path, options) => { requests.push([path, options]); if (offline) throw new TypeError('offline'); return Response.json({ user }); };
  const module = await import('../frontend/src/account-permissions.js?sharing-qa=' + crypto.randomUUID());
  assert.equal(document.documentElement.dataset.canShare, 'false', 'deny until account lookup finishes');
  assert.equal((await module.requireSharingPermission({loadAccount: async ({signal}={}) => { const response=await fetch('/api/account/me',{credentials:'same-origin',cache:'no-store',signal}); if(!response.ok)throw Object.assign(new Error('Permission lookup failed'),{status:response.status});return response.json(); }})).role, 'teacher');
  assert.equal(document.documentElement.dataset.canShare, 'true'); assert.equal(dialog.open, true);
  user = { id: 'one', role: 'student' };
  await assert.rejects(module.requireSharingPermission({loadAccount: async ({signal}={}) => { const response=await fetch('/api/account/me',{credentials:'same-origin',cache:'no-store',signal}); if(!response.ok)throw Object.assign(new Error('Permission lookup failed'),{status:response.status});return response.json(); }}), error => error.status === 403);
  assert.equal(document.documentElement.dataset.canShare, 'false'); assert.equal(dialog.open, false); assert.equal(field.value, '');
  user = null; await assert.rejects(module.requireSharingPermission({loadAccount: async ({signal}={}) => { const response=await fetch('/api/account/me',{credentials:'same-origin',cache:'no-store',signal}); if(!response.ok)throw Object.assign(new Error('Permission lookup failed'),{status:response.status});return response.json(); }}), error => error.status === 401);
  user = { id: 'two', role: 'admin' }; await module.requireSharingPermission({loadAccount: async ({signal}={}) => { const response=await fetch('/api/account/me',{credentials:'same-origin',cache:'no-store',signal}); if(!response.ok)throw Object.assign(new Error('Permission lookup failed'),{status:response.status});return response.json(); }});
  offline = true; await assert.rejects(module.requireSharingPermission({loadAccount: async ({signal}={}) => { const response=await fetch('/api/account/me',{credentials:'same-origin',cache:'no-store',signal}); if(!response.ok)throw Object.assign(new Error('Permission lookup failed'),{status:response.status});return response.json(); }}), /offline/);
  assert.equal(document.documentElement.dataset.canShare, 'false'); assert.equal(module.sharingState.user.id, 'two', 'offline must not publish a false identity change');
  assert.equal(requests.length, 5, 'every sharing action must fetch current account rather than use cached role');
  assert.ok(requests.every(([path, options]) => path === '/api/account/me' && options.cache === 'no-store' && options.credentials === 'same-origin'));
  assert.equal(events.at(-1).allowed, true, 'network loss must not emit an account change');
});

test('out-of-order account responses cannot re-enable sharing or erase a newer permission result', async t => {
  const saved = new Map(['document', 'fetch', 'CustomEvent'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => { for (const [key, descriptor] of saved) descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]; });
  globalThis.document = { visibilityState: 'hidden', documentElement: { dataset: {} }, addEventListener() {}, dispatchEvent() {}, querySelectorAll: () => [] };
  globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.detail = options.detail; } };
  const requests = [];
  globalThis.fetch = () => new Promise((resolve, reject) => requests.push({ resolve, reject }));
  const module = await import('../frontend/src/account-permissions.js?sharing-race-qa=' + crypto.randomUUID());
  const staleTeacher = assert.rejects(module.requireSharingPermission({loadAccount: async ({signal}={}) => { const response=await fetch('/api/account/me',{credentials:'same-origin',cache:'no-store',signal}); if(!response.ok)throw Object.assign(new Error('Permission lookup failed'),{status:response.status});return response.json(); }}), /Проверка прав обновилась/);
  const latestStudent = assert.rejects(module.requireSharingPermission({loadAccount: async ({signal}={}) => { const response=await fetch('/api/account/me',{credentials:'same-origin',cache:'no-store',signal}); if(!response.ok)throw Object.assign(new Error('Permission lookup failed'),{status:response.status});return response.json(); }}), error => error.status === 403);
  requests[1].resolve(Response.json({ user: { id: 'one', role: 'student' } })); await latestStudent;
  requests[0].resolve(Response.json({ user: { id: 'one', role: 'teacher' } })); await staleTeacher;
  assert.equal(document.documentElement.dataset.canShare, 'false'); assert.equal(module.sharingState.user.role, 'student');

  const staleFailure = assert.rejects(module.refreshSharingPermissions({loadAccount: async ({signal}={}) => { const response=await fetch('/api/account/me',{credentials:'same-origin',cache:'no-store',signal}); if(!response.ok)throw Object.assign(new Error('Permission lookup failed'),{status:response.status});return response.json(); }}), /offline/);
  const latestAdmin = module.requireSharingPermission({loadAccount: async ({signal}={}) => { const response=await fetch('/api/account/me',{credentials:'same-origin',cache:'no-store',signal}); if(!response.ok)throw Object.assign(new Error('Permission lookup failed'),{status:response.status});return response.json(); }});
  requests[3].resolve(Response.json({ user: { id: 'two', role: 'admin' } })); await latestAdmin;
  requests[2].reject(new TypeError('offline')); await staleFailure;
  assert.equal(document.documentElement.dataset.canShare, 'true', 'a stale failed lookup must not overwrite the latest identity');
  assert.equal(module.sharingState.user.id, 'two');
});

test('anonymous and student users cannot create either kind of shareable interview', async t => {
  const f = fixture(); t.after(f.close); const student = await f.actor('student');
  for (const [path, data, table] of creations()) {
    assert.equal((await f.call(path, { method: 'POST', data })).status, 401, path);
    const result = await f.call(path, { method: 'POST', actor: student, data: { ...data, role: 'admin', teacherUserId: student.id, canShare: true } });
    assert.equal(result.status, 403, path); assert.equal(result.value.candidateToken, undefined); assert.equal(result.value.observerToken, undefined);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n, 0);
  }
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM live_room_limits').get().n, 0, 'denied roles must fail before creation quotas are consumed');
});

test('teacher and admin creation succeeds with exact Origin, while missing and foreign origins fail', async t => {
  const f = fixture(); t.after(f.close);
  for (const role of ['teacher', 'admin']) {
    const actor = await f.actor(role);
    for (const [path, data] of creations()) {
      assert.equal((await f.call(path, { method: 'POST', actor, data, omitOrigin: true })).status, 403);
      assert.equal((await f.call(path, { method: 'POST', actor, data, headers: { Origin: 'https://other.example.test' } })).status, 403);
      const created = await f.call(path, { method: 'POST', actor, data });
      assert.equal(created.status, 201, JSON.stringify(created.value));
      assert.match(created.value.candidateToken, /^[A-Za-z0-9_-]{43}$/); assert.match(created.value.observerToken, /^[A-Za-z0-9_-]{43}$/);
    }
  }
});

test('a creator demoted immediately before INSERT cannot receive rows or capability tokens', async t => {
  const f = fixture(); t.after(f.close);
  for (const [path, data, table] of creations()) {
    const teacher = await f.actor('teacher'); let revoked = false;
    f.beforeWrite(sql => {
      if (!revoked && new RegExp('^INSERT INTO ' + table + '\\b').test(sql)) {
        revoked = true;
        f.sqlite.prepare('UPDATE account_users SET role=?,auth_version=auth_version+1 WHERE id=?').run('student', teacher.id);
        f.sqlite.prepare('DELETE FROM account_sessions WHERE user_id=?').run(teacher.id);
      }
    });
    const result = await f.call(path, { method: 'POST', actor: teacher, data });
    assert.equal(revoked, true); assert.equal(result.status, 403, JSON.stringify(result.value));
    assert.equal(result.value.candidateToken, undefined); assert.equal(result.value.observerToken, undefined);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n, 0);
  }
});

test('student practice and existing candidate bearer read/save remain usable without creation privileges', async t => {
  const f = fixture(); t.after(f.close); const teacher = await f.actor('teacher'), student = await f.actor('student');
  const practice = await f.call('/api/learning/practice', { method: 'POST', actor: student, data: { lab: 'debug', domainId: 'booking', level: 'middle' } });
  assert.equal(practice.status, 201); assert.equal(typeof practice.value.url, 'string');
  const interview = (await f.call('/api/interviews', { method: 'POST', actor: teacher, data: { config: config() } })).value;
  let opened = await f.call('/api/interviews/' + interview.id, { actor: student, token: interview.candidateToken });
  assert.equal(opened.status, 200); assert.equal(opened.value.role, 'candidate');
  opened = await f.call('/api/interviews/' + interview.id, { method: 'PUT', actor: student, token: interview.candidateToken, data: { action: 'start', stageId: 'one', revision: 0, mutationId: crypto.randomUUID() } });
  assert.equal(opened.status, 200);
  const saved = await f.call('/api/interviews/' + interview.id, { method: 'PUT', actor: student, token: interview.candidateToken, data: { action: 'save', stageId: 'one', revision: 1, artifact: { source: 'my answer' }, mutationId: crypto.randomUUID() } });
  assert.equal(saved.status, 200); assert.equal(saved.value.state.stages.one.artifact.source, 'my answer');
  const live = (await f.call('/api/live/rooms', { method: 'POST', actor: teacher, data: { lab: 'er', taskPayload: liveTask } })).value;
  assert.equal((await f.call('/api/live/rooms/' + live.id, { actor: student, token: live.candidateToken })).status, 200);
  const state = { snapshot: { ...live.taskPayload, kind: 'answer', answer: { code: 'Table item {\n id int [pk]\n}', notes: 'own answer', positions: {}, startedAt: NOW, finishedAt: null } }, extra: null };
  assert.equal((await f.call('/api/live/rooms/' + live.id, { method: 'PUT', actor: student, token: live.candidateToken, data: { baseRevision: 0, mutationId: crypto.randomUUID(), state } })).status, 200);
});

test('legacy observer links require staff identity for reads, history, presence and observer changes', async t => {
  const f = fixture(); t.after(f.close); const teacher = await f.actor('teacher'), admin = await f.actor('admin'), student = await f.actor('student');
  const created = (await f.call('/api/interviews', { method: 'POST', actor: teacher, data: { config: config() } })).value;
  const base = '/api/interviews/' + created.id, token = created.observerToken;
  const started = await f.call(base, { method: 'PUT', token: created.candidateToken, data: { action: 'start', stageId: 'one', revision: 0, mutationId: crypto.randomUUID() } });
  assert.equal(started.status, 200); const historyId = started.value.history[0].id;
  const mutation = { method: 'PUT', data: { action: 'hint', stageId: 'one', text: 'Private interviewer hint', revision: 1, mutationId: crypto.randomUUID() } };
  const paths = [[base, {}], [base + '/history/' + historyId, {}], [base + '/presence', { method: 'POST', data: {} }], [base, mutation]];
  for (const actor of [undefined, student]) for (const [path, options] of paths) {
    const result = await f.call(path, { ...options, actor, token });
    assert.equal(result.status, actor ? 403 : 401, path + ' role=' + (actor ? 'student' : 'anonymous'));
    assert.equal(result.value.assessment, undefined); assert.equal(result.value.snapshot, undefined);
  }
  assert.equal(f.sqlite.prepare('SELECT revision,observer_seen_at FROM interview_sessions WHERE id=?').get(created.id).revision, 1);
  for (const actor of [teacher, admin]) {
    const opened = await f.call(base, { actor, token }); assert.equal(opened.status, 200); assert.equal(opened.value.role, 'observer');
    assert.ok(opened.value.assessment); assert.equal((await f.call(base + '/history/' + historyId, { actor, token })).status, 200);
    assert.equal((await f.call(base + '/presence', { actor, token, method: 'POST', data: {} })).status, 200);
  }
  assert.equal((await f.call(base, { ...mutation, actor: teacher, token })).status, 200);
  const live = (await f.call('/api/live/rooms', { method: 'POST', actor: teacher, data: { lab: 'er', taskPayload: liveTask } })).value;
  const liveBase = '/api/live/rooms/' + live.id;
  for (const actor of [undefined, student]) for (const [path, options] of [[liveBase, {}], [liveBase + '/presence', { method: 'POST', data: {} }], [liveBase, { method: 'PUT', data: {} }]]) {
    assert.equal((await f.call(path, { ...options, actor, token: live.observerToken })).status, actor ? 403 : 401);
  }
  for (const actor of [teacher, admin]) {
    assert.equal((await f.call(liveBase, { actor, token: live.observerToken })).status, 200);
    assert.equal((await f.call(liveBase + '/presence', { actor, token: live.observerToken, method: 'POST', data: {} })).status, 200);
    assert.equal((await f.call(liveBase, { actor, token: live.observerToken, method: 'PUT', data: {} })).status, 403, 'live observer remains read-only even with staff cookie');
  }
});

test('observer writes recheck staff session at the SQLite update after an intervening demotion', async t => {
  const f = fixture(); t.after(f.close); const creator = await f.actor('teacher');
  const interview = (await f.call('/api/interviews', { method: 'POST', actor: creator, data: { config: config() } })).value;
  const live = (await f.call('/api/live/rooms', { method: 'POST', actor: creator, data: { lab: 'er', taskPayload: liveTask } })).value;
  const base = '/api/interviews/' + interview.id;
  const cases = [
    [base + '/presence', interview.observerToken, { method: 'POST', data: {} }, /^UPDATE interview_sessions SET observer_seen_at/, 'interview_sessions', interview.id],
    [base, interview.observerToken, { method: 'PUT', data: { action: 'hint', stageId: 'one', text: 'Must not be written', revision: 0, mutationId: crypto.randomUUID() } }, /^UPDATE interview_sessions SET config_json/, 'interview_sessions', interview.id],
    ['/api/live/rooms/' + live.id + '/presence', live.observerToken, { method: 'POST', data: {} }, /^UPDATE live_rooms SET observer_seen_at/, 'live_rooms', live.id],
  ];
  for (const [path, token, options, pattern, table, id] of cases) {
    const teacher = await f.actor('teacher'); let demoted = false;
    f.beforeWrite(sql => {
      if (!demoted && pattern.test(sql)) {
        demoted = true;
        f.sqlite.prepare('UPDATE account_users SET role=?,auth_version=auth_version+1 WHERE id=?').run('student', teacher.id);
        f.sqlite.prepare('DELETE FROM account_sessions WHERE user_id=?').run(teacher.id);
      }
    });
    const result = await f.call(path, { ...options, actor: teacher, token });
    assert.equal(demoted, true, path); assert.equal(result.status, 403, JSON.stringify(result.value));
    const row = f.sqlite.prepare('SELECT revision,observer_seen_at FROM ' + table + ' WHERE id=?').get(id);
    assert.equal(row.revision, 0); assert.equal(row.observer_seen_at, null, 'denied observer presence must not be persisted');
  }
});

function htmlDocument(file) {
  const html = readFileSync(new URL('../frontend/src/' + file, import.meta.url), 'utf8');
  return new DOMParser({ onError() {} }).parseFromString(html, 'text/html');
}
const sharingAncestor = node => { for (let current = node; current?.nodeType === 1; current = current.parentNode) if (current.hasAttribute('data-share-action')) return true; return false; };

test('share controls are marked independently of allowed answer downloads, imports and completion', () => {
  const pages = [
    ['index.html', ['createBtn', 'quickShareBtn', 'shareTaskBtn', 'copyUrlBtn'], ['finishBtn', 'downloadCodeBtn', 'exportSvgBtn', 'importBtn', 'erDownloadAnswerBtn']],
    ['sql.html', ['sqlCreateBtn', 'sqlQuickShareBtn', 'sqlShareTaskBtn', 'sqlCopyLinkBtn'], ['sqlFinishBtn', 'sqlDownloadBtn', 'sqlErExportBtn', 'sqlImportBtn', 'sqlExportAnswerBtn']],
    ['api.html', ['apiCreateBtn', 'apiQuickShareBtn', 'apiCopyBtn'], ['apiFinishBtn', 'apiDownloadBtn', 'apiImportBtn', 'apiExportAnswerBtn']],
    ['lab.html', ['labShare', 'labCopyLink'], ['labFinish', 'labImport', 'labExport', 'labExportSource', 'labExportSvg', 'labPrint']],
    ['interview.html', ['builder', 'createInterview', 'linksDialog', 'templatesDialog', 'saveTemplate', 'loadTemplate', 'exportTemplate', 'importTemplateBtn'], ['practiceDomain', 'practiceLevel', 'labCards']],
  ];
  for (const [file, blocked, allowed] of pages) {
    const doc = htmlDocument(file);
    for (const id of blocked) { const node = doc.getElementById(id); assert.ok(node, file + ':' + id); assert.equal(sharingAncestor(node), true, file + ':' + id + ' is a product sharing action'); }
    for (const id of allowed) { const node = doc.getElementById(id); assert.ok(node, file + ':' + id); assert.equal(sharingAncestor(node), false, file + ':' + id + ' must not be hidden with sharing controls'); }
  }
});

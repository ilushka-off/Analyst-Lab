/** Real-browser local acceptance. Access tokens and session cookies stay in RAM. */
import { chromium } from '/private/tmp/al002-browser-qa/node_modules/playwright/index.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { P2_HELP } from '../frontend/src/p2-labs.js';
import { MODULES, getExercises } from '../frontend/src/assessment-catalog.js';

const base = process.env.QA_BASE || 'http://localhost:8083';
assert(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(base), 'QA must use a loopback installation');
const out = path.resolve(process.env.QA_OUTPUT || '.sites-runtime/p2-ui-qa/accepted');
const modes = (process.env.QA_MODES || 'standalone,practice,assignment,interview,smoke,accounts,closure,status').split(',');
assert(modes.length > 0 && modes.every(mode => ['standalone', 'practice', 'assignment', 'interview', 'smoke', 'accounts', 'closure', 'status', 'main'].includes(mode)), 'Select a documented QA mode');
const mainInstallation = new URL(base).port === '8080';
assert(new URL(base).port !== '8081' && (!mainInstallation || modes.every(mode => mode === 'main')), 'The main installation permits only the explicitly guarded main mode');
const labs = ['customer', 'observability', 'data-flow'];
const passwords = process.env.QA_PASSWORD_FILE ? await fs.readFile(process.env.QA_PASSWORD_FILE, 'utf8') : process.env.QA_PASSWORD;
assert(passwords?.trim(), 'Provide QA_PASSWORD_FILE or QA_PASSWORD without logging it');
const password = passwords.trim();
const report = { date: new Date().toISOString(), base, checks: [], failures: [], captures: [], pageErrors: [], httpErrors: [] };
const cookies = new Map();
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--disable-background-networking'] });
await fs.mkdir(out, { recursive: true });
const cleanURL = value => { try { const u = new URL(value); return u.origin + u.pathname; } catch { return ''; } };
const sanitize = value => String(value).split(password).join('[REDACTED]').replace(/#access=[^\s]+/g, '#access=REDACTED').replace(/Bearer\s+[A-Za-z0-9_-]+/g, 'Bearer REDACTED');
const pass = (name, detail) => { report.checks.push({ name, ...(detail ? { detail } : {}) }); console.log('PASS', name); };
async function check(name, run, group = false) { try { await run(); if (!group) pass(name); } catch (e) { report.failures.push({ name, message: sanitize(e.message).slice(0, 1000) }); console.log('FAIL', name, sanitize(e.message).split('\n')[0].slice(0, 180)); } }
async function context(role) {
  const c = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light', reducedMotion: 'reduce', acceptDownloads: true });
  if (role && cookies.has(role)) await c.addCookies(cookies.get(role));
  if (mainInstallation) await c.route('**/api/**', route => {
    report.readOnly ||= { allowedPresenceRequests: 0, blockedStudyWrites: [] };
    const r = route.request(), pathname = new URL(r.url()).pathname;
    if (['GET', 'HEAD', 'OPTIONS'].includes(r.method()) || r.method() === 'POST' && ['/api/account/login', '/api/account/logout'].includes(pathname)) return route.continue();
    if (r.method() === 'POST' && /\/api\/interviews\/[^/]+\/presence$/.test(pathname)) { report.readOnly.allowedPresenceRequests++; return route.continue(); }
    report.readOnly.blockedStudyWrites.push({ pathname, method: r.method() }); return route.abort();
  });
  c.on('page', p => {
    p.setDefaultTimeout(15000);
    p.on('dialog', d => d.accept());
    p.on('pageerror', e => report.pageErrors.push({ page: cleanURL(p.url()), message: sanitize(e.message).slice(0, 350) }));
    p.on('response', r => { if (r.status() >= 500) report.httpErrors.push({ page: cleanURL(r.url()), status: r.status() }); });
  });
  return c;
}
async function login(c, role) {
  const p = await c.newPage(); await p.goto(base + '/learning');
  await p.waitForFunction(() => !document.getElementById('authView').hidden || !document.getElementById('learningView').hidden);
  if (await p.locator('#authView').isVisible()) {
    await p.locator('#loginEmail').fill(role + '.qa@analyst.local'); await p.locator('#loginPassword').fill(password);
    await p.locator('#loginForm button[type=submit]').click();
  }
  await p.locator('#learningView').waitFor({ state: 'visible' }); await p.waitForFunction(() => !document.getElementById('pageStatus').textContent.trim()); cookies.set(role, await c.cookies()); return p;
}
async function api(c, endpoint, body, method = body === undefined ? 'GET' : 'POST', status) {
  assert(!mainInstallation || ['GET', 'HEAD', 'OPTIONS'].includes(method), 'Primary API request helper is read only');
  const r = await c.request.fetch(base + endpoint, { method, headers: { Origin: base }, ...(body === undefined ? {} : { data: body }) });
  if (status !== undefined) { assert.equal(r.status(), status, endpoint + ' status'); return; }
  assert(r.ok(), endpoint + ' returned ' + r.status()); return r.json();
}
async function theme(p, value) { await p.locator('[data-theme-control]').selectOption(value); await p.waitForFunction(v => document.documentElement.dataset.theme === v, value); }
async function capture(p, name, width, color) {
  await p.setViewportSize({ width, height: width === 390 ? 844 : 1000 }); await theme(p, color);
  await p.evaluate(async () => { scrollTo(0, 0); await document.fonts.ready; await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); });
  const geometry = await p.evaluate(() => ({ width: innerWidth, root: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  assert(geometry.root <= width + 1 && geometry.body <= width + 1, `${name}: horizontal overflow ${JSON.stringify(geometry)}`);
  const file = `${name}-${width}-${color}.png`;
  await p.screenshot({ path: path.join(out, file), fullPage: true, animations: 'disabled' }); report.captures.push({ file, ...geometry });
}
async function matrix(p, name) { for (const width of [1440, 1280, 390]) for (const color of ['light', 'dark']) await capture(p, name, width, color); await p.setViewportSize({ width: 1440, height: 1000 }); }
async function sourceFrame(p, lab) { await p.frameLocator('#stageFrame').locator('#labSource').waitFor(); const f = p.frames().find(f => /lab\.html/.test(f.url())); if (lab) await f.waitForFunction(v => document.getElementById('labModule')?.value === v, lab); return f; }
async function selectStage(p, index, lab) { await p.locator('.stage-item').nth(index).click(); const title = MODULES.find(m => m.id === lab).title; await p.waitForFunction(t => document.querySelector('.stage-item.active')?.textContent.includes(t) && document.getElementById('stageModule').textContent.toLowerCase().includes(t.toLowerCase()), title); return sourceFrame(p, lab); }
async function readonly(p, expected) { await p.waitForFunction(v => document.getElementById('labSource').readOnly === v, expected); }
const flowExample = P2_HELP['data-flow'][1].split('JSON (отдельное поле):');
const answer = lab => lab === 'data-flow' ? flowExample[0].replace('@startuml', `@startuml\n' P2 QA ${lab}`) : `# P2 QA ${lab}\n\n${P2_HELP[lab][1]}\n`;
async function interact(p, lab) {
  if (lab === 'customer') {
    await p.locator('#labCustomerQuestion').fill('Какие правила и ограничения?'); await p.locator('#labCustomerAsk').click();
    await p.locator('#labCustomerTranscript').getByText('Q1', { exact: false }).first().waitFor();
    if (!(await p.locator('.p2-customer-facts').evaluate(e => e.open))) await p.locator('.p2-customer-facts summary').click();
    assert((await p.locator('#labCustomerFacts').innerText()).trim().length > 20, 'a known question reveals scenario facts');
    const confirmed = await p.locator('#labCustomerFacts').innerText();
    await p.locator('#labCustomerQuestion').fill('Какая погода?'); await p.locator('#labCustomerAsk').click();
    await p.locator('#labCustomerTranscript').getByText('В учебном сценарии нет подтверждённых данных по этому вопросу.', { exact: false }).last().waitFor();
    assert.equal(await p.locator('#labCustomerFacts').innerText(), confirmed, 'unknown question must not invent a fact');
  }
  if (lab === 'data-flow') {
    await p.locator('#labFlowSchema').fill(JSON.stringify(JSON.parse(flowExample[1]), null, 2));
    await p.locator('#labFlowSchema').blur();
  }
}
async function extraPersists(p, lab) {
  if (lab === 'customer') {
    if (!(await p.locator('.p2-customer-facts').evaluate(e => e.open))) await p.locator('.p2-customer-facts summary').click();
    assert.match(await p.locator('#labCustomerTranscript').innerText(), /Какие правила и ограничения/);
    assert.match(await p.locator('#labCustomerTranscript').innerText(), /Какая погода/);
    assert((await p.locator('#labCustomerFacts').innerText()).trim().length > 20);
  }
  if (lab === 'data-flow') assert.deepEqual(JSON.parse(await p.locator('#labFlowSchema').inputValue()), JSON.parse(flowExample[1]));
}
async function extraLocked(p, lab, locked) {
  if (lab === 'customer') {
    assert.equal(await p.locator('#labCustomerQuestion').evaluate(e => e.readOnly || e.disabled), locked);
    assert.equal(await p.locator('#labCustomerAsk').isDisabled(), locked);
    const topics = p.locator('#labCustomerTopics button');
    assert(await topics.count() >= 4, 'customer scenario exposes the intended topics');
    for (let i = 0; i < await topics.count(); i++) assert.equal(await topics.nth(i).isDisabled(), locked);
  }
  if (lab === 'data-flow') {
    assert.equal(await p.locator('#labFlowSchema').evaluate(e => e.readOnly || e.disabled), locked);
    for (const id of ['labFlowValidate', 'labFlowFormat']) assert.equal(await p.locator('#' + id).isDisabled(), locked);
  }
}
async function download(p, selector) { const pending = p.waitForEvent('download'); await p.locator(selector).click(); const d = await pending, stream = await d.createReadStream(), chunks = []; for await (const x of stream) chunks.push(x); return Buffer.concat(chunks).toString('utf8'); }

async function standalone() {
  const c = await context('teacher'); const p = await login(c, 'teacher');
  for (const lab of labs) await check(lab + ' standalone edit, theme, reload, export/import, finish', async () => {
    await p.goto(base + '/lab.html?lab=' + lab); await p.waitForFunction(v => document.getElementById('labModule')?.value === v, lab);
    await readonly(p, true); await extraLocked(p, lab, true); assert.equal(await p.locator('#labImport').isDisabled(), true); await p.locator('#labStart').click(); await readonly(p, false); await extraLocked(p, lab, false);
    await p.locator('#labSource').fill(answer(lab)); await p.locator('#labSource').blur(); await interact(p, lab);
    const saved = await p.locator('#labSource').inputValue(); await p.waitForTimeout(600);
    await matrix(p, lab + '-standalone'); assert.equal(await p.locator('#labSource').inputValue(), saved);
    await p.reload(); await p.locator('#labSource').waitFor(); await readonly(p, false); assert.equal(await p.locator('#labSource').inputValue(), saved); await extraPersists(p, lab);
    const exported = JSON.parse(await download(p, '#labExport'));
    assert.equal(exported.artifact.source, saved); if (lab === 'customer') assert(exported.artifact.data.customer); if (lab === 'data-flow') assert(exported.artifact.data); await p.locator('#labSource').fill('QA temporary replacement');
    await p.locator('#labFile').setInputFiles({ name: lab + '.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(exported)) });
    await p.waitForFunction(s => document.getElementById('labSource').value === s, saved);
    const imported = JSON.parse(await download(p, '#labExport')); assert.deepEqual(imported.artifact.data, exported.artifact.data, 'separate interaction/schema data must survive import');
    await p.locator('#labFinish').click(); await readonly(p, true); await extraLocked(p, lab, true); assert.equal(await p.locator('#labImport').isDisabled(), true);
    await p.reload(); await p.locator('#labSource').waitFor(); await readonly(p, true); assert.equal(await p.locator('#labSource').inputValue(), saved); await extraPersists(p, lab);
  });
  await c.close();
}
async function practice() {
  const c = await context('student'), p = await login(c, 'student');
  for (const lab of labs) await check(lab + ' student practice persists in account after reload', async () => {
    await p.goto(base + '/learning'); await p.locator('#practiceTab').click(); await p.locator('#practiceLab').selectOption(lab);
    await p.locator('#practiceForm button[type=submit]').click(); await p.locator('#roomView').waitFor({ state: 'visible' });
    await p.locator('#roomView').waitFor({ state: 'visible' }); const runURL = p.url(); if (await p.locator('#startStage').isVisible()) await p.locator('#startStage').click(); else if (await p.locator('#resumeStage').isVisible()) await p.locator('#resumeStage').click(); let f = await sourceFrame(p); await readonly(f, false); await f.locator('#labSource').fill(answer(lab)); await f.locator('#labSource').blur(); await interact(f, lab);
    await p.waitForTimeout(1400); const saved = await f.locator('#labSource').inputValue(); await p.reload(); f = await sourceFrame(p); await f.waitForFunction(s => document.getElementById('labSource').value === s, saved); await extraPersists(f, lab);
    assert.match(await p.locator('#stageTimeLabel').innerText(), /без ограничения/);
    await p.goto(base + '/learning'); await p.locator('#practiceTab').click(); const runID = new URL(runURL).searchParams.get('room'); assert(await p.locator('#practiceRuns a').evaluateAll((as, id) => as.some(a => a.href.includes(id)), runID));
  }); await c.close();
}
async function fixture(c) {
  const name = 'P2 isolated QA ' + new Date().toISOString();
  const course = (await api(c, '/api/learning/courses', { title: name, description: 'Isolated P2 UI acceptance.', published: true })).course;
  const topic = (await api(c, '/api/learning/topics', { courseId: course.id, title: name, position: 0 })).topic;
  const homework = labs.map(lab => ({ id: randomUUID(), title: name + ' ' + lab, description: 'P2 acceptance assignment ' + lab, lab, domainId: 'bookstore', level: 'middle', minutes: 1 }));
  const lesson = (await api(c, '/api/learning/lessons', { topicId: topic.id, title: name, body: 'P2 isolated acceptance.', videoUrl: '', published: true, homework })).lesson;
  const group = (await api(c, '/api/learning/groups', { name, description: 'Isolated P2 QA group.' })).group;
  await api(c, `/api/learning/groups/${group.id}/members`, { email: 'student.qa@analyst.local', active: true }, 'PUT');
  await api(c, `/api/learning/groups/${group.id}/enrollments/${course.id}`, { active: true }, 'PUT');
  for (const work of lesson.homework) await api(c, `/api/learning/groups/${group.id}/assignments/${work.id}`, { active: true }, 'PUT');
  return { name, course: course.id, lesson: lesson.id, homework: lesson.homework };
}
async function assignment() {
  const teacher = await context('teacher'); await login(teacher, 'teacher'); const own = await fixture(teacher); pass('own isolated course, lesson, group and three assigned modules created');
  const student = await context('student'), p = await login(student, 'student');
  for (const work of own.homework) await check(work.lab + ' assigned homework opens, saves, finishes and appears in progress', async () => {
    await p.goto(base + '/learning'); await p.locator('[data-view=lessons]').click(); await p.locator('#lessonList button').filter({ hasText: own.name }).click();
    await p.getByRole('button', { name: `Начать задание «${work.title}»`, exact: true }).click(); await p.locator('#startStage').click(); let f = await sourceFrame(p); await readonly(f, false);
    await f.locator('#labSource').fill(answer(work.lab)); await f.locator('#labSource').blur(); await interact(f, work.lab); await p.waitForTimeout(1000); const saved = await f.locator('#labSource').inputValue();
    await p.locator('#finishStage').click(); await readonly(f, true); await p.reload(); f = await sourceFrame(p); await f.waitForFunction(s => document.getElementById('labSource').value === s, saved); await readonly(f, true); await extraPersists(f, work.lab);
    await p.goto(base + '/learning'); await p.locator('#progressTab').click(); assert(await p.locator('#homeworkRuns').getByText(work.title, { exact: true }).isVisible());
  }); await student.close(); await teacher.close();
}
async function interview() {
  const teacher = await context('teacher'), p = await login(teacher, 'teacher'); await p.goto(base + '/interview.html#builder'); await p.locator('#stageBuilder select').first().waitFor();
  await check('builder direct hash, responsive widths and all new modules', async () => { assert((await p.locator('#builder').boundingBox()).y < 300, 'direct hash should land on the builder'); await matrix(p, 'builder'); });
  while (await p.locator('.builder-stage').count() > 3) await p.locator('.builder-stage').last().getByRole('button', { name: 'Убрать', exact: true }).click();
  for (const [i, lab] of labs.entries()) { await p.getByLabel('Лаборатория этапа ' + (i + 1), { exact: true }).selectOption(lab); await p.getByLabel('Минуты этапа ' + (i + 1), { exact: true }).fill('1'); }
  await p.locator('#allowDomainChoice').uncheck(); await p.locator('#allowTaskChoice').uncheck(); await p.locator('#interviewTitle').fill('P2 isolated QA interview'); await p.locator('#createInterview').click(); await p.locator('#linksDialog').waitFor();
  const candidateURL = await p.locator('#candidateUrl').inputValue(), observerURL = await p.locator('#observerUrl').inputValue(); pass('three-module interview created using builder');
  await check('anonymous interview HTML redirects to account login', async () => {
    const anon = await context(), q = await anon.newPage(); await q.goto(candidateURL); await q.locator('#authView').waitFor({ state: 'visible' }); assert.equal(new URL(q.url()).pathname, '/learning'); await anon.close();
  });
  const candidate = await context('student'), s = await login(candidate, 'student'), o = await teacher.newPage(); await s.goto(candidateURL); await o.goto(observerURL); await s.locator('#startStage').waitFor();
  async function diagnostic(lab, phase) {
    const read = q => q.evaluate(() => { const f = document.getElementById('stageFrame')?.contentDocument; return { active: document.querySelector('.stage-item.active')?.textContent, stage: document.getElementById('stageModule')?.textContent, clock: document.getElementById('stageTimeLabel')?.textContent, error: document.getElementById('roomError')?.textContent, frameLab: f?.getElementById('labModule')?.value, source: f?.getElementById('labSource')?.value.slice(0, 100), readonly: f?.getElementById('labSource')?.readOnly }; });
    const u = new URL(candidateURL), token = new URLSearchParams(u.hash.slice(1)).get('access'); const r = await candidate.request.get(base + '/api/interviews/' + u.searchParams.get('room'), { headers: { Authorization: 'Bearer ' + token } }); const model = await r.json();
    report.interviewDiagnostics ||= []; report.interviewDiagnostics.push({ lab, phase, candidate: await read(s), observer: await read(o), server: model.config?.stages?.map(st => ({ lab: st.lab, started: model.state.stages[st.id].startedAt, source: model.state.stages[st.id].artifact?.source?.slice(0, 100) })) });
  }
  await check('candidate API excludes assessor content and students cannot use observer links', async () => {
    const u = new URL(candidateURL), token = new URLSearchParams(u.hash.slice(1)).get('access');
    const r = await candidate.request.get(base + '/api/interviews/' + u.searchParams.get('room'), { headers: { Authorization: 'Bearer ' + token } }); assert(r.ok());
    const data = await r.json(); for (const key of ['assessment', 'rubrics', 'materials']) assert.equal(Object.hasOwn(data, key), false, key + ' must not be sent to candidate');
    const student = await context('student'); await login(student, 'student'); const ou = new URL(observerURL), observerToken = new URLSearchParams(ou.hash.slice(1)).get('access');
    const denied = await student.request.get(base + '/api/interviews/' + ou.searchParams.get('room'), { headers: { Authorization: 'Bearer ' + observerToken } }); assert.equal(denied.status(), 403); await student.close();
  });
  for (const [i, lab] of labs.entries()) await check(lab + ' interview candidate saves and observer cannot edit', async () => {
    let phase = 'candidate stage selection';
    try {
      await selectStage(s, i, lab); phase = 'candidate start'; await s.locator('#startStage').click(); const f = await sourceFrame(s, lab); await readonly(f, false); phase = 'candidate edit'; await f.locator('#labSource').fill(answer(lab)); await f.locator('#labSource').blur(); await interact(f, lab); await s.waitForTimeout(1200);
      phase = 'observer stage selection'; const of = await selectStage(o, i, lab); await readonly(of, true); phase = 'observer saved source'; await of.waitForFunction(v => document.getElementById('labSource').value.includes(v), 'P2 QA ' + lab); await extraPersists(of, lab); await extraLocked(of, lab, true);
    } catch (e) { await diagnostic(lab, phase); throw new Error(phase + ': ' + e.message); }
    assert.equal(await s.locator('#assessmentTab').isVisible(), false); await capture(s, lab + '-candidate', 390, 'dark');
    await s.locator('#finishStage').click(); await readonly(await sourceFrame(s, lab), true); await s.locator('#finishStage').waitFor({ state: 'hidden' });
  });
  const timed = [];
  for (const lab of labs) {
    const ex = getExercises(lab, 'bookstore').find(e => e.level === 'middle');
    const created = await api(teacher, '/api/interviews', { config: { title: 'P2 isolated timer ' + lab, domainId: 'bookstore', allowDomainChoice: false, allowTaskChoice: false, reportRetentionDays: 0, stages: [{ ...ex, id: 'timer', lab, exerciseId: ex.id, minutes: 1 }] }, ttlSeconds: 300 });
    const url = new URL('/interview.html', base); url.searchParams.set('room', created.id); url.hash = new URLSearchParams({ access: created.candidateToken }).toString();
    const q = await candidate.newPage(); await q.goto(url.href); await q.locator('#startStage').click(); const f = await sourceFrame(q, lab); await readonly(f, false); await f.locator('#labSource').fill(answer(lab)); await f.locator('#labSource').blur(); await interact(f, lab); timed.push({ lab, p: q, f });
  }
  for (const { lab, p: q, f } of timed) await check(lab + ' actual timed deadline locks source and interaction controls', async () => {
    const until = Date.now() + 66000;
    while (Date.now() < until && !(await q.locator('#stageTimeLabel').innerText()).includes('истекло')) await q.waitForTimeout(2000);
    await readonly(f, true); assert.match(await q.locator('#stageTimeLabel').innerText(), /истекло/);
    await extraLocked(f, lab, true); await extraPersists(f, lab);
    await capture(q, lab + '-time-expired', 390, 'light');
  });
  await candidate.close(); await teacher.close();
}
async function smoke() {
  const c = await context('teacher'), p = await login(c, 'teacher'); let blocked = 0;
  await c.route('**/api/**', route => { if (['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())) return route.continue(); blocked++; return route.abort(); });
  for (const lab of MODULES.map(m => m.id)) await check(lab + ' read-only header/editor layout at 1440/390 in both themes', async () => {
    await p.goto(base + ({ er: '/', sql: '/sql.html', api: '/api.html' }[lab] || '/lab.html?lab=' + lab)); await p.locator('[data-theme-control]').waitFor();
    const source = p.locator(({ er: '#sourceInput', sql: '#sqlInput', api: '#apiSource' }[lab] || '#labSource')); await source.waitFor(); assert(await source.evaluate(e => e.readOnly));
    await p.getByRole('button', { name: /^(Выйти|Выйти из аккаунта)$/ }).waitFor();
    for (const width of [1440, 390]) for (const color of ['light', 'dark']) await capture(p, 'all-labs-' + lab, width, color);
    const menu = p.locator(lab === 'er' ? '.er-action-menu' : '.lab-actions-menu');
    if (!(await menu.evaluate(e => e.open))) await menu.locator('summary').click();
    await capture(p, 'all-labs-' + lab + '-menu', 390, 'dark');
    const help = { er: ['#helpBtn', '#helpDialog'], sql: ['#sqlHelpBtn', '#sqlHelpDialog'], api: ['#apiHelpBtn', '#apiHelpDialog'] }[lab] || ['#labHelp', '#labHelpDialog'];
    await p.locator(help[0]).click(); await p.locator(help[1]).waitFor({ state: 'visible' }); assert((await p.locator(help[1]).innerText()).trim().length > 20); await p.locator(help[1]).press('Escape'); await p.locator(help[1]).waitFor({ state: 'hidden' });
    if (!(await menu.evaluate(e => e.open))) await menu.locator('summary').click();
    const create = { er: ['#createBtn', '#createDialog'], sql: ['#sqlCreateBtn', '#sqlCreateDialog'], api: ['#apiCreateBtn', '#apiCreateDialog'] }[lab] || ['#labShare', '#labShareDialog'];
    await p.locator(create[0]).click(); await p.locator(create[1]).waitFor({ state: 'visible' }); await p.locator(create[1]).press('Escape'); await p.locator(create[1]).waitFor({ state: 'hidden' });
  }); assert.equal(blocked, 0, 'read-only layout audit must not attempt API writes'); await c.close();
  for (const role of ['student', 'teacher', 'admin']) await check(role + ' learning page role controls and layout at 1440/390 in both themes', async () => {
    const rc = await context(role), q = await login(rc, role); let studyWrites = 0;
    await rc.route('**/api/**', route => { if (['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())) return route.continue(); studyWrites++; return route.abort(); });
    assert.equal(await q.locator('#practiceTab').isVisible(), role === 'student'); assert.equal(await q.locator('#studentRunsTab').isVisible(), role !== 'student'); assert.equal(await q.locator('#usersTab').isVisible(), role === 'admin');
    for (const width of [1440, 390]) for (const color of ['light', 'dark']) await capture(q, 'learning-' + role, width, color);
    assert.equal(studyWrites, 0); await rc.close();
  });
}
async function accounts() {
  for (const role of ['student', 'teacher', 'admin']) await check(role + ' account permission and visible logout', async () => {
    const c = await context(role), p = await login(c, role); const before = await api(c, '/api/account/me'); assert.equal(before.user.role, role);
    await api(c, '/api/account/users', undefined, 'GET', role === 'admin' ? 200 : 403);
    for (const [route, share] of [['/interview.html#builder', ''], ['/', '#createBtn'], ['/sql.html', '#sqlCreateBtn'], ['/api.html', '#apiCreateBtn'], ['/lab.html?lab=customer', '#labShare']]) {
      await p.goto(base + route); const logout = p.getByRole('button', { name: /^(Выйти|Выйти из аккаунта)$/ }); await logout.waitFor(); assert(await logout.isVisible());
      const menu = p.locator('.lab-actions-menu,.er-action-menu');
      if (share) {
        if (role === 'student' && route === '/') assert.equal(await menu.isVisible(), false);
        else { await menu.locator('summary').click(); assert.equal(await p.locator(share).isVisible(), role !== 'student'); }
      }
    }
    await p.goto(base + '/');
    await matrix(p, 'er-' + role); await p.goto(base + '/interview.html#builder'); const logoutResponse = p.waitForResponse(r => new URL(r.url()).pathname === '/api/account/logout' && r.request().method() === 'POST'); await p.getByRole('button', { name: /^(Выйти|Выйти из аккаунта)$/ }).click(); assert((await logoutResponse).ok());
    const after = await api(c, '/api/account/me'); assert.equal(after.user, null); cookies.delete(role); await c.close();
  });
}
async function closure() {
  const c = await context('teacher'), p = await login(c, 'teacher');
  for (const lab of labs) await check(lab + ' print document includes source and separate scenario/schema data', async () => {
    await p.goto(base + '/lab.html?lab=' + lab); await p.locator('#labStart').click(); await readonly(p, false); await p.locator('#labSource').fill(answer(lab)); await p.locator('#labSource').blur(); await interact(p, lab);
    if (lab === 'customer') {
      await p.locator('#labCustomerQuestion').fill('Кто согласует правила и когда останавливаем выпуск?'); await p.locator('#labCustomerAsk').click();
      assert.match(await p.locator('#labCustomerTranscript li').last().innerText(), /владел|останов|выпуск|релиз/i); const exported = JSON.parse(await download(p, '#labExport')); assert.equal(exported.artifact.data.customer.turns.at(-1).topicId, 'release'); pass('customer free release question resolves to release topic');
    }
    await p.locator('#labFinish').click(); await p.evaluate(() => { window.print = () => {}; }); await p.locator('#labPrint').click(); const text = await p.locator('#labPrintDocument').textContent(); assert(text.includes('P2 QA ' + lab));
    if (lab === 'customer') assert(text.includes('Журнал учебного заказчика') && text.includes('Какая погода?')); if (lab === 'data-flow') assert(text.includes('JSON-схема потока данных') && text.includes('freshnessSeconds')); if (lab === 'observability') assert(text.includes('M1') && text.includes('T1'));
    await p.emulateMedia({ media: 'print' }); const file = lab + '-print.png'; await p.screenshot({ path: path.join(out, file), fullPage: true }); report.captures.push({ file, media: 'print' }); await p.emulateMedia({ media: 'screen' }); await p.locator('#labPrintDocument').evaluate(e => e.remove());
  }); await c.close();
}
async function status() {
  const c = await context('teacher'), p = await login(c, 'teacher');
  for (const lab of MODULES.map(m => m.id).filter(id => !['er', 'sql', 'api'].includes(id))) await check(lab + ' fresh catalog status clears loading text', async () => {
    await p.goto(base + '/lab.html?lab=' + lab); await p.locator('#labSaveState').filter({ hasText: 'Задание загружено' }).waitFor(); await readonly(p, true);
  });
  await check('customer valid local draft reload reports restored state', async () => { await p.goto(base + '/lab.html?lab=customer'); await p.locator('#labStart').click(); await p.locator('#labSource').fill('# P2 status QA\n\nLocal draft preserved.'); await p.waitForTimeout(500); const source = await p.locator('#labSource').inputValue(); await p.reload(); await p.locator('#labSaveState').filter({ hasText: 'Черновик восстановлен' }).waitFor(); assert.equal(await p.locator('#labSource').inputValue(), source); }); await c.close();
}
async function main() {
  assert(mainInstallation, 'Main verification uses only port 8080');
  for (const role of (process.env.QA_ROLES || 'student,teacher,admin').split(',')) await check('main ' + role + ' ER, builder, sixteen cards and scoped P2 API are read only', async () => {
    const c = await context(role), p = await login(c, role);
    for (const lab of labs) { const result = await api(c, '/api/labs/' + lab + '/exercises?domain=bookstore&grade=middle'); assert(result.exercises?.length > 0); for (const ex of result.exercises) for (const key of ['assessment', 'rubrics', 'expectedAnswer']) assert.equal(Object.hasOwn(ex, key), false); }
    await p.goto(base + '/interview.html'); await p.locator('.lab-card').first().waitFor(); assert.equal(await p.locator('.lab-card').count(), 16);
    for (const [name, route] of [['er', '/'], ['builder', '/interview.html#builder']]) { await p.goto(base + route); await p.getByRole('button', { name: /^(Выйти|Выйти из аккаунта)$/ }).waitFor(); if (name === 'builder') { if (role === 'student') assert.equal(await p.locator('#builder').isVisible(), false); else assert((await p.locator('#builder').boundingBox()).y < 300); } for (const width of [1440, 390]) for (const color of ['light', 'dark']) await capture(p, 'main-' + role + '-' + name, width, color); }
    if (role === 'student') await check('main pre-existing student answer keeps exact source hash after reload', async () => {
      await p.goto(base + '/interview?room=540a9c8e-fb8f-4316-a806-4e8eb22192e8&account=1'); let f = await sourceFrame(p); await f.waitForFunction(() => document.getElementById('labSource').value.length > 0); const source = await f.locator('#labSource').inputValue(), hash = createHash('sha256').update(source).digest('hex'); assert.equal(hash, '68b879d9efec1ee123e28874ec9f5c2a883fca95e20e04bba40b6a1848e8b85f'); await readonly(f, true);
      await p.reload(); f = await sourceFrame(p); await f.waitForFunction(() => document.getElementById('labSource').value.length > 0); assert.equal(createHash('sha256').update(await f.locator('#labSource').inputValue()).digest('hex'), hash); await readonly(f, true); report.preservedAnswer = { sourceLength: source.length, sha256: hash }; await capture(p, 'main-preserved-answer', 1440, 'dark');
    }); await c.close();
  }); assert.deepEqual(report.readOnly.blockedStudyWrites, []);
}
try { for (const [mode, run] of Object.entries({ standalone, practice, assignment, interview, smoke, accounts, closure, status, main })) if (modes.includes(mode)) await check(mode, run, true); }
finally { await browser.close(); await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify({ passed: report.checks.length, failed: report.failures.length, screenshots: report.captures.length, pageErrors: report.pageErrors.length, httpErrors: report.httpErrors.length })); }
if (report.failures.length || report.pageErrors.length || report.httpErrors.length) process.exitCode = 1;

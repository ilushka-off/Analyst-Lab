/** Local, isolated browser acceptance. No HAR, trace, cookies, or storageState files. */
import { chromium } from '/private/tmp/al002-browser-qa/node_modules/playwright/index.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const base = process.env.QA_BASE || 'http://localhost:8082';
assert(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(base), 'Use a local isolated installation');
const mode = process.argv[2] || 'all';
assert(['all', 'lifecycle', 'labs', 'learning', 'room', 'affordances', 'medium', 'remaining', 'closure', 'main', 'main-proof'].includes(mode), 'Unknown QA mode');
assert(new URL(base).port !== '8080' || ['main', 'main-proof'].includes(mode), 'The main installation only accepts explicit read-only QA modes');
const out = path.resolve(process.env.QA_OUTPUT || '.sites-runtime/ui-theme-qa');
const result = { date: new Date().toISOString(), base, mode, browser: 'Google Chrome, isolated headless contexts', checks: [], failures: [], captures: [], pageErrors: [], consoleErrors: [], httpErrors: [] };
const roleCookies = new Map(); // Reuse QA sessions in memory only; never write a cookie file.
await fs.mkdir(out, { recursive: true });
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--disable-background-networking'] });
const hash = text => createHash('sha256').update(text).digest('hex');
const cleanURL = value => { try { const u = new URL(value); return u.origin + u.pathname; } catch { return ''; } };
const record = (name, detail) => { result.checks.push({ name, ...(detail === undefined ? {} : { detail }) }); console.log('PASS', name); };
async function check(name, run) { try { await run(); record(name); } catch (e) { result.failures.push({ name, message: e.message.slice(0, 1000) }); console.log('FAIL', name, e.message.slice(0, 180)); } }
async function context(colorScheme = 'light', init) {
  const c = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme, reducedMotion: 'reduce', acceptDownloads: true });
  if (init) await c.addInitScript(init);
  c.on('page', p => {
    p.setDefaultTimeout(12000);
    p.on('pageerror', e => result.pageErrors.push({ page: cleanURL(p.url()), message: e.message.slice(0, 400) }));
    p.on('console', m => { if (m.type() === 'error') result.consoleErrors.push({ page: cleanURL(p.url()), message: m.text().replace(/#access=[^\s]+/g, '#access=REDACTED').slice(0, 400) }); });
    p.on('response', r => { if (r.status() >= 400 && new URL(r.url()).pathname !== '/api/account/me') result.httpErrors.push({ url: cleanURL(r.url()), status: r.status() }); });
    p.on('dialog', d => d.accept());
  });
  return c;
}
async function settle(p) { await p.evaluate(async () => { await document.fonts.ready; await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); }); }
async function theme(p, value) { await p.locator('select[data-theme-control]').selectOption(value); await p.waitForFunction(v => document.documentElement.dataset.theme === v, value); await settle(p); }
async function login(c, role) {
  assert(process.env.QA_PASSWORD, 'QA_PASSWORD environment variable is required');
  if (roleCookies.has(role)) await c.addCookies(roleCookies.get(role));
  const p = await c.newPage(); await p.goto(base + '/learning');
  await p.waitForFunction(() => !document.getElementById('authView').hidden || !document.getElementById('learningView').hidden);
  if (await p.locator('#authView').isVisible()) {
    await p.locator('#loginEmail').fill(role + '.qa@analyst.local'); await p.locator('#loginPassword').fill(process.env.QA_PASSWORD);
    await p.locator('#loginForm button[type=submit]').click();
  }
  await p.locator('#learningView').waitFor({ state: 'visible' }); roleCookies.set(role, await c.cookies());
  return p;
}
function inspectUI() {
  const rgb = s => { const m = s.match(/[\d.]+/g); return m ? [Number(m[0]), Number(m[1]), Number(m[2]), m[3] === undefined ? 1 : Number(m[3])] : [0, 0, 0, 0]; };
  const blend = (a, b) => [0, 1, 2].map(i => a[i] * a[3] + b[i] * (1 - a[3])).concat(1);
  const lum = c => c.slice(0, 3).map(v => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }).reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
  function background(el) { const stack = []; let gradient = false; for (let n = el; n; n = n.parentElement) { const s = getComputedStyle(n); gradient ||= s.backgroundImage !== 'none'; stack.unshift(rgb(s.backgroundColor)); } return { color: stack.reduce((a, b) => blend(b, a), [255, 255, 255, 1]), gradient }; }
  const visible = el => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (!el.checkVisibility || el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) && s.visibility === 'visible' && s.display !== 'none' && Number(s.opacity) > .01 && !el.closest('[hidden], [aria-hidden=true]'); };
  const selector = el => el.id ? '#' + el.id : el.tagName.toLowerCase() + (el.classList.length ? '.' + [...el.classList].slice(0, 3).join('.') : '');
  const lows = [], gradients = [], missingLabels = [];
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while (node = w.nextNode()) {
    const text = node.textContent.trim(), el = node.parentElement;
    if (!text || !el || !visible(el) || el.closest('script,style,option,svg,button:disabled,input:disabled,select:disabled,textarea:disabled')) continue;
    const s = getComputedStyle(el), fg = rgb(s.color), bg = background(el);
    if (fg[3] < .05) continue;
    const target = parseFloat(s.fontSize) >= 24 || parseFloat(s.fontSize) >= 18.66 && Number(s.fontWeight) >= 700 ? 3 : 4.5;
    const value = ratio(blend(fg, bg.color), bg.color);
    const item = { selector: selector(el), text: text.slice(0, 80), ratio: +value.toFixed(2), target, foreground: s.color, background: bg.color.slice(0, 3).map(Math.round) };
    if (value + .01 < target) (bg.gradient ? gradients : lows).push(item);
  }
  for (const el of document.querySelectorAll('input:not([type=hidden]),textarea,select,button')) {
    if (!visible(el) || el.disabled) continue;
    const name = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.labels?.length || (el.tagName === 'BUTTON' && el.textContent.trim()) || el.title;
    if (!name) missingLabels.push(selector(el));
  }
  const overflow = [...document.querySelectorAll('body *')].filter(el => visible(el) && !el.closest('svg, pre, .code-editor, .sa-code-wrap, .api-code-editor, .diagram-canvas, .sa-preview, .sa-bpmn') && el.getBoundingClientRect().right > innerWidth + 2 && getComputedStyle(el).position !== 'fixed').slice(0, 12).map(el => ({ selector: selector(el), right: Math.round(el.getBoundingClientRect().right) }));
  const unique = a => [...new Map(a.map(x => [x.selector + x.text, x])).values()].slice(0, 80);
  return { theme: document.documentElement.dataset.theme, preference: document.documentElement.dataset.themePreference, width: innerWidth, rootWidth: document.documentElement.scrollWidth, bodyWidth: document.body.scrollWidth, lowContrast: unique(lows), gradientContrastNeedsVisualReview: unique(gradients), missingLabels, overflow };
}
async function capture(p, name, width = 1440) {
  await p.setViewportSize({ width, height: width === 390 ? 844 : 1000 }); await p.evaluate(() => scrollTo(0, 0)); await settle(p);
  const ui = await p.evaluate(inspectUI); result.captures.push({ name, ...ui });
  assert.equal(await p.locator('[data-theme-control]').evaluate(el => !!el.closest('form')), false, 'theme control must be outside forms');
  if (width === 390 && name.startsWith('lab-er-')) {
    const clipped = await p.locator('.editor-panel').evaluate(panel => {
      const box = panel.getBoundingClientRect(); return [...panel.querySelectorAll('#validationPanel, #validationTitle, .editor-footer, .editor-footer span')].map(el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return { element: el.id || el.className || el.textContent.slice(0, 60), height: r.height, lineHeight: parseFloat(s.lineHeight), bottom: r.bottom, panelBottom: box.bottom, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }; }).filter(x => x.bottom > x.panelBottom + 1 || x.height + 1 < x.lineHeight || x.scrollHeight > x.clientHeight + 1);
    });
    assert.deepEqual(clipped, [], 'ER validation/footer must fit vertically: ' + JSON.stringify(clipped)); record(name + ' validation and footer fit vertically');
  }
  await p.screenshot({ path: path.join(out, name + '.png'), fullPage: true, animations: 'disabled' });
  if (ui.rootWidth > width + 1 || ui.bodyWidth > width + 1) result.failures.push({ name: name + ' overflow', message: JSON.stringify({ width, root: ui.rootWidth, body: ui.bodyWidth, elements: ui.overflow }) });
  console.log('CAPTURE', name, 'contrast candidates', ui.lowContrast.length, 'width', ui.rootWidth);
}
async function both(p, name, mobile = true) { for (const t of ['light', 'dark']) { await theme(p, t); await capture(p, name + '-' + t); if (mobile) await capture(p, name + '-' + t + '-390', 390); } await p.setViewportSize({ width: 1440, height: 1000 }); }
async function downloadText(p, selector) { const pending = p.waitForEvent('download'); await p.locator(selector).click(); const d = await pending; const stream = await d.createReadStream(); const chunks = []; for await (const chunk of stream) chunks.push(chunk); return Buffer.concat(chunks).toString('utf8'); }

async function lifecycle() {
  for (const file of ['index.html', 'sql.html', 'api.html', 'lab.html', 'learning.html', 'interview.html']) {
    const text = await fs.readFile(new URL('../frontend/src/' + file, import.meta.url), 'utf8');
    assert.equal((text.match(/src="\.\/theme-bootstrap\.js"/g) || []).length, 1, file);
    assert(text.indexOf('theme-bootstrap.js') < text.indexOf('rel="stylesheet"'), file + ' bootstrap precedes CSS');
  }
  record('all six document heads bootstrap theme before CSS');
  const c = await context('dark'), p = await c.newPage(); await p.goto(base + '/learning'); await p.locator('select[data-theme-control]').waitFor();
  assert.equal(await p.getAttribute('html', 'data-theme'), 'dark'); record('system follows dark OS on first visit');
  await p.emulateMedia({ colorScheme: 'light' }); await p.waitForFunction(() => document.documentElement.dataset.theme === 'light'); record('system follows OS changes');
  await theme(p, 'dark'); await p.reload(); await p.locator('select[data-theme-control]').waitFor(); assert.equal(await p.getAttribute('html', 'data-theme'), 'dark'); record('manual theme survives reload');
  const tab = await c.newPage(); await tab.goto(base + '/learning'); assert.equal(await tab.getAttribute('html', 'data-theme'), 'dark'); record('manual theme survives new tab');
  await theme(p, 'light'); await tab.waitForFunction(() => document.documentElement.dataset.theme === 'light'); record('storage changes update other tab');
  await p.goto(base + '/interview'); await p.locator('select[data-theme-control]').waitFor(); assert.equal(await p.getAttribute('html', 'data-theme'), 'light'); record('manual theme survives navigation');
  await p.goto(base + '/learning'); await p.locator('#authView').waitFor(); await both(p, 'auth-login');
  await p.locator('#registerTab').click(); await both(p, 'auth-registration');
  await p.locator('#registerTab').press('ArrowLeft'); assert.equal(await p.locator('#loginTab').getAttribute('aria-selected'), 'true'); await p.locator('#loginTab').press('End'); assert.equal(await p.locator('#registerTab').getAttribute('aria-selected'), 'true'); record('authentication tabs support arrow and End keys');
  await p.locator('#registerEmail').focus(); await p.keyboard.press('Tab'); const active = await p.evaluate(() => ({ id: document.activeElement.id, outline: getComputedStyle(document.activeElement).outlineStyle, width: getComputedStyle(document.activeElement).outlineWidth })); assert.equal(active.id, 'registerPassword'); assert.notEqual(active.outline, 'none'); record('keyboard focus visible on registration fields', active);
  await p.locator('.skip-link').focus(); await p.keyboard.press('Enter'); assert.equal(await p.evaluate(() => document.activeElement.tagName), 'MAIN'); record('skip link moves keyboard focus to visible main');
  await c.close();
  for (const kind of ['invalid', 'blocked']) {
    const bad = await context('dark', kind === 'invalid' ? () => { if (location.origin !== 'null') localStorage.setItem('analyst.theme.v1', '{bad-value}'); } : () => { Storage.prototype.getItem = () => { throw new DOMException('QA blocked storage', 'SecurityError'); }; Storage.prototype.setItem = () => { throw new DOMException('QA blocked storage', 'SecurityError'); }; });
    const q = await bad.newPage(); await q.goto(base + '/learning'); await q.locator('select[data-theme-control]').waitFor(); assert.equal(await q.getAttribute('html', 'data-theme'), 'dark'); await theme(q, 'light'); record(kind + ' preference storage remains usable'); await bad.close();
  }
}

const examples = {
  er: 'Table qa_theme_groups {\n  id integer [pk]\n  name varchar [not null]\n}\n\nTable qa_theme_items {\n  id integer [pk]\n  group_id integer [not null]\n  title varchar [not null]\n}\n\nRef: qa_theme_items.group_id > qa_theme_groups.id\n',
  sql: 'SELECT 1 AS theme_qa;',
  api: 'openapi: 3.0.3\ninfo:\n  title: Theme QA\n  version: 1.0.0\npaths:\n  /health:\n    get:\n      responses:\n        "200":\n          description: Healthy\n',
  sequence: '@startuml\nactor Student\nparticipant AnalystLab\nStudent -> AnalystLab: Open exercise\nAnalystLab --> Student: Ready\n@enduml\n',
  architecture: '@startuml\nactor Student\nrectangle AnalystLab\nStudent --> AnalystLab : learns\n@enduml\n',
  integration: 'asyncapi: 3.0.0\ninfo:\n  title: Theme QA events\n  version: 1.0.0\nchannels:\n  notes:\n    address: notes.created\n    messages:\n      created:\n        payload:\n          type: object\n          required: [eventId]\n          properties:\n            eventId:\n              type: string\noperations:\n  receiveNote:\n    action: receive\n    channel:\n      $ref: "#/channels/notes"\n',
  state: JSON.stringify({ initial: 'draft', states: [{ id: 'draft', label: 'Draft' }, { id: 'published', label: 'Published', final: true }], transitions: [{ from: 'draft', to: 'published', event: 'Publish', guard: 'Title exists', action: 'Save time' }] }, null, 2),
  bpmn: '<?xml version="1.0" encoding="UTF-8"?>\n<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" id="ThemeQA" targetNamespace="https://qa.local"><bpmn:process id="Process_1" isExecutable="false"><bpmn:startEvent id="Start_1" name="Begin" /></bpmn:process><bpmndi:BPMNDiagram id="Diagram_1"><bpmndi:BPMNPlane id="Plane_1" bpmnElement="Process_1"><bpmndi:BPMNShape id="Shape_1" bpmnElement="Start_1"><dc:Bounds x="180" y="120" width="36" height="36" /></bpmndi:BPMNShape></bpmndi:BPMNPlane></bpmndi:BPMNDiagram></bpmn:definitions>',
};
async function labs() {
  const c = await context(), p = await login(c, 'teacher');
  const labs = ['er', 'sql', 'api', 'sequence', 'requirements', 'review', 'integration', 'state', 'bpmn', 'architecture', 'debug', 'test-design', 'change-impact'].filter(id => !process.env.QA_LAB_FILTER || process.env.QA_LAB_FILTER.split(',').includes(id));
  for (const lab of labs) await check('lab ' + lab + ' themes preserve source and timer', async () => {
    const route = { er: '/', sql: '/sql.html', api: '/api.html' }[lab] || '/lab.html?lab=' + lab;
    await p.goto(base + route); await p.locator('select[data-theme-control]').waitFor();
    const source = { er: '#sourceInput', sql: '#sqlInput', api: '#apiSource' }[lab] || '#labSource';
    const start = { er: '#startBtn', sql: '#sqlStartBtn', api: '#apiStartBtn' }[lab] || '#labStart';
    const timer = { er: '#timer', sql: '#sqlTimer', api: '#apiTimer' }[lab] || '#labTimer';
    await p.locator(start).click(); await p.locator(source).waitFor();
    const value = examples[lab] || (await p.locator(source).inputValue() || '# Theme QA\n\nTheme changes preserve this answer.');
    await p.locator(source).fill(value); if (lab === 'sql') { await p.locator('#sqlRunBtn').click(); await p.locator('#resultsContent table').waitFor({ timeout: 25000 }); assert.match(await p.locator('#resultsContent').innerText(), /1/); }
    if (!['er', 'sql', 'api'].includes(lab)) await p.locator('#labRefresh').click();
    if (lab === 'er') await p.locator('#diagramMount svg').waitFor();
    if (['sequence', 'architecture', 'state'].includes(lab)) await p.locator('#labPreview svg').waitFor({ timeout: 30000 });
    if (lab === 'bpmn') await p.locator('#labBpmn .djs-element[data-element-id="Start_1"]').waitFor();
    const before = await p.locator(source).inputValue(), beforeTimer = await p.locator(timer).innerText();
    const exportSelector = { er: '#downloadCodeBtn', sql: '#sqlDownloadBtn', api: '#apiDownloadBtn' }[lab] || '#labExportSource';
    let exportBefore = null; if (await p.locator(exportSelector).count()) exportBefore = await downloadText(p, exportSelector);
    await both(p, 'lab-' + lab);
    if (lab === 'bpmn') record('BPMN preview computed styles', await p.locator('#labBpmn').evaluate(el => [...el.querySelectorAll('.djs-visual > *, .djs-visual text, .bjs-crumb')].slice(0, 30).map(n => { const s = getComputedStyle(n); return { tag: n.tagName, class: n.getAttribute('class'), style: n.getAttribute('style'), fill: s.fill, stroke: s.stroke, color: s.color, text: n.textContent?.slice(0, 80) }; })));
    assert.equal(await p.locator(source).inputValue(), before); const afterTimer = await p.locator(timer).innerText(); assert(afterTimer <= beforeTimer, 'timer did not reset');
    await p.locator(source).focus(); await p.keyboard.press('Escape'); await p.keyboard.press('Tab'); assert.notEqual(await p.evaluate(() => document.activeElement.id), source.slice(1)); assert.equal(await p.locator(source).inputValue(), before); record(lab + ' editor Escape Tab exits without changing answer');
    if (exportBefore !== null) assert.equal(await downloadText(p, exportSelector), exportBefore);
    record(lab + ' source and export unchanged', { sourceSHA256: hash(before), beforeTimer, afterTimer });
    if (['er', 'sql', 'api'].includes(lab)) {
      const overlay = { er: '#highlightLayer', sql: '#sqlHighlightLayer', api: '#apiHighlightLayer' }[lab];
      const geometry = await p.evaluate(({ source, overlay }) => { const a = getComputedStyle(document.querySelector(source)), b = getComputedStyle(document.querySelector(overlay)); return { font: a.font, overlayFont: b.font, lineHeight: a.lineHeight, overlayLineHeight: b.lineHeight, caret: a.caretColor }; }, { source, overlay });
      assert.equal(geometry.font, geometry.overlayFont); assert.equal(geometry.lineHeight, geometry.overlayLineHeight); assert(!/rgba\(0, 0, 0, 0\)|transparent/.test(geometry.caret)); record(lab + ' syntax overlay geometry and caret', geometry);
    }
    if (lab === 'er') { await p.locator('#helpBtn').click(); const dialog = p.locator('dialog[open]'); assert(await dialog.getAttribute('aria-labelledby')); await p.keyboard.press('Escape'); assert.equal(await p.evaluate(() => document.activeElement.id), 'helpBtn'); record('ER help dialog named and Escape returns focus'); }
    if (lab === 'sql') { await p.locator('#sqlErBtn').click(); await p.locator('#sqlErDialog').waitFor({ state: 'visible' }); await both(p, 'sql-er-reference'); await p.locator('#sqlErDialog [data-sql-close]').click(); }
  });
  await c.close();
}

async function learning() {
  const fixture = await seedLearningFixture();
  for (const role of ['student', 'teacher', 'admin']) {
    const c = await context(), p = await login(c, role); record(role + ' login');
    await p.locator('#courseList button').filter({ hasText: fixture.name }).click();
    assert.match(await p.locator('#courseDetail').innerText(), new RegExp(fixture.name + ' topic')); await both(p, role + '-courses');
    if (role === 'student') for (const id of ['groupsTab', 'lessonEditorTab', 'studentRunsTab', 'usersTab']) assert.equal(await p.locator('#' + id).isVisible(), false);
    const tabs = role === 'student' ? ['lessons', 'progress', 'practice'] : role === 'teacher' ? ['lessons', 'groups', 'editor', 'runs'] : ['users'];
    for (const tab of tabs) {
      await p.locator('[data-view="' + tab + '"]').click();
      if (tab === 'lessons') await p.locator('#lessonList button').filter({ hasText: fixture.name + ' lesson' }).click();
      if (tab === 'groups') await p.locator('#groupList button').filter({ hasText: fixture.name + ' group' }).click();
      if (tab === 'editor') { await p.locator('#lessonTitle').fill('AL-011 UI QA unsaved draft'); await p.locator('#lessonBody').fill('Theme change must preserve this local draft.'); await p.locator('#addHomework').click(); }
      await both(p, role + '-' + tab);
      if (tab === 'editor') { assert.equal(await p.locator('#lessonTitle').inputValue(), 'AL-011 UI QA unsaved draft'); assert.equal(await p.locator('#lessonBody').inputValue(), 'Theme change must preserve this local draft.'); record('teacher lesson and homework drafts survive theme change'); }
      if (role === 'student' && tab === 'lessons') {
        await p.locator('#lessonDetail').getByRole('button', { name: /Начать задание|Продолжить задание/ }).click();
        await p.waitForURL(/\/interview\?/); if (await p.locator('#startStage').isVisible()) await p.locator('#startStage').click();
        const answer = '# AL-011 UI QA homework\n\nTheme changes preserve this saved student answer.';
        await p.frameLocator('#stageFrame').locator('#labSource').waitFor(); let frame = p.frames().find(f => /lab\.html/.test(f.url()));
        // Isolate theme preservation from the separately documented autoformat-on-blur action.
        await frame.locator('#labAutoformat').uncheck();
        const savedAnswer = p.waitForResponse(r => r.request().method() === 'PUT' && /\/api\/interviews\//.test(r.url())); await frame.locator('#labSource').fill(answer); assert((await savedAnswer).ok());
        await p.waitForFunction(() => /Сохранено|Синхронизировано/.test(document.getElementById('editorSaveStatus').textContent));
        await p.locator('[data-panel="history"]').click();
        const historyBefore = await p.locator('#historyList').innerText(), attemptBefore = await p.locator('#attemptLabel').innerText();
        await both(p, 'student-homework');
        assert.equal(await frame.locator('#labSource').inputValue(), answer); assert.equal(await p.locator('#attemptLabel').innerText(), attemptBefore); assert.equal(await p.locator('#historyList').innerText(), historyBefore);
        await p.reload(); await p.frameLocator('#stageFrame').locator('#labSource').waitFor(); frame = p.frames().find(f => /lab\.html/.test(f.url())); assert.equal(await frame.locator('#labSource').inputValue(), answer);
        record('own student homework source attempt history and reload preserve answer', { sourceSHA256: hash(answer) });
        await p.goto(base + '/learning'); await p.locator('#learningView').waitFor();
      }
    }
    await c.close();
  }
}

async function seedLearningFixture() {
  const file = path.join(out, 'learning-fixture.json');
  let fixture = await fs.readFile(file, 'utf8').then(JSON.parse).catch(() => null);
  const c = await context(), p = await login(c, 'teacher');
  if (fixture && await p.locator('#courseList button').filter({ hasText: fixture.name }).count()) { await c.close(); return fixture; }
  fixture = { name: 'AL-011 UI QA ' + new Date().toISOString().replaceAll(/[:.]/g, '-') };
  async function save(selector, endpoint, key) {
    const response = p.waitForResponse(r => r.url().endsWith(endpoint) && r.request().method() === 'POST'); await p.locator(selector).click(); const r = await response; assert(r.ok(), 'QA fixture form save failed'); const data = await r.json(); fixture[key] = data[key].id; return data[key];
  }
  async function relation(button, fragment) {
    const response = p.waitForResponse(r => r.url().includes(fragment) && r.request().method() === 'PUT'); await button.click(); assert((await response).ok(), 'QA fixture relation save failed'); await p.locator('#groupActionStatus').filter({ hasText: 'Изменение сохранено.' }).waitFor();
  }
  await p.locator('#newCourse').click(); await p.locator('#courseEditorHost').getByLabel('Название курса').fill(fixture.name); await p.locator('#courseEditorHost').getByLabel('Описание курса').fill('Isolated theme acceptance course.'); await p.locator('#courseEditorHost').getByLabel('Опубликовать курс для зачисленных групп').check();
  await save('#courseEditorHost button[type=submit]', '/api/learning/courses', 'course'); await p.locator('#courseList button').filter({ hasText: fixture.name }).click();
  await p.locator('#courseDetail').getByRole('button', { name: 'Добавить тему', exact: true }).click(); await p.locator('#topicEditorHost').getByLabel('Название темы').fill(fixture.name + ' topic'); await save('#topicEditorHost button[type=submit]', '/api/learning/topics', 'topic');
  await p.locator('#courseDetail').getByRole('button', { name: 'Создать урок', exact: true }).click(); await p.locator('#lessonTitle').fill(fixture.name + ' lesson'); await p.locator('#lessonBody').fill('Theme QA lesson. The saved answer and course progress must survive a theme change.'); await p.locator('#lessonPublished').check(); await p.locator('#addHomework').click(); await p.locator('[data-homework-field=title]').fill(fixture.name + ' homework'); await p.locator('[data-homework-field=description]').fill('Write and preserve a short QA requirement.');
  const lesson = await save('#lessonForm button[type=submit]', '/api/learning/lessons', 'lesson'); fixture.homework = lesson.homework[0].id;
  await p.locator('#groupsTab').click(); await p.locator('#newGroup').click(); await p.locator('#groupEditorHost').getByLabel('Название группы').fill(fixture.name + ' group'); await save('#groupEditorHost button[type=submit]', '/api/learning/groups', 'group'); await p.locator('#groupList button').filter({ hasText: fixture.name }).click();
  await p.getByLabel('Почта зарегистрированного студента').fill('student.qa@analyst.local'); await relation(p.getByRole('button', { name: 'Добавить участника', exact: true }), '/members');
  await p.getByLabel('Курс преподавателя группы').selectOption(fixture.course); await relation(p.getByRole('button', { name: 'Зачислить группу', exact: true }), '/enrollments/');
  await p.getByLabel('Домашнее задание из курса группы').selectOption(fixture.homework); await relation(p.getByRole('button', { name: 'Выдать группе', exact: true }), '/assignments/');
  await fs.writeFile(file, JSON.stringify(fixture, null, 2)); record('own QA course topic lesson group membership enrollment assignment created through forms', fixture); await c.close(); return fixture;
}

async function room() {
  const teacher = await context(), p = await login(teacher, 'teacher'); await p.goto(base + '/interview'); await p.locator('#stageBuilder select').first().waitFor();
  await both(p, 'interview-catalog-builder');
  await p.locator('#interviewTitle').fill('AL-011 UI QA ' + new Date().toISOString()); await p.locator('#createInterview').click(); await p.locator('#linksDialog').waitFor({ state: 'visible' });
  const candidateURL = await p.locator('#candidateUrl').inputValue(), observerURL = await p.locator('#observerUrl').inputValue();
  record('own QA interview created through builder', { roomId: new URL(candidateURL).searchParams.get('room') });
  // Links contain access tokens and remain in memory; no link-dialog screenshot.
  const student = await context(), s = await login(student, 'student'), o = await teacher.newPage(); await s.goto(candidateURL); await o.goto(observerURL);
  await s.locator('#startStage').waitFor(); await s.locator('#startStage').click(); await s.frameLocator('#stageFrame').locator('#labSource').waitFor();
  const frame = s.frames().find(f => /lab\.html/.test(f.url())); await frame.locator('#labSource').fill('# AL-011 UI QA\n\nThis answer must survive a theme change.');
  const before = await frame.locator('#labSource').inputValue(), beforeTimer = await s.locator('#stageTime').innerText();
  // A second tab changes only the preference while an edit is still awaiting autosave.
  const second = await student.newPage(); await second.goto(base + '/learning'); await second.locator('[data-theme-control]').waitFor();
  const pendingText = before + '\nPending characters survive the other tab.';
  await frame.locator('#labSource').fill(pendingText); await theme(second, 'dark');
  await s.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  assert.equal(await frame.locator('#labSource').inputValue(), pendingText); assert.equal(await frame.getAttribute('html', 'data-theme'), 'dark');
  record('cross-tab theme preserves candidate pending characters and updates iframe');
  await s.waitForFunction(() => !/Сохраня|Изменения|переда|ожидан/i.test(document.getElementById('editorSaveStatus').textContent));
  const writes = []; const mutation = request => { if (request.method() === 'PUT' && /\/api\/interviews\//.test(request.url())) writes.push(cleanURL(request.url())); };
  s.on('request', mutation); const attemptBefore = await s.locator('#attemptLabel').innerText();
  await theme(second, 'light'); await s.waitForFunction(() => document.documentElement.dataset.theme === 'light'); await theme(second, 'dark');
  await s.waitForFunction(() => document.documentElement.dataset.theme === 'dark'); await settle(s);
  assert.equal(await frame.locator('#labSource').inputValue(), pendingText); assert.equal(await s.locator('#attemptLabel').innerText(), attemptBefore); assert.equal(writes.length, 0); s.off('request', mutation);
  record('settled theme-only changes trigger no interview PUT and no new attempt');
  await second.close();
  await both(s, 'interview-candidate');
  assert.equal(await frame.locator('#labSource').inputValue(), pendingText); assert((await s.locator('#stageTime').innerText()) <= beforeTimer);
  assert.equal(await frame.getAttribute('html', 'data-theme'), 'dark'); assert.equal(await s.locator('#assessmentTab').isVisible(), false); assert.equal(await s.locator('#interviewerActions').isVisible(), false); record('candidate iframe theme, source, timer, and private criteria');
  await s.locator('#reportBtn').click(); await s.locator('#reportDialog').waitFor({ state: 'visible' }); const candidateReport = await s.locator('#reportContent').innerText(); assert(!/Закрытые критерии|Заметки интервьюера|Общий вывод интервьюера|Оценка интервьюера/.test(candidateReport)); await s.locator('#reportDialog [data-close]').click(); record('candidate report excludes private assessor headings');
  await s.evaluate(() => { HTMLElement.prototype.requestFullscreen = () => Promise.reject(new Error('QA forced CSS fullscreen fallback')); });
  await s.locator('#toggleFullscreen').click(); assert.equal(await s.locator('#editorWorkspace').evaluate(el => el.classList.contains('expanded')), true);
  for (let i = 0; i < 8; i++) { await s.keyboard.press('Tab'); assert.equal(await s.evaluate(() => document.getElementById('editorWorkspace').contains(document.activeElement)), true); }
  await capture(s, 'interview-candidate-fullscreen-dark');
  await frame.evaluate(() => document.getElementById('labHelpDialog').showModal()); await frame.locator('#labHelpDialog').press('Escape'); await frame.locator('#labHelpDialog').waitFor({ state: 'hidden' }); assert.equal(await s.locator('#editorWorkspace').evaluate(el => el.classList.contains('expanded')), true);
  await frame.locator('#labSource').focus(); await frame.locator('#labSource').press('Escape'); assert.equal(await s.locator('#editorWorkspace').evaluate(el => el.classList.contains('expanded')), false); assert.equal(await s.evaluate(() => document.activeElement.id), 'toggleFullscreen'); record('fallback fullscreen contains keyboard focus preserves child dialogs and iframe Escape restores it');
  await both(o, 'interview-observer'); await o.locator('[data-panel="qa"]').focus(); await o.keyboard.press('ArrowRight'); assert.equal(await o.locator('[data-panel="history"]').getAttribute('aria-selected'), 'true'); await o.keyboard.press('End'); assert.equal(await o.locator('#assessmentTab').getAttribute('aria-selected'), 'true'); record('observer detail tabs support arrows and End'); await both(o, 'interview-assessment'); await o.locator('#reportBtn').click(); await o.locator('#reportDialog').waitFor(); await both(o, 'interview-report');
  const portableHTML = await downloadText(o, '#downloadReportHtml'); assert(!/<script\b|#access=|Bearer\s/i.test(portableHTML)); await fs.writeFile(path.join(out, 'standalone-report.html'), portableHTML);
  const portable = await teacher.newPage(); await portable.setContent(portableHTML); await portable.emulateMedia({ media: 'print' }); await settle(portable);
  const portableUI = await portable.evaluate(inspectUI); result.captures.push({ name: 'standalone-report-print', ...portableUI }); assert(portableUI.rootWidth <= 1441); assert.equal(await portable.locator('.report-stage').count(), 4); assert((await portable.locator('h1').boundingBox()).y >= 0);
  await portable.screenshot({ path: path.join(out, 'standalone-report-print.png'), fullPage: true }); await portable.pdf({ path: path.join(out, 'standalone-report.pdf'), format: 'A4', printBackground: true, displayHeaderFooter: false, margin: { top: '12mm', right: '12mm', bottom: '12mm', left: '12mm' } }); record('standalone HTML is self contained and prints all four stages'); await portable.close();
  await o.locator('#reportDialog').evaluate(el => { el.scrollTop = 0; el.scrollLeft = 0; }); await o.emulateMedia({ media: 'print' }); await o.locator('#reportDialog').evaluate(el => { el.scrollTop = 0; }); await capture(o, 'interview-report-dark-print');
  result.printGeometry = await o.locator('#reportDialog').evaluate(el => { const s = getComputedStyle(el), h = el.querySelector('#reportContent > h1').getBoundingClientRect(), r = el.getBoundingClientRect(); return { dialog: { top: r.top, height: r.height, scrollTop: el.scrollTop, scrollHeight: el.scrollHeight }, heading: { top: h.top, height: h.height }, position: s.position, top: s.top, marginTop: s.marginTop, transform: s.transform, height: s.height, maxHeight: s.maxHeight, overflow: s.overflow, scrollY, rootHeight: document.documentElement.scrollHeight }; });
  assert((await o.locator('#reportContent > h1').boundingBox()).y >= 0, 'print report heading must be present at top');
  const printStyle = await o.locator('#reportContent').evaluate(el => ({ color: getComputedStyle(el).color, page: getComputedStyle(document.body).backgroundColor }));
  assert.equal(printStyle.page, 'rgb(255, 255, 255)'); assert(!/rgb\(2[0-5]\d, 2[0-5]\d, 2[0-5]\d\)/.test(printStyle.color)); record('dark report print uses light paper and dark text', printStyle);
  await o.pdf({ path: path.join(out, 'interview-report-dark.pdf'), format: 'A4', printBackground: true, displayHeaderFooter: false, margin: { top: '12mm', right: '12mm', bottom: '12mm', left: '12mm' } }); record('actual A4 PDF generated from own QA report', { bytes: (await fs.stat(path.join(out, 'interview-report-dark.pdf'))).size });
  await student.close(); await teacher.close();
}

async function affordances() {
  const c = await context(), p = await login(c, 'teacher');
  for (const [lab, route, button, panel] of [['er', '/', '#briefToggle', '#briefPanel'], ['sql', '/sql.html', '#dbToggleBtn', '#databasePanel'], ['api', '/api.html', '#apiBriefToggle', '#apiBrief']]) {
    await p.setViewportSize({ width: 390, height: 844 }); await p.goto(base + route); await theme(p, 'dark'); await p.locator(button).click();
    assert.equal(await p.locator(button).getAttribute('aria-expanded'), 'true'); assert.equal(await p.evaluate(() => document.activeElement.id), panel.slice(1));
    const geometry = await p.evaluate(panel => ({ headerBottom: document.querySelector('.topbar').getBoundingClientRect().bottom, panelTop: document.querySelector(panel).getBoundingClientRect().top }), panel);
    assert(Math.abs(geometry.headerBottom - geometry.panelTop) <= 2, JSON.stringify(geometry)); await capture(p, 'drawer-' + lab + '-dark-390', 390); await p.keyboard.press('Escape'); assert.equal(await p.locator(button).getAttribute('aria-expanded'), 'false'); assert.equal(await p.evaluate(() => document.activeElement.id), button.slice(1)); record(lab + ' mobile drawer aligns to actual header and Escape returns focus', geometry);
  }
  await p.setViewportSize({ width: 1440, height: 1000 }); await p.goto(base + '/sql.html'); await p.locator('#resultsTab').focus(); await p.keyboard.press('ArrowRight'); assert.equal(await p.locator('#historyTab').getAttribute('aria-selected'), 'true'); record('SQL results tabs use arrow keys');
  await p.goto(base + '/learning'); await p.locator('#learningView').waitFor();
  const fixture = await fs.readFile(path.join(out, 'learning-fixture.json'), 'utf8').then(JSON.parse); await p.locator('#courseList button').filter({ hasText: fixture.name }).click();
  let submissions = 0; const listener = r => { if (['POST', 'PUT'].includes(r.method()) && /\/api\/learning\//.test(r.url())) submissions++; }; p.on('request', listener);
  await p.locator('#newCourse').click(); await p.locator('#courseEditorHost').getByLabel('Название курса').fill('AL-011 UI QA unsaved course'); await both(p, 'teacher-course-editor'); assert.equal(await p.locator('#courseEditorHost').getByLabel('Название курса').inputValue(), 'AL-011 UI QA unsaved course');
  await p.locator('#courseDetail').getByRole('button', { name: 'Добавить тему', exact: true }).click(); await p.locator('#topicEditorHost').getByLabel('Название темы').fill('AL-011 UI QA unsaved topic'); await both(p, 'teacher-topic-editor'); assert.equal(await p.locator('#topicEditorHost').getByLabel('Название темы').inputValue(), 'AL-011 UI QA unsaved topic');
  await p.locator('#groupsTab').click(); await p.locator('#newGroup').click(); await p.locator('#groupEditorHost').getByLabel('Название группы').fill('AL-011 UI QA unsaved group'); await both(p, 'teacher-group-editor'); assert.equal(await p.locator('#groupEditorHost').getByLabel('Название группы').inputValue(), 'AL-011 UI QA unsaved group');
  assert.equal(submissions, 0); p.off('request', listener); record('course topic group drafts survive themes without form submission');
  await c.close();
}

async function mediumLayouts() {
  const c = await context(), p = await login(c, 'teacher'); result.mediumLayouts = [];
  for (const lab of ['er', 'sql', 'api', 'sequence', 'requirements', 'review', 'integration', 'state', 'bpmn', 'architecture', 'debug', 'test-design', 'change-impact']) {
    await p.setViewportSize({ width: 1024, height: 900 }); await p.goto(base + ({ er: '/', sql: '/sql.html', api: '/api.html' }[lab] || '/lab.html?lab=' + lab)); await p.locator('[data-theme-control]').waitFor();
    for (const color of ['light', 'dark']) {
      await theme(p, color); const ui = await p.evaluate(inspectUI); result.mediumLayouts.push({ lab, ...ui }); assert(ui.rootWidth <= 1025 && ui.bodyWidth <= 1025, lab + ' 1024px overflow');
      if (lab === 'er') { const clipped = await p.locator('.editor-panel').evaluate(panel => [...panel.querySelectorAll('#validationPanel, #validationTitle, .editor-footer')].some(el => { const r = el.getBoundingClientRect(); return r.bottom > panel.getBoundingClientRect().bottom + 1 || r.height < 12; })); assert.equal(clipped, false, 'ER 1024px footer clipping'); }
      record(lab + ' ' + color + ' 1024px geometry');
    }
  }
  await c.close();
}

async function mainReadOnly() {
  assert.equal(base, 'http://localhost:8080', 'Main smoke requires explicit QA_BASE=http://localhost:8080');
  result.readOnly = { allowedPresenceRequests: 0, blockedStudyWrites: [] };
  async function guarded() {
    const c = await context(); await c.route('**/api/**', async route => {
      const request = route.request(), pathname = new URL(request.url()).pathname, method = request.method();
      if (['GET', 'HEAD', 'OPTIONS'].includes(method) || pathname === '/api/account/login' && method === 'POST') return route.continue();
      if (method === 'POST' && /\/api\/interviews\/[^/]+\/presence$/.test(pathname)) { result.readOnly.allowedPresenceRequests++; return route.continue(); }
      result.readOnly.blockedStudyWrites.push({ pathname, method }); await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Read-only QA blocked a study mutation.' }) });
    }); return c;
  }
  async function systemTheme(p, name) { await p.locator('[data-theme-control]').selectOption('system'); await p.emulateMedia({ colorScheme: 'light' }); await p.waitForFunction(() => document.documentElement.dataset.theme === 'light'); await p.emulateMedia({ colorScheme: 'dark' }); await p.waitForFunction(() => document.documentElement.dataset.theme === 'dark'); assert.equal(await p.getAttribute('html', 'data-theme-preference'), 'system'); record(name + ' system theme follows OS'); }
  const ids = { course: '64182aeb-a439-4bd7-9818-fac273d614f4', lesson: '8c9153ef-da72-4361-9927-6401d6e5feec', run: '540a9c8e-fb8f-4316-a806-4e8eb22192e8' };
  const teacher = await guarded(), t = await login(teacher, 'teacher'); const model = await t.request.get(base + '/api/learning').then(r => r.json()); const course = model.courses.find(x => x.id === ids.course); assert(course); assert(model.lessons.some(x => x.id === ids.lesson));
  await t.locator('#courseList button').filter({ hasText: course.title }).click(); await both(t, 'main-teacher-course'); await systemTheme(t, 'main learning'); record('main teacher reads preserved course topic and lesson', ids);
  for (const [lab, route] of [['er', '/'], ['sql', '/sql.html']]) { await t.goto(base + route); await t.locator('[data-theme-control]').waitFor(); await both(t, 'main-teacher-' + lab, false); await systemTheme(t, 'main ' + lab); }
  const student = await guarded(), s = await login(student, 'student'); const smodel = await s.request.get(base + '/api/learning').then(r => r.json()); assert(smodel.courses.some(x => x.id === ids.course)); assert(smodel.lessons.some(x => x.id === ids.lesson)); assert(smodel.homeworkRuns.some(x => x.id === ids.run));
  for (const id of ['newCourse', 'groupsTab', 'lessonEditorTab', 'studentRunsTab', 'usersTab']) assert.equal(await s.locator('#' + id).isVisible(), false);
  await s.locator('#courseList button').filter({ hasText: course.title }).click(); await both(s, 'main-student-course'); await s.locator('#progressTab').click(); await both(s, 'main-student-homework-list'); await s.locator('#homeworkRuns a[href*="' + ids.run + '"]').click();
  await s.frameLocator('#stageFrame').locator('#labSource').waitFor(); let frame = s.frames().find(f => /lab\.html/.test(f.url())); await frame.waitForFunction(() => document.getElementById('labSource').value.length > 0);
  const expected = '68b879d9efec1ee123e28874ec9f5c2a883fca95e20e04bba40b6a1848e8b85f', before = await frame.locator('#labSource').inputValue(); assert.equal(hash(before), expected); assert.equal(await frame.locator('#labSource').evaluate(el => el.readOnly), true);
  await both(s, 'main-student-preserved-answer'); assert.equal(hash(await frame.locator('#labSource').inputValue()), expected); await s.reload(); await s.frameLocator('#stageFrame').locator('#labSource').waitFor(); frame = s.frames().find(f => /lab\.html/.test(f.url())); await frame.waitForFunction(() => document.getElementById('labSource').value.length > 0); assert.equal(await s.getAttribute('html', 'data-theme'), 'dark'); assert.equal(hash(await frame.locator('#labSource').inputValue()), expected);
  const tab = await student.newPage(); await tab.goto(base + '/learning'); await tab.locator('[data-theme-control]').waitFor(); assert.equal(await tab.getAttribute('html', 'data-theme'), 'dark'); await tab.close(); record('main manual theme survives existing-work reload and new tab');
  await systemTheme(s, 'main preserved work'); assert.equal(hash(await frame.locator('#labSource').inputValue()), expected); assert.equal(await frame.locator('#labSource').evaluate(el => el.readOnly), true); assert.equal(await frame.getAttribute('html', 'data-theme'), 'dark');
  assert.deepEqual(result.readOnly.blockedStudyWrites, []); record('main existing work remains read only with exact preserved source', { id: ids.run, sourceLength: before.length, sourceSHA256: expected, allowedPresenceRequests: result.readOnly.allowedPresenceRequests, blockedStudyWrites: 0 }); await student.close(); await teacher.close();
}

async function mainSourceProof() {
  assert.equal(base, 'http://localhost:8080'); const c = await context(); let presence = 0;
  await c.route('**/api/**', async route => { const r = route.request(), pathname = new URL(r.url()).pathname; if (['GET', 'HEAD', 'OPTIONS'].includes(r.method()) || r.method() === 'POST' && pathname === '/api/account/login') return route.continue(); if (r.method() === 'POST' && pathname.endsWith('/presence')) { presence++; return route.continue(); } throw new Error('Read-only source proof refused a study mutation'); });
  const p = await login(c, 'student'); await p.goto(base + '/interview?room=540a9c8e-fb8f-4316-a806-4e8eb22192e8&account=1'); await p.frameLocator('#stageFrame').locator('#labSource').waitFor(); const frame = p.frames().find(f => /lab\.html/.test(f.url())); await frame.waitForFunction(() => document.getElementById('labSource').value.length > 0);
  const value = await frame.locator('#labSource').inputValue(), sha = hash(value); assert.equal(sha, '68b879d9efec1ee123e28874ec9f5c2a883fca95e20e04bba40b6a1848e8b85f'); assert.equal(await frame.locator('#labSource').evaluate(el => el.readOnly), true); await theme(p, 'dark'); await p.setViewportSize({ width: 390, height: 844 }); await frame.locator('#labSource').scrollIntoViewIfNeeded(); await capture(p, 'main-student-preserved-answer-dark-390', 390); record('main existing work remains read only with exact preserved source', { id: '540a9c8e-fb8f-4316-a806-4e8eb22192e8', sourceLength: value.length, sourceSHA256: sha, allowedPresenceRequests: presence, blockedStudyWrites: 0, visibleSourceScreenshot: true }); await c.close();
}

try {
  if (mode === 'all' || mode === 'lifecycle') await check('theme lifecycle and authentication screens', lifecycle);
  if (['all', 'labs', 'remaining', 'closure'].includes(mode)) await check(process.env.QA_LAB_FILTER ? 'selected laboratory screens' : 'all thirteen laboratory screens', labs);
  if (mode === 'all' || mode === 'learning') await check('student teacher administrator screens', learning);
  if (['all', 'room', 'remaining', 'closure'].includes(mode)) await check('interview candidate observer fullscreen report', room);
  if (mode === 'all' || mode === 'affordances' || mode === 'remaining') await check('drawers keyboard and draft forms', affordances);
  if (mode === 'remaining' || mode === 'medium') await check('all thirteen 1024px breakpoint layouts', mediumLayouts);
  if (mode === 'main') await check('main installation read only palette and preserved work', mainReadOnly);
  if (mode === 'main-proof') await check('main installation read only palette and preserved work', mainSourceProof);
} finally {
  await browser.close();
  await fs.writeFile(path.join(out, 'result-' + mode + '.json'), JSON.stringify(result, null, 2));
  console.log('SUMMARY', JSON.stringify({ checks: result.checks.length, captures: result.captures.length, failures: result.failures.length, pageErrors: result.pageErrors.length, consoleErrors: result.consoleErrors.length, httpErrors: result.httpErrors.length }));
}
if (result.failures.length || result.pageErrors.length) process.exitCode = 1;

#!/usr/bin/env node
/** Isolated real-browser renderer acceptance. Never uses a user browser profile. */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, '../..');
const MIME = new Map(Object.entries({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf' }));
const PUBLIC_BRIEF = ['id', 'lab', 'domainId', 'title', 'description', 'minutes', 'level', 'starter', 'format', 'checklist', 'changeRequest', 'untimed'];
export function publicBrief(exercise) { return Object.fromEntries(PUBLIC_BRIEF.filter(key => key in exercise).map(key => [key, exercise[key]])); }
export function allowedRequest(raw, origin) {
  try { const url = new URL(raw); return url.origin === origin && ['http:'].includes(url.protocol); } catch { return false; }
}
export function safeStaticPath(rawUrl, root) {
  // Check before WHATWG URL normalization, which deliberately removes dot segments.
  const raw = rawUrl.split(/[?#]/, 1)[0];
  let decoded; try { decoded = decodeURIComponent(raw); } catch { return null; }
  if (!decoded.startsWith('/') || /[\0\\]/.test(decoded) || decoded.split('/').some(part => part === '..' || part.startsWith('.'))) return null;
  const target = path.resolve(root, '.' + decoded);
  return target.startsWith(root + path.sep) ? target : null;
}
export function extractSanitizer(source) {
  const start = source.indexOf('function cleanSvg(svgText) {');
  const end = source.indexOf('\nasync function diagram(', start);
  if (start < 0 || end < 0) throw new Error('Current cleanSvg function boundary not found');
  const exact = source.slice(start, end).trim();
  return { module: 'export ' + exact + '\n', sha256: crypto.createHash('sha256').update(exact).digest('hex') };
}
async function privateJson(filename, value) {
  const file = await open(filename, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(value, null, 2) + '\n'); } finally { await file.close(); }
}
export async function makeServer(root) {
  const sourceRoot = await realpath(path.join(root, 'frontend/src'));
  const { getExercises } = await import(pathToFileURL(path.join(sourceRoot, 'assessment-catalog.js')));
  const sanitizer = extractSanitizer(await readFile(path.join(sourceRoot, 'lab-app.js'), 'utf8'));
  const actor = { id: '00000000-0000-4000-8000-000000000001', role: 'teacher', name: 'QA Renderer', email: 'renderer@example.invalid' };
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, data, mime = 'application/json') => { res.writeHead(status, { 'Content-Type': mime }); res.end(status === 204 ? undefined : typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data)); };
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/api/account/refresh') {
        req.resume(); return send(200, { accessToken: 'al_access_' + 'q'.repeat(43), tokenType: 'Bearer', expiresIn: 300, user: actor });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') { req.resume(); return send(405, { error: 'QA route not allowed' }); }
      if (url.pathname === '/api/account/config') return send(200, { registrationEnabled: false });
      if (url.pathname === '/api/account/me') return send(200, { user: actor });
      if (url.pathname === '/api/account/lab-access') return send(204);
      if (url.pathname === '/api/telemetry/config') return send(200, { enabled: false });
      const catalog = /^\/api\/labs\/([a-z][a-z-]{0,40})\/exercises$/.exec(url.pathname);
      if (catalog) return send(200, { exercises: getExercises(catalog[1], url.searchParams.get('domain') || 'bookstore', url.searchParams.get('grade') || undefined).map(publicBrief) });
      if (url.pathname.startsWith('/api/')) return send(404, { error: 'Synthetic QA route missing' });
      if (url.pathname === '/__qa__/sanitizer.mjs') return send(200, sanitizer.module, 'text/javascript; charset=utf-8');
      const target = safeStaticPath(req.url === '/' ? '/lab.html' : req.url, sourceRoot);
      if (!target) return send(404, 'Not found', 'text/plain');
      const actual = await realpath(target);
      if (!actual.startsWith(sourceRoot + path.sep)) return send(404, 'Not found', 'text/plain');
      const info = await stat(actual);
      if (!info.isFile() || info.size > 32 * 1024 * 1024 || !MIME.has(path.extname(actual))) return send(404, 'Not found', 'text/plain');
      return send(200, req.method === 'HEAD' ? '' : await readFile(actual), MIME.get(path.extname(actual)));
    } catch { send(404, 'Not found', 'text/plain'); }
  });
  server.headersTimeout = 5000; server.requestTimeout = 10000; server.maxRequestsPerSocket = 256;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { server, origin: 'http://127.0.0.1:' + server.address().port, sanitizerSHA256: sanitizer.sha256 };
}
export function parseArgs(args) {
  const result = { run: false, root: DEFAULT_ROOT };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--run') result.run = true;
    else if (flag === '--help') result.help = true;
    else if (['--root', '--output', '--playwright-module', '--browser-executable'].includes(flag)) {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Missing option value');
      result[flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = args[++i];
    } else throw new Error('Unknown option: ' + flag);
  }
  return result;
}
async function downloadText(page, selector, output, filename) {
  const pending = page.waitForEvent('download'); await page.locator(selector).click(); const download = await pending;
  const target = path.join(output, filename); await download.saveAs(target);
  return readFile(target, 'utf8');
}
async function svgReady(page, expected) {
  await page.waitForFunction(text => {
    const svg = document.querySelector('#labPreview svg');
    return !!svg && !document.querySelector('#labExportSvg').disabled && svg.textContent.includes(text);
  }, expected, { timeout: 45000 });
  const bounds = await page.locator('#labPreview svg').evaluate(svg => ({ width: svg.getBoundingClientRect().width, height: svg.getBoundingClientRect().height, text: svg.textContent, unsafe: !!svg.querySelector('script,foreignObject,iframe,object,embed') }));
  assert(bounds.width > 20 && bounds.height > 20 && !bounds.unsafe, 'Visible sanitized diagram required');
  return { width: Math.round(bounds.width), height: Math.round(bounds.height) };
}
export async function run(options) {
  if (!options.run) throw new Error('Use --run after the candidate artifact is ready');
  const tempRoot = await realpath(os.tmpdir());
  if (options.output) {
    const parent = await realpath(path.dirname(path.resolve(options.output)));
    if (parent !== tempRoot && !parent.startsWith(tempRoot + path.sep)) throw new Error('QA output must be under the OS temporary directory');
  }
  const output = options.output ? path.resolve(options.output) : await mkdtemp(path.join(os.tmpdir(), 'analyst-renderer-qa-'));
  if (options.output) await mkdir(output, { mode: 0o700, recursive: false });
  // Only private /tmp artifacts, never files under the checkout or canonical stage.
  const actualOutput = await realpath(output);
  if (!actualOutput.startsWith(tempRoot + path.sep)) throw new Error('QA output must be a new directory under the OS temporary directory');
  const playwrightModule = options.playwrightModule || path.join(os.homedir(), 'Library/Application Support/Analyst Lab/qa-browser/node_modules/playwright/index.mjs');
  const { chromium } = await import(pathToFileURL(path.resolve(playwrightModule)));
  const executablePath = options.browserExecutable || process.env.QA_BROWSER_EXECUTABLE || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const local = await makeServer(path.resolve(options.root));
  let browser, context, watchdog; const externalRequests = [], pageErrors = [], checks = [];
  const hashes = {};
  for (const relative of ['frontend/src/plantuml-renderer.js', 'frontend/src/plantuml-worker.js', 'frontend/src/vendor/plantuml/plantuml.js', 'frontend/src/vendor/plantuml/viz-global.js', 'frontend/src/vendor/plantuml/xmldom.js', 'frontend/src/vendor/plantuml/layout-build-proof.json']) hashes[relative] = crypto.createHash('sha256').update(await readFile(path.join(options.root, relative))).digest('hex');
  const report = { scope: 'Real Chrome renderer/UI using synthetic API identity and public briefs', backendPersistenceVerified: false, originalProfilesAccessed: false, modelCalled: false, artifactSHA256: hashes, sanitizerSHA256: local.sanitizerSHA256, accepted: false, checks };
  try {
    browser = await chromium.launch({ executablePath, headless: true, timeout: 20000, args: ['--disable-background-networking', '--disable-component-update', '--no-first-run'] });
    report.browserVersion = browser.version();
    watchdog = setTimeout(() => { void browser.close(); }, 420000);
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'ru-RU', timezoneId: 'Europe/Moscow', acceptDownloads: true, serviceWorkers: 'block' });
    await context.route('**/*', route => {
      if (!allowedRequest(route.request().url(), local.origin)) { externalRequests.push(new URL(route.request().url()).origin); return route.abort('blockedbyclient'); }
      return route.continue();
    });
    await context.addInitScript(() => {
      window.__qaWorkerStats = { created: 0, terminated: 0 };
      const NativeWorker = window.Worker;
      window.Worker = class extends NativeWorker {
        constructor(...args) { super(...args); window.__qaWorkerStats.created++; }
        terminate() { window.__qaWorkerStats.terminated++; return super.terminate(); }
      };
    });
    const page = await context.newPage();
    page.on('pageerror', error => pageErrors.push(error.name + ': ' + error.message.slice(0, 200)));
    const { ARCHITECTURE_PLANTUML_EXAMPLE, ARCHITECTURE_C4_EXAMPLE } = await import(pathToFileURL(path.join(options.root, 'frontend/src/architecture-syntax.js')));
    const stateSource = JSON.stringify({ initial: 'draft', states: [{ id: 'draft', label: 'Новый заказ' }, { id: 'issued', label: 'Выдан', final: true }], transitions: [{ from: 'draft', to: 'issued', event: 'Выдать', guard: 'Код проверен', action: 'Сохранить время' }] }, null, 2);
    const cases = [
      { id: 'sequence', lab: 'sequence', source: '@startuml\nactor "Покупатель" as customer\nparticipant "Каталог" as catalog\ncustomer -> catalog : Найти книгу\ncatalog --> customer : Книга найдена\n@enduml', expected: 'Покупатель' },
      { id: 'architecture', lab: 'architecture', source: ARCHITECTURE_PLANTUML_EXAMPLE, expected: 'Пользователь' },
      { id: 'c4', lab: 'architecture', source: ARCHITECTURE_C4_EXAMPLE, expected: 'Пользователь' },
      { id: 'state', lab: 'state', source: stateSource, expected: 'Новый заказ' },
    ];
    for (const item of cases) for (const theme of ['light', 'dark']) {
      await page.goto(local.origin + '/lab.html?lab=' + item.lab + '&domain=bookstore&level=middle', { waitUntil: 'networkidle', timeout: 30000 });
      await page.locator('#labExercise option').first().waitFor({ state: 'attached' });
      if (await page.locator('#labStart').isVisible()) await page.locator('#labStart').click();
      await page.locator('#labAutoformat').uncheck();
      await page.locator('[data-theme-control]').first().selectOption(theme);
      await page.locator('#labSource').fill(item.source); await page.locator('#labRefresh').click();
      const size = await svgReady(page, item.expected);
      const base = item.id + '-' + theme;
      const svg = await downloadText(page, '#labExportSvg', output, base + '.svg');
      assert.match(svg, /<svg[\s>]/); assert(svg.includes(item.expected)); assert(!/<(?:script|foreignObject|iframe|object|embed)\b/i.test(svg));
      assert.equal(await downloadText(page, '#labExportSource', output, base + (item.lab === 'state' ? '.json' : '.puml')), item.source);
      const answer = JSON.parse(await downloadText(page, '#labExport', output, base + '-answer.json'));
      assert.equal(answer.artifact.source, item.source);
      await page.waitForFunction(source => Object.keys(localStorage).some(key => key.startsWith('sa-lab:v2:') && JSON.parse(localStorage.getItem(key)).artifact.source === source), item.source);
      await page.reload({ waitUntil: 'networkidle' });
      assert.equal(await page.locator('#labSource').inputValue(), item.source); await svgReady(page, item.expected);
      await page.screenshot({ path: path.join(output, base + '.png'), fullPage: false });
      checks.push({ id: base, russianText: true, visibleSvg: size, svgExport: true, sourceExport: true, answerExport: true, localDraftReload: true });
      console.log(JSON.stringify({ status: 'RENDERER_CASE_PASS', id: base }));
    }
    const safety = await page.evaluate(async () => {
      const { cleanSvg } = await import('/__qa__/sanitizer.mjs');
      // These canaries are parsed into a detached XML document and never activated.
      const input = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><g id="safe"/></defs><script type="application/json">{}</script><foreignObject/><g onclick="/* inert QA canary */"/><a href="https://qa.invalid/inert"/><use href="#safe"/><image href="data:image/png;base64,iVBORw0KGgo="/><style>@import "https://qa.invalid/inert.css";</style></svg>';
      const svg = cleanSvg(input); const attrs = [...svg.querySelectorAll('*')].flatMap(el => [...el.attributes].map(attr => [attr.name, attr.value]));
      let malformedRejected = false; try { cleanSvg('<svg><g></svg>'); } catch { malformedRejected = true; }
      return { removedNodes: !svg.querySelector('script,foreignObject,iframe,object,embed'), noHandlers: !attrs.some(([name]) => /^on/i.test(name)), noExternal: !attrs.some(([, value]) => /https?:|javascript:/i.test(value)), fragmentRetained: svg.querySelector('use').getAttribute('href') === '#safe', localPngRetained: svg.querySelector('image').hasAttribute('href'), styleRemoved: !svg.querySelector('style'), malformedRejected };
    });
    assert(Object.values(safety).every(Boolean)); checks.push({ id: 'actual-sanitizer-detached-canaries', ...safety });
    const runtime = await page.evaluate(async () => {
      const { renderPlantUml, disposePlantUml } = await import('/plantuml-renderer.js');
      disposePlantUml(); const before = { ...window.__qaWorkerStats }; let externalRejected = false;
      try { await renderPlantUml('@startuml\n!includeurl https://qa.invalid/inert.puml\n@enduml'); } catch { externalRejected = true; }
      const afterExternal = { ...window.__qaWorkerStats };
      const controller = new AbortController();
      const rendering = renderPlantUml('@startuml\ncomponent "Отмена QA ' + Date.now() + '" as c\n@enduml', { signal: controller.signal });
      const outcome = rendering.then(() => 'completed', error => error.name);
      // Abort an active cold worker, before its Wasm render can complete.
      await new Promise(resolve => setTimeout(resolve, 0)); controller.abort(); const cancelled = await outcome;
      const recovered = await renderPlantUml('@startuml\ncomponent "Восстановление" as c\n@enduml');
      const afterCancel = { ...window.__qaWorkerStats }; disposePlantUml();
      return { externalRejected, externalDidNotCreateWorker: afterExternal.created === before.created, cancelled, workerTerminated: afterCancel.terminated > before.terminated, recoverySvg: recovered.svg.includes('Восстановление') };
    });
    assert(runtime.externalRejected && runtime.externalDidNotCreateWorker && runtime.cancelled === 'AbortError' && runtime.workerTerminated && runtime.recoverySvg);
    checks.push({ id: 'network-denial-cancel-recovery', ...runtime });
    assert.equal(externalRequests.length, 0, 'Renderer attempted an external request');
    assert.deepEqual(pageErrors, [], 'Browser emitted uncaught errors');
    report.accepted = true;
  } catch (error) { report.failureType = error.name; report.failure = error.message.slice(0, 500); }
  finally {
    clearTimeout(watchdog); await context?.close().catch(() => {}); await browser?.close().catch(() => {});
    await new Promise(resolve => local.server.close(resolve));
    report.externalOriginsAttempted = [...new Set(externalRequests)]; report.pageErrors = pageErrors;
    await privateJson(path.join(output, 'renderer-report.json'), report);
  }
  console.log(JSON.stringify({ accepted: report.accepted, checks: checks.length, output }));
  return report.accepted ? 0 : 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help || !options.run) console.log('node scripts/qa/renderer-browser.mjs --run [--root CHECKOUT] [--output NEW_TMP_DIR] [--playwright-module PATH] [--browser-executable PATH]');
    else process.exitCode = await run(options);
  } catch (error) { console.error(JSON.stringify({ accepted: false, failureType: error.name, failure: error.message })); process.exitCode = 1; }
}

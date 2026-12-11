import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, get as httpGet } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { open, access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildFrontend } from '../frontend/build.mjs';
import { renderNginx } from '../configs/nginx/render.mjs';
import { labLoginLocation } from '../backend/legacy/node/server/account-api.js';

const pages = ['index', 'sql', 'api', 'lab', 'interview', 'learning', 'live'];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'analyst-nginx-test-'));
  await mkdir(path.join(directory, 'public/vendor'), { recursive: true });
  for (const page of pages) await writeFile(path.join(directory, `public/${page}.html`), `<!doctype html><title>${page} frontend</title><link rel="stylesheet" href="./style.css"><a href="./interview.html">Navigation</a><script type="module" src="./entry.js"></script>`);
  await writeFile(path.join(directory, 'public/style.css'), 'body { color: purple; }');
  await writeFile(path.join(directory, 'public/entry.js'), `import './dependency.js';\nnew Worker(new URL('./worker.js', import.meta.url));\nconst filler = '${'long-source-text-'.repeat(1000)}';`);
  await writeFile(path.join(directory, 'public/dependency.js'), 'export const value = 42;');
  await writeFile(path.join(directory, 'public/worker.js'), "import './dependency.js';");
  await writeFile(path.join(directory, 'public/embedded-session.js'), "css.href = './style.css'; link.href = './interview.html';");
  await writeFile(path.join(directory, 'public/vendor/test.wasm'), Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  await mkdir(path.join(directory, 'server')); await writeFile(path.join(directory, 'server/private.js'), 'THIS MUST NOT BE PUBLISHED');
  return directory;
}

test('static build fingerprints the complete module/worker graph, preserves links and keeps two previous versions', async t => {
  const directory = await fixture(); t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await buildFrontend({ projectRoot: directory });
  const html = await readFile(path.join(first.outDir, 'api.html'), 'utf8');
  assert.ok(html.includes(`${first.assetPrefix}/entry.js`));
  assert.ok(html.includes(`${first.assetPrefix}/style.css`));
  assert.ok(html.includes('href="./interview.html"'));
  await assert.rejects(access(path.join(first.outDir, 'assets', first.buildId, 'api.html')));
  assert.equal(await readFile(path.join(first.outDir, 'assets', first.buildId, 'entry.js'), 'utf8'), await readFile(path.join(directory, 'public/entry.js'), 'utf8'));
  assert.ok((await readFile(path.join(first.outDir, 'assets', first.buildId, 'embedded-session.js'), 'utf8')).includes(`css.href = '${first.assetPrefix}/style.css'`));
  assert.ok((await readFile(path.join(first.outDir, 'embedded-session.js'), 'utf8')).includes("link.href = './interview.html'"));
  await assert.rejects(access(path.join(first.outDir, 'server/private.js')));
  const again = await buildFrontend({ projectRoot: directory }); assert.equal(again.buildId, first.buildId);
  await writeFile(path.join(directory, 'public/dependency.js'), 'export const value = 43;');
  const second = await buildFrontend({ projectRoot: directory }); assert.notEqual(second.buildId, first.buildId);
  await writeFile(path.join(directory, 'public/dependency.js'), 'export const value = 44;');
  const third = await buildFrontend({ projectRoot: directory });
  assert.equal(third.retainedPreviousBuilds, 2);
  for (const build of [first, second, third]) await access(path.join(third.outDir, 'assets', build.buildId, 'worker.js'));
  assert.equal((await readdir(path.join(third.outDir, 'assets'))).length, 3);
});

test('failed static build leaves the last usable release intact', async t => {
  const directory = await fixture(); t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await buildFrontend({ projectRoot: directory });
  const before = await readFile(path.join(first.outDir, 'index.html'));
  await rm(path.join(directory, 'public/learning.html'));
  await assert.rejects(buildFrontend({ projectRoot: directory }), /learning\.html/);
  assert.deepEqual(await readFile(path.join(first.outDir, 'index.html')), before);
  assert.deepEqual((await readdir(path.dirname(first.outDir))).filter(name => name.startsWith('.dist-stage-')), []);
  await assert.rejects(buildFrontend({ projectRoot: directory, outDir: path.join(tmpdir(), 'outside-project-output') }), /внутри проекта/);
});

test('nginx rendering rejects configuration injection and isolates its runtime prefix', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'analyst-nginx-config-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const result = await renderNginx({ projectRoot: directory, upstream: '127.0.0.1:3001', port: 8080 });
  const config = await readFile(result.configPath, 'utf8');
  assert.ok(config.includes('listen 127.0.0.1:8080;')); assert.ok(config.includes('root "' + path.join(directory, 'frontend/dist') + '";'));
  const headers = await readFile(path.join(result.prefix, 'security-headers.conf'), 'utf8');
  assert.ok(headers.includes('frame-ancestors')); assert.ok(!headers.includes('default-src'));
  await access(path.join(result.prefix, 'runtime/client_body')); await access(path.join(result.prefix, 'security-headers.conf'));
  await assert.rejects(renderNginx({ projectRoot: directory, upstream: '127.0.0.1:3001; include /tmp/evil;' }), /Upstream/);
  await assert.rejects(renderNginx({ projectRoot: directory, host: '0.0.0.0; malicious' }), /IP/);
  await assert.rejects(renderNginx({ projectRoot: directory, port: '8080;malicious' }), /Порт/);
});

async function nginxBinary() {
  for (const candidate of [process.env.NGINX_BINARY, '/opt/homebrew/bin/nginx', '/usr/local/bin/nginx', '/usr/sbin/nginx', '/usr/bin/nginx'].filter(Boolean)) { try { await access(candidate); return candidate; } catch { /* Try the next installation path. */ } }
  return null;
}

test('native nginx serves the HTML API Lab and versioned static assets, forwards API safely and never caches private responses', async t => {
  const binary = await nginxBinary(); if (!binary) { t.skip('Для интеграционной проверки нужен установленный nginx.'); return; }
  const directory = await fixture(); t.after(() => rm(directory, { recursive: true, force: true }));
  const requests = [], backend = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: request.method, url: request.url, body, headers: request.headers });
    const url = new URL(request.url, 'http://backend');
    if (url.pathname === '/api/account/lab-access') {
      const authenticated = request.headers.cookie === 'analyst_session=lab-test';
      response.writeHead(authenticated ? 204 : 401, { 'Cache-Control': 'private, no-store', ...(!authenticated ? { 'X-Lab-Login': labLoginLocation(request.headers['x-original-uri']) } : {}) });
      response.end(); return;
    }
    const status = url.pathname.endsWith('/not-there') ? 404 : Number(url.searchParams.get('status') || 200);
    response.writeHead(request.headers['if-none-match'] ? 304 : status, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600', ETag: '"private-upstream"', 'Last-Modified': new Date(0).toUTCString(), 'Set-Cookie': 'example=1; HttpOnly; SameSite=Lax', ...(status === 429 ? { 'Retry-After': '37' } : {}) });
    response.end(JSON.stringify({ method: request.method, url: request.url, body, cookie: request.headers.cookie || '', padding: 'x'.repeat(2000), error: status === 200 ? undefined : 'upstream error' }));
  });
  try { await new Promise((resolve, reject) => { backend.once('error', reject); backend.listen(0, '127.0.0.1', resolve); }); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('Среда не разрешает открывать локальный порт.'); return; } throw error; }
  t.after(() => new Promise(resolve => { backend.closeAllConnections(); backend.close(resolve); }));
  const reservation = createServer(); await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve)); const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const build = await buildFrontend({ projectRoot: directory }), config = await renderNginx({ projectRoot: directory, upstream: '127.0.0.1:' + backend.address().port, port });
  // Linux Node socketpairs cannot be reopened through /dev/stdout. A real
  // owned file FD preserves the generated production access-log configuration.
  const accessLogPath = path.join(config.prefix, 'native-access.log');
  const stdout = await open(accessLogPath, 'ax', 0o600);
  let child;
  try { child = spawn(binary, ['-e', 'stderr', '-p', config.prefix + '/', '-c', config.configPath, '-g', 'daemon off;'], { stdio: ['ignore', stdout.fd, 'pipe'] }); }
  finally { await stdout.close(); }
  let errors = ''; child.stderr.on('data', chunk => { errors += chunk.toString(); });
  t.after(async () => { if (child.exitCode == null) { child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 2000); timer.unref(); await once(child, 'exit'); clearTimeout(timer); } });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt++) { try { if ((await fetch(base + '/healthz')).ok) { ready = true; break; } } catch { /* Wait for the owned nginx process. */ } if (child.exitCode != null) break; await pause(100); }
  if (!ready && /Operation not permitted/.test(errors)) { t.skip('Для запуска nginx среде нужен доступ к системным параметрам.'); return; }
  assert.ok(ready, 'nginx не запустился: ' + errors);
  for (const route of ['/learning', '/learning.html']) { const response = await fetch(base + route); assert.equal(response.status, 200, route); assert.match(response.headers.get('content-type'), /text\/html/); assert.equal(response.headers.get('cache-control'), 'no-store'); }
  assert.equal(requests.length, 0, 'public learning HTML must not require authentication');
  const labPages = ['/', '/index.html', '/sql', '/sql.html', '/api', '/api.html', '/lab', '/lab.html'];
  for (const route of labPages) {
    const response = await fetch(base + route, { redirect: 'manual' });
    assert.equal(response.status, 302, route); assert.equal(new URL(response.headers.get('location'), base).searchParams.get('returnTo'), route);
    assert.equal(response.headers.get('cache-control'), 'no-store'); assert.doesNotMatch(await response.text(), /frontend<\/title>/);
  }
  for (const route of labPages) { const response = await fetch(base + route, { headers: { Cookie: 'analyst_session=lab-test' } }); assert.equal(response.status, 200, route); assert.match(response.headers.get('content-type'), /text\/html/); assert.equal(response.headers.get('cache-control'), 'no-store'); }
  for (const route of ['/interview','/interview.html','/live','/live.html']) { const shell=await fetch(base+route); assert.equal(shell.status,200,'public capability bootstrap shell '+route); }
  assert.ok(requests.every(request => request.url === '/api/account/lab-access'), 'HTML authorization must call only the lab-access endpoint');
  const roomRoute = '/sql.html?room=abc-123&domain=booking&extra=a%2Bb';
  const roomRedirect = await fetch(base + roomRoute, { redirect: 'manual', headers: { Authorization: 'Bearer guest-link-only', 'X-Original-URI': 'https://attacker.example/' } });
  assert.equal(roomRedirect.status, 302); assert.equal(new URL(roomRedirect.headers.get('location'), base).searchParams.get('returnTo'), roomRoute);
  assert.equal(requests.at(-1).headers['x-original-uri'], roomRoute, 'nginx must replace a client-forged original URI');
  assert.equal((await fetch(base + roomRoute, { headers: { Cookie: 'analyst_session=lab-test' } })).status, 200);
  const longRoute = '/sql?value=' + '='.repeat(4000);
  const longRedirect = await fetch(base + longRoute, { redirect: 'manual' });
  assert.equal(longRedirect.status, 302); assert.equal(new URL(longRedirect.headers.get('location'), base).searchParams.get('returnTo'), longRoute);
  assert.equal((await fetch(base + '/_lab_auth', { redirect: 'manual' })).status, 404, 'the auth subrequest location is internal');
  const unknown = await fetch(base + '/api/unknown-route'); assert.equal(unknown.status, 404); assert.ok((await unknown.json()).error); assert.equal(unknown.headers.get('cache-control'), 'private, no-store');
  const css = await fetch(base + '/style.css', { headers: { 'Accept-Encoding': 'identity' } }); const etag = css.headers.get('etag');
  assert.ok(etag); assert.equal(css.headers.get('cache-control'), 'no-cache, must-revalidate');
  const conditional = await fetch(base + '/style.css', { headers: { 'Accept-Encoding': 'identity', 'If-None-Match': etag } }); assert.equal(conditional.status, 304);
  const immutable = await fetch(base + build.assetPrefix + '/entry.js', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(immutable.headers.get('cache-control'), 'public, max-age=31536000, immutable'); assert.equal(immutable.headers.get('content-encoding'), 'gzip'); assert.match(immutable.headers.get('vary'), /Accept-Encoding/);
  const wasm = await fetch(base + build.assetPrefix + '/vendor/test.wasm'); assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  for (const cookie of ['analyst_session=one', 'analyst_session=two']) {
    const response = await fetch(base + '/api/account/me', { headers: { Cookie: cookie, Authorization: 'Bearer example', 'X-Forwarded-For': '203.0.113.99', 'CF-Connecting-IP': '203.0.113.99', 'If-None-Match': '"private-upstream"', 'Accept-Encoding': 'gzip' } });
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'private, no-store'); assert.equal(response.headers.get('etag'), null); assert.equal(response.headers.get('last-modified'), null); assert.ok(response.headers.get('set-cookie'));
    assert.equal((await response.json()).cookie, cookie);
    assert.equal(response.headers.get('content-encoding'), null, 'private API is not dynamically compressed');
    const received = requests.at(-1).headers; assert.equal(received['x-forwarded-for'], '127.0.0.1'); assert.equal(received['cf-connecting-ip'], undefined); assert.equal(received['if-none-match'], undefined); assert.equal(received.authorization, 'Bearer example');
  }
  for (const route of ['/api/learning', '/api/interviews', '/api/live/rooms/example']) { const response = await fetch(base + route); assert.equal(response.status, 200); assert.equal((await response.json()).url, route); }
  const packageId = 'school-proxy-sensitive-package-v1';
  const packageBody = JSON.stringify({ schemaVersion: 1, packageId: 'school-proxy', domains: [], exercises: [] });
  const archiveBody = JSON.stringify({ archived: true, expectedVersion: 1 });
  const catalogRoutes = [
    ['GET', '/api/catalog', undefined, '/api/catalog'],
    ['GET', '/api/catalog/imports', undefined, '/api/catalog/imports'],
    ['POST', '/api/catalog/imports/validate', packageBody, '/api/catalog/imports/validate'],
    ['POST', '/api/catalog/imports', packageBody, '/api/catalog/imports'],
    ['GET', '/api/catalog/imports/template?format=xlsx', undefined, '/api/catalog/imports/template'],
    ['PATCH', '/api/catalog/imports/' + packageId, archiveBody, '/api/catalog/imports/{id}'],
  ];
  for (const [method, route, body] of catalogRoutes) {
    const before = requests.length;
    const response = await fetch(base + route, { method, headers: { Cookie: 'analyst_session=catalog-admin', ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body } : {}) });
    assert.equal(response.status, 200, method + ' ' + route);
    const received = await response.json();
    assert.equal(received.url, route, 'catalog proxy preserves path and query');
    assert.equal(received.method, method, 'catalog proxy preserves method');
    assert.equal(received.body, body || '', 'catalog proxy preserves JSON body');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(requests.length, before + 1, 'catalog route reaches upstream exactly once');
    assert.equal(requests.at(-1).headers.cookie, 'analyst_session=catalog-admin');
  }
  const beforeCatalogue = requests.length;
  const catalogue = await fetch(base + '/api/catalogue');
  assert.equal(catalogue.status, 404, 'catalog prefix requires a path boundary');
  assert.ok((await catalogue.json()).error);
  assert.equal(requests.length, beforeCatalogue, 'lookalike catalog path never reaches upstream');
  await pause(50);
  const logs = await readFile(accessLogPath, 'utf8');
  const catalogLogs = logs.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)).filter(entry => entry.path.startsWith('/api/catalog'));
  for (const [, , , normalized] of catalogRoutes) assert.ok(catalogLogs.some(entry => entry.path === normalized), 'catalog access log records ' + normalized);
  assert.ok(!logs.includes(packageId), 'catalog logs never include the package identifier');
  for (const status of [401, 403, 429]) { const response = await fetch(base + '/api/account/me?status=' + status); assert.equal(response.status, status); assert.equal(response.headers.get('cache-control'), 'private, no-store'); assert.equal(response.headers.get('etag'), null); if (status === 429) assert.equal(response.headers.get('retry-after'), '37'); }
  const missing = await fetch(base + '/api/interviews/not-there'); assert.equal(missing.status, 404); assert.equal((await missing.json()).error, 'upstream error');
  for (const route of ['/server/private.js', '/backend/server.mjs', '/package.json', '/.env', '/unknown.html', '/backend/app/core/config.py', '/backend/data/catalog.json', '/configs/compose.yml']) assert.equal((await fetch(base + route)).status, 404, route);
  const oversized = await fetch(base + '/api/account/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(1_200_000) });
  assert.equal(oversized.status, 413); assert.match(oversized.headers.get('content-type'), /application\/json/, 'nginx must return JSON for API body-size errors'); assert.ok((await oversized.json()).error); assert.equal(oversized.headers.get('cache-control'), 'private, no-store');
  assert.equal(oversized.headers.get('x-content-type-options'), 'nosniff'); assert.match(oversized.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  const flood = await Promise.all(Array.from({ length: 60 }, async () => { const response = await fetch(base + '/api/account/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); return { status: response.status, headers: response.headers, text: await response.text() }; }));
  const limited = flood.filter(result => result.status === 429); assert.ok(limited.length > 0, 'coarse nginx flood limit should activate');
  for (const result of limited) { assert.ok(JSON.parse(result.text).error); assert.equal(result.headers.get('retry-after'), '1'); assert.equal(result.headers.get('cache-control'), 'private, no-store'); assert.equal(result.headers.get('x-content-type-options'), 'nosniff'); }
  await new Promise(resolve => { backend.closeAllConnections(); backend.close(resolve); });
  const unavailable = await fetch(base + '/api/learning'); assert.equal(unavailable.status, 502); assert.ok((await unavailable.json()).error); assert.equal(unavailable.headers.get('cache-control'), 'private, no-store');
  const unavailableLab = await fetch(base + '/sql', { redirect: 'manual' }); assert.ok(unavailableLab.status >= 500, 'an unavailable auth backend must fail closed'); assert.doesNotMatch(await unavailableLab.text(), /interview frontend/);
});

test('native nginx compresses only the trusted PGlite data bundle without changing bytes, MIME, caching or private routes', async t => {
  const binary = await nginxBinary(); if (!binary) { t.skip('Для интеграционной проверки нужен установленный nginx.'); return; }
  const directory = await fixture(); t.after(() => rm(directory, { recursive: true, force: true }));
  const data = await readFile(new URL('../frontend/src/vendor/pglite/pglite.data', import.meta.url));
  assert.ok(data.length > 1_000_000, 'exercise the actual vendored PostgreSQL data bundle');
  await mkdir(path.join(directory, 'public/vendor/pglite'), { recursive: true });
  await writeFile(path.join(directory, 'public/vendor/pglite/pglite.data'), data);
  const ordinaryBinary = Buffer.from('another binary asset\n'.repeat(100));
  await writeFile(path.join(directory, 'public/vendor/pglite/other.data'), ordinaryBinary);
  const calls = [];
  const backend = createServer((request, response) => {
    calls.push(request.url);
    const auth = request.url === '/api/account/lab-access';
    response.writeHead(401, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store', ...(auth ? { 'X-Lab-Login': labLoginLocation(request.headers['x-original-uri']) } : {}) });
    response.end(ordinaryBinary);
  });
  try { await new Promise((resolve, reject) => { backend.once('error', reject); backend.listen(0, '127.0.0.1', resolve); }); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('Среда не разрешает открывать локальный порт.'); return; } throw error; }
  t.after(() => new Promise(resolve => { backend.closeAllConnections(); backend.close(resolve); }));
  const reservation = createServer(); await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve)); const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const build = await buildFrontend({ projectRoot: directory });
  const config = await renderNginx({ projectRoot: directory, upstream: '127.0.0.1:' + backend.address().port, port });
  const stdout = await open(path.join(config.prefix, 'native-access.log'), 'ax', 0o600);
  let child;
  try { child = spawn(binary, ['-e', 'stderr', '-p', config.prefix + '/', '-c', config.configPath, '-g', 'daemon off;'], { stdio: ['ignore', stdout.fd, 'pipe'] }); }
  finally { await stdout.close(); }
  let errors = ''; child.stderr.on('data', chunk => { errors += chunk.toString(); });
  t.after(async () => { if (child.exitCode == null) { child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 2000); timer.unref(); await once(child, 'exit'); clearTimeout(timer); } });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt++) { try { if ((await fetch(base + '/healthz')).ok) { ready = true; break; } } catch { /* Wait for the owned nginx process. */ } if (child.exitCode != null) break; await pause(100); }
  if (!ready && /Operation not permitted/.test(errors)) { t.skip('Для запуска nginx среде нужен доступ к системным параметрам.'); return; }
  assert.ok(ready, 'nginx не запустился: ' + errors);
  // Unlike fetch, node:http preserves the gzip bytes received on the wire.
  const raw = (route, encoding = 'gzip') => new Promise((resolve, reject) => {
    httpGet(base + route, { agent: false, headers: { 'Accept-Encoding': encoding } }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
  for (const [prefix, cache] of [['', 'no-cache, must-revalidate'], [build.assetPrefix, 'public, max-age=31536000, immutable']]) {
    const route = prefix + '/vendor/pglite/pglite.data';
    const gzip = await raw(route), identity = await raw(route, 'identity');
    assert.equal(gzip.status, 200); assert.equal(identity.status, 200);
    assert.equal(gzip.headers['content-type'], 'application/octet-stream');
    assert.equal(identity.headers['content-type'], 'application/octet-stream');
    assert.equal(gzip.headers['content-encoding'], 'gzip'); assert.equal(identity.headers['content-encoding'], undefined);
    assert.match(gzip.headers.vary, /Accept-Encoding/);
    assert.deepEqual(gunzipSync(gzip.body), data, 'compressed transfer decodes to the exact original bundle');
    assert.deepEqual(identity.body, data, 'identity transfer preserves the exact original bundle');
    assert.ok(gzip.body.length < data.length / 2, 'the real bundle must transfer at least 50% fewer bytes');
    for (const response of [gzip, identity]) {
      assert.equal(response.headers['cache-control'], cache);
      assert.equal(response.headers['x-content-type-options'], 'nosniff');
      assert.equal(response.headers['referrer-policy'], 'no-referrer');
      assert.equal(response.headers['x-frame-options'], 'SAMEORIGIN');
      assert.equal(response.headers['content-security-policy'], "frame-ancestors 'self'");
      assert.equal(response.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
    }
    const other = await raw(prefix + '/vendor/pglite/other.data');
    assert.equal(other.status, 200); assert.equal(other.headers['content-type'], 'application/octet-stream');
    assert.equal(other.headers['content-encoding'], undefined, 'gzip is not enabled for arbitrary octet-stream assets');
    assert.deepEqual(other.body, ordinaryBinary);
  }
  assert.deepEqual(calls, [], 'public bundle transfers must not call or cache an authentication endpoint');
  const privateResponse = await raw('/api/account/pglite.data');
  assert.equal(privateResponse.status, 401); assert.equal(privateResponse.headers['cache-control'], 'private, no-store');
  assert.equal(privateResponse.headers['content-encoding'], undefined, 'private API compression remains disabled');
  assert.deepEqual(privateResponse.body, ordinaryBinary); assert.deepEqual(calls, ['/api/account/pglite.data']);
  const restrictedLab = await raw('/sql');
  assert.equal(restrictedLab.status, 302); assert.equal(restrictedLab.headers['cache-control'], 'no-store');
  assert.ok(calls.includes('/api/account/lab-access'), 'SQL HTML still requires account authorization');
  assert.equal((await raw('/_media/vendor/pglite/pglite.data')).status, 404, 'the internal media route remains inaccessible');
  assert.equal((await raw(build.assetPrefix + '/vendor/pglite/missing.data')).status, 404, 'missing assets never fall back to HTML or an API');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open, access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderNginx } from '../configs/nginx/render.mjs';

const relayToken = 'n'.repeat(43); // Synthetic fixture, never an installation credential.
const forwarded = {
  Host: 'analyst-lab.ru', 'X-Forwarded-For': '198.51.100.10', 'X-Forwarded-Proto': 'http',
  Forwarded: 'for=203.0.113.50;proto=http', 'CF-Connecting-IP': '203.0.113.51', 'True-Client-IP': '203.0.113.52',
  'X-Analyst-HTML-Gate': 'untrusted-client-value', Authorization: 'Bearer fixture-only', Cookie: 'analyst_session=fixture-only',
};

function requestHttp(url, headers) {
  // Native HTTP lets this owned fixture supply Host; fetch may normalize it.
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { headers }, incoming => {
      const chunks = []; incoming.on('data', chunk => chunks.push(chunk));
      incoming.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({ status: incoming.statusCode, text: async () => body, json: async () => JSON.parse(body) });
      });
      incoming.on('error', reject);
    });
    outgoing.on('error', reject); outgoing.end();
  });
}
async function nginxBinary() {
  for (const candidate of [process.env.NGINX_BINARY, '/opt/homebrew/bin/nginx', '/usr/local/bin/nginx', '/usr/sbin/nginx', '/usr/bin/nginx'].filter(Boolean)) {
    try { await access(candidate); return candidate; } catch { /* Try the next known native installation. */ }
  }
  return null;
}
async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return server.address().port;
}
async function fixture(t, edgeProxyIp) {
  const binary = await nginxBinary();
  if (!binary) { t.skip('Для интеграционной проверки нужен установленный nginx.'); return null; }
  const root = await mkdtemp(path.join(tmpdir(), 'analyst-public-ingress-'));
  const requests = [], backend = createServer((request, response) => {
    requests.push({ path: request.url, method: request.method, headers: request.headers });
    const auth = request.url === '/api/account/lab-access' || /\/(?:shell-access)\?/.test(request.url);
    response.writeHead(auth ? 204 : 200, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' });
    response.end(auth ? undefined : JSON.stringify({ headers: request.headers }));
  });
  let child;
  t.after(async () => {
    if (child && child.exitCode == null) {
      child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 2000); timer.unref();
      await once(child, 'exit'); clearTimeout(timer);
    }
    if (backend.listening) { backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
    await rm(root, { recursive: true, force: true });
  });
  let upstreamPort;
  try { upstreamPort = await listen(backend); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('Среда не разрешает открывать локальный порт.'); return null; } throw error; }
  const reservation = createServer(), port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  await mkdir(path.join(root, 'frontend/dist'), { recursive: true });
  for (const page of ['index', 'sql', 'api', 'lab', 'interview', 'learning', 'live']) await writeFile(path.join(root, `frontend/dist/${page}.html`), `<!doctype html><title>${page} fixture</title>`);
  const config = await renderNginx({ projectRoot: root, upstream: `127.0.0.1:${upstreamPort}`, port, edgeProxyIp, mediaEndpoint: 'http://127.0.0.1:9', mediaRelayToken: relayToken });
  // On Linux Node's 'pipe' is a socketpair, which nginx cannot reopen as
  // /dev/stdout. Give it a real owned file FD while keeping production logging.
  const stdout = await open(path.join(config.prefix, 'native-access.log'), 'ax', 0o600);
  try { child = spawn(binary, ['-e', 'stderr', '-p', config.prefix + '/', '-c', config.configPath, '-g', 'daemon off;'], { stdio: ['ignore', stdout.fd, 'pipe'] }); }
  finally { await stdout.close(); }
  let errors = ''; child.stderr.on('data', chunk => { errors += chunk.toString(); });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    try { if ((await fetch(base + '/healthz')).ok) { ready = true; break; } } catch { /* Wait for this owned process only. */ }
    if (child.exitCode != null) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (!ready && /Operation not permitted/.test(errors)) { t.skip('Для запуска nginx среде нужен доступ к системным параметрам.'); return null; }
  assert.ok(ready, 'nginx не запустился: ' + errors);
  return { base, requests, config };
}
function headersAreSanitized(headers, client, protocol) {
  assert.equal(headers['x-forwarded-for'], client);
  assert.equal(headers['x-forwarded-proto'], protocol);
  assert.equal(headers.host, 'analyst-lab.ru');
  assert.equal(headers['x-forwarded-host'], 'analyst-lab.ru');
  for (const name of ['forwarded', 'cf-connecting-ip', 'true-client-ip']) assert.equal(headers[name], undefined, name);
}

test('public ingress accepts a client address only from its exact configured edge peer', async t => {
  const value = await fixture(t, '127.0.0.1'); if (!value) return;
  const response = await requestHttp(value.base + '/api/account/me', forwarded);
  assert.equal(response.status, 200);
  const { headers } = await response.json();
  headersAreSanitized(headers, '198.51.100.10', 'https');
  assert.equal(headers['x-analyst-html-gate'], undefined, 'ordinary API must erase a client-supplied internal gate header');
  assert.equal(headers['x-analyst-media-relay'], relayToken, 'the trusted fixture relay token replaces client input');
});

test('an untrusted direct peer cannot replace its address or HTTPS protocol with supplied forwarded headers', async t => {
  const value = await fixture(t, '192.0.2.1'); if (!value) return;
  const response = await requestHttp(value.base + '/api/account/me', forwarded);
  assert.equal(response.status, 200);
  headersAreSanitized((await response.json()).headers, '127.0.0.1', 'https');
});

test('private ingress keeps its original HTTP and direct-address policy when no edge is configured', async t => {
  const value = await fixture(t, ''); if (!value) return;
  const response = await requestHttp(value.base + '/api/account/me', forwarded);
  assert.equal(response.status, 200);
  headersAreSanitized((await response.json()).headers, '127.0.0.1', 'http');
});

test('HTML authorization and both guest shell routes retain the canonical forwarded client and protocol', async t => {
  const value = await fixture(t, '127.0.0.1'); if (!value) return;
  const room = '00000000-0000-4000-8000-000000000001';
  for (const [route, upstream] of [
    ['/sql', '/api/account/lab-access'],
    [`/guest-lab/${room}/sql`, `/api/interviews/${room}/shell-access?lab=sql`],
    [`/guest-live/${room}/er`, `/api/live/rooms/${room}/shell-access?lab=er`],
  ]) {
    const response = await requestHttp(value.base + route, forwarded);
    assert.equal(response.status, 200, route); assert.match(await response.text(), /fixture/);
    const request = value.requests.at(-1);
    assert.equal(request.path, upstream);
    assert.equal(request.method, 'GET');
    headersAreSanitized(request.headers, '198.51.100.10', 'https');
    if (route.startsWith('/guest-')) {
      assert.equal(request.headers['x-analyst-html-gate'], relayToken, 'guest authorization replaces a forged internal gate value');
      assert.equal(request.headers.authorization, undefined, 'guest HTML authorization uses its scoped cookie, not an arbitrary bearer header');
    }
  }
});

test('rendered build templates retain relay placeholders and reject broad or injected proxy trust', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'analyst-public-ingress-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = await renderNginx({ projectRoot: root, edgeProxyIp: '127.0.0.1', mediaRelayToken: relayToken });
  for (const name of ['proxy-api.conf', 'guest-shell-auth-proxy.conf']) {
    const template = await readFile(path.join(config.prefix, name + '.template'), 'utf8');
    assert.ok(template.includes('__MEDIA_RELAY_TOKEN__'));
    assert.ok(!template.includes(relayToken));
    assert.ok(template.includes('proxy_set_header X-Forwarded-Proto https;'));
    assert.equal((await stat(path.join(config.prefix, name + '.template'))).mode & 0o777, 0o600);
    assert.equal((await stat(path.join(config.prefix, name))).mode & 0o777, 0o600);
  }
  const before = await readFile(config.configPath);
  for (const edgeProxyIp of ['0.0.0.0/0', '127.0.0.0/8', 'trusted.example', '127.0.0.1; include /tmp/x;', '127.0.0.1\nserver{}']) {
    await assert.rejects(renderNginx({ projectRoot: root, edgeProxyIp }), /exact IP/);
    assert.deepEqual(await readFile(config.configPath), before, 'failed input cannot replace the last usable config');
  }
});

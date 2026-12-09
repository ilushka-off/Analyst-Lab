import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { access, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { renderNginx } from '../configs/nginx/render.mjs';

test('nginx media relay remains private, strips credentials and sends one disposition with ranges', async t => {
  let binary;
  for (const candidate of ['/opt/homebrew/bin/nginx', '/usr/sbin/nginx', '/usr/local/bin/nginx']) {
    try { await access(candidate); binary = candidate; break; } catch {}
  }
  assert.ok(binary, 'nginx must be installed for media integration checks');
  const directory = await mkdtemp(path.join(tmpdir(), 'analyst-media-nginx-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const token = 'qa_'.padEnd(43, 'x'), data = Buffer.from('0123456789-file');
  const requests = [], objects = [];
  const storage = createServer((req, res) => {
    objects.push({ url: req.url, headers: req.headers });
    const partial = req.headers.range === 'bytes=0-4';
    res.writeHead(partial ? 206 : 200, {
      'Content-Type': 'application/pdf', 'Content-Length': partial ? 5 : data.length,
      'Content-Disposition': 'inline; filename="test.pdf"', 'Cache-Control': 'public, max-age=999',
      'ETag': '"private-object"', 'x-amz-version-id': 'private-version',
      ...(partial ? { 'Content-Range': `bytes 0-4/${data.length}` } : {}),
    });
    res.end(partial ? data.subarray(0, 5) : data);
  }).listen(0, '127.0.0.1');
  await once(storage, 'listening'); t.after(() => { storage.closeAllConnections(); return new Promise(resolve => storage.close(resolve)); });
  const api = createServer((req, res) => {
    requests.push(req.headers);
    if (req.headers['x-analyst-media-relay'] !== token) { res.writeHead(403); res.end(); return; }
    res.writeHead(200, { 'X-Accel-Redirect': '/_media/bucket/file?X-Amz-Signature=private',
      'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="test.pdf"' });
    res.end();
  }).listen(0, '127.0.0.1');
  await once(api, 'listening'); t.after(() => { api.closeAllConnections(); return new Promise(resolve => api.close(resolve)); });
  const allocator = createServer().listen(0, '127.0.0.1'); await once(allocator, 'listening');
  const port = allocator.address().port; await new Promise(resolve => allocator.close(resolve));
  const config = await renderNginx({ projectRoot: directory, upstream: `127.0.0.1:${api.address().port}`,
    mediaEndpoint: `http://127.0.0.1:${storage.address().port}`, mediaRelayToken: token, port });
  assert.equal((await stat(path.join(config.prefix, 'proxy-api.conf'))).mode & 0o777, 0o600);
  const nginx = spawn(binary, ['-p', config.prefix + '/', '-c', config.configPath, '-e', 'stderr', '-g', 'daemon off;'], { stdio: 'ignore' });
  t.after(async () => { if (nginx.exitCode === null) { nginx.kill('SIGTERM'); await once(nginx, 'exit'); } });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let n = 0; n < 100; n++) {
    try { ready = (await fetch(base + '/healthz')).status === 200; if (ready) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(ready, 'nginx started');
  const headers = { Cookie: 'analyst_session=example', Authorization: 'Bearer example', 'X-Analyst-Media-Relay': 'forged' };
  const response = await fetch(base + '/api/media/asset/content', { headers });
  assert.equal(response.status, 200); assert.deepEqual(Buffer.from(await response.arrayBuffer()), data);
  assert.equal(response.headers.get('content-disposition'), 'inline; filename="test.pdf"');
  assert.match(response.headers.get('cache-control'), /private, no-store/);
  assert.match(response.headers.get('content-security-policy'), /sandbox/);
  for (const key of ['x-accel-redirect', 'location', 'etag', 'x-amz-version-id']) assert.equal(response.headers.get(key), null, key);
  assert.equal(requests[0]['x-analyst-media-relay'], token);
  assert.equal(objects[0].headers.cookie, undefined); assert.equal(objects[0].headers.authorization, undefined);
  const part = await fetch(base + '/api/media/asset/content', { headers: { ...headers, Range: 'bytes=0-4' } });
  assert.equal(part.status, 206); assert.equal(await part.text(), '01234');
  const conditional = await fetch(base + '/api/media/asset/content', { headers: { ...headers, Range: 'bytes=0-4', 'If-Range': 'unknown' } });
  assert.equal(conditional.status, 200); assert.equal(await conditional.text(), data.toString());
  assert.equal((await fetch(base + '/_media/bucket/file?X-Amz-Signature=private')).status, 404);
});

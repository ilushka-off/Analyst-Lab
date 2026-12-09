import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { readFileSync } from 'node:fs';

const origin = new URL(process.env.CLASSIC_ORIGIN || 'http://localhost:8080');
const localName = origin.hostname.endsWith('.localhost');
if ((!['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) && !localName) || !['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('This check requires a local HTTP(S) origin without a path or credentials.');
if (origin.protocol === 'https:' && !process.env.CLASSIC_CA_FILE) throw new Error('HTTPS checks require an explicit CLASSIC_CA_FILE; certificate verification cannot be disabled.');
const transport = origin.protocol === 'https:' ? httpsRequest : httpRequest;
const tls = origin.protocol === 'https:' ? { ca: readFileSync(process.env.CLASSIC_CA_FILE), rejectUnauthorized: true } : {};
// Reserved .localhost names always connect to loopback; TLS still verifies the
// original URL hostname/SNI against the explicitly supplied CA certificate.
const lookup = localName ? (_host, options, done) => options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4) : undefined;
function raw(path, headers = {}, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(path, origin);
    assert.equal(target.origin, origin.origin, 'Checks must stay on the selected local origin');
    const req = transport(target, { headers, method, timeout: 5000, lookup, ...tls }, res => {
      const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > 4000000) { req.destroy(new Error('Unexpectedly large response.')); return; } chunks.push(chunk); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, challengeCount: res.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'www-authenticate').length, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Local server timeout.'))); req.on('error', reject); req.end(body);
  });
}
const page = await raw('/learning');
assert.equal(page.status, 200); assert.match(page.headers['cache-control'] || '', /no-cache|no-store/);
const asset = page.body.toString().match(/(?:src|href)=["'](\/assets\/[a-f0-9]+\/learning-app\.js)["']/)?.[1];
assert.ok(asset, 'HTML must reference the fingerprinted frontend build');
const full = await raw(asset);
assert.equal(full.status, 200); assert.match(full.headers['cache-control'] || '', /immutable/); assert.ok(full.headers.etag);
const reused = await raw(asset, { 'If-None-Match': full.headers.etag });
assert.equal(reused.status, 304); assert.equal(reused.body.length, 0);
const compressed = await raw(asset, { 'Accept-Encoding': 'gzip' });
assert.equal(compressed.headers['content-encoding'], 'gzip'); assert.ok(compressed.body.length < full.body.length);
const account = await raw('/api/account/me');
assert.equal(account.status, 401);
assert.equal(account.challengeCount, 1, '401 must contain exactly one authentication challenge');
assert.ok(['Bearer', 'Bearer realm="analyst-lab"'].includes(account.headers['www-authenticate']), 'Only the fixed safe Bearer challenge is accepted');
assert.equal(typeof JSON.parse(account.body).error, 'string');
assert.match(account.headers['cache-control'] || '', /private.*no-store|no-store.*private/); assert.equal(account.headers.etag, undefined);
const apiLab = await raw('/api'); assert.equal(apiLab.status, 302); assert.equal(new URL(apiLab.headers.location, origin).pathname, '/learning'); assert.equal(new URL(apiLab.headers.location, origin).searchParams.get('returnTo'), '/api');
const missing = await raw('/api/unknown-route'); assert.equal(missing.status, 404); assert.match(missing.headers['content-type'] || '', /application\/json/);
for (const path of ['/.env', '/.git/config', '/server/account-service.js', '/backend/sqlite-d1.mjs', '/db/schema.ts', '/backend/app/core/config.py', '/backend/data/catalog.json', '/backend/legacy/node/server/account-service.js', '/configs/compose.yml']) assert.ok([403,404].includes((await raw(path)).status), path);
const csrfBody = JSON.stringify({ email: 'check@example.test', password: 'Local-check-only-123' });
const csrf = await raw('/api/account/login', { Origin: 'https://other.example.test', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(csrfBody) }, { method: 'POST', body: csrfBody });
assert.equal(csrf.status, 403);
console.log(JSON.stringify({ result: 'PASS', origin: origin.origin, asset, uncompressedBytes: full.body.length, gzipBytes: compressed.body.length, savedPercent: Math.round(100 * (1 - compressed.body.length / full.body.length)), conditionalStatus: reused.status, anonymousStatus: account.status, authenticationChallenge: account.headers['www-authenticate'], tlsVerification: origin.protocol === 'https:' ? 'explicit CA plus hostname/SNI' : 'local HTTP', apiCache: account.headers['cache-control'], checks: ['versioned assets', '304', 'gzip', 'Bearer 401 with one safe challenge', 'private API', 'API Lab route', 'JSON API 404', 'source isolation', 'same-origin validation'] }, null, 2));

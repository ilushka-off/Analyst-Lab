import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { safeStaticPath, allowedRequest, publicBrief, extractSanitizer, parseArgs } from '../scripts/qa/renderer-browser.mjs';

test('QA static server cannot expose private or traversal paths', () => {
  const root = path.resolve('/tmp/qa/frontend/src');
  for (const url of ['/../.local/key', '/%2e%2e/secrets', '/a/%2E%2e/secrets', '/.git/config', '/a/.private/key', '/a%5c..%5ckey', '/a%00.js', '/%broken', 'relative.js']) assert.equal(safeStaticPath(url, root), null, url);
  assert.equal(safeStaticPath('/vendor/plantuml/plantuml.wasm?v=1', root), root + '/vendor/plantuml/plantuml.wasm');
});
test('QA browser permits only its exact loopback origin', () => {
  const origin = 'http://127.0.0.1:12345';
  assert(allowedRequest(origin + '/vendor/worker.js', origin));
  for (const url of ['https://qa.invalid/', 'http://127.0.0.1:12346/', 'http://localhost:12345/', 'file:///tmp/x', 'data:text/plain,x', 'broken']) assert.equal(allowedRequest(url, origin), false);
});
test('QA public catalog stub omits grading materials and requires explicit execution', () => {
  assert.deepEqual(publicBrief({ id: 'x', title: 'Public', assessment: 'secret', rubric: 'private', materials: ['private'] }), { id: 'x', title: 'Public' });
  assert.equal(parseArgs([]).run, false);
  assert.throws(() => parseArgs(['--root']), /Missing/);
  assert.throws(() => parseArgs(['--profile', '/tmp']), /Unknown/);
});
test('QA sanitizer tests the exact current function and rejects changed boundaries', () => {
  const source = 'before\nfunction cleanSvg(svgText) { return svgText; }\nasync function diagram() {}';
  const extracted = extractSanitizer(source);
  assert.equal(extracted.module, 'export function cleanSvg(svgText) { return svgText; }\n');
  assert.match(extracted.sha256, /^[a-f0-9]{64}$/);
  assert.throws(() => extractSanitizer('no function'), /boundary/);
});

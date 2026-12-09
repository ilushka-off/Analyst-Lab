import test from 'node:test';
import assert from 'node:assert/strict';
import { CatalogCache } from '../backend/legacy/node/server/catalog-cache.js';
import { getRubric, getInterviewerMaterials } from '../backend/legacy/node/server/assessment-rubrics.js';

test('catalog cache reuses calculations, isolates returned objects, and expires at TTL', () => {
  let now = 0, builds = 0; const cache = new CatalogCache({ now: () => now, ttlMs: 100 });
  const build = () => ({ nested: { value: ++builds } });
  const first = cache.get('key', build); first.nested.value = 99;
  const next = cache.get('key', build); assert.equal(next.nested.value, 1); next.nested.value = 98;
  assert.equal(cache.get('key', build).nested.value, 1); assert.equal(builds, 1);
  now = 100; assert.equal(cache.get('key', build).nested.value, 2);
});
test('catalog cache bounds LRU storage, bypasses large keys and never caches misses', () => {
  const cache = new CatalogCache({ maxEntries: 2 });
  cache.get('a', () => 1); cache.get('b', () => 2); cache.get('a', () => 3); cache.get('c', () => 4);
  assert.equal(cache.entries.size, 2); assert.equal(cache.entries.has('b'), false);
  cache.get('x'.repeat(1025), () => 1); cache.get('missing', () => undefined);
  assert.equal(cache.entries.size, 2); cache.clear(); assert.equal(cache.entries.size, 0);
});
test('rubric cache keeps grade keys distinct and prevents cross-request mutation', () => {
  const first = getRubric('debug', 'booking', 'middle'); first.criteria[0].title = 'modified';
  assert.notEqual(getRubric('debug', 'booking', 'middle').criteria[0].title, 'modified');
  assert.equal(getRubric('debug', 'booking', 'middle', 'senior').grade, 'senior');
  const material = getInterviewerMaterials('debug', 'booking', 'middle'); material.hints.push('injected');
  assert.equal(getInterviewerMaterials('debug', 'booking', 'middle').hints.includes('injected'), false);
});

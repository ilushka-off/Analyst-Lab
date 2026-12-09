import test from 'node:test';
import assert from 'node:assert/strict';
import { SelectionCatalog } from '../frontend/src/selection-catalog.js';

function deferred() { let resolve, reject; const promise = new Promise((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; }
const oldRows = [{ id: 'old', level: 'middle' }], newRows = [{ id: 'new', level: 'middle' }];

test('account change rejects an old read and cannot restore the cleared selections', async () => {
  const read = deferred(); let signal;
  const catalog = new SelectionCatalog((_lab, options) => { signal = options.signal; return read.promise; });
  const pending = catalog.load(['er'], 'bookstore');
  const rejected = assert.rejects(pending, /Учётная запись изменилась/);
  catalog.clear(); assert.equal(signal.aborted, true);
  read.resolve(oldRows); await rejected;
  assert.equal(catalog.has('er', 'bookstore'), false);
});

test('an old read finishing after a new account request cannot remove or replace that request', async () => {
  const reads = [deferred(), deferred()]; let calls = 0;
  const catalog = new SelectionCatalog(() => reads[calls++].promise);
  const old = catalog.load(['er'], 'bookstore'); const rejected = assert.rejects(old, /Учётная запись изменилась/);
  catalog.clear(); const current = catalog.load(['er'], 'bookstore');
  reads[0].resolve(oldRows); await rejected;
  const joined = catalog.load(['er'], 'bookstore'); assert.equal(calls, 2);
  reads[1].resolve(newRows); await Promise.all([current, joined]);
  assert.deepEqual(catalog.get('er', 'bookstore', 'middle'), newRows);
});

test('concurrent reads deduplicate by room, lab and domain, while explicit refresh rechecks visibility', async () => {
  const read = deferred(); let calls = 0;
  const catalog = new SelectionCatalog(() => { calls++; return calls === 1 ? read.promise : Promise.resolve([]); });
  const one = catalog.load(['er', 'er'], 'bookstore', { room: 'room-one' });
  const two = catalog.load(['er'], 'bookstore', { room: 'room-one', refresh: true });
  assert.equal(calls, 1); read.resolve(oldRows); await Promise.all([one, two]);
  assert.equal(catalog.has('er', 'bookstore'), false);
  await catalog.load(['er'], 'bookstore', { room: 'room-one', refresh: true });
  assert.equal(calls, 2); assert.deepEqual(catalog.get('er', 'bookstore', 'middle', 'room-one'), []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { isUntouchedLabStarter } from '../frontend/src/lab-defaults.js';

test('only untouched prefilled drafts are migrated to an empty editor', () => {
  const starter = '# Требования\n\n## Сценарий\n';
  const untouched = { source: starter, notes: '', startedAt: null, finishedAt: null, data: {} };
  assert.equal(isUntouchedLabStarter(untouched, starter), true);
  assert.equal(isUntouchedLabStarter(untouched, starter, 2), false, 'new drafts remain intact after timer reset, even when text matches an old template');
  for (const change of [
    { source: starter + 'Клиент создаёт заказ.' },
    { notes: 'Моё допущение' },
    { startedAt: 1796467200000 },
    { finishedAt: 1796467200100 },
    { data: { patch: 'Моё исправление' } },
    { data: { simulation: { log: ['Мой переход'] } } },
  ]) assert.equal(isUntouchedLabStarter({ ...untouched, ...change }, starter), false);
  assert.equal(isUntouchedLabStarter(null, starter), false);
  assert.equal(isUntouchedLabStarter(untouched, ''), false);
});

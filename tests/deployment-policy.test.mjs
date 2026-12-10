import test from 'node:test';
import assert from 'node:assert/strict';
import { MODULES, getExercise } from '../frontend/src/assessment-catalog.js';
import { deploymentPolicy, labAvailable, availableModules, availableProfile, installDeploymentPolicy, resetDeploymentPolicy, loadDeploymentPolicy } from '../frontend/src/deployment-policy.js';

test('full policy keeps the existing catalogue and does not mutate module metadata', () => {
  resetDeploymentPolicy(); installDeploymentPolicy({ registrationEnabled: true });
  assert.equal(availableModules(MODULES).length, 17); assert(labAvailable('customer'));
  assert.equal(deploymentPolicy().profile, 'full');
});
test('pilot filters only new Customer selections and preserves saved exercise metadata', () => {
  resetDeploymentPolicy(); const original = JSON.stringify(MODULES);
  installDeploymentPolicy({ registrationEnabled: false, deploymentProfile: 'pilot', capabilities: { customer: false, media: false } });
  const selected = availableModules(MODULES);
  assert.equal(selected.length, 16); assert(!selected.some(item => item.id === 'customer'));
  for (const id of ['broker', 'sql', 'er', 'observability', 'data-flow']) assert(labAvailable(id));
  assert.equal(JSON.stringify(MODULES), original); assert.equal(getExercise('customer', 'bookstore', 'customer-bookstore-middle').id, 'customer-bookstore-middle');
  assert(Object.isFrozen(deploymentPolicy())); resetDeploymentPolicy();
});
test('inconsistent or unknown pilot capability declarations are refused', () => {
  for (const data of [{}, { registrationEnabled: false, deploymentProfile: 'other' }, { registrationEnabled: true, deploymentProfile: 'pilot', capabilities: { customer: false, media: false } }, { registrationEnabled: false, deploymentProfile: 'pilot', capabilities: { customer: true, media: false } }]) assert.throws(() => installDeploymentPolicy(data));
  resetDeploymentPolicy();
});
test('server-free imports never fetch installation settings', async () => {
  resetDeploymentPolicy(); let called = false;
  assert.equal((await loadDeploymentPolicy({ request: () => { called = true; throw Error('network'); } })).profile, 'full'); assert.equal(called, false);
});

test('P2 interview preset keeps diagnostics and data flow when customer AI is unavailable', () => {
  const p2 = [['customer', 20], ['observability', 25], ['data-flow', 25]], before = JSON.stringify(p2);
  resetDeploymentPolicy(); assert.deepEqual(availableProfile(p2), p2);
  installDeploymentPolicy({ registrationEnabled: false, deploymentProfile: 'pilot', capabilities: { customer: false, media: false } });
  assert.deepEqual(availableProfile(p2), [['observability', 25], ['data-flow', 25]]);
  assert.equal(availableProfile(p2).reduce((sum, [, minutes]) => sum + minutes, 0), 50);
  assert.deepEqual(availableProfile([['customer', 20]]), []);
  assert.equal(JSON.stringify(p2), before); resetDeploymentPolicy();
});

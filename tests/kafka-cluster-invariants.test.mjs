import test from 'node:test';
import assert from 'node:assert/strict';
import { createKafkaClusterDocument, replayBrokerSimulation } from '../frontend/src/broker-simulator.js';

const random = seed => () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
function invariants(result, config, previous) {
  const online = new Map(result.state.brokers.map(b => [b.id, b.active]));
  for (const partition of result.state.partitions) {
    assert.equal(partition.replicas.length, config.replicationFactor);
    const replicas = partition.replicas.map(r => r.broker);
    assert.equal(new Set(replicas).size, replicas.length);
    assert.equal(new Set(partition.isr).size, partition.isr.length);
    for (const id of partition.isr) {
      assert(replicas.includes(id)); assert.equal(online.get(id), true);
      assert(partition.replicas.find(r => r.broker === id).logEndOffset >= partition.highWatermark);
    }
    assert(Number.isInteger(partition.highWatermark) && partition.highWatermark >= 0);
    if (partition.leader !== null) {
      assert(partition.isr.includes(partition.leader)); assert.equal(online.get(partition.leader), true);
      assert(partition.records.length >= partition.highWatermark);
    }
    if (previous) {
      const old = previous.state.partitions.find(p => p.id === partition.id);
      assert(partition.highWatermark >= old.highWatermark, 'Committed prefix must never shrink');
      if (partition.leader !== null && old.leader !== null) {
        assert.deepEqual(partition.records.slice(0, old.highWatermark), old.records.slice(0, old.highWatermark), 'Clean failover must preserve committed records');
      }
    }
  }
  for (const group of result.state.groups) {
    const active = result.state.consumers.filter(c => c.active && c.group === group.id);
    for (const partition of result.state.partitions) {
      assert.equal(active.filter(c => c.assignments.includes(partition.id)).length, active.length ? 1 : 0);
      assert(group.committed[partition.id] <= partition.highWatermark, 'Consumers cannot commit beyond visible data');
    }
  }
  assert.equal(result.stats.rejectedActions, result.log.filter(entry => !entry.accepted).length);
  assert.equal(result.producerResults.length, result.stats.publishAttempts);
  for (const outcome of result.producerResults) if (outcome.acks === 'all' && outcome.acknowledged) assert.equal(outcome.lost, false, 'Clean-only failover cannot lose an acknowledged all-ISR write');
}

test('bounded mixed cluster histories preserve clean-leader and consumer invariants', () => {
  for (const topology of [{ replicationFactor: 1, minInSyncReplicas: 1 }, { replicationFactor: 2, minInSyncReplicas: 2 }, { replicationFactor: 3, minInSyncReplicas: 2 }, { replicationFactor: 3, minInSyncReplicas: 4 }]) for (const acks of [0, 1, 'all']) for (const seed of [7, 91]) {
    const next = random(seed), doc = createKafkaClusterDocument({ ...topology, acks });
    const original = JSON.stringify(doc), brokers = doc.config.brokers, consumers = doc.config.consumers.map(c => c.id);
    let previous = replayBrokerSimulation(doc); invariants(previous, doc.config);
    for (let step = 0; step < 64; step++) {
      const pick = Math.floor(next() * 10), broker = brokers[Math.floor(next() * brokers.length)], consumer = consumers[Math.floor(next() * consumers.length)];
      const action = pick < 2 ? { type: 'publish', eventId: `event-${step}`, key: `key-${step % 4}`, payload: { index: step }, partition: step % doc.config.partitions }
        : pick === 2 ? { type: 'broker-down', broker }
        : pick === 3 ? { type: 'broker-up', broker }
        : pick === 4 ? { type: 'replicate', broker }
        : { type: ['poll', 'process', 'commit', 'crash', 'join'][pick - 5], consumer };
      doc.actions.push(action);
      const before = JSON.stringify(doc), result = replayBrokerSimulation(doc);
      assert.equal(JSON.stringify(doc), before, 'Replay cannot mutate its caller');
      invariants(result, doc.config, previous);
      assert.deepEqual(replayBrokerSimulation(JSON.stringify(doc)), result, 'Text and object histories must replay identically');
      previous = result;
    }
    assert(original.includes('"actions":[]'));
  }
});

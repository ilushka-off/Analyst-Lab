import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { BrokerSimulationError, createBrokerDocument, createKafkaClusterDocument, configureKafkaCluster, parseBrokerDocument, appendBrokerAction, replayBrokerSimulation } from '../frontend/src/broker-simulator.js';

const publish = (eventId = 'event', partition = 0) => ({ type: 'publish', eventId, key: eventId, partition, payload: { eventId } });
const broker = (type, id, partition) => ({ type, broker: `broker-${id}`, ...(partition === undefined ? {} : { partition }) });
const sync = id => broker('replicate', id, 0);
const down = id => broker('broker-down', id);
const up = id => broker('broker-up', id);
const consumer = (type, id = 'consumer-1') => ({ type, consumer: id });
const doc = (actions = [], options = {}) => ({ ...createKafkaClusterDocument({ partitions: 1, ...options }), actions });
const run = (actions = [], options = {}) => replayBrokerSimulation(doc(actions, options));
const part = result => result.state.partitions[0];

test('cluster factory is independent, bounded and does not change version-one defaults', () => {
  const first = createKafkaClusterDocument(), second = createKafkaClusterDocument();
  assert.equal(first.version, 2); assert.equal(first.broker, 'kafka');
  assert.deepEqual(first.config.brokers, ['broker-1', 'broker-2', 'broker-3']);
  assert.equal(first.config.replicationFactor, 3); assert.equal(first.config.minInSyncReplicas, 2); assert.equal(first.config.acks, 'all');
  first.config.brokers.pop(); first.actions.push(publish());
  assert.equal(second.config.brokers.length, 3); assert.deepEqual(second.actions, []);
  for (const kind of ['kafka', 'rabbitmq']) assert.equal(createBrokerDocument(kind).version, 1);
  const old = replayBrokerSimulation(createBrokerDocument());
  assert.equal(Object.hasOwn(old, 'producerResults'), false); assert.equal(Object.hasOwn(old.state, 'brokers'), false);
});

test('configuration upgrades only empty Kafka scenarios and never discards steps', () => {
  const old = createBrokerDocument(); old.config.topic = 'lessons'; old.config.partitions = 2;
  const snapshot = JSON.stringify(old);
  const next = parseBrokerDocument(configureKafkaCluster(old, { replicationFactor: 2, minInSyncReplicas: 2, acks: 1 }));
  assert.equal(next.version, 2); assert.equal(next.config.topic, 'lessons'); assert.equal(next.config.partitions, 2);
  assert.equal(next.config.replicationFactor, 2); assert.equal(next.config.acks, 1); assert.equal(JSON.stringify(old), snapshot);
  const active = doc([publish()]), before = JSON.stringify(active);
  assert.throws(() => configureKafkaCluster(active, { partitions: 2 }), /до первого шага/);
  assert.equal(JSON.stringify(active), before);
  assert.throws(() => configureKafkaCluster(createBrokerDocument('rabbitmq')), /только для Kafka/);
});

test('partition leaders and replica placement rotate deterministically across brokers', () => {
  const result = run([], { partitions: 3, replicationFactor: 2 });
  assert.deepEqual(result.state.partitions.map(p => p.replicas.map(r => r.broker)), [['broker-1', 'broker-2'], ['broker-2', 'broker-3'], ['broker-3', 'broker-1']]);
  assert.deepEqual(result.state.partitions.map(p => p.leader), ['broker-1', 'broker-2', 'broker-3']);
  assert.deepEqual(result.state.partitions.map(p => p.highWatermark), [0, 0, 0]);
  assert(result.state.partitions.every(p => p.replicas.every(r => r.inSync && r.online && r.logEndOffset === 0)));
});

test('acks all waits for every current ISR member even when minISR is only two', () => {
  const first = run([publish()]); assert.equal(first.producerResults[0].status, 'pending'); assert.equal(part(first).highWatermark, 0);
  const twoCopies = run([publish(), sync(2)]);
  assert.equal(twoCopies.producerResults[0].status, 'pending'); assert.equal(twoCopies.stats.producerAcknowledged, 0); assert.equal(part(twoCopies).highWatermark, 0);
  const allCopies = run([publish(), sync(2), sync(3)]);
  assert.equal(allCopies.producerResults[0].status, 'acknowledged'); assert.equal(allCopies.producerResults[0].acknowledged, true);
  assert.equal(allCopies.producerResults[0].acknowledgedAt, 3); assert.equal(allCopies.stats.producerPending, 0);
  assert.equal(part(allCopies).highWatermark, 1); assert.equal(part(allCopies).records[0].committed, true);
});

test('new records are unreadable until replication advances HW; consumer commit is independent', () => {
  const pending = run([publish(), consumer('poll')]); assert.equal(pending.stats.deliveries, 0); assert.equal(pending.log[1].accepted, false);
  const ready = run([publish(), sync(2), sync(3), consumer('poll')]);
  assert.equal(ready.stats.deliveries, 1); assert.equal(ready.stats.producerAcknowledged, 1);
  assert.deepEqual(ready.state.groups[0].committed, [0]); assert.deepEqual(ready.state.consumers[0].positions, [1]);
  const committed = run([publish(), sync(2), sync(3), consumer('poll'), consumer('process'), consumer('commit')]);
  assert.deepEqual(committed.state.groups[0].committed, [1]); assert.equal(committed.stats.commits, 1); assert.equal(committed.stats.producerAcknowledged, 1);
});

test('one failed replica preserves writes at RF3/minISR2; two failures reject before append', () => {
  const available = run([down(3), publish(), sync(2)]);
  assert.deepEqual(part(available).isr, ['broker-1', 'broker-2']); assert.equal(available.producerResults[0].status, 'acknowledged'); assert.equal(available.stats.published, 1);
  const unavailable = run([down(3), down(2), publish()]);
  assert.equal(unavailable.producerResults[0].status, 'failed'); assert.equal(unavailable.producerResults[0].error, 'NOT_ENOUGH_REPLICAS');
  assert.equal(unavailable.producerResults[0].offset, null); assert.equal(unavailable.stats.publishAttempts, 1); assert.equal(unavailable.stats.published, 0); assert.deepEqual(part(unavailable).records, []);
  assert.equal(unavailable.log.at(-1).accepted, true, 'An operational producer error is a valid simulation step');
});

test('shrinking ISR may complete a pending write without waiting for the offline replica', () => {
  const result = run([publish(), sync(2), down(3)]);
  assert.equal(result.producerResults[0].status, 'acknowledged'); assert.equal(result.producerResults[0].acknowledgedAt, 3);
  assert.equal(part(result).highWatermark, 1); assert.equal(part(result).replicas[2].logEndOffset, 0);
});

test('after-append failure remains an error even if the data later becomes committed', () => {
  const result = run([publish(), down(3), down(2), up(2), sync(2), consumer('poll')]);
  assert.equal(result.producerResults[0].status, 'failed'); assert.equal(result.producerResults[0].error, 'NOT_ENOUGH_REPLICAS_AFTER_APPEND');
  assert.equal(result.producerResults[0].acknowledged, false); assert.equal(result.stats.producerFailed, 1);
  assert.equal(result.stats.published, 1); assert.equal(part(result).highWatermark, 1); assert.equal(result.stats.deliveries, 1);
});

test('acks1 acknowledgement survives in the audit when an uncommitted record is lost', () => {
  const result = run([publish(), down(1)], { acks: 1 });
  assert.equal(part(result).leader, 'broker-2'); assert.deepEqual(part(result).records, []); assert.equal(part(result).highWatermark, 0);
  const producer = result.producerResults[0]; assert.equal(producer.status, 'lost'); assert.equal(producer.acknowledged, true); assert.equal(producer.acknowledgedAt, 1); assert.equal(producer.previousStatus, 'acknowledged');
  assert.equal(result.stats.producerAcknowledged, 1); assert.equal(result.stats.lostRecords, 1);
  const recovered = run([publish(), down(1), up(1), sync(1)], { acks: 1 });
  assert.equal(part(recovered).replicas[0].logEndOffset, 0, 'Returning old leader truncates the divergent uncommitted tail');
  assert.equal(recovered.stats.lostRecords, 1);
});

test('clean failover preserves committed records and does not require the preferred leader', () => {
  const result = run([publish(), sync(2), sync(3), down(1), consumer('poll')]);
  assert.equal(part(result).leader, 'broker-2'); assert.equal(part(result).highWatermark, 1); assert.equal(result.stats.lostRecords, 0);
  assert.equal(result.producerResults[0].status, 'acknowledged'); assert.equal(result.stats.deliveries, 1);
  const back = run([publish(), sync(2), sync(3), down(1), up(1)]);
  assert.equal(part(back).leader, 'broker-2'); assert.equal(part(back).replicas[0].online, true); assert.equal(part(back).replicas[0].inSync, false);
});

test('divergent follower tail cannot commit a different record at the same offset', () => {
  const pending = run([publish('old'), sync(3), down(1), publish('new'), up(1)], { acks: 1 });
  assert.equal(part(pending).replicas[0].logEndOffset, 1); assert.equal(part(pending).replicas[0].matchOffset, 0);
  assert.equal(part(pending).replicas[0].inSync, false);
  assert.equal(part(pending).highWatermark, 0); assert.equal(pending.stats.lostRecords, 1);
  const caughtUp = run([publish('old'), sync(3), down(1), publish('new'), sync(3), consumer('poll')], { acks: 1 });
  assert.equal(part(caughtUp).highWatermark, 1); assert.equal(part(caughtUp).records[0].eventId, 'new');
  assert.equal(caughtUp.state.consumers[0].inflight[0].eventId, 'new'); assert.equal(caughtUp.stats.lostRecords, 1);
});

test('a second clean election cannot resurrect a lost orphan from the previous leader epoch', () => {
  const result = run([publish('orphan'), sync(3), down(1), down(2)], { acks: 1 });
  assert.equal(part(result).leader, 'broker-3'); assert.equal(part(result).replicas[2].logEndOffset, 0);
  assert.deepEqual(part(result).records, []); assert.equal(result.producerResults[0].lost, true);
  const recovered = run([publish('orphan'), sync(3), down(1), down(2), up(1), sync(1)], { acks: 1 });
  assert.deepEqual(part(recovered).records, []); assert.equal(part(recovered).highWatermark, 0); assert.equal(recovered.stats.lostRecords, 1);
});

test('acks0 never reports a producer acknowledgement or server error as client knowledge', () => {
  const result = run([down(1), publish()], { brokers: ['broker-1'], replicationFactor: 1, minInSyncReplicas: 1, acks: 0 });
  assert.equal(result.producerResults[0].status, 'unconfirmed'); assert.equal(result.producerResults[0].error, undefined);
  assert.match(result.producerResults[0].observation, /LEADER_NOT_AVAILABLE/); assert.equal(result.stats.producerUnconfirmed, 1); assert.equal(result.stats.published, 0);
  const lost = run([publish(), down(1)], { acks: 0 });
  assert.equal(lost.producerResults[0].status, 'unconfirmed'); assert.equal(lost.producerResults[0].lost, true); assert.equal(lost.stats.producerAcknowledged, 0);
});

test('full outage waits for the last eligible ISR copy and then supports manual catchup', () => {
  const outage = [publish(), sync(2), sync(3), down(1), down(2), down(3), up(1)];
  assert.equal(part(run(outage)).leader, null, 'An old removed replica cannot become an unclean leader');
  const restored = run([...outage, up(3), up(2), sync(2), sync(1)]);
  assert.equal(part(restored).leader, 'broker-3'); assert.equal(part(restored).highWatermark, 1);
  assert.deepEqual(new Set(part(restored).isr), new Set(['broker-1', 'broker-2', 'broker-3'])); assert.equal(restored.stats.lostRecords, 0);
});

test('old HW-visible records remain readable below minISR while new records wait', () => {
  const result = run([publish('committed'), sync(2), sync(3), down(2), down(3), publish('new'), consumer('poll')], { acks: 1 });
  assert.equal(part(result).highWatermark, 1); assert.equal(part(result).records.length, 2);
  assert.equal(result.state.consumers[0].inflight[0].eventId, 'committed'); assert.equal(part(result).records[1].committed, false);
});

test('consumer replay can repeat business processing without changing producer acknowledgements', () => {
  const result = run([publish(), sync(2), sync(3), consumer('poll'), consumer('process'), consumer('crash'), consumer('poll', 'consumer-2'), consumer('process', 'consumer-2'), consumer('commit', 'consumer-2')]);
  assert.equal(result.stats.processed, 2); assert.equal(result.stats.duplicates, 1); assert.equal(result.stats.producerAcknowledged, 1);
  assert.deepEqual(result.state.groups[0].committed, [1]);
});

test('configured minISR above RF is capped at RF and acks all still waits for every replica', () => {
  const options = { minInSyncReplicas: 8 };
  const waiting = run([publish(), sync(2)], options);
  assert.equal(waiting.config.minInSyncReplicas, 8);
  assert.equal(waiting.state.effectiveMinInSyncReplicas, 3);
  assert.equal(waiting.producerResults[0].status, 'pending');
  assert.equal(part(waiting).highWatermark, 0);
  const replicated = run([publish(), sync(2), sync(3)], options);
  assert.equal(replicated.producerResults[0].status, 'acknowledged');
  assert.equal(part(replicated).highWatermark, 1);
  const singleReplica = run([publish()], { brokers: ['broker-1'], replicationFactor: 1, minInSyncReplicas: 2 });
  assert.equal(singleReplica.state.effectiveMinInSyncReplicas, 1);
  assert.equal(singleReplica.producerResults[0].status, 'acknowledged');
  assert.equal(part(singleReplica).highWatermark, 1);
});

test('configured minISR above RF rejects new writes and fails pending acknowledgements below RF', () => {
  const options = { minInSyncReplicas: 8 };
  const unavailable = run([down(3), publish()], options);
  assert.equal(unavailable.producerResults[0].error, 'NOT_ENOUGH_REPLICAS');
  assert.equal(unavailable.producerResults[0].offset, null); assert.equal(unavailable.stats.published, 0);
  const afterAppend = run([publish(), sync(2), down(3)], options);
  assert.equal(afterAppend.producerResults[0].error, 'NOT_ENOUGH_REPLICAS_AFTER_APPEND');
  assert.equal(afterAppend.producerResults[0].status, 'failed'); assert.equal(part(afterAppend).highWatermark, 0);
  assert.equal(afterAppend.stats.published, 1);
  const restored = run([publish(), sync(2), down(3), up(3), sync(3)], options);
  assert.equal(part(restored).highWatermark, 1);
  assert.equal(restored.producerResults[0].status, 'failed', 'A later recovery cannot retroactively acknowledge a failed request');
});

test('invalid semantic references and repeated broker state changes preserve core state', () => {
  for (const [prefix, bad] of [
    [[], down(9)], [[down(2)], down(2)], [[], up(1)], [[down(2)], sync(2)], [[], sync(1)], [[], consumer('poll', 'unknown')],
  ]) {
    const before = run(prefix), after = run([...prefix, bad]);
    assert.deepEqual(after.state, before.state); assert.deepEqual(after.producerResults, before.producerResults);
    assert.equal(after.log.at(-1).accepted, false); assert.equal(after.stats.rejectedActions, before.stats.rejectedActions + 1);
  }
});

test('V2 schema rejects unknown fields, modes, invalid bounds and action-specific fields', () => {
  const invalidConfig = options => ({ ...doc(), config: { ...doc().config, ...options } });
  const cases = [
    { ...doc(), broker: 'rabbitmq' }, invalidConfig({ acks: '1' }), invalidConfig({ minInSyncReplicas: 0 }), invalidConfig({ minInSyncReplicas: 9 }),
    invalidConfig({ replicationFactor: 4 }), invalidConfig({ brokers: ['broker-1', 'broker-1'] }), invalidConfig({ brokers: [] }), invalidConfig({ partitions: 9 }),
    { ...doc(), extra: true }, { ...doc(), config: { ...doc().config, transactions: true } },
    { ...doc(), actions: [{ type: 'broker-down', broker: 'broker-1', consumer: 'consumer-1' }] },
    { ...doc(), actions: [{ type: 'replicate', broker: 'broker-2', partition: 1 }] },
    { ...doc(), actions: [{ type: 'broker-up', broker: 'broker-2', partition: 0 }] },
  ];
  for (const value of cases) assert.throws(() => parseBrokerDocument(value), BrokerSimulationError);
  assert.throws(() => createKafkaClusterDocument({ transactions: true }), BrokerSimulationError);
  assert.throws(() => parseBrokerDocument({ ...doc(), actions: Array.from({ length: 129 }, () => publish()) }), /128/);
  assert.throws(() => parseBrokerDocument({ ...doc(), actions: Array.from({ length: 257 }, () => down(1)) }), /256/);
  let invoked = false; const options = {}; Object.defineProperty(options, 'topic', { enumerable: true, get() { invoked = true; return 'bad'; } });
  assert.throws(() => createKafkaClusterDocument(options), BrokerSimulationError); assert.equal(invoked, false);
});

test('parse, configure, append and replay are deterministic and never mutate their inputs', () => {
  const original = doc([publish(), sync(2), sync(3)]), before = JSON.stringify(original);
  const first = replayBrokerSimulation(original), saved = JSON.stringify(first);
  assert.deepEqual(replayBrokerSimulation(before), first);
  const appended = appendBrokerAction(original, consumer('poll'));
  assert.equal(JSON.stringify(original), before); assert.equal(JSON.stringify(first), saved);
  assert.equal(replayBrokerSimulation(appended).stats.deliveries, 1);
  first.state.partitions[0].records[0].payload.eventId = 'changed';
  assert.equal(replayBrokerSimulation(original).state.partitions[0].records[0].payload.eventId, 'event');
});

test('seeded failure traces preserve committed prefixes, clean leaders and monotonic HW', () => {
  let seed = 937; const random = maximum => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % maximum; };
  for (const acks of ['all', 1, 0]) {
    const actions = [], committed = [[], []], previousHW = [0, 0];
    for (let step = 0; step < 90; step++) {
      const id = random(3) + 1, kind = random(8);
      actions.push(kind < 2 ? publish('event-' + step, random(2)) : kind === 2 ? down(id) : kind === 3 ? up(id) : kind < 6 ? broker('replicate', id) : consumer(kind === 6 ? 'poll' : 'commit'));
      const result = run(actions, { partitions: 2, acks });
      for (const p of result.state.partitions) {
        assert(p.highWatermark >= previousHW[p.id]); assert(p.highWatermark <= p.records.length);
        assert.deepEqual(p.records.slice(0, committed[p.id].length).map(r => r.id), committed[p.id]);
        committed[p.id] = p.records.slice(0, p.highWatermark).map(r => r.id); previousHW[p.id] = p.highWatermark;
        if (p.leader !== null) { assert(p.isr.includes(p.leader)); assert(result.state.brokers.find(b => b.id === p.leader).active); }
        for (const replica of p.replicas.filter(r => r.inSync)) { assert(replica.online); assert(replica.matchOffset >= p.highWatermark); }
      }
      if (acks === 'all') assert(result.producerResults.every(r => !r.acknowledged || !r.lost));
      const lostIds = new Set(result.producerResults.filter(r => r.lost).map(r => r.recordId));
      assert(result.state.partitions.every(p => p.records.every(r => !lostIds.has(r.id))));
    }
  }
});

test('Kafka cluster structural schema agrees with the shared backend corpus', async () => {
  const corpus = JSON.parse(await readFile(new URL('../backend/tests/fixtures/kafka-cluster-schema.json', import.meta.url), 'utf8'));
  for (const { name, document } of corpus.valid) assert.doesNotThrow(() => parseBrokerDocument(JSON.stringify(document)), name);
  for (const { name, document } of corpus.invalid) assert.throws(() => parseBrokerDocument(JSON.stringify(document)), BrokerSimulationError, name);
});

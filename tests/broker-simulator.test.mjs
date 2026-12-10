import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { BROKER_LIMITS, BrokerSimulationError, createBrokerDocument, parseBrokerDocument, replayBrokerSimulation, appendBrokerAction } from '../frontend/src/broker-simulator.js';
import { buildBrokerExercise, getBrokerExercises } from '../frontend/src/broker-exercises.js';

const publishK = (eventId, partition = 0, key = eventId) => ({ type: 'publish', eventId, partition, key, payload: { eventId } });
const publishR = (eventId, routingKey = 'job.created') => ({ type: 'publish', eventId, routingKey, payload: { eventId } });
const act = (type, consumer = 'a', extra = {}) => ({ type, consumer, ...extra });
function kafka(actions = [], partitions = 1, consumers = [{ id: 'a', group: 'workers' }, { id: 'b', group: 'workers' }]) {
  return { version: 1, broker: 'kafka', config: { topic: 'events', partitions, consumers }, actions };
}
function rabbit(actions = [], config = {}) {
  return { version: 1, broker: 'rabbitmq', config: { exchange: 'events', bindings: [{ queue: 'jobs', routingKey: 'job.created' }], prefetch: 2, deadLetter: true, consumers: [{ id: 'a', queue: 'jobs' }, { id: 'b', queue: 'jobs' }], ...config }, actions };
}
const runK = actions => replayBrokerSimulation(kafka(actions));
const runR = (actions, config) => replayBrokerSimulation(rabbit(actions, config));

test('default broker documents are valid and independent', () => {
  for (const broker of ['kafka', 'rabbitmq']) {
    const doc = createBrokerDocument(broker);
    assert.equal(parseBrokerDocument(JSON.stringify(doc)).broker, broker);
    assert.equal(replayBrokerSimulation(doc).stats.published, 0);
    doc.actions.push(broker === 'kafka' ? publishK('e') : publishR('e', 'order.created'));
    assert.equal(createBrokerDocument(broker).actions.length, 0);
  }
  assert.throws(() => createBrokerDocument('unknown'), BrokerSimulationError);
});

test('Kafka retains append-only records and per-partition order after commit', () => {
  const result = runK([publishK('first'), publishK('second'), act('poll'), act('process'), act('commit'), act('poll'), act('process'), act('commit')]);
  assert.deepEqual(result.state.partitions[0].records.map(r => [r.eventId, r.offset]), [['first', 0], ['second', 1]]);
  assert.deepEqual(result.state.groups[0].committed, [2]);
  assert.equal(result.stats.deliveries, 2);
  assert.equal(result.state.consumers[0].inflight.length, 0);
});

test('Kafka key partitioning is deterministic; explicit partition overrides it', () => {
  const doc = kafka([
    { type: 'publish', key: 'same-object', eventId: 'v1', payload: 1 },
    { type: 'publish', key: 'same-object', eventId: 'v2', payload: 2 },
    publishK('explicit', 2, 'same-object'),
  ], 3);
  const result = replayBrokerSimulation(doc);
  const same = result.state.partitions.flatMap(p => p.records).filter(r => ['v1', 'v2'].includes(r.eventId));
  assert.equal(same[0].partition, same[1].partition);
  assert.ok(same[0].offset < same[1].offset);
  assert.equal(result.state.partitions[2].records.at(-1).eventId, 'explicit');
  assert.deepEqual(replayBrokerSimulation(JSON.stringify(doc)), result);
});

test('Kafka poll advances read position but does not commit or process', () => {
  const result = runK([publishK('e'), act('poll')]);
  assert.deepEqual(result.state.consumers[0].positions, [1]);
  assert.deepEqual(result.state.groups[0].committed, [0]);
  assert.equal(result.stats.processed, 0);
  assert.equal(result.state.consumers[0].inflight[0].processed, false);
});

test('Kafka processing before commit and crashing creates repeat business work', () => {
  const result = runK([publishK('e'), act('poll'), act('process'), act('crash'), act('poll', 'b'), act('process', 'b'), act('commit', 'b')]);
  assert.equal(result.stats.deliveries, 2);
  assert.equal(result.stats.processed, 2);
  assert.equal(result.stats.duplicates, 1);
  assert.deepEqual(result.state.groups[0].committed, [1]);
  assert.equal(result.state.partitions[0].records.length, 1);
});

test('Kafka committed work is not replayed after crash, while premature commit can skip business processing', () => {
  const good = runK([publishK('e'), act('poll'), act('process'), act('commit'), act('crash'), act('poll', 'b')]);
  assert.equal(good.stats.deliveries, 1);
  assert.equal(good.log.at(-1).accepted, false);
  const premature = runK([publishK('e'), act('poll'), act('commit'), act('crash'), act('poll', 'b')]);
  assert.equal(premature.stats.processed, 0);
  assert.deepEqual(premature.state.groups[0].committed, [1]);
  assert.match(premature.log[2].message, /не обработана/);
  assert.equal(premature.log.at(-1).accepted, false);
});

test('Kafka processing is still possible after an early commit if no crash happens', () => {
  const result = runK([publishK('e'), act('poll'), act('commit'), act('process'), publishK('next'), act('poll')]);
  assert.equal(result.stats.processed, 1);
  assert.equal(result.state.consumers[0].inflight[0].eventId, 'next');
});

test('Kafka group offsets and duplicate business counters are independent', () => {
  const doc = kafka([publishK('e'), act('poll'), act('process'), act('commit'), act('poll', 'observer'), act('process', 'observer')], 1, [{ id: 'a', group: 'workers' }, { id: 'observer', group: 'audit' }]);
  const result = replayBrokerSimulation(doc);
  assert.deepEqual(result.state.groups.map(g => g.committed), [[1], [0]]);
  assert.deepEqual(result.state.groups.map(g => g.processed), [[{ eventId: 'e', count: 1 }], [{ eventId: 'e', count: 1 }]]);
  assert.equal(result.stats.duplicates, 0);
});

test('Kafka rebalance gives one owner per partition within each group and restores assignments on join', () => {
  const before = replayBrokerSimulation(kafka([], 3));
  assert.deepEqual(before.state.consumers.map(c => c.assignments), [[0, 2], [1]]);
  const crashed = replayBrokerSimulation(kafka([act('crash')], 3));
  assert.deepEqual(crashed.state.consumers.map(c => c.assignments), [[], [0, 1, 2]]);
  const joined = replayBrokerSimulation(kafka([act('crash'), act('join')], 3));
  assert.deepEqual(joined.state.consumers.map(c => c.assignments), [[0, 2], [1]]);
  const invalid = replayBrokerSimulation(kafka([publishK('e', 1), act('poll', 'a', { partition: 1 })], 3));
  assert.equal(invalid.log.at(-1).accepted, false);
  assert.equal(invalid.stats.deliveries, 0);
});

test('RabbitMQ direct exchange routes exact bindings and creates independent queue copies', () => {
  const result = runR([publishR('e'), publishR('miss', 'job.*'), act('poll'), act('process'), act('ack')], {
    bindings: [{ queue: 'jobs', routingKey: 'job.created' }, { queue: 'audit', routingKey: 'job.created' }],
    consumers: [{ id: 'a', queue: 'jobs' }, { id: 'observer', queue: 'audit' }],
  });
  assert.equal(result.stats.queueCopies, 2);
  assert.equal(result.stats.unrouted, 1);
  assert.equal(result.state.queues[0].ready.length, 0);
  assert.equal(result.state.queues[1].ready[0].eventId, 'e');
  assert.equal(result.state.queues[1].ready[0].deliveryCount, 0);
  assert.equal(result.stats.deadLettered, 0);
});

test('RabbitMQ unroutable publication is not dead-lettered', () => {
  const result = runR([publishR('e', 'no.binding')]);
  assert.equal(result.stats.unrouted, 1);
  assert.equal(result.stats.deadLettered, 0);
  assert.deepEqual(result.state.queues[0].ready, []);
  assert.deepEqual(result.state.queues[0].deadLetter, []);
});

test('RabbitMQ prefetch limits each consumer independently until ack', () => {
  const actions = [publishR('one'), publishR('two'), publishR('three'), act('poll'), act('poll'), act('poll', 'b'), act('process'), act('ack'), act('poll')];
  const result = runR(actions, { prefetch: 1 });
  assert.equal(result.log[4].accepted, false);
  assert.match(result.log[4].message, /prefetch/);
  assert.equal(result.log[5].accepted, true);
  assert.equal(result.stats.deliveries, 3);
  assert.equal(result.state.consumers[0].unacked[0].eventId, 'three');
  assert.equal(result.state.consumers[1].unacked[0].eventId, 'two');
});

test('RabbitMQ ack removes only the delivery on the selected channel', () => {
  const result = runR([publishR('one'), publishR('two'), act('poll'), act('poll', 'b'), act('ack', 'a', { deliveryTag: 1 })]);
  assert.equal(result.state.consumers[0].unacked.length, 0);
  assert.equal(result.state.consumers[1].unacked[0].deliveryTag, 1);
  assert.equal(result.stats.acknowledged, 1);
  assert.equal(result.stats.acknowledgedBeforeProcess, 1);
  assert.match(result.log.at(-1).message, /не выполнена/);
});

test('RabbitMQ nack requeue redelivers with a new channel-local tag', () => {
  const result = runR([publishR('e'), act('poll'), act('process'), act('nack', 'a', { requeue: true, deliveryTag: 1 }), act('poll'), act('process', 'a', { deliveryTag: 2 })]);
  const delivery = result.state.consumers[0].unacked[0];
  assert.equal(delivery.redelivered, true);
  assert.equal(delivery.deliveryCount, 2);
  assert.equal(delivery.deliveryTag, 2);
  assert.equal(result.stats.duplicates, 1);
  assert.equal(result.stats.deadLettered, 0);
});

test('RabbitMQ nack without requeue dead-letters only with configured DLQ', () => {
  const actions = [publishR('e'), act('poll'), act('nack', 'a', { requeue: false })];
  const withDlq = runR(actions);
  assert.equal(withDlq.state.queues[0].deadLetter[0].eventId, 'e');
  assert.equal(withDlq.stats.deadLettered, 1);
  assert.equal(withDlq.state.consumers[0].unacked.length, 0);
  const withoutDlq = runR(actions, { deadLetter: false });
  assert.deepEqual(withoutDlq.state.queues[0].deadLetter, []);
  assert.equal(withoutDlq.stats.discarded, 1);
});

test('RabbitMQ crash returns all unacked in delivery order and another consumer can repeat business processing', () => {
  const result = runR([publishR('one'), publishR('two'), act('poll'), act('process'), act('poll'), act('crash'), act('poll', 'b'), act('process', 'b'), act('ack', 'b'), act('poll', 'b')]);
  assert.equal(result.stats.requeued, 2);
  assert.equal(result.stats.duplicates, 1);
  assert.equal(result.state.consumers[0].active, false);
  assert.deepEqual(result.state.consumers[0].unacked, []);
  assert.equal(result.state.consumers[1].unacked[0].eventId, 'two');
  assert.equal(result.state.consumers[1].unacked[0].redelivered, true);
});

test('RabbitMQ reconnect creates a new channel and resets delivery tags', () => {
  const result = runR([publishR('one'), act('poll'), act('crash'), act('join'), act('poll')]);
  assert.equal(result.state.consumers[0].unacked[0].deliveryTag, 1);
  assert.equal(result.state.consumers[0].unacked[0].redelivered, true);
});

test('RabbitMQ business duplicate accounting is independent between queues', () => {
  const result = runR([publishR('e'), act('poll'), act('process'), act('poll', 'b'), act('process', 'b')], {
    bindings: [{ queue: 'jobs', routingKey: 'job.created' }, { queue: 'audit', routingKey: 'job.created' }],
    consumers: [{ id: 'a', queue: 'jobs' }, { id: 'b', queue: 'audit' }],
  });
  assert.equal(result.stats.processed, 2);
  assert.equal(result.stats.duplicates, 0);
});

test('rejected semantic actions preserve prior broker state', () => {
  const cases = [
    [kafka([publishK('e')]), act('process')],
    [kafka([publishK('e')]), act('poll', 'unknown')],
    [rabbit([publishR('e'), act('poll')]), act('ack', 'a', { deliveryTag: 99 })],
    [rabbit([publishR('e'), act('poll'), act('crash')]), act('process')],
  ];
  for (const [doc, action] of cases) {
    const before = replayBrokerSimulation(doc);
    const after = replayBrokerSimulation(appendBrokerAction(doc, action));
    assert.deepEqual(after.state, before.state);
    assert.equal(after.log.at(-1).accepted, false);
    assert.deepEqual(after.stats, { ...before.stats, rejectedActions: before.stats.rejectedActions + 1 });
  }
});

test('parse, replay and append never mutate input or previous results', () => {
  const input = kafka([publishK('e'), act('poll')]);
  const snapshot = structuredClone(input);
  const parsed = parseBrokerDocument(input);
  parsed.config.topic = 'another';
  const result = replayBrokerSimulation(input);
  const resultSnapshot = structuredClone(result);
  const appended = appendBrokerAction(input, act('process'));
  replayBrokerSimulation(appended);
  assert.deepEqual(input, snapshot);
  assert.deepEqual(result, resultSnapshot);
  assert.equal(parseBrokerDocument(appended).actions.length, 3);
  assert.equal(input.actions.length, 2);
  assert.deepEqual(replayBrokerSimulation(input), result);
});

test('strict schema rejects unsupported modes, fields, actions and invalid configuration', () => {
  const invalid = [
    { ...kafka(), version: 2 }, { ...kafka(), broker: 'real-kafka' }, { ...kafka(), extra: true },
    kafka([{ type: 'ack', consumer: 'a' }]), kafka([{ type: 'publish', payload: '', routingKey: 'x' }]),
    kafka([publishK('e', 1)]), rabbit([{ type: 'nack', consumer: 'a' }]),
    rabbit([], { bindings: [{ queue: 'jobs', routingKey: 'x' }, { queue: 'jobs', routingKey: 'x' }] }),
    rabbit([], { consumers: [{ id: 'a', queue: 'missing' }] }),
    kafka([], 0), kafka([], 1, [{ id: 'a', group: 'g' }, { id: 'a', group: 'h' }]),
  ];
  for (const doc of invalid) assert.throws(() => replayBrokerSimulation(doc), BrokerSimulationError);
  assert.throws(() => parseBrokerDocument('{bad json'), /JSON/);
});

test('bounded input rejects excessive source, actions, messages, payload and nesting', () => {
  assert.throws(() => parseBrokerDocument(' '.repeat(BROKER_LIMITS.source + 1)), /100000/);
  assert.throws(() => parseBrokerDocument(kafka(Array.from({ length: 257 }, () => act('commit')))), BrokerSimulationError);
  assert.throws(() => parseBrokerDocument(kafka(Array.from({ length: 129 }, (_, i) => publishK(`e${i}`)))), /128/);
  assert.throws(() => parseBrokerDocument(kafka([{ ...publishK('e'), payload: 'x'.repeat(2048) }])), /2048/);
  let deep = 'leaf'; for (let i = 0; i < 15; i++) deep = [deep];
  assert.throws(() => parseBrokerDocument(kafka([{ ...publishK('e'), payload: deep }])), /сложная/);
  const cycle = {}; cycle.self = cycle;
  assert.throws(() => parseBrokerDocument(kafka([{ ...publishK('e'), payload: cycle }])), /циклическая/);
  assert.throws(() => parseBrokerDocument(kafka([{ ...publishK('e'), payload: new Date() }])), /JSON/);
  assert.throws(() => parseBrokerDocument(kafka([{ ...publishK('e'), payload: NaN }])), /JSON/);
});

test('maximum supported publication count remains bounded and accepts its boundary', () => {
  const result = runK(Array.from({ length: BROKER_LIMITS.messages }, (_, i) => publishK(`e${i}`)));
  assert.equal(result.state.partitions[0].records.length, 128);
  const actions = Array.from({ length: BROKER_LIMITS.actions }, () => act('commit'));
  assert.equal(runK(actions).log.length, 256);
  assert.throws(() => appendBrokerAction(kafka(actions), act('commit')), BrokerSimulationError);
});

test('object-input API rejects sparse arrays and accessors without executing them', () => {
  const sparse = kafka(); sparse.actions = new Array(1);
  assert.throws(() => parseBrokerDocument(sparse), BrokerSimulationError);
  let invoked = false;
  const input = kafka(); Object.defineProperty(input, 'version', { enumerable: true, get() { invoked = true; return 1; } });
  assert.throws(() => parseBrokerDocument(input), BrokerSimulationError);
  assert.equal(invoked, false);
});

const BROKER_DOMAINS = ['bookstore', 'booking', 'delivery', 'learning', 'warehouse'];
const BROKER_GRADES = ['junior', 'middle', 'middle_plus', 'senior'];
const ORIGINAL_BROKERS = { junior: 'kafka', middle: 'rabbitmq', middle_plus: 'kafka', senior: 'rabbitmq' };

test('all built-in areas offer both brokers at every grade with neutral bounded scenarios', () => {
  const ids = new Set();
  for (const domainId of BROKER_DOMAINS) {
    const exercises = getBrokerExercises(domainId);
    assert.equal(exercises.length, 12);
    assert.deepEqual(exercises.map(x => x.level), BROKER_GRADES.flatMap(grade => [grade, grade, grade]));
    for (const grade of BROKER_GRADES) {
      const pair = exercises.filter(x => x.level === grade);
      assert.deepEqual(new Set(pair.map(x => parseBrokerDocument(x.starter).broker)), new Set(['kafka', 'rabbitmq']));
      assert.equal(pair[0].id, `broker-${domainId}-${grade}`);
      assert.equal(parseBrokerDocument(pair[0].starter).broker, ORIGINAL_BROKERS[grade]);
      for (const broker of ['kafka', 'rabbitmq']) assert.deepEqual(
        buildBrokerExercise(domainId, grade, undefined, broker),
        pair.find(x => parseBrokerDocument(x.starter).version === 1 && parseBrokerDocument(x.starter).broker === broker));
    }
    for (const exercise of exercises) {
      const document = parseBrokerDocument(exercise.starter);
      assert.equal(exercise.lab, 'broker'); assert.equal(exercise.domainId, domainId); assert.equal(exercise.format, 'json');
      assert.deepEqual(document.actions, []);
      assert.equal(replayBrokerSimulation(document).log.length, 0);
      assert.ok(exercise.description.length < 6000); assert.ok(exercise.title.length <= 100);
      assert.equal(ids.has(exercise.id), false); ids.add(exercise.id);
    }
  }
  assert.equal(ids.size, 60);
});

test('all twenty original broker defaults retain their complete public DTO bytes', () => {
  const originals = BROKER_DOMAINS.flatMap(domainId => BROKER_GRADES.map(grade => buildBrokerExercise(domainId, grade)));
  assert.equal(createHash('sha256').update(JSON.stringify(originals)).digest('hex'), 'b49718b6442b664e70b5606b2d921b47a79ed5fa8a37a940303aa94c54470480');
});

test('new broker profiles exercise distinct grade-appropriate configurations', () => {
  const scenario = (grade, broker) => parseBrokerDocument(buildBrokerExercise('bookstore', grade, undefined, broker).starter);
  const junior = scenario('junior', 'rabbitmq');
  assert.equal(junior.config.consumers.length, 1); assert.equal(junior.config.prefetch, 1); assert.equal(junior.config.deadLetter, false);
  const middle = scenario('middle', 'kafka');
  assert.equal(middle.config.partitions, 2); assert.equal(new Set(middle.config.consumers.map(x => x.group)).size, 1);
  const plus = scenario('middle_plus', 'rabbitmq');
  assert.equal(plus.config.consumers.length, 2); assert.equal(plus.config.prefetch, 2); assert.equal(plus.config.deadLetter, true);
  const senior = scenario('senior', 'kafka');
  assert.equal(senior.config.partitions, 3); assert.equal(senior.config.consumers.length, 4);
  assert.equal(new Set(senior.config.consumers.map(x => x.group)).size, 2);
  assert.match(buildBrokerExercise('bookstore', 'senior', undefined, 'kafka').description, /два отдельных прогона/);
  assert.match(buildBrokerExercise('bookstore', 'senior', undefined, 'kafka').description, /реплики брокеров и ISR здесь не моделируются/);
});

test('broker exercise choice rejects unsupported domains, grades and broker names', () => {
  assert.deepEqual(getBrokerExercises('unknown'), []);
  assert.equal(buildBrokerExercise('bookstore', 'invalid'), undefined);
  for (const value of ['Kafka', 'other', '', null, {}, []]) assert.equal(buildBrokerExercise('bookstore', 'junior', undefined, value), undefined);
});

test('custom-domain exercise uses its metadata and never falls back to bookstore', () => {
  const exercise = buildBrokerExercise('insurance', 'senior', { title: 'Страхование' });
  assert.ok(exercise.description.includes('Страхование'));
  assert.equal(exercise.description.includes('Книжный магазин'), false);
  assert.equal(parseBrokerDocument(exercise.starter).config.exchange, 'insurance');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mountBrokerSimulator } from '../frontend/src/broker-ui.js';
import { createBrokerDocument, createKafkaClusterDocument, appendBrokerAction, replayBrokerSimulation } from '../frontend/src/broker-simulator.js';

class Element extends EventTarget {
  constructor(document, tag) {
    super(); this.ownerDocument = document; this.tagName = tag.toUpperCase(); this.children = []; this.parentNode = null; this.dataset = {}; this.attributes = new Map(); this.value = ''; this.disabled = false; this.hidden = false; this.ownText = ''; this.selectionStart = 0; this.selectionEnd = 0;
    const classes = new Set(); this.classList = { add: (...items) => items.forEach(item => classes.add(item)), remove: (...items) => items.forEach(item => classes.delete(item)) };
  }
  set textContent(value) { this.replaceChildren(); this.ownText = String(value); }
  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
  append(...children) { for (const child of children) { child.parentNode = this; this.children.push(child); } }
  replaceChildren(...children) { if (this.children.some(child => walk(child).includes(this.ownerDocument.activeElement))) this.ownerDocument.activeElement = this.ownerDocument.body; for (const child of this.children) child.parentNode = null; this.children = []; this.ownText = ''; this.append(...children); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name); }
  querySelector(selector) {
    const match = /^\[data-([a-z-]+)(?:="([^"]*)")?\]$/.exec(selector); assert.ok(match, selector);
    const key = match[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    return this.children.flatMap(walk).find(child => key in child.dataset && (match[2] === undefined || child.dataset[key] === match[2])) || null;
  }
  focus() { this.ownerDocument.activeElement = this; }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
}
const walk = root => [root, ...root.children.flatMap(walk)];
function fixture(initial = createKafkaClusterDocument({ partitions: 1 })) {
  const document = { createElement: tag => new Element(document, tag) }; document.body = document.createElement('body'); document.activeElement = document.body;
  const container = document.createElement('div'); document.body.append(container);
  let source = JSON.stringify(initial), locked = false, contextKey = 'work-1', controller;
  controller = mountBrokerSimulator(container, { getSource: () => source, isLocked: () => locked, getContextKey: () => contextKey, setSource: value => { source = value; controller?.render(); } });
  const query = selector => container.querySelector(selector), config = name => query(`[data-kafka-config-field="${name}"]`), field = name => query(`[data-broker-field="${name}"]`);
  function button(action, broker) { return walk(container).find(node => node.dataset.brokerAction === action && (!broker || node.dataset.kafkaBroker === broker)); }
  const kafka = action => query(`[data-kafka-action="${action}"]`);
  return { document, container, controller, query, config, field, button, kafka, get source() { return source; }, get result() { return replayBrokerSimulation(source); },
    editSource(value) { source = value; controller.render(); }, switchContext(value) { contextKey = value; controller.render(); }, lock(value) { locked = value; controller.render(); },
    draft(name, value) { config(name).value = String(value); config(name).dispatchEvent(new Event('input')); },
    configure() { kafka('configure').parentNode.parentNode.dispatchEvent(new Event('submit', { cancelable: true })); },
    clickConfig(action) { kafka(action).dispatchEvent(new Event('click')); },
    action(action, broker) { const b = button(action, broker); assert.ok(b, action); assert.equal(b.disabled, false); b.dispatchEvent(new Event('click')); },
    publish(eventId = 'event-test') { field('eventId').value = eventId; field('partition').value = '0'; button('publish').parentNode.dispatchEvent(new Event('submit', { cancelable: true })); },
  };
}

test('opening legacy Kafka or Rabbit never converts or replaces its source', () => {
  for (const broker of ['kafka', 'rabbitmq']) {
    const initial = createBrokerDocument(broker), f = fixture(initial); assert.equal(f.source, JSON.stringify(initial));
    assert.equal(Boolean(f.config('topic')), broker === 'kafka');
    if (broker === 'kafka') { assert.equal(f.config('topic').value, initial.config.topic); assert.equal(f.config('consumers').value, initial.config.consumers.map(c => `${c.id}, ${c.group}`).join('\n')); }
  }
});

test('visual settings create a valid V2 scenario and preserve declared consumer IDs/groups', () => {
  const original = createBrokerDocument('kafka'), f = fixture(original); f.draft('topic', 'payments'); f.draft('partitions', 4); f.draft('brokerCount', 4); f.draft('replicationFactor', 3); f.draft('minInSyncReplicas', 2); f.draft('acks', 1); f.configure();
  const next = JSON.parse(f.source); assert.equal(next.version, 2); assert.equal(next.config.topic, 'payments'); assert.equal(next.config.partitions, 4); assert.equal(next.config.brokers.length, 4); assert.equal(next.config.replicationFactor, 3); assert.equal(next.config.acks, 1); assert.deepEqual(next.config.consumers, original.config.consumers); assert.deepEqual(next.actions, []);
});

test('invalid replication settings do not mutate source; minISR above RF explains its effective threshold', () => {
  const f = fixture(), before = f.source; f.draft('brokerCount', 2); f.draft('replicationFactor', 3); f.configure(); assert.equal(f.source, before); assert.equal(f.query('[data-kafka-config-status]').getAttribute('role'), 'alert');
  f.draft('brokerCount', 3); f.draft('replicationFactor', 2); f.draft('minInSyncReplicas', 3); assert.equal(f.query('[data-kafka-config-warning]').hidden, false); assert.match(f.query('[data-kafka-config-warning]').textContent, /эффективный минимум ограничен RF \(2\)/); assert.match(f.query('[data-kafka-config-warning]').textContent, /все текущие ISR/); f.configure(); assert.equal(JSON.parse(f.source).config.minInSyncReplicas, 3); assert.match(f.container.textContent, /Эффективный minISR: 2/);
  f.publish('effective-min-isr'); assert.equal(f.result.producerResults[0].status, 'pending'); f.action('replicate', 'broker-2'); assert.equal(f.result.producerResults[0].status, 'acknowledged'); assert.equal(f.result.state.partitions[0].highWatermark, 1);
});

test('configuration drafts keep their nodes, typed values, focus and selection through real actions and parent renders', () => {
  const f = fixture(), topic = f.config('topic'); f.draft('topic', 'unapplied-topic'); topic.focus(); topic.setSelectionRange(2, 6);
  f.publish(); f.action('replicate', 'broker-2'); f.controller.render(); f.controller.render();
  assert.equal(f.config('topic'), topic); assert.equal(topic.value, 'unapplied-topic'); assert.equal(f.document.activeElement, topic); assert.deepEqual([topic.selectionStart, topic.selectionEnd], [2, 6]); assert.equal(JSON.parse(f.source).config.topic, 'orders');
});

test('nonempty history needs explicit confirmation, cancel preserves exact bytes and changed source refuses stale confirmation', () => {
  const f = fixture(); f.publish(); const before = f.source; f.draft('topic', 'new-run'); f.configure(); assert.equal(f.source, before); assert.equal(f.query('[data-kafka-config-confirmation]').hidden, false);
  f.clickConfig('cancel-configure'); assert.equal(f.source, before); f.configure(); f.editSource(appendBrokerAction(f.source, { type: 'replicate', broker: 'broker-2' })); const updated = f.source; f.clickConfig('confirm-configure'); assert.equal(f.source, updated); assert.match(f.query('[data-kafka-config-status]').textContent, /изменился/);
  f.configure(); f.clickConfig('confirm-configure'); const next = JSON.parse(f.source); assert.equal(next.config.topic, 'new-run'); assert.deepEqual(next.actions, []);
});

test('locks prevent config and broker mutations even if native disabled controls are invoked programmatically', () => {
  const f = fixture(), before = f.source; f.draft('topic', 'kept-draft'); f.lock(true); assert.equal(f.config('topic').disabled, true); assert.equal(f.kafka('configure').disabled, true); assert.equal(f.button('broker-down', 'broker-1').disabled, true);
  f.configure(); f.clickConfig('confirm-configure'); f.button('broker-down', 'broker-1').dispatchEvent(new Event('click')); assert.equal(f.source, before);
  f.lock(false); assert.equal(f.config('topic').value, 'kept-draft'); assert.equal(f.kafka('configure').disabled, false);
});

test('topology and producer outcomes expose manual all-ISR replication, unavailable writes and recovery', () => {
  const f = fixture(); f.publish('cluster-record'); assert.equal(f.result.producerResults[0].status, 'pending'); assert.match(f.container.textContent, /Ожидает репликации/); assert.match(f.container.textContent, /HW: 0/);
  f.action('replicate', 'broker-2'); assert.equal(f.result.producerResults[0].status, 'pending'); f.action('replicate', 'broker-3'); assert.equal(f.result.producerResults[0].status, 'acknowledged'); assert.match(f.container.textContent, /HW: 1/);
  f.action('broker-down', 'broker-3'); f.action('broker-down', 'broker-2'); f.publish('unavailable-record'); assert.equal(f.result.producerResults.at(-1).status, 'failed'); assert.match(f.container.textContent, /Ошибка публикации/);
  f.action('broker-up', 'broker-3'); assert.equal(f.result.state.partitions[0].isr.includes('broker-3'), false); f.action('replicate', 'broker-3'); assert.equal(f.result.state.partitions[0].isr.includes('broker-3'), true); assert.ok(f.query('[data-kafka-topology]'));
});

test('an acknowledged but unreplicated record lost with its leader remains visible as producer-ACK and loss', () => {
  const f = fixture(createKafkaClusterDocument({ partitions: 1, acks: 1 })); f.publish('risky-record'); assert.equal(f.result.producerResults[0].status, 'acknowledged'); f.action('broker-down', 'broker-1'); assert.equal(f.result.producerResults[0].status, 'lost'); assert.match(f.container.textContent, /ACK был получен/); assert.match(f.container.textContent, /Запись утрачена/);
});

test('external JSON config changes preserve an unapplied draft until explicit form refresh', () => {
  const f = fixture(); f.draft('topic', 'my-draft'); const next = createKafkaClusterDocument({ topic: 'external-topic', partitions: 2 }); f.editSource(JSON.stringify(next)); assert.equal(f.config('topic').value, 'my-draft'); assert.match(f.query('[data-kafka-config-status]').textContent, /Черновик формы сохранён/);
  f.clickConfig('refresh-config'); assert.equal(f.config('topic').value, 'external-topic'); assert.equal(f.config('partitions').value, '2');
});

test('switching a work or attempt clears unapplied configuration and producer drafts even for an identical scenario', () => {
  const f = fixture(); f.draft('topic', 'private-unapplied-draft'); f.field('eventId').value = 'old-event-draft';
  const old = f.config('topic'); f.switchContext('work-2:attempt-1');
  assert.notEqual(f.config('topic'), old); assert.equal(f.config('topic').value, 'orders'); assert.notEqual(f.field('eventId').value, 'old-event-draft');
  f.draft('topic', 'next-attempt-draft'); f.switchContext('work-2:attempt-2'); assert.equal(f.config('topic').value, 'orders');
});

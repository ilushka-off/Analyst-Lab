import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { brokerHelp } from '../frontend/src/broker-help.js';
import { parseBrokerDocument, replayBrokerSimulation } from '../frontend/src/broker-simulator.js';
import { MODULES } from '../frontend/src/assessment-catalog.js';
import { P2_HELP } from '../frontend/src/p2-labs.js';
import { REASONING_HELP } from '../frontend/src/reasoning-labs.js';
import { SEQUENCE_HELP } from '../frontend/src/sequence-lab.js';
import { ARCHITECTURE_HELP } from '../frontend/src/architecture-syntax.js';

const app = readFileSync(new URL('../frontend/src/lab-app.js', import.meta.url), 'utf8');
const formats = [{ version: 1, broker: 'kafka' }, { version: 1, broker: 'rabbitmq' }, { version: 2, broker: 'kafka' }];
const helpFor = document => brokerHelp(JSON.stringify(document));
function genericHelp() {
  const code = app.slice(app.indexOf('const HELP = {'), app.indexOf('\n};', app.indexOf('const HELP = {')) + 3);
  return vm.runInNewContext(code + '\nHELP;', { P2_HELP, REASONING_HELP, SEQUENCE_HELP, ARCHITECTURE_HELP, brokerHelp });
}

for (const format of formats) test(`Broker help example runs locally: ${format.broker} v${format.version}`, () => {
  const [text, source] = helpFor(format), document = parseBrokerDocument(source);
  assert.equal(document.version, format.version);
  assert.equal(document.broker, format.broker);
  assert.ok(text.length > 200);
  const result = replayBrokerSimulation(source);
  assert.equal(result.stats.published, 1);
  assert.equal(result.stats.deliveries, 1);
  assert.equal(result.stats.processed, 1);
  assert.equal(result.stats.rejectedActions, 0);
  assert.ok(result.log.every(action => action.accepted));
  if (format.broker === 'rabbitmq') {
    assert.equal(result.stats.acknowledged, 1);
    assert.equal(result.state.queues[0].ready.length, 0);
    assert.equal(result.state.consumers[0].unacked.length, 0);
    for (const concept of ['ready', 'unacked', 'Prefetch', 'ack', 'DLQ', 'deliveryTag']) assert.ok(text.includes(concept), concept);
  } else {
    assert.equal(result.stats.commits, 1);
    if (format.version === 2) {
      assert.equal(result.stats.producerAcknowledged, 1);
      assert.equal(result.stats.producerPending, 0);
      for (const concept of ['ISR', 'acks', 'minInSyncReplicas', 'replicate', 'broker-down', 'broker-up', 'high watermark']) assert.ok(text.includes(concept), concept);
    }
  }
});

test('recognized top-level format survives invalid config/actions without leaking or changing the answer', () => {
  for (const format of formats) {
    const document = Object.freeze({ ...format, config: Object.freeze({ privateAnswer: 'do-not-copy-this-answer' }), actions: 'broken-actions' });
    const source = JSON.stringify(document), before = JSON.stringify(document);
    assert.throws(() => parseBrokerDocument(source));
    const byText = brokerHelp(source), byObject = brokerHelp(document);
    assert.deepEqual(byText, byObject);
    assert.equal(JSON.stringify(document), before);
    assert.equal(JSON.stringify(document), source);
    const example = parseBrokerDocument(byText[1]);
    assert.equal(example.version, format.version);
    assert.equal(example.broker, format.broker);
    assert.equal(byText.join('\n').includes('do-not-copy-this-answer'), false);
    byText[0] = 'changed by caller'; byText[1] = '{}';
    assert.deepEqual(brokerHelp(source), byObject);
  }
});

test('empty, invalid, unknown and unsupported formats get a clear valid fallback', () => {
  for (const source of ['', ' ', '{', 'null', '[]', '{}', '{"version":2,"broker":"rabbitmq"}', '{"version":3,"broker":"kafka"}', null, undefined]) {
    const [text, example] = brokerHelp(source), result = replayBrokerSimulation(example);
    assert.match(text, /Формат текущего документа пока не определён/);
    assert.equal(parseBrokerDocument(example).version, 1);
    assert.equal(result.broker, 'kafka');
    assert.equal(result.stats.rejectedActions, 0);
  }
});

test('object input does not invoke discriminator accessors', () => {
  let reads = 0;
  const document = { get version() { reads++; return 2; }, get broker() { reads++; return 'kafka'; } };
  assert.match(brokerHelp(document)[0], /пока не определён/);
  assert.equal(reads, 0);
});

test('every generic lab has a complete nonempty syntax help tuple', () => {
  const help = genericHelp(), generic = MODULES.filter(module => !['er', 'sql', 'api'].includes(module.id));
  assert.equal(generic.length, 14);
  for (const module of generic) {
    assert.ok(Array.isArray(help[module.id]), module.id);
    assert.equal(help[module.id].length, 2, module.id);
    for (const section of help[module.id]) assert.equal(typeof section === 'string' && section.trim().length > 0, true, module.id);
  }
});

test('opening the actual broker help dialog reads the current format without modifying editor state', () => {
  const listenerLine = app.split('\n').find(line => line.startsWith("$('labHelp').addEventListener('click'"));
  assert.ok(listenerLine);
  for (const format of formats) {
    const source = JSON.stringify({ ...format, config: null, actions: [] });
    const state = Object.freeze({ source, data: Object.freeze({ draft: 'unchanged' }) });
    let click, openings = 0;
    const nodes = {
      labHelp: { addEventListener(event, listener) { assert.equal(event, 'click'); click = listener; } },
      labHelpTitle: {}, labHelpText: {}, labHelpCode: {},
      labHelpDialog: { showModal() { openings++; } },
    };
    vm.runInNewContext(listenerLine, { $: id => nodes[id], lab: 'broker', state, brokerHelp,
      HELP: genericHelp(), moduleMeta: () => ({ title: 'Broker Lab' }),
      diagramFormat: () => { throw new Error('Broker help must not consult diagram state'); },
      legacyDiagramHelp: () => { throw new Error('Broker help must not use a diagram example'); } });
    click();
    const example = parseBrokerDocument(nodes.labHelpCode.textContent);
    assert.equal(example.version, format.version);
    assert.equal(example.broker, format.broker);
    assert.equal(openings, 1);
    assert.equal(state.source, source);
    assert.deepEqual(state.data, { draft: 'unchanged' });
  }
});

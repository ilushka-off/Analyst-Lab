import test from 'node:test';
import assert from 'node:assert/strict';
import { mountBrokerSimulator } from '../frontend/src/broker-ui.js';
import { createBrokerDocument, replayBrokerSimulation } from '../frontend/src/broker-simulator.js';

/** Native-event DOM fixture. Tests observe preserved nodes, focus and UI actions. */
class Element extends EventTarget {
  constructor(document, tag) {
    super(); this.ownerDocument = document; this.tagName = tag.toUpperCase(); this.children = [];
    this.parentNode = null; this.dataset = {}; this.attributes = new Map(); this.value = '';
    this.disabled = false; this.hidden = false; this.ownText = ''; this.selectionStart = 0; this.selectionEnd = 0;
    const classes = new Set(); this.classList = { add: (...items) => items.forEach(item => classes.add(item)), remove: (...items) => items.forEach(item => classes.delete(item)) };
  }
  set textContent(value) { this.replaceChildren(); this.ownText = String(value); }
  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
  append(...children) { for (const child of children) { child.parentNode = this; this.children.push(child); } }
  replaceChildren(...children) {
    if (this.children.some(child => walk(child).includes(this.ownerDocument.activeElement))) this.ownerDocument.activeElement = this.ownerDocument.body;
    for (const child of this.children) child.parentNode = null;
    this.children = []; this.ownText = ''; this.append(...children);
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  querySelector(selector) {
    const match = /^\[data-broker-(field|action|error)(?:="([^"]*)")?\]$/.exec(selector);
    assert.ok(match, 'DOM fixture only supports the real broker selectors');
    const key = 'broker' + match[1][0].toUpperCase() + match[1].slice(1);
    return this.children.flatMap(walk).find(child => key in child.dataset && (match[2] === undefined || child.dataset[key] === match[2])) || null;
  }
  focus() { this.ownerDocument.activeElement = this; }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
}
const walk = root => [root, ...root.children.flatMap(walk)];
function fixture(broker = 'kafka') {
  const document = { createElement: tag => new Element(document, tag) };
  document.body = document.createElement('body'); document.activeElement = document.body;
  const container = document.createElement('div'); document.body.append(container);
  let source = JSON.stringify(createBrokerDocument(broker)), locked = false, controller;
  controller = mountBrokerSimulator(container, { getSource: () => source, isLocked: () => locked,
    setSource: value => { source = value; controller?.render(); } });
  const field = name => container.querySelector(`[data-broker-field="${name}"]`);
  const button = name => container.querySelector(`[data-broker-action="${name}"]`);
  return { document, container, controller, field, button, get source() { return source; },
    editSource(value) { source = value; }, setLocked(value) { locked = value; },
    publish() { const target = button('publish'); assert.ok(target); assert.equal(target.disabled, false); target.parentNode.dispatchEvent(new Event('submit', { cancelable: true })); },
    action(name) { const target = button(name); assert.ok(target); assert.equal(target.disabled, false); target.dispatchEvent(new Event('click')); } };
}

test('first whitespace-only format and repeated parent renders preserve typed field, focus and selection', () => {
  const f = fixture(), event = f.field('eventId'), payload = f.field('payload');
  event.value = 'draft-event'; payload.value = '{"draft":"kept"}'; event.focus(); event.setSelectionRange(2, 7);
  f.editSource(JSON.stringify(JSON.parse(f.source), null, 2) + '\n');
  f.controller.render(); f.controller.render();
  assert.equal(f.field('eventId'), event, 'The first blur format must not detach the focused field');
  assert.equal(f.field('payload'), payload);
  assert.equal(f.document.activeElement, event); assert.equal(event.value, 'draft-event');
  assert.deepEqual([event.selectionStart, event.selectionEnd], [2, 7]);
  assert.equal(payload.value, '{"draft":"kept"}');
});

test('consumer changes update RabbitMQ delivery choices and retain that selection on repeated render', () => {
  const f = fixture('rabbitmq'); f.publish(); f.action('poll');
  assert.match(f.field('deliveryTag').textContent, /event-1/);
  const first = f.field('consumer'); first.value = 'consumer-2'; first.dispatchEvent(new Event('change'));
  const second = f.field('consumer'); assert.notEqual(second, first);
  assert.equal(second.value, 'consumer-2'); assert.match(f.field('deliveryTag').textContent, /Нет unacked/);
  f.controller.render(); assert.equal(f.field('consumer'), second);
});

test('real actions update simulation and nested parent render does not hide the resulting controls', () => {
  const f = fixture(), before = f.field('eventId'); before.value = 'published-event'; f.field('partition').value = '0';
  f.publish(); assert.notEqual(f.field('eventId'), before); assert.ok(f.button('poll'));
  f.action('poll'); f.action('process'); f.action('commit');
  const result = replayBrokerSimulation(f.source);
  assert.equal(result.stats.published, 1); assert.equal(result.stats.processed, 1); assert.equal(result.stats.commits, 1);
  assert.equal(result.stats.rejectedActions, 0); assert.match(f.container.textContent, /published-event/);
});

test('lock changes invalidate the semantic view and disable or restore every action', () => {
  const f = fixture(), initial = f.field('eventId');
  f.setLocked(true); f.controller.render();
  assert.notEqual(f.field('eventId'), initial); assert.equal(f.field('eventId').disabled, true); assert.equal(f.button('publish').disabled, true); assert.equal(f.button('poll').disabled, true);
  f.setLocked(false); f.controller.render(); assert.equal(f.field('eventId').disabled, false); assert.equal(f.button('poll').disabled, false);
});

test('invalid JSON remains visible and returning to the former scenario rebuilds controls', () => {
  const f = fixture(), original = f.source;
  f.editSource('{unfinished'); f.controller.render();
  assert.equal(f.button('poll'), null); assert.match(f.container.textContent, /некорректный JSON/);
  f.controller.render(); assert.match(f.container.textContent, /некорректный JSON/);
  f.editSource(original); f.controller.render(); assert.ok(f.button('poll')); assert.doesNotMatch(f.container.textContent, /некорректный JSON/);
});

test('a rejected action error survives duplicate parent notifications until a valid action changes the scenario', () => {
  const f = fixture(); f.field('eventId').value = ''; f.publish();
  const error = f.container.querySelector('[data-broker-error]'); assert.equal(error.hidden, false); assert.ok(error.textContent);
  f.controller.render(); assert.equal(f.container.querySelector('[data-broker-error]'), error); assert.equal(error.hidden, false);
  f.field('eventId').value = 'fixed-event'; f.publish(); assert.equal(f.container.querySelector('[data-broker-error]').hidden, true);
});

test('a container cleared by its parent is rebuilt even for an otherwise identical scenario', () => {
  const f = fixture(); f.container.replaceChildren(); f.controller.render(); assert.ok(f.field('eventId')); assert.ok(f.button('poll'));
});

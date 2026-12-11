import { kafkaClusterDefaults, validateKafkaClusterDocument, replayKafkaCluster } from './kafka-cluster.js';
/** Bounded teaching model; it does not connect to a real broker.
 * Kafka: classic consumer groups, eager rebalances, one record per poll.
 * RabbitMQ: direct exchange, manual acknowledgements, one channel per consumer.
 * Sources: https://kafka.apache.org/44/design/design/
 * https://www.rabbitmq.com/docs/confirms
 */
export const BROKER_LIMITS = Object.freeze({ source: 100000, actions: 256, messages: 128, partitions: 8, consumers: 8, queues: 8, bindings: 16, payload: 2048 });
export class BrokerSimulationError extends Error {
  constructor(path, message) { super(`${path}: ${message}`); this.name = 'BrokerSimulationError'; this.path = path; }
}
const fail = (path, message) => { throw new BrokerSimulationError(path, message); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
function object(value, path, allowed) {
  if (!plain(value)) fail(path, 'ожидается объект');
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${path}.${key}`, 'неизвестное поле');
}
function text(value, path, maximum = 64, empty = false) {
  if (typeof value !== 'string' || value.length > maximum || (!empty && !value.length) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) fail(path, `ожидается строка до ${maximum} символов`);
  return value;
}
function identifier(value, path) {
  text(value, path, 48);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value)) fail(path, 'используйте буквы, цифры, точку, дефис или подчёркивание');
  return value;
}
function integer(value, path, minimum, maximum) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) fail(path, `ожидается целое число ${minimum}–${maximum}`);
  return value;
}
function bool(value, path) { if (typeof value !== 'boolean') fail(path, 'ожидается true или false'); return value; }
function list(value, path, maximum, minimum = 0) {
  if (!Array.isArray(value) || value.length > maximum || value.length < minimum) fail(path, `ожидается список из ${minimum}–${maximum} элементов`);
  return value;
}
function validateJson(value, path = '$', seen = new WeakSet(), depth = 0, budget = { count: 0 }) {
  if (++budget.count > 18000 || depth > 12) fail(path, 'структура слишком сложная');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (!Array.isArray(value) && !plain(value)) fail(path, 'допускаются только значения JSON');
  if (seen.has(value)) fail(path, 'циклическая ссылка');
  seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > 18000) fail(path, 'структура слишком сложная');
    for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value, i)) fail(path, 'пропуски в JSON-массиве не поддерживаются');
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') fail(path, 'символьные ключи не являются JSON');
    if (Array.isArray(value) && key !== 'length' && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length)) fail(path, 'дополнительные поля JSON-массива не поддерживаются');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor.get || descriptor.set) fail(`${path}.${key}`, 'допускаются только данные JSON');
    if (Array.isArray(value) && key === 'length') continue;
    if (!descriptor.enumerable) fail(`${path}.${key}`, 'скрытые поля не являются JSON');
    validateJson(descriptor.value, `${path}.${key}`, seen, depth + 1, budget);
  }
  seen.delete(value);
}
function unique(values, path) { if (new Set(values).size !== values.length) fail(path, 'значения должны быть уникальными'); }

export function createBrokerDocument(broker = 'kafka') {
  if (broker === 'kafka') return { version: 1, broker, config: { topic: 'orders', partitions: 2, consumers: [{ id: 'consumer-1', group: 'orders-app' }, { id: 'consumer-2', group: 'orders-app' }] }, actions: [] };
  if (broker === 'rabbitmq') return { version: 1, broker, config: { exchange: 'events', bindings: [{ queue: 'orders', routingKey: 'order.created' }], prefetch: 2, deadLetter: true, consumers: [{ id: 'consumer-1', queue: 'orders' }, { id: 'consumer-2', queue: 'orders' }] }, actions: [] };
  fail('broker', 'выберите kafka или rabbitmq');
}

export function parseBrokerDocument(source) {
  let document = source;
  if (typeof source === 'string') {
    if (source.length > BROKER_LIMITS.source) fail('$', 'сценарий превышает 100000 символов');
    try { document = JSON.parse(source); } catch { fail('$', 'некорректный JSON'); }
  }
  validateJson(document);
  if (JSON.stringify(document).length > BROKER_LIMITS.source) fail('$', 'сценарий превышает 100000 символов');
  object(document, '$', ['version', 'broker', 'config', 'actions']);
  if (document.version === 2) {
    validateKafkaClusterDocument(document, { object, identifier, integer, list, text, unique, fail, limits: BROKER_LIMITS });
    return JSON.parse(JSON.stringify(document));
  }
  if (document.version !== 1) fail('version', 'поддерживается версия 1 или Kafka версии 2');
  if (!['kafka', 'rabbitmq'].includes(document.broker)) fail('broker', 'выберите kafka или rabbitmq');
  const c = document.config;
  if (document.broker === 'kafka') {
    object(c, 'config', ['topic', 'partitions', 'consumers']);
    identifier(c.topic, 'config.topic'); integer(c.partitions, 'config.partitions', 1, BROKER_LIMITS.partitions);
    list(c.consumers, 'config.consumers', BROKER_LIMITS.consumers, 1).forEach((consumer, i) => { object(consumer, `config.consumers.${i}`, ['id', 'group']); identifier(consumer.id, `config.consumers.${i}.id`); identifier(consumer.group, `config.consumers.${i}.group`); });
  } else {
    object(c, 'config', ['exchange', 'bindings', 'prefetch', 'deadLetter', 'consumers']);
    identifier(c.exchange, 'config.exchange'); integer(c.prefetch, 'config.prefetch', 1, 16); bool(c.deadLetter, 'config.deadLetter');
    list(c.bindings, 'config.bindings', BROKER_LIMITS.bindings, 1).forEach((binding, i) => { object(binding, `config.bindings.${i}`, ['queue', 'routingKey']); identifier(binding.queue, `config.bindings.${i}.queue`); text(binding.routingKey, `config.bindings.${i}.routingKey`, 80, true); });
    unique(c.bindings.map(b => JSON.stringify([b.queue, b.routingKey])), 'config.bindings');
    const queues = new Set(c.bindings.map(b => b.queue));
    if (queues.size > BROKER_LIMITS.queues) fail('config.bindings', 'слишком много очередей');
    list(c.consumers, 'config.consumers', BROKER_LIMITS.consumers, 1).forEach((consumer, i) => { object(consumer, `config.consumers.${i}`, ['id', 'queue']); identifier(consumer.id, `config.consumers.${i}.id`); if (!queues.has(consumer.queue)) fail(`config.consumers.${i}.queue`, 'очередь отсутствует в bindings'); });
  }
  unique(c.consumers.map(x => x.id), 'config.consumers');
  let publishes = 0;
  list(document.actions, 'actions', BROKER_LIMITS.actions).forEach((a, i) => {
    const p = `actions.${i}`;
    object(a, p, ['type', 'consumer', 'eventId', 'key', 'payload', 'partition', 'routingKey', 'deliveryTag', 'requeue']);
    const kinds = document.broker === 'kafka' ? ['publish', 'poll', 'process', 'commit', 'crash', 'join'] : ['publish', 'poll', 'process', 'ack', 'nack', 'crash', 'join'];
    if (!kinds.includes(a.type)) fail(`${p}.type`, 'действие не поддерживается выбранным брокером');
    const permitted = a.type === 'publish' ? ['type', 'eventId', 'payload', ...(document.broker === 'kafka' ? ['key', 'partition'] : ['routingKey'])] : ['type', 'consumer', ...(a.type === 'poll' && document.broker === 'kafka' ? ['partition'] : []), ...(document.broker === 'rabbitmq' && ['process', 'ack', 'nack'].includes(a.type) ? ['deliveryTag'] : []), ...(a.type === 'nack' ? ['requeue'] : [])];
    for (const key of Object.keys(a)) if (!permitted.includes(key)) fail(`${p}.${key}`, 'поле не относится к этому действию');
    if (a.type === 'publish') {
      if (++publishes > BROKER_LIMITS.messages) fail('actions', 'допускается до 128 публикаций');
      if (a.eventId !== undefined) identifier(a.eventId, `${p}.eventId`);
      if (JSON.stringify(a.payload ?? '').length > BROKER_LIMITS.payload) fail(`${p}.payload`, 'сообщение превышает 2048 символов');
      if (document.broker === 'kafka') { if (a.key !== undefined) text(a.key, `${p}.key`, 80, true); }
      else text(a.routingKey, `${p}.routingKey`, 80, true);
    } else identifier(a.consumer, `${p}.consumer`);
    if (a.partition !== undefined) integer(a.partition, `${p}.partition`, 0, c.partitions - 1);
    if (a.deliveryTag !== undefined) integer(a.deliveryTag, `${p}.deliveryTag`, 1, BROKER_LIMITS.actions);
    if (a.type === 'nack') bool(a.requeue, `${p}.requeue`);
  });
  return JSON.parse(JSON.stringify(document));
}

/** New cluster scenarios do not change the default version-one factories. */
export function createKafkaClusterDocument(options = {}) {
  validateJson(options); object(options, 'config', ['topic', 'partitions', 'consumers', 'brokers', 'replicationFactor', 'minInSyncReplicas', 'acks']);
  return parseBrokerDocument({ version: 2, broker: 'kafka', config: { ...kafkaClusterDefaults(), ...options }, actions: [] });
}
export function configureKafkaCluster(source, options = {}) {
  const document = parseBrokerDocument(source);
  if (document.broker !== 'kafka') fail('broker', 'настройка кластера доступна только для Kafka');
  if (document.actions.length) fail('actions', 'настройки применяются до первого шага; сначала сохраните текущий сценарий и начните новый');
  validateJson(options); object(options, 'config', ['topic', 'partitions', 'consumers', 'brokers', 'replicationFactor', 'minInSyncReplicas', 'acks']);
  return JSON.stringify(createKafkaClusterDocument({ ...document.config, ...options }), null, 2);
}

// A deliberately explicit educational partitioner, not a Kafka client algorithm.
function keyPartition(key, count) { let hash = 2166136261; for (const c of key) { hash ^= c.codePointAt(0); hash = Math.imul(hash, 16777619); } return (hash >>> 0) % count; }
function countEvent(list, eventId) { let row = list.find(x => x.eventId === eventId); if (!row) { row = { eventId, count: 0 }; list.push(row); } row.count++; return row.count; }
const emptyStats = () => ({ published: 0, queueCopies: 0, deliveries: 0, processed: 0, duplicates: 0, commits: 0, acknowledged: 0, acknowledgedBeforeProcess: 0, requeued: 0, deadLettered: 0, unrouted: 0, discarded: 0, rejectedActions: 0 });

function kafkaState(config) {
  const groups = [...new Set(config.consumers.map(c => c.group))].map(id => ({ id, committed: Array(config.partitions).fill(0), processed: [], deliveries: [] }));
  const state = { topic: config.topic, partitions: Array.from({ length: config.partitions }, (_, id) => ({ id, records: [] })), groups, consumers: config.consumers.map(c => ({ ...c, active: true, assignments: [], positions: [], inflight: [] })) };
  for (const group of groups) rebalance(state, group.id);
  return state;
}
function rebalance(state, groupId) {
  const group = state.groups.find(g => g.id === groupId);
  const members = state.consumers.filter(c => c.group === groupId && c.active).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const c of state.consumers.filter(c => c.group === groupId)) { c.assignments = []; c.positions = [...group.committed]; c.inflight = []; }
  for (const p of state.partitions) if (members.length) members[p.id % members.length].assignments.push(p.id);
}
function kafkaAction(state, config, a, stats) {
  if (a.type === 'publish') {
    const partition = a.partition ?? keyPartition(a.key || '', config.partitions), records = state.partitions[partition].records;
    const record = { id: `k${stats.published + 1}`, eventId: a.eventId ?? `event-${stats.published + 1}`, key: a.key || '', payload: a.payload ?? '', partition, offset: records.length };
    records.push(record); stats.published++;
    return `Опубликовано ${record.eventId}: партиция ${partition}, offset ${record.offset}`;
  }
  const c = state.consumers.find(item => item.id === a.consumer);
  if (!c) return { rejected: 'Потребитель не объявлен в config.consumers' };
  const group = state.groups.find(g => g.id === c.group);
  if (a.type === 'join') { if (c.active) return { rejected: 'Потребитель уже в группе' }; c.active = true; rebalance(state, c.group); return `${c.id} вернулся в группу ${c.group}. Позиции восстановлены из committed offsets`; }
  if (!c.active) return { rejected: 'Потребитель остановлен. Сначала выполните join' };
  if (a.type === 'crash') { c.active = false; rebalance(state, c.group); return `${c.id} остановлен. Eager rebalance группы ${c.group}, незакоммиченные записи доступны повторно`; }
  if (a.type === 'poll') {
    if (c.inflight.length) return { rejected: 'В этой модели сначала обработайте и закоммитьте текущую запись' };
    if (a.partition !== undefined && !c.assignments.includes(a.partition)) return { rejected: 'Партиция назначена другому потребителю' };
    const candidates = a.partition === undefined ? c.assignments : [a.partition];
    const partition = candidates.find(p => state.partitions[p].records[c.positions[p]]);
    if (partition === undefined) return { rejected: 'В назначенных партициях нет новых записей' };
    const record = state.partitions[partition].records[c.positions[partition]];
    c.positions[partition]++; c.inflight.push({ ...record, processed: false }); stats.deliveries++;
    const count = countEvent(group.deliveries, record.eventId);
    return `${c.id} получил ${record.eventId}, p${partition}/${record.offset}${count > 1 ? ' (повторная доставка для этой группы)' : ''}. Committed offset пока не изменён`;
  }
  if (a.type === 'process') {
    const delivery = c.inflight[0];
    if (!delivery) return { rejected: 'Нет полученной записи для обработки' };
    if (delivery.processed) return { rejected: 'Эта доставка уже обработана' };
    delivery.processed = true; const count = countEvent(group.processed, delivery.eventId); stats.processed++; if (count > 1) stats.duplicates++;
    if (group.committed[delivery.partition] > delivery.offset) c.inflight = [];
    return `${c.id} обработал ${delivery.eventId}${count > 1 ? ': повтор бизнес-обработки, нужна идемпотентность' : ''}`;
  }
  if (a.type === 'commit') {
    if (!c.assignments.length) return { rejected: 'У потребителя нет назначенных партиций' };
    const risk = c.inflight.some(x => !x.processed);
    for (const p of c.assignments) group.committed[p] = c.positions[p];
    c.inflight = c.inflight.filter(x => !x.processed); stats.commits++;
    return `${c.id} сохранил offsets группы ${c.group}${risk ? '. Запись ещё не обработана: сбой теперь может пропустить бизнес-обработку' : ''}`;
  }
}

function rabbitState(config) {
  return { exchange: config.exchange, queues: [...new Set(config.bindings.map(b => b.queue))].map(id => ({ id, ready: [], deadLetter: [], processed: [] })), consumers: config.consumers.map(c => ({ ...c, active: true, unacked: [], nextDeliveryTag: 1 })) };
}
function rabbitAction(state, config, a, stats) {
  if (a.type === 'publish') {
    const id = `r${stats.published + 1}`, eventId = a.eventId ?? `event-${stats.published + 1}`;
    const queues = [...new Set(config.bindings.filter(b => b.routingKey === a.routingKey).map(b => b.queue))];
    stats.published++;
    if (!queues.length) { stats.unrouted++; return `${eventId}: routing key не совпал с binding. Сообщение не попало в очередь или DLQ`; }
    for (const name of queues) state.queues.find(q => q.id === name).ready.push({ id, eventId, routingKey: a.routingKey, payload: a.payload ?? '', redelivered: false, deliveryCount: 0 });
    stats.queueCopies += queues.length;
    return `${eventId} направлено через direct exchange в очереди: ${queues.join(', ')}`;
  }
  const c = state.consumers.find(item => item.id === a.consumer);
  if (!c) return { rejected: 'Потребитель не объявлен в config.consumers' };
  const queue = state.queues.find(q => q.id === c.queue);
  if (a.type === 'join') { if (c.active) return { rejected: 'Потребитель уже подключён' }; c.active = true; c.nextDeliveryTag = 1; return `${c.id} снова подключён к ${c.queue} с новым каналом`; }
  if (!c.active) return { rejected: 'Потребитель остановлен. Сначала выполните join' };
  if (a.type === 'crash') {
    const returned = c.unacked.map(({ deliveryTag, processed, ...m }) => ({ ...m, redelivered: true }));
    queue.ready.unshift(...returned); stats.requeued += returned.length; c.unacked = []; c.active = false;
    return `${c.id} отключён: ${returned.length} unacked сообщений возвращено в ${queue.id}`;
  }
  if (a.type === 'poll') {
    if (c.unacked.length >= config.prefetch) return { rejected: `Достигнут prefetch ${config.prefetch}; подтвердите полученные сообщения` };
    if (!queue.ready.length) return { rejected: 'Очередь пуста' };
    const m = queue.ready.shift(); m.deliveryCount++; const tag = c.nextDeliveryTag++;
    c.unacked.push({ ...m, deliveryTag: tag, processed: false }); stats.deliveries++;
    return `${c.id} получил ${m.eventId}, delivery tag ${tag}${m.redelivered ? ', redelivered' : ''}`;
  }
  const index = a.deliveryTag === undefined ? 0 : c.unacked.findIndex(m => m.deliveryTag === a.deliveryTag);
  const m = c.unacked[index];
  if (!m) return { rejected: 'У этого потребителя нет указанного delivery tag' };
  if (a.type === 'process') {
    if (m.processed) return { rejected: 'Эта доставка уже обработана' };
    m.processed = true; const count = countEvent(queue.processed, m.eventId); stats.processed++; if (count > 1) stats.duplicates++;
    return `${c.id} обработал ${m.eventId}${count > 1 ? ': повтор бизнес-обработки в этой очереди' : ''}`;
  }
  if (a.type === 'ack') {
    c.unacked.splice(index, 1); stats.acknowledged++; if (!m.processed) stats.acknowledgedBeforeProcess++;
    return `${c.id} подтвердил ${m.eventId}, сообщение удалено из очереди${m.processed ? '' : '. Бизнес-обработка ещё не выполнена'}`;
  }
  if (a.type === 'nack') {
    c.unacked.splice(index, 1); const { deliveryTag, processed, ...copy } = m;
    if (a.requeue) { queue.ready.unshift({ ...copy, redelivered: true }); stats.requeued++; return `${m.eventId} возвращено в начало ${queue.id} в этой учебной модели`; }
    if (config.deadLetter) { queue.deadLetter.push(copy); stats.deadLettered++; return `${m.eventId} направлено в настроенную DLQ очереди ${queue.id}`; }
    stats.discarded++; return `${m.eventId} удалено: requeue=false, DLX/DLQ не настроены`;
  }
}

export function replayBrokerSimulation(source) {
  const document = parseBrokerDocument(source), { broker, config } = document;
  if (document.version === 2) return replayKafkaCluster(document, emptyStats());
  const state = broker === 'kafka' ? kafkaState(config) : rabbitState(config), stats = emptyStats(), log = [];
  for (const [i, action] of document.actions.entries()) {
    const result = broker === 'kafka' ? kafkaAction(state, config, action, stats) : rabbitAction(state, config, action, stats);
    const rejected = Boolean(result && typeof result === 'object' && result.rejected);
    if (rejected) stats.rejectedActions++;
    log.push({ step: i + 1, type: action.type, accepted: !rejected, message: rejected ? result.rejected : result });
  }
  return { broker, config, state, log, stats };
}

export function appendBrokerAction(source, action) {
  const document = parseBrokerDocument(source);
  document.actions.push(action);
  const validated = parseBrokerDocument(document);
  return JSON.stringify(validated, null, 2);
}

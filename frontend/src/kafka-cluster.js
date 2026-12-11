/** Deterministic classic-ISR teaching model. No real Kafka, clocks, retries or disk failures. */
const clone = value => JSON.parse(JSON.stringify(value));
const reject = message => ({ rejected: message });
const countEvent = (list, eventId) => { let item = list.find(x => x.eventId === eventId); if (!item) { item = { eventId, count: 0 }; list.push(item); } return ++item.count; };
function keyPartition(key, count) { let hash = 2166136261; for (const c of key) { hash ^= c.codePointAt(0); hash = Math.imul(hash, 16777619); } return (hash >>> 0) % count; }

export function kafkaClusterDefaults() {
  return { topic: 'orders', partitions: 3, brokers: ['broker-1', 'broker-2', 'broker-3'], replicationFactor: 3, minInSyncReplicas: 2, acks: 'all', consumers: [{ id: 'consumer-1', group: 'orders-app' }, { id: 'consumer-2', group: 'orders-app' }] };
}

export function validateKafkaClusterDocument(document, h) {
  const { object, identifier, integer, list, text, unique, fail, limits } = h;
  if (document.broker !== 'kafka') fail('broker', 'версия 2 поддерживает только Kafka');
  const c = document.config;
  object(c, 'config', ['topic', 'partitions', 'consumers', 'brokers', 'replicationFactor', 'minInSyncReplicas', 'acks']);
  identifier(c.topic, 'config.topic'); integer(c.partitions, 'config.partitions', 1, limits.partitions);
  list(c.brokers, 'config.brokers', 8, 1).forEach((broker, i) => identifier(broker, `config.brokers.${i}`));
  unique(c.brokers, 'config.brokers');
  integer(c.replicationFactor, 'config.replicationFactor', 1, c.brokers.length);
  integer(c.minInSyncReplicas, 'config.minInSyncReplicas', 1, 8);
  if (![0, 1, 'all'].includes(c.acks)) fail('config.acks', 'ожидается 0, 1 или "all"');
  list(c.consumers, 'config.consumers', limits.consumers, 1).forEach((consumer, i) => {
    object(consumer, `config.consumers.${i}`, ['id', 'group']); identifier(consumer.id, `config.consumers.${i}.id`); identifier(consumer.group, `config.consumers.${i}.group`);
  });
  unique(c.consumers.map(x => x.id), 'config.consumers');
  let publishes = 0;
  list(document.actions, 'actions', limits.actions).forEach((action, i) => {
    const p = `actions.${i}`;
    object(action, p, ['type', 'consumer', 'eventId', 'key', 'payload', 'partition', 'broker']);
    const kinds = ['publish', 'poll', 'process', 'commit', 'crash', 'join', 'broker-down', 'broker-up', 'replicate'];
    if (!kinds.includes(action.type)) fail(`${p}.type`, 'действие не поддерживается моделью кластера');
    const fields = action.type === 'publish' ? ['type', 'eventId', 'key', 'payload', 'partition']
      : ['broker-down', 'broker-up', 'replicate'].includes(action.type) ? ['type', 'broker', ...(action.type === 'replicate' ? ['partition'] : [])]
        : ['type', 'consumer', ...(action.type === 'poll' ? ['partition'] : [])];
    for (const key of Object.keys(action)) if (!fields.includes(key)) fail(`${p}.${key}`, 'поле не относится к этому действию');
    if (action.type === 'publish') {
      if (++publishes > limits.messages) fail('actions', 'допускается до 128 публикаций');
      if (action.eventId !== undefined) identifier(action.eventId, `${p}.eventId`);
      if (action.key !== undefined) text(action.key, `${p}.key`, 80, true);
      if (JSON.stringify(action.payload ?? '').length > limits.payload) fail(`${p}.payload`, 'сообщение превышает 2048 символов');
    } else if (['broker-down', 'broker-up', 'replicate'].includes(action.type)) identifier(action.broker, `${p}.broker`);
    else identifier(action.consumer, `${p}.consumer`);
    if (action.partition !== undefined) integer(action.partition, `${p}.partition`, 0, c.partitions - 1);
  });
}

function rebalance(state, groupId) {
  const group = state.groups.find(g => g.id === groupId);
  const members = state.consumers.filter(c => c.group === groupId && c.active).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const c of state.consumers.filter(c => c.group === groupId)) { c.assignments = []; c.positions = [...group.committed]; c.inflight = []; }
  for (const p of state.partitions) if (members.length) members[p.id % members.length].assignments.push(p.id);
}

export function replayKafkaCluster(document, initialStats) {
  const config = document.config, stats = { ...initialStats, publishAttempts: 0, producerAcknowledged: 0, producerPending: 0, producerFailed: 0, producerUnconfirmed: 0, lostRecords: 0, leaderElections: 0, replicaSyncs: 0 };
  const effectiveMinInSyncReplicas = Math.min(config.minInSyncReplicas, config.replicationFactor);
  const state = { topic: config.topic, effectiveMinInSyncReplicas, brokers: config.brokers.map(id => ({ id, active: true })), partitions: [], groups: [...new Set(config.consumers.map(c => c.group))].map(id => ({ id, committed: Array(config.partitions).fill(0), processed: [], deliveries: [] })), consumers: config.consumers.map(c => ({ ...c, active: true, assignments: [], positions: [], inflight: [] })) };
  const parts = Array.from({ length: config.partitions }, (_, id) => {
    const ids = Array.from({ length: config.replicationFactor }, (_, i) => config.brokers[(id + i) % config.brokers.length]);
    return { id, ids, leader: ids[0], lastLeader: ids[0], isr: [...ids], recoveryIsr: [...ids], highWatermark: 0, logs: new Map(ids.map(broker => [broker, []])) };
  });
  state.partitions = parts.map(p => ({ id: p.id }));
  for (const group of state.groups) rebalance(state, group.id);
  const producerResults = [], log = [], lost = new Set();
  const active = id => state.brokers.find(b => b.id === id)?.active === true;
  const leaderLog = p => p.logs.get(p.leader ?? p.lastLeader);
  const matchingPrefix = (left, right) => { let n = 0; while (n < Math.min(left.length, right.length) && left[n].id === right[n].id) n++; return n; };
  const acknowledge = (result, step) => { result.status = 'acknowledged'; result.acknowledged = true; result.acknowledgedAt = step; stats.producerAcknowledged++; };
  function failPending(result, error) {
    if (result.status !== 'pending') return;
    result.status = 'failed'; result.error = error; stats.producerFailed++;
  }
  function markLost(record) {
    if (lost.has(record.id)) return;
    lost.add(record.id); stats.lostRecords++;
    const outcome = producerResults.find(x => x.recordId === record.id);
    if (!outcome) return;
    outcome.lost = true;
    if (outcome.acks === 0) { outcome.observation = 'Запись утрачена из авторитетного журнала; producer не ждёт подтверждения и не узнаёт этот результат.'; return; }
    const previous = outcome.status;
    if (previous === 'pending') { stats.producerFailed++; outcome.error = 'LEADER_CHANGED_BEFORE_COMMIT'; }
    outcome.previousStatus = previous; outcome.status = 'lost';
  }
  function settle(p, step) {
    if (p.leader !== null && p.isr.length >= effectiveMinInSyncReplicas) {
      const authoritative = leaderLog(p);
      const replicated = Math.min(...p.isr.map(id => matchingPrefix(authoritative, p.logs.get(id))));
      p.highWatermark = Math.max(p.highWatermark, replicated);
    }
    for (const result of producerResults.filter(x => x.partition === p.id && x.status === 'pending')) {
      if (p.isr.length < effectiveMinInSyncReplicas) failPending(result, 'NOT_ENOUGH_REPLICAS_AFTER_APPEND');
      else if (result.offset < p.highWatermark && leaderLog(p)[result.offset]?.id === result.recordId) acknowledge(result, step);
    }
    stats.producerPending = producerResults.filter(x => x.status === 'pending').length;
  }
  function elect(p, step) {
    const authoritative = leaderLog(p);
    const eligible = p.isr.length ? p.isr : p.recoveryIsr;
    const next = p.ids.find(id => eligible.includes(id) && active(id) && matchingPrefix(authoritative, p.logs.get(id)) >= p.highWatermark);
    if (next === undefined) { p.leader = null; settle(p, step); return; }
    const nextLog = p.logs.get(next);
    for (const record of authoritative.slice(p.highWatermark)) if (!nextLog.some(x => x.id === record.id)) markLost(record);
    // The teaching model completes the epoch handshake for online ISR followers
    // in the election step. Their orphaned tail cannot reappear in a later election.
    // Offline copies keep their old log until an explicit catch-up, outside the ISR.
    for (const id of p.isr.filter(id => id !== next && active(id))) {
      const previous = p.logs.get(id), prefix = matchingPrefix(nextLog, previous);
      if (previous.length > prefix) p.logs.set(id, previous.slice(0, prefix));
    }
    if (p.leader !== next) stats.leaderElections++;
    p.leader = next; p.lastLeader = next;
    if (!p.isr.length) p.isr = eligible.filter(id => active(id) && matchingPrefix(nextLog, p.logs.get(id)) >= p.highWatermark);
    p.recoveryIsr = [...p.isr]; settle(p, step);
  }
  function brokerAction(action, step) {
    const broker = state.brokers.find(b => b.id === action.broker);
    if (!broker) return reject('Брокер не объявлен в config.brokers');
    if (action.type === 'broker-down') {
      if (!broker.active) return reject('Брокер уже остановлен');
      broker.active = false;
      for (const p of parts.filter(p => p.ids.includes(broker.id))) {
        const previous = [...p.isr]; p.isr = p.isr.filter(id => id !== broker.id);
        if (p.isr.length) p.recoveryIsr = [...p.isr]; else if (previous.length) p.recoveryIsr = previous;
        if (p.leader === broker.id) elect(p, step); else settle(p, step);
      }
      return `${broker.id} остановлен. ISR пересчитан; лидер выбирается только из доступных clean ISR-копий.`;
    }
    if (action.type === 'broker-up') {
      if (broker.active) return reject('Брокер уже запущен');
      broker.active = true;
      for (const p of parts.filter(p => p.ids.includes(broker.id) && p.leader === null)) elect(p, step);
      return `${broker.id} запущен. При живом лидере верните его в ISR действием replicate. Последняя доступная clean-копия может восстановить лидерство.`;
    }
    if (!broker.active) return reject('Брокер остановлен; сначала выполните broker-up');
    const targets = parts.filter(p => (action.partition === undefined || action.partition === p.id) && p.ids.includes(broker.id) && p.leader !== null && p.leader !== broker.id);
    if (!targets.length) return reject('Нет доступной follower-реплики для синхронизации: проверьте партицию и лидера');
    for (const p of targets) {
      p.logs.set(broker.id, clone(leaderLog(p)));
      if (!p.isr.includes(broker.id)) p.isr.push(broker.id);
      p.isr = p.ids.filter(id => p.isr.includes(id)); p.recoveryIsr = [...p.isr]; stats.replicaSyncs++; settle(p, step);
    }
    return `${broker.id}: синхронизировано партиций ${targets.length}, divergent tail заменён журналом лидера; догнавшая копия включена в ISR.`;
  }
  function publish(action, step) {
    const attempt = ++stats.publishAttempts, partition = action.partition ?? keyPartition(action.key || '', config.partitions), p = parts[partition];
    const outcome = { id: `producer-${attempt}`, eventId: action.eventId ?? `event-${attempt}`, partition, offset: null, acks: config.acks, status: config.acks === 0 ? 'unconfirmed' : 'pending', acknowledged: false, lost: false };
    producerResults.push(outcome);
    if (config.acks === 0) stats.producerUnconfirmed++;
    const failure = p.leader === null ? 'LEADER_NOT_AVAILABLE' : config.acks === 'all' && p.isr.length < effectiveMinInSyncReplicas ? 'NOT_ENOUGH_REPLICAS' : null;
    if (failure) {
      if (config.acks === 0) outcome.observation = `Симулятор видит ${failure}; producer не ожидает ответа и не получает эту ошибку.`;
      else { outcome.status = 'failed'; outcome.error = failure; stats.producerFailed++; }
      stats.producerPending = producerResults.filter(x => x.status === 'pending').length;
      return `${outcome.eventId}: ${config.acks === 0 ? 'отправлено без ожидания ответа; запись не добавлена' : 'ошибка producer ' + failure}.`;
    }
    const records = leaderLog(p), record = { id: `k${attempt}`, eventId: outcome.eventId, key: action.key || '', payload: clone(action.payload ?? ''), partition, offset: records.length };
    records.push(record); outcome.offset = record.offset; outcome.recordId = record.id; stats.published++;
    if (config.acks === 1) acknowledge(outcome, step);
    settle(p, step);
    return `${record.eventId}: добавлено лидеру ${p.leader}, p${partition}/${record.offset}; producer ${outcome.status}. Реплики догоняют отдельным действием replicate.`;
  }
  function consumerAction(action) {
    const c = state.consumers.find(item => item.id === action.consumer);
    if (!c) return reject('Потребитель не объявлен в config.consumers');
    const group = state.groups.find(g => g.id === c.group);
    if (action.type === 'join') { if (c.active) return reject('Потребитель уже в группе'); c.active = true; rebalance(state, c.group); return `${c.id} вернулся в группу ${c.group}; позиции восстановлены из committed offsets.`; }
    if (!c.active) return reject('Потребитель остановлен; сначала выполните join');
    if (action.type === 'crash') { c.active = false; rebalance(state, c.group); return `${c.id} остановлен; выполнен eager rebalance группы ${c.group}.`; }
    if (action.type === 'poll') {
      if (c.inflight.length) return reject('Сначала обработайте и закоммитьте текущую запись');
      if (action.partition !== undefined && !c.assignments.includes(action.partition)) return reject('Партиция назначена другому потребителю');
      const candidates = action.partition === undefined ? c.assignments : [action.partition];
      const p = candidates.map(id => parts[id]).find(p => p.leader !== null && c.positions[p.id] < p.highWatermark);
      if (!p) return reject('Нет доступных HW-visible записей: проверьте лидера, ISR и репликацию');
      const record = leaderLog(p)[c.positions[p.id]]; c.positions[p.id]++; c.inflight.push({ ...clone(record), committed: true, processed: false }); stats.deliveries++;
      const count = countEvent(group.deliveries, record.eventId);
      return `${c.id} получил ${record.eventId}, p${p.id}/${record.offset}${count > 1 ? ' (повтор)' : ''}; consumer offset ещё не сохранён.`;
    }
    if (action.type === 'process') {
      const delivery = c.inflight[0];
      if (!delivery) return reject('Нет полученной записи для обработки');
      if (delivery.processed) return reject('Эта доставка уже обработана');
      delivery.processed = true; stats.processed++; if (countEvent(group.processed, delivery.eventId) > 1) stats.duplicates++;
      if (group.committed[delivery.partition] > delivery.offset) c.inflight = [];
      return `${c.id} обработал ${delivery.eventId}. Это бизнес-действие, не producer ack и не consumer commit.`;
    }
    if (!c.assignments.length) return reject('У потребителя нет назначенных партиций');
    const risk = c.inflight.some(x => !x.processed);
    for (const p of c.assignments) group.committed[p] = c.positions[p];
    c.inflight = c.inflight.filter(x => !x.processed); stats.commits++;
    return `${c.id} сохранил offsets группы ${c.group}${risk ? '; commit до process создаёт риск пропуска бизнес-обработки после сбоя' : ''}.`;
  }
  for (const [i, action] of document.actions.entries()) {
    const step = i + 1;
    const result = action.type === 'publish' ? publish(action, step) : ['broker-down', 'broker-up', 'replicate'].includes(action.type) ? brokerAction(action, step) : consumerAction(action);
    const rejected = Boolean(result && typeof result === 'object' && result.rejected);
    if (rejected) stats.rejectedActions++;
    log.push({ step, type: action.type, accepted: !rejected, message: rejected ? result.rejected : result });
  }
  state.partitions = parts.map(p => {
    const records = leaderLog(p);
    return { id: p.id, leader: p.leader, isr: [...p.isr], highWatermark: p.highWatermark, records: records.map(record => ({ ...clone(record), committed: record.offset < p.highWatermark })), replicas: p.ids.map(broker => ({ broker, logEndOffset: p.logs.get(broker).length, matchOffset: matchingPrefix(records, p.logs.get(broker)), inSync: p.isr.includes(broker), online: active(broker) })) };
  });
  stats.producerPending = producerResults.filter(x => x.status === 'pending').length;
  return { broker: 'kafka', config: clone(config), state, producerResults, log, stats };
}

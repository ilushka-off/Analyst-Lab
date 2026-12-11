import { mountKafkaClusterConfiguration } from './kafka-cluster-ui.js';
import { appendBrokerAction, parseBrokerDocument, replayBrokerSimulation, BROKER_LIMITS } from './broker-simulator.js';

/** All state-changing controls append JSON actions to the existing lab source. */
export function mountBrokerSimulator(container, { getSource, setSource, isLocked = () => true, getContextKey = () => '' }) {
  const document = container.ownerDocument;
  let disposed = false, autoEventId = '', profileFingerprint = '', renderedKey = '', renderedRoot = null;
  let simulationHost = null, configurationHost = null, configuration = null, contextKey = null;
  const element = (tag, cls, value) => { const e = document.createElement(tag); if (cls) e.className = cls; if (value !== undefined) e.textContent = String(value); return e; };
  const read = name => container.querySelector(`[data-broker-field="${name}"]`)?.value;
  function field(name, label, type, value, options = []) {
    const wrap = element('label', 'broker-field', label), input = element(type === 'select' ? 'select' : type === 'textarea' ? 'textarea' : 'input');
    input.dataset.brokerField = name;
    if (!['select', 'textarea'].includes(type)) input.type = type;
    input.setAttribute('aria-label', label);
    if (type === 'select') for (const [id, title] of options) { const option = element('option', '', title); option.value = id; input.append(option); }
    input.value = value ?? '';
    if (type === 'textarea') { input.rows = 3; input.maxLength = BROKER_LIMITS.payload - 2; }
    else if (type !== 'select') input.maxLength = name === 'eventId' ? 48 : 80;
    input.disabled = isLocked(); wrap.append(input); return wrap;
  }
  function table(headers, rows, emptyText = 'Пока нет сообщений') {
    if (!rows.length) return element('p', 'broker-muted', emptyText);
    const scroll = element('div', 'broker-table-scroll'), t = element('table', 'broker-table' + (headers.length > 3 ? ' broker-wide-table' : '')), head = element('thead'), tr = element('tr'), body = element('tbody');
    for (const title of headers) { const th = element('th', '', title); th.scope = 'col'; tr.append(th); } head.append(tr);
    for (const row of rows) { const line = element('tr'); for (const value of row) line.append(element('td', '', value)); body.append(line); }
    t.append(head, body); scroll.append(t); return scroll;
  }
  const payloadText = value => { const text = typeof value === 'string' ? value : JSON.stringify(value); return text.length > 180 ? text.slice(0, 180) + '…' : text; };
  function showError(message) { const target = container.querySelector('[data-broker-error]'); if (target) { target.textContent = message; target.hidden = !message; } }
  function append(action) {
    if (disposed || isLocked()) return;
    try { setSource(appendBrokerAction(getSource(), action)); render(); } catch (error) { showError(error.message || 'Не удалось добавить действие'); }
  }
  function actionButton(type, title, action) {
    const button = element('button', 'button outline broker-action', title); button.type = 'button'; button.dataset.brokerAction = type; button.disabled = isLocked();
    button.addEventListener('click', () => append(action())); return button;
  }
  function ensureHosts(scenario) {
    if (!simulationHost) simulationHost = element('div', 'broker-simulation-view');
    if (scenario.broker === 'kafka') {
      if (!configuration) {
        configurationHost = element('section', 'broker-configuration-host');
        configuration = mountKafkaClusterConfiguration(configurationHost, { getScenario: () => parseBrokerDocument(getSource()), getSource, setSource, isLocked });
        container.replaceChildren(configurationHost, simulationHost);
      } else {
        if (configurationHost.parentNode !== container) container.append(configurationHost);
        if (simulationHost.parentNode !== container) container.append(simulationHost);
      }
      configurationHost.hidden = false; configuration.update(scenario);
    } else {
      if (configuration) { configuration.dispose(); configuration = null; configurationHost = null; container.replaceChildren(simulationHost); }
      else if (simulationHost.parentNode !== container) container.append(simulationHost);
    }
  }
  function controls(root, result, values) {
    const nextEvent = `event-${(result.stats.publishAttempts ?? result.stats.published) + 1}`;
    const eventId = values.eventId && values.eventId !== autoEventId ? values.eventId : nextEvent; autoEventId = nextEvent;
    const producer = element('form', 'broker-publisher'); producer.append(element('h3', '', 'Публикация сообщения'));
    const inputs = element('div', 'broker-form-grid'); inputs.append(field('eventId', 'Идентификатор события', 'text', eventId));
    if (result.broker === 'kafka') {
      inputs.append(field('key', 'Ключ сообщения', 'text', values.key ?? 'object-1'));
      inputs.append(field('partition', 'Партиция публикации', 'select', values.partition ?? '', [['', 'По учебной хеш-функции ключа'], ...result.state.partitions.map(p => [String(p.id), `Партиция ${p.id}`]) ]));
    }
    else inputs.append(field('routingKey', 'Routing key', 'text', values.routingKey ?? result.config.bindings[0].routingKey));
    producer.append(inputs, field('payload', 'Содержимое сообщения', 'textarea', values.payload ?? '{"objectId":"object-1"}'));
    const publish = element('button', 'button primary', 'Опубликовать'); publish.type = 'submit'; publish.dataset.brokerAction = 'publish'; publish.disabled = isLocked(); producer.append(publish);
    producer.addEventListener('submit', event => { event.preventDefault(); const raw = read('payload') || ''; let payload; try { payload = JSON.parse(raw); } catch { payload = raw; }
      append({ type: 'publish', eventId: read('eventId'), payload, ...(result.broker === 'kafka' ? { key: read('key') || '', ...(read('partition') !== '' ? { partition: Number(read('partition')) } : {}) } : { routingKey: read('routingKey') || '' }) });
    });
    root.append(producer);
    const consumption = element('section', 'broker-consumption'); consumption.append(element('h3', '', 'Действия потребителя'));
    const choices = result.state.consumers.map(c => [c.id, `${c.id} (${result.broker === 'kafka' ? c.group : c.queue}, ${c.active ? 'подключён' : 'остановлен'})`]);
    const selected = choices.some(([id]) => id === values.consumer) ? values.consumer : choices[0][0];
    consumption.append(field('consumer', 'Потребитель', 'select', selected, choices));
    const consumer = () => read('consumer');
    if (result.broker === 'rabbitmq') {
      const selectedConsumer = result.state.consumers.find(c => c.id === selected);
      const deliveries = selectedConsumer.unacked.map(m => [String(m.deliveryTag), `tag ${m.deliveryTag}: ${m.eventId}${m.processed ? ', обработано' : ''}`]);
      consumption.append(field('deliveryTag', 'Полученное сообщение', 'select', deliveries.some(([id]) => id === values.deliveryTag) ? values.deliveryTag : deliveries[0]?.[0] || '', deliveries.length ? deliveries : [['', 'Нет unacked сообщений']]));
    }
    consumption.querySelector('[data-broker-field="consumer"]').addEventListener('change', () => render());
    const action = type => ({ type, consumer: consumer(), ...(result.broker === 'rabbitmq' && ['process', 'ack', 'nack'].includes(type) && read('deliveryTag') ? { deliveryTag: Number(read('deliveryTag')) } : {}) });
    const buttons = element('div', 'broker-actions'); buttons.append(actionButton('poll', 'Получить', () => action('poll')), actionButton('process', 'Обработать', () => action('process')));
    if (result.broker === 'kafka') buttons.append(actionButton('commit', 'Commit offsets', () => action('commit')));
    else buttons.append(actionButton('ack', 'Ack', () => action('ack')), actionButton('nack-requeue', 'Nack и вернуть', () => ({ ...action('nack'), requeue: true })), actionButton('nack-reject', 'Nack без возврата', () => ({ ...action('nack'), requeue: false })));
    buttons.append(actionButton('crash', 'Сбой потребителя', () => action('crash')), actionButton('join', 'Подключить снова', () => action('join'))); consumption.append(buttons);
    consumption.append(element('p', 'broker-muted', result.broker === 'kafka' ? 'Poll перемещает позицию чтения. Commit сохраняет offset группы. Обработка моделирует отдельное бизнес-действие.' : `Prefetch ${result.config.prefetch} на потребителя. Каждый потребитель использует отдельный канал; delivery tag действует в его канале.`));
    root.append(consumption);
  }
  function kafkaClusterView(root, result) {
    const topology = element('section', 'kafka-cluster-view'); topology.dataset.kafkaTopology = '';
    topology.append(element('h3', '', 'Карта кластера'), element('p', 'broker-muted', 'Leader принимает запись. Последователи копируют журнал отдельным шагом «Синхронизировать». ISR — текущие синхронные реплики; HW — граница видимых записей.'));
    const brokers = element('div', 'kafka-brokers');
    for (const broker of result.state.brokers) {
      const card = element('article', 'kafka-broker' + (broker.active ? '' : ' offline')); card.dataset.kafkaBroker = broker.id;
      card.append(element('h4', '', broker.id), element('p', 'kafka-broker-status', broker.active ? 'Работает' : 'Остановлен'));
      const led = result.state.partitions.filter(partition => partition.leader === broker.id).map(partition => `p${partition.id}`);
      card.append(element('p', 'broker-muted', led.length ? `Лидер: ${led.join(', ')}` : 'Лидерских партиций нет'));
      const actions = element('div', 'broker-actions');
      const fail = actionButton('broker-down', 'Остановить', () => ({ type: 'broker-down', broker: broker.id }));
      const start = actionButton('broker-up', 'Запустить', () => ({ type: 'broker-up', broker: broker.id }));
      const replicate = actionButton('replicate', 'Синхронизировать', () => ({ type: 'replicate', broker: broker.id }));
      for (const button of [fail, start, replicate]) { button.dataset.kafkaBroker = broker.id; button.setAttribute('aria-label', button.textContent + ' брокер ' + broker.id); }
      fail.disabled = isLocked() || !broker.active; start.disabled = isLocked() || broker.active; replicate.disabled = isLocked() || !broker.active;
      actions.append(fail, start, replicate); card.append(actions); brokers.append(card);
    }
    topology.append(brokers);
    const partitions = element('div', 'kafka-partitions');
    for (const partition of result.state.partitions) {
      const card = element('article', 'kafka-partition'); card.dataset.kafkaPartition = String(partition.id);
      const effectiveMinISR = result.state.effectiveMinInSyncReplicas ?? Math.min(result.config.minInSyncReplicas, result.config.replicationFactor);
      card.append(element('h4', '', `Партиция p${partition.id}`), element('p', 'kafka-partition-status', `Лидер: ${partition.leader || 'недоступен'} · ISR: ${partition.isr.join(', ') || 'пуст'} · Эффективный minISR: ${effectiveMinISR} · HW: ${partition.highWatermark}`));
      const replicas = element('div', 'kafka-replicas');
      const leader = partition.replicas.find(replica => replica.broker === partition.leader);
      for (const replica of partition.replicas) {
        const role = replica.broker === partition.leader ? 'Leader' : 'Follower';
        const chip = element('div', 'kafka-replica' + (role === 'Leader' ? ' leader' : '') + (replica.inSync ? ' in-sync' : ' out-of-sync') + (replica.online ? '' : ' offline'));
        chip.dataset.kafkaReplica = replica.broker;
        const lag = leader ? String(Math.max(0, leader.logEndOffset - (replica.matchOffset ?? replica.logEndOffset))) : '—';
        chip.append(element('strong', '', replica.broker), element('span', '', `${role} · ${replica.online ? 'работает' : 'остановлена'}`), element('span', '', `${replica.inSync ? 'В ISR' : 'Вне ISR'} · LEO ${replica.logEndOffset} · совпадает ${replica.matchOffset ?? replica.logEndOffset} · lag ${lag}`)); replicas.append(chip);
      }
      card.append(replicas); partitions.append(card);
    }
    topology.append(partitions, element('p', 'broker-muted', 'При работающем лидере возвращённый брокер входит в ISR после синхронизации. Если лидера нет, подходящая бывшая ISR-реплика может восстановить лидерство. Отставшая реплика не выбирается лидером принудительно.'));
    root.append(topology);
  }
  function producerResultsView(root, result) {
    root.append(element('h3', '', 'Результаты публикаций'));
    const labels = { pending: 'Ожидает репликации', acknowledged: 'Подтверждена producer', unconfirmed: 'Без подтверждения producer', failed: 'Ошибка публикации', lost: 'Утрачена после сбоя лидера' };
    root.append(table(['Попытка / событие', 'Партиция / offset', 'acks', 'Результат producer', 'Наблюдение симулятора'], (result.producerResults || []).map(attempt => [`${attempt.id} · ${attempt.eventId}`, attempt.partition == null ? '—' : `p${attempt.partition} / ${attempt.offset ?? '—'}`, String(attempt.acks), labels[attempt.status] || attempt.status, [attempt.acknowledged ? 'ACK был получен' : '', attempt.lost ? 'Запись утрачена' : '', attempt.error || attempt.observation || ''].filter(Boolean).join('. ') || '—']), 'Публикаций ещё нет'));
    root.append(element('p', 'broker-muted', 'acks=all ждёт все текущие ISR. Эффективный нижний порог — min(minISR, RF): настройка minISR ограничивается числом реплик. ACK producer, HW и committed offset потребителя обозначают разные события. acks=0 не даёт producer подтверждения доставки.'));
    const stats = element('dl', 'broker-stats kafka-producer-stats');
    for (const [key, title] of [['publishAttempts', 'Попыток публикации'], ['producerAcknowledged', 'Получено ACK producer'], ['producerPending', 'Ожидают подтверждения'], ['producerFailed', 'Ошибок producer'], ['producerUnconfirmed', 'Отправлено без ACK'], ['lostRecords', 'Утрачено записей'], ['leaderElections', 'Выборов лидера'], ['replicaSyncs', 'Синхронизаций реплик']]) stats.append(element('dt', '', title), element('dd', '', result.stats[key] ?? 0));
    root.append(stats);
  }
  function kafkaView(root, result) {
    root.append(element('h3', '', 'Партиции и записи'));
    root.append(element('p', 'broker-muted', `Топик: ${result.config.topic}. Записи сохраняются в журнале после commit.`));
    const cluster = Array.isArray(result.state.brokers);
    const rows = result.state.partitions.flatMap(p => p.records.map(m => [p.id, m.offset, m.eventId, m.key || 'пустой ключ', payloadText(m.payload), ...(cluster ? [m.committed ? 'Видима по HW' : 'Ожидает репликации'] : [])]));
    root.append(table(['Партиция', 'Offset', 'Событие', 'Ключ', 'Содержимое', ...(cluster ? ['Видимость записи'] : [])], rows));
    for (const group of result.state.groups) {
      root.append(element('h3', '', `Группа ${group.id}`));
      root.append(element('p', 'broker-muted', `Committed offsets (следующая запись): ${group.committed.map((v, p) => `p${p}=${v}`).join(', ')}`));
      root.append(table(['Потребитель', 'Статус', 'Партиции', 'Полученная запись'], result.state.consumers.filter(c => c.group === group.id).map(c => [c.id, c.active ? 'Подключён' : 'Остановлен', c.assignments.length ? c.assignments.join(', ') : 'Нет', c.inflight.map(m => `${m.eventId} p${m.partition}/${m.offset}${m.processed ? ', обработано' : ''}`).join('; ') || 'Нет'])));
      root.append(table(['Событие', 'Бизнес-обработок в этой группе'], group.processed.map(x => [x.eventId, x.count]), 'В этой группе ещё не было бизнес-обработки'));
    }
  }
  function rabbitView(root, result) {
    root.append(element('h3', '', `Direct exchange ${result.config.exchange}`));
    root.append(table(['Routing key', 'Очередь'], result.config.bindings.map(b => [b.routingKey || '(пустой ключ)', b.queue])));
    root.append(element('h3', '', 'Очереди'));
    root.append(table(['Очередь', 'Ready', 'Unacked', 'DLQ'], result.state.queues.map(q => [q.id, q.ready.length, result.state.consumers.filter(c => c.queue === q.id).reduce((n, c) => n + c.unacked.length, 0), q.deadLetter.length])));
    for (const q of result.state.queues) {
      const details = element('details', 'broker-queue'); details.open = true; details.append(element('summary', '', `Очередь ${q.id}`));
      const rows = [...q.ready.map(m => ['Ready', m.eventId, m.redelivered ? 'Да' : 'Нет', '', payloadText(m.payload)]), ...result.state.consumers.filter(c => c.queue === q.id).flatMap(c => c.unacked.map(m => [`${c.id}, tag ${m.deliveryTag}`, m.eventId, m.redelivered ? 'Да' : 'Нет', m.processed ? 'Да' : 'Нет', payloadText(m.payload)])), ...q.deadLetter.map(m => ['DLQ', m.eventId, m.redelivered ? 'Да' : 'Нет', '', payloadText(m.payload)])];
      details.append(table(['Состояние', 'Событие', 'Redelivered', 'Обработано', 'Содержимое'], rows.slice(0, 30)));
      if (rows.length > 30) details.append(element('p', 'broker-muted', `Показаны 30 из ${rows.length} сообщений. Полная история остаётся в JSON сценария.`));
      details.append(table(['Событие', 'Бизнес-обработок в этой очереди'], q.processed.map(x => [x.eventId, x.count]), 'Бизнес-обработки пока нет')); root.append(details);
    }
    root.append(element('p', 'broker-muted', result.config.deadLetter ? 'Для каждой очереди в модели настроены DLX и DLQ. Nack без возврата отправляет сообщение в DLQ.' : 'DLX/DLQ не настроены. Nack без возврата удаляет сообщение.'));
  }
  function render() {
    if (disposed) return;
    let values = Object.fromEntries(['eventId', 'key', 'partition', 'routingKey', 'payload', 'consumer', 'deliveryTag'].map(name => [name, read(name)]));
    let root;
    try {
      const nextContext = String(getContextKey());
      if (contextKey !== null && contextKey !== nextContext) {
        configuration?.dispose(); configuration = null; configurationHost = null; simulationHost = null;
        renderedKey = ''; renderedRoot = null; autoEventId = ''; profileFingerprint = ''; values = {}; container.replaceChildren();
      }
      contextKey = nextContext;
      const scenario = parseBrokerDocument(getSource());
      ensureHosts(scenario);
      const fingerprint = JSON.stringify([scenario.broker, scenario.config]);
      const profileChanged = profileFingerprint !== fingerprint;
      if (profileChanged) values = {};
      const consumer = scenario.config.consumers.some(item => item.id === values.consumer) ? values.consumer : scenario.config.consumers[0].id;
      const key = JSON.stringify([scenario, Boolean(isLocked()), consumer]);
      // Formatting and parent save/lock notifications often repeat the same
      // scenario. Keep native controls and their focus while their view is unchanged.
      if (key === renderedKey && renderedRoot?.parentNode === simulationHost && simulationHost.parentNode === container) return;
      const result = replayBrokerSimulation(scenario);
      container.classList.add('broker-simulator'); simulationHost.replaceChildren();
      root = element('div', 'broker-content'); simulationHost.append(root);
      if (profileChanged) autoEventId = '';
      profileFingerprint = fingerprint;
      root.append(element('h2', '', result.broker === 'kafka' ? scenario.version === 2 ? 'Учебный кластер Kafka' : 'Симулятор Kafka' : 'Симулятор RabbitMQ'));
      root.append(element('p', 'broker-scope', result.broker === 'kafka' ? scenario.version === 2 ? 'Один топик, ручная репликация и classic consumer groups. Порядок сохраняется внутри партиции; получение, бизнес-обработка и commit выполняются отдельными шагами.' : 'Учебная модель classic consumer groups: одна запись за poll, eager rebalance. Ключ использует учебную хеш-функцию. Порядок сохраняется внутри партиции. Репликация и транзакции не моделируются.' : 'Учебная модель AMQP 0-9-1: direct exchange, manual ack и prefetch. Возврат помещает сообщение в начало очереди. Репликация, TTL и publisher confirms не моделируются.'));
      const error = element('p', 'broker-error'); error.dataset.brokerError = ''; error.setAttribute('role', 'alert'); error.hidden = true; root.append(error);
      if (scenario.version === 2) {
        root.append(element('p', 'kafka-cluster-scope', 'Модель классического ISR с ручной репликацией и чистым выбором лидера. ELR, сетевые таймеры, повреждение диска и транзакции требуют отдельной практики.'));
        kafkaClusterView(root, result);
      }
      controls(root, result, values);
      const stats = element('dl', 'broker-stats');
      for (const [key, title] of [['published', 'Публикаций'], ['deliveries', 'Доставок'], ['processed', 'Бизнес-обработок'], ['duplicates', 'Повторных обработок']]) { stats.append(element('dt', '', title), element('dd', '', result.stats[key])); }
      root.append(stats);
      if (result.broker === 'kafka') { kafkaView(root, result); if (scenario.version === 2) producerResultsView(root, result); } else rabbitView(root, result);
      const heading = element('div', 'broker-history-heading'); heading.append(element('h3', '', 'Журнал действий'));
      const undo = element('button', 'button outline', 'Убрать последний шаг'); undo.type = 'button'; undo.dataset.brokerAction = 'undo'; undo.disabled = isLocked() || !result.log.length;
      undo.addEventListener('click', () => { if (isLocked() || disposed) return; try { const doc = parseBrokerDocument(getSource()); doc.actions.pop(); setSource(JSON.stringify(doc, null, 2)); render(); } catch (error) { showError(error.message); } }); heading.append(undo); root.append(heading);
      if (result.log.length) { const list = element('ol', 'broker-log'); const recent = result.log.slice(-50); list.start = recent[0].step; for (const entry of recent) { const li = element('li', entry.accepted ? '' : 'broker-rejected', `${entry.type}: ${entry.message}`); li.dataset.brokerStep = String(entry.step); list.append(li); } root.append(list); }
      else root.append(element('p', 'broker-muted', 'Опубликуйте сообщение и выполните действия потребителя. Каждый шаг сохранится в JSON сценария.'));
      root.append(element('p', 'broker-muted', `${result.log.length} из ${BROKER_LIMITS.actions} шагов. В журнале показаны последние 50.`));
      renderedKey = key; renderedRoot = root;
    } catch (error) {
      renderedKey = ''; renderedRoot = null;
      if (configurationHost) configurationHost.hidden = true;
      if (!simulationHost) simulationHost = element('div', 'broker-simulation-view');
      if (simulationHost.parentNode !== container) container.append(simulationHost);
      container.classList.add('broker-simulator'); simulationHost.replaceChildren();
      root = element('div', 'broker-content'); simulationHost.append(root);
      const message = element('p', 'broker-error', error.message || 'Не удалось прочитать сценарий'); message.setAttribute('role', 'alert'); root.append(message, element('p', 'broker-muted', 'Исправьте JSON в редакторе. Предыдущий текст решения остаётся в редакторе.'));
    }
  }
  render();
  return { render, dispose() { if (disposed) return; disposed = true; configuration?.dispose(); container.replaceChildren(); container.classList.remove('broker-simulator'); } };
}

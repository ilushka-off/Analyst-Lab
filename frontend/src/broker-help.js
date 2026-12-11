const COMMON = 'Это памятка к учебному симулятору: живые Kafka и RabbitMQ не запускаются. JSON содержит version, broker, config и actions. Пример ниже нейтральный; открытие справки не изменяет ваше решение.';

const KAFKA = {
  version: 1,
  broker: 'kafka',
  config: { topic: 'notes', partitions: 2, consumers: [{ id: 'reader-1', group: 'notes-readers' }] },
  actions: [
    { type: 'publish', eventId: 'note-1', key: 'note-17', payload: { noteId: 17 } },
    { type: 'poll', consumer: 'reader-1' },
    { type: 'process', consumer: 'reader-1' },
    { type: 'commit', consumer: 'reader-1' },
  ],
};
const RABBIT = {
  version: 1,
  broker: 'rabbitmq',
  config: {
    exchange: 'notes-events', bindings: [{ queue: 'notes-alerts', routingKey: 'note.created' }],
    prefetch: 1, deadLetter: true, consumers: [{ id: 'reader-1', queue: 'notes-alerts' }],
  },
  actions: [
    { type: 'publish', eventId: 'note-1', routingKey: 'note.created', payload: { noteId: 17 } },
    { type: 'poll', consumer: 'reader-1' },
    { type: 'process', consumer: 'reader-1', deliveryTag: 1 },
    { type: 'ack', consumer: 'reader-1', deliveryTag: 1 },
  ],
};
const CLUSTER = {
  version: 2,
  broker: 'kafka',
  config: {
    topic: 'notes', partitions: 1, brokers: ['broker-1', 'broker-2'],
    replicationFactor: 2, minInSyncReplicas: 2, acks: 'all',
    consumers: [{ id: 'reader-1', group: 'notes-readers' }],
  },
  actions: [
    { type: 'publish', eventId: 'note-1', key: 'note-17', partition: 0, payload: { noteId: 17 } },
    { type: 'replicate', broker: 'broker-2', partition: 0 },
    { type: 'poll', consumer: 'reader-1', partition: 0 },
    { type: 'process', consumer: 'reader-1' },
    { type: 'commit', consumer: 'reader-1' },
  ],
};

const KAFKA_TEXT = 'Kafka, version: 1 — доставка без модели реплик. В config задайте topic, partitions и consumers с id и group. Ключ key определяет партицию; partition позволяет выбрать её явно. Внутри группы партиция назначается одному активному потребителю. publish записывает событие; poll получает, process отмечает бизнес-обработку, commit сохраняет следующий offset. Commit не удаляет запись из журнала. crash и join моделируют отключение и возвращение потребителя. Для реплик, ISR и acks используется Kafka version: 2.';
const RABBIT_TEXT = 'RabbitMQ, version: 1. В config задайте exchange, bindings, prefetch, deadLetter и consumers с id и queue. Routing key сравнивается с binding точно; это модель прямой маршрутизации, без wildcard. ready — сообщения в очереди; poll переводит доставку в unacked. Prefetch ограничивает число unacked у одного потребителя. process отмечает бизнес-обработку, ack подтверждает доставку и удаляет её из очереди. deliveryTag относится к каналу выбранного потребителя. nack с requeue: true возвращает сообщение, а с requeue: false отправляет его в DLQ при deadLetter: true; без DLQ оно удаляется. Несовпавший routing key не отправляет сообщение в DLQ. crash возвращает unacked в очередь; join подключает потребителя снова.';
const CLUSTER_TEXT = 'Kafka Cluster, version: 2. В config задайте topic, partitions, brokers, replicationFactor, minInSyncReplicas, acks и consumers с id и group. ISR — синхронные реплики партиции; состав ISR, лидер и high watermark рассчитываются симулятором, их не добавляют в config. acks: 0 не ждёт ответа producer, acks: 1 подтверждает запись у лидера, acks: "all" ждёт все текущие ISR. В этой модели нижний порог minInSyncReplicas ограничен replicationFactor: effective minISR = min(minInSyncReplicas, replicationFactor). Реплики догоняют отдельным действием replicate; без него producer может остаться pending. broker-down и broker-up выключают и возвращают брокер; после возвращения используйте replicate для синхронизации. poll читает только записи до high watermark. process отмечает бизнес-обработку, commit сохраняет offset потребителя — это отдельное подтверждение от producer ACK. Меняйте конфигурацию для отдельных экспериментов: симулятор воспроизводит весь actions с начала, без живой миграции кластера. Отказы диска и резервные копии здесь не моделируются.';

// Read only the format discriminator, so broken config/actions still get useful help.
// A help example never copies an answer, payload or editor state into the dialog.
export function brokerHelp(source) {
  let document;
  try { document = typeof source === 'string' ? JSON.parse(source) : source; } catch { /* Show the valid neutral fallback. */ }
  const object = document && typeof document === 'object' && !Array.isArray(document);
  const version = object ? Object.getOwnPropertyDescriptor(document, 'version')?.value : undefined;
  const broker = object ? Object.getOwnPropertyDescriptor(document, 'broker')?.value : undefined;
  let text, example;
  if (version === 2 && broker === 'kafka') { text = CLUSTER_TEXT; example = CLUSTER; }
  else if (version === 1 && broker === 'rabbitmq') { text = RABBIT_TEXT; example = RABBIT; }
  else if (version === 1 && broker === 'kafka') { text = KAFKA_TEXT; example = KAFKA; }
  else {
    text = 'Формат текущего документа пока не определён. Для Kafka задайте version: 1 или 2 и broker: "kafka"; для RabbitMQ — version: 1 и broker: "rabbitmq". Пока показан валидный пример Kafka version: 1. ' + KAFKA_TEXT;
    example = KAFKA;
  }
  return [COMMON + '\n\n' + text, JSON.stringify(example, null, 2)];
}

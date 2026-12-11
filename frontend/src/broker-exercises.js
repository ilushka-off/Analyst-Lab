import { GRADES, isGrade } from './grades.js';
import { createBrokerDocument, createKafkaClusterDocument } from './broker-simulator.js';

const CONTEXT = Object.freeze({
  bookstore: { title: 'Книжный магазин', object: 'заказ', event: 'order.created', key: 'orderId', topic: 'orders', worker: 'fulfilment', reader: 'notifications', fault: 'уведомление о заказе не должно отправляться повторно' },
  booking: { title: 'Бронирование услуг', object: 'бронирование', event: 'booking.confirmed', key: 'bookingId', topic: 'bookings', worker: 'reservations', reader: 'notifications', fault: 'подтверждение бронирования не должно отправляться повторно' },
  delivery: { title: 'Доставка еды', object: 'заказ доставки', event: 'delivery.created', key: 'deliveryId', topic: 'deliveries', worker: 'dispatch', reader: 'notifications', fault: 'заказ не должен назначаться курьеру повторно' },
  learning: { title: 'Онлайн-обучение', object: 'прогресс урока', event: 'lesson.completed', key: 'enrollmentId', topic: 'learning-events', worker: 'progress', reader: 'notifications', fault: 'завершение урока не должно повторно увеличивать прогресс' },
  warehouse: { title: 'Складской учёт', object: 'поступление', event: 'receipt.accepted', key: 'receiptId', topic: 'receipts', worker: 'stock', reader: 'audit', fault: 'повтор поступления не должен повторно увеличивать остаток' },
});

function context(domainId, metadata) {
  if (CONTEXT[domainId]) return CONTEXT[domainId];
  if (!metadata || typeof metadata.title !== 'string' || !metadata.title.trim()) return undefined;
  const topic = String(domainId).replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 30) || 'domain-events';
  return { title: metadata.title.slice(0, 300), object: 'объект предметной области', event: 'object.changed', key: 'objectId', topic, worker: 'processing', reader: 'audit', fault: 'повтор события не должен повторно менять бизнес-результат' };
}

function starter(c, level) {
  const broker = ['junior', 'middle_plus'].includes(level) ? 'kafka' : 'rabbitmq';
  const doc = createBrokerDocument(broker);
  if (broker === 'kafka') {
    doc.config.topic = c.topic;
    doc.config.partitions = level === 'junior' ? 2 : 3;
    doc.config.consumers = [{ id: 'consumer-1', group: c.worker }, { id: 'consumer-2', group: c.worker }];
    if (level === 'middle_plus') doc.config.consumers.push({ id: 'observer', group: c.reader });
  } else {
    doc.config.exchange = c.topic;
    doc.config.bindings = [{ queue: c.worker, routingKey: c.event }];
    doc.config.consumers = [{ id: 'consumer-1', queue: c.worker }, { id: 'consumer-2', queue: c.worker }];
    doc.config.prefetch = level === 'middle' ? 1 : 2;
    if (level === 'senior') {
      doc.config.bindings.push({ queue: c.reader, routingKey: c.event });
      doc.config.consumers.push({ id: 'observer', queue: c.reader });
    }
  }
  return JSON.stringify(doc, null, 2);
}

/** Public briefs and neutral JSON scenarios. No assessor answers are embedded. */
function buildLegacyBrokerExercise(domainId, level, domainMetadata) {
  const c = context(domainId, domainMetadata);
  if (!c || !isGrade(level)) return undefined;
  const variants = {
    junior: {
      title: 'Kafka: ключ, партиция и offset',
      task: `Сервис публикует изменения объекта «${c.object}». Добавьте не менее четырёх событий: два для одного ${c.key} и два для другого. Используйте ключ сообщения и наблюдайте распределение по двум партициям. Получите, обработайте и закоммитьте записи потребителями одной группы. Сравните позицию чтения с committed offset и проверьте, остались ли записи в журнале после commit. Сформулируйте, какой порядок можно обещать для одного объекта и какой порядок между партициями не задан. Совпадение разных ключей в одной партиции допустимо.`,
      checklist: ['События одного объекта используют согласованный ключ.', 'Порядок проверен внутри каждой партиции.', 'Получение, бизнес-обработка и commit показаны отдельными шагами.', 'Пояснён смысл следующего committed offset и сохранения журнала.'],
    },
    middle: {
      title: 'RabbitMQ: ack, prefetch и повтор доставки',
      task: `В очередь поступают события ${c.event}; ${c.fault}. Опубликуйте два сообщения с разными eventId и точным routing key из bindings. Покажите работу prefetch=1: получение без подтверждения ограничивает этого потребителя. Смоделируйте сбой после бизнес-обработки первого сообщения до ack, получение другим потребителем и повторную обработку. Затем подтвердите сообщение. Объясните, где нужна идемпотентность, и сравните nack с возвратом и без возврата.`,
      checklist: ['Prefetch проверен до и после подтверждения.', 'Сбой воспроизведён между обработкой и ack.', 'Повторная доставка отличается от повторной бизнес-обработки.', 'Показаны возврат в очередь и отправка в настроенную DLQ.'],
    },
    middle_plus: {
      title: 'Kafka: сбой, rebalance и независимые группы',
      task: `Две реплики обрабатывают события объекта «${c.object}» в группе ${c.worker}, а отдельная группа ${c.reader} читает тот же журнал. Опубликуйте несколько событий, обработайте одно в первой группе без commit и отключите его потребителя. Покажите новое назначение партиций и повторное получение после rebalance. Проверьте offsets обеих групп и объясните риск повторного бизнес-эффекта: ${c.fault}. Отдельно воспроизведите commit до обработки с последующим сбоем. Сопоставьте оба порядка действий и предложите границу идемпотентности вне брокера.`,
      checklist: ['Партиция имеет одного активного владельца внутри группы.', 'Назначения и повтор после rebalance зафиксированы в журнале.', 'Проверены независимые committed offsets двух групп.', 'Показаны риски обработки до commit и commit до обработки.'],
    },
    senior: {
      title: 'RabbitMQ: маршрутизация, конкуренция и DLQ',
      task: `Один direct exchange направляет ${c.event} в очереди ${c.worker} и ${c.reader}. В первой очереди работают два конкурирующих потребителя с prefetch=2. Создайте сценарий доставки в обе очереди, сбоя одного потребителя с unacked сообщениями и восстановления другим. Одно некорректное сообщение отклоните без возврата, затем опубликуйте сообщение с routing key, которого нет в bindings. Сравните результаты этих действий. Объясните границы независимости очередей, ограничение prefetch, риск бесконечного requeue и требования к ручному повтору из DLQ, включая eventId и защиту бизнес-эффекта.`,
      checklist: ['Проверены точные bindings и независимые копии в двух очередях.', 'Конкуренция потребителей и возврат unacked после сбоя показаны явно.', 'Отклонение без возврата отделено от немаршрутизируемой публикации.', 'Обоснованы ограничение повторов и безопасный повтор из DLQ.'],
    },
  };
  const item = variants[level];
  return {
    id: `broker-${domainId}-${level}`, lab: 'broker', domainId,
    title: item.title, level, minutes: level === 'junior' ? 15 : 20,
    description: `${item.task}\n\nПредметная область: ${c.title}.\n\nРезультат: сохранённый JSON-сценарий с журналом действий и пояснение наблюдений в комментарии к работе. Используйте интерфейс симулятора или редактируйте JSON. Настройки и действия воспроизводятся детерминированно; реальный брокер запускать не требуется. Учебная модель Kafka использует classic groups и eager rebalance; партиционер учебный. RabbitMQ моделирует direct exchange, отдельный канал каждого потребителя и manual ack. Репликация, транзакции, TTL и publisher confirms вне симуляции.`,
    starter: starter(c, level), format: 'json', checklist: item.checklist,
    changeRequest: `Добавился ещё один сервис обработки событий объекта «${c.object}». Покажите, как сохранить независимую обработку и что произойдёт при повторном поступлении одного eventId. Объясните необходимые изменения конфигурации и защиты бизнес-эффекта.`,
  };
}

const LEGACY_BROKERS = Object.freeze({ junior: 'kafka', middle: 'rabbitmq', middle_plus: 'kafka', senior: 'rabbitmq' });

function counterpartStarter(c, level, broker) {
  const doc = createBrokerDocument(broker);
  if (broker === 'kafka') {
    doc.config.topic = c.topic;
    doc.config.partitions = level === 'senior' ? 3 : 2;
    doc.config.consumers = [{ id: 'consumer-1', group: c.worker }, { id: 'consumer-2', group: c.worker }];
    if (level === 'senior') doc.config.consumers.push({ id: 'consumer-3', group: c.worker }, { id: 'observer', group: c.reader });
  } else {
    doc.config.exchange = c.topic;
    doc.config.bindings = [{ queue: c.worker, routingKey: c.event }];
    doc.config.consumers = [{ id: 'consumer-1', queue: c.worker }];
    doc.config.prefetch = level === 'junior' ? 1 : 2;
    doc.config.deadLetter = level !== 'junior';
    if (level === 'middle_plus') doc.config.consumers.push({ id: 'consumer-2', queue: c.worker });
  }
  return JSON.stringify(doc, null, 2);
}

/** Both brokers are selectable at every grade. Legacy defaults and IDs stay stable. */
export function buildBrokerExercise(domainId, level, domainMetadata, broker = LEGACY_BROKERS[level]) {
  if (!isGrade(level) || !['kafka', 'rabbitmq'].includes(broker)) return undefined;
  const legacy = buildLegacyBrokerExercise(domainId, level, domainMetadata);
  if (!legacy || broker === LEGACY_BROKERS[level]) return legacy;
  const c = context(domainId, domainMetadata);
  const counterparts = {
    junior: {
      title: 'RabbitMQ: exchange, очередь и ack',
      task: `Сервис публикует событие ${c.event} об объекте «${c.object}». Изучите direct exchange и binding единственной очереди. Опубликуйте два сообщения с разными eventId и точным routing key из конфигурации, затем одно сообщение с другим routing key. Получите первое сообщение, отдельно выполните бизнес-обработку и ack. Сравните ready и unacked до получения, после него и после подтверждения. Объясните судьбу публикации с другим routing key и где в этой модели можно увидеть её результат. Не меняйте конфигурацию между этими шагами.`,
      checklist: ['Маршрут связывает exchange, routing key и очередь.', 'Основной путь воспроизведён на разных eventId.', 'Получение, бизнес-обработка и ack показаны отдельно.', 'Наблюдения ready/unacked и публикация с другим ключом объяснены по журналу.'],
    },
    middle: {
      title: 'Kafka: commit и повтор после сбоя',
      task: `Обработчик событий ${c.event} работает в группе ${c.worker}; ${c.fault}. Опубликуйте три сообщения с устойчивыми eventId. По назначениям партиций выберите владельца одной записи, получите и обработайте её без commit, затем остановите этого потребителя. Проследите повторное получение другим владельцем и сравните позицию чтения с committed offset. Верните остановленный экземпляр через join. Отдельно воспроизведите commit до process с последующим сбоем. Сопоставьте риск повторного бизнес-эффекта и риск пропуска обработки; предложите, какие данные приложение должно хранить для безопасного повтора.`,
      checklist: ['Позиция потребителя и committed offset группы показаны раздельно.', 'Для сбоя выбран фактический владелец партиции.', 'Сравнены оба порядка process/commit и их последствия после сбоя.', 'Обоснована защита бизнес-эффекта с устойчивым eventId.'],
    },
    middle_plus: {
      title: 'RabbitMQ: конкурирующие потребители и DLQ',
      task: `Два потребителя конкурируют за события ${c.event} в очереди ${c.worker} с prefetch=2; ${c.fault}. Опубликуйте минимум три сообщения. Проверьте ограничение unacked для каждого канала и распределение доставок. Остановите потребителя с незавершёнными доставками и восстановите обработку другим. Покажите nack с возвратом и без возврата в настроенную DLQ, затем сравните с публикацией без подходящего binding. Объясните, где могла повториться бизнес-обработка, чем конкуренция в одной очереди отличается от независимой подписки и какие ограничения повторов нужны вне этого симулятора.`,
      checklist: ['Prefetch и delivery tag рассматриваются в границах канала.', 'Возврат unacked после сбоя проверен на конкурирующих потребителях.', 'Requeue, настроенная DLQ и unroutable различаются по наблюдениям.', 'Предложены защита повторного эффекта и ограничение повторных попыток.'],
    },
    senior: {
      title: 'Kafka: перекос ключей и восстановление групп',
      task: `События объекта «${c.object}» обрабатываются тремя экземплярами группы ${c.worker}; группа ${c.reader} читает журнал независимо. Подготовьте два отдельных прогона с одинаковой последовательностью ключей: на двух и на трёх партициях. Перед каждым прогоном очистите actions; после публикации конфигурацию прогона не меняйте. Используйте несколько событий одного активного объекта и редкие события других объектов. Сопоставьте распределение ключей, назначения и простаивающих потребителей. На одном прогоне воспроизведите сбой владельца после process до commit и восстановление через crash/join; сравните offsets обеих групп. Обоснуйте ключ и число партиций через порядок по объекту и параллельность. Опишите наблюдения, нужные для восстановления отстающей группы и предотвращения повторного бизнес-эффекта: ${c.fault}. Не выводите реальную пропускную способность из этого учебного прогона; реплики брокеров и ISR здесь не моделируются.`,
      checklist: ['Сравниваются независимые прогоны, а изменение конфигурации не выдаётся за миграцию живого топика.', 'Ключ и число партиций связаны с порядком, перекосом нагрузки и доступной параллельностью.', 'Восстановление владельца и независимость offsets групп подтверждены журналом.', 'Граница идемпотентности и ограничения учебной модели явно обоснованы.'],
    },
  };
  const item = counterparts[level];
  const scope = legacy.description.slice(legacy.description.indexOf('\n\nПредметная область:'));
  return { ...legacy, id: `broker-${domainId}-${broker}-${level}`, title: item.title,
    description: item.task + scope, starter: counterpartStarter(c, level, broker), checklist: item.checklist };
}


/** Cluster exercises use a new document version; legacy briefs and defaults stay intact. */
export function buildKafkaClusterExercise(domainId, level, domainMetadata) {
  const c = context(domainId, domainMetadata);
  if (!c || !isGrade(level)) return undefined;
  const variants = {
    junior: {
      title: 'Kafka Cluster: партиции, реплики и первый отказ',
      task: `Сервис публикует событие ${c.event} об объекте «${c.object}». Изучите карту двух партиций и двух брокеров: определите лидера и follower каждой партиции. Опубликуйте сообщение в выбранную партицию, сравните producer acknowledgement с доступностью записи для потребителя, затем выполните репликацию follower. Получите, обработайте и закоммитьте запись. После этого остановите текущего лидера выбранной партиции и проверьте, где находится сохранённая запись и кто стал новым лидером. Верните брокер и выполните синхронизацию. Свяжите ключ, партицию и реплики с порядком и сохранностью события; изменение исходной конфигурации не является миграцией живого топика.`,
      checklist: ['Лидер, follower и назначения партиций найдены на карте.', 'Отдельно показаны публикация, репликация, получение и consumer commit.', 'Отказ и возврат одного брокера воспроизведены после репликации.', 'Вывод о сохранности привязан к фактическим копиям и журналу.'],
    },
    middle: {
      title: 'Kafka Cluster: ISR, minISR и доступность записи',
      task: `Для событий ${c.event} настроены три брокера, replication factor 3, minISR 2 и acks=all. Опубликуйте сообщение и сначала синхронизируйте только одного follower. Сравните состояние producer request, текущий ISR, LEO реплик и high watermark; затем синхронизируйте оставшегося участника ISR и проверьте чтение. Остановите одного брокера, повторите публикацию и репликацию. Затем остановите ещё одного и проверьте следующую попытку записи. Верните брокеры, синхронизируйте их и восстановите приём событий. Объясните различие minISR, состава ISR, подтверждения producer и consumer commit.`,
      checklist: ['Ожидание acks=all сопоставлено со всем текущим ISR, а не только с minISR.', 'Проверены отказ одного и двух брокеров и судьба каждой попытки публикации.', 'Отставшая вернувшаяся реплика синхронизирована перед возвратом в ISR.', 'Producer acknowledgement, high watermark и offsets потребителя рассматриваются раздельно.'],
    },
    middle_plus: {
      title: 'Kafka Cluster: acks, потеря хвоста и восстановление',
      task: `Повторная обработка события ${c.event} требует защиты: ${c.fault}. В первом прогоне оставьте acks=1. Опубликуйте запись и остановите её лидера до репликации на followers. Сопоставьте подтверждение producer, новый журнал и доступность записи потребителю; верните старый лидер и синхронизируйте расходящийся хвост. Сохраните версию результата. В отдельном прогоне с acks=all и minISR=2 воспроизведите ожидание репликации, отказ участника ISR и последующее восстановление. Отдельно проверьте acks=0 и сформулируйте, что знает producer о результате отправки. Объясните, почему отказ публикации или отсутствие подтверждения не доказывают отсутствие записи и как приложение организует безопасный повтор.`,
      checklist: ['Подтверждённая лидером нереплицированная запись проверена при смене лидера.', 'Показано восстановление follower с согласованием расходящегося хвоста.', 'Сравниваются отдельные прогоны acks=0, 1 и all с сохранением результатов.', 'Предложены проверяемые границы безопасного повтора и бизнес-идемпотентности.'],
    },
    senior: {
      title: 'Kafka Cluster: конфигурация и план отказоустойчивости',
      task: `Для потока ${c.event} нужно обосновать доступность записи и допустимую потерю данных. Подготовьте независимые прогоны с разными числом партиций, replication factor, minISR и acks, сохраняя версии сценариев. Сравните RF=2/minISR=2 и RF=3/minISR=2 при последовательных отказах брокеров, отдельно проверьте конфигурацию minISR выше RF: сопоставьте настроенное значение, effectiveMinISR и исходы записи до и после отказа. Воспроизведите недоступность всех допустимых лидеров и восстановление с возвратом прежней ISR-реплики, затем синхронизацию остальных. Зафиксируйте состояние каждой producer attempt, high watermark, чтение ранее подтверждённых записей и committed offsets групп. Обоснуйте ключ, число партиций и план восстановления с учётом ${c.fault}; обозначьте допущения ручной репликации, clean election и отсутствия независимых failure domains в одном учебном процессе.`,
      checklist: ['Сравниваются независимые конфигурации, а не переписывается история действующего топика.', 'Настроенный minISR отделён от effectiveMinISR; выбор RF, ISR и acks связан с доступностью и исходами producer attempts.', 'Проверены отсутствие лидера, clean failover и восстановление ISR без выдачи отставшей реплики за безопасного лидера.', 'План содержит доказательства сохранности и ограничения учебной модели; репликация не приравнивается к backup.'],
    },
  };
  const item = variants[level];
  const options = { topic: c.topic, partitions: level === 'junior' ? 2 : 3,
    brokers: level === 'junior' ? ['broker-1', 'broker-2'] : ['broker-1', 'broker-2', 'broker-3'],
    replicationFactor: level === 'junior' ? 2 : 3,
    minInSyncReplicas: level === 'junior' ? 1 : 2, acks: level === 'middle_plus' ? 1 : 'all',
    consumers: [{ id: 'consumer-1', group: c.worker }, { id: 'consumer-2', group: c.worker }] };
  if (level === 'senior') options.consumers.push({ id: 'observer', group: c.reader });
  return { id: `broker-${domainId}-cluster-${level}`, lab: 'broker', domainId,
    title: item.title, level, minutes: level === 'junior' ? 15 : 20, format: 'json',
    description: `${item.task}\n\nПредметная область: ${c.title}.\n\nРезультат: сохранённый JSON-сценарий V2 и объяснение наблюдений в комментарии к работе. Репликация выполняется явными учебными шагами; отказ брокера моделируется без потери его диска. Используются classic ISR и clean leader election. Сетевые задержки, время, ELR, unclean election, транзакции и гарантии реальной производительности не воспроизводятся.`,
    starter: JSON.stringify(createKafkaClusterDocument(options), null, 2), checklist: item.checklist,
    changeRequest: `Добавился независимый сервис чтения события ${c.event}. Покажите его consumer group, затем опишите, как выбранные RF/minISR/acks влияют на запись при отказе брокера и почему producer acknowledgement не означает выполнение бизнес-действия читателем.` };
}

export function getBrokerExercises(domainId, domainMetadata) {
  return GRADES.flatMap(({ id }) => [
    buildBrokerExercise(domainId, id, domainMetadata),
    buildBrokerExercise(domainId, id, domainMetadata, LEGACY_BROKERS[id] === 'kafka' ? 'rabbitmq' : 'kafka'),
    buildKafkaClusterExercise(domainId, id, domainMetadata),
  ]).filter(Boolean);
}

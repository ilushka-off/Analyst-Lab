import { GRADES, isGrade } from './grades.js';
import { createBrokerDocument } from './broker-simulator.js';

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

export function getBrokerExercises(domainId, domainMetadata) {
  return GRADES.flatMap(({ id }) => [
    buildBrokerExercise(domainId, id, domainMetadata),
    buildBrokerExercise(domainId, id, domainMetadata, LEGACY_BROKERS[id] === 'kafka' ? 'rabbitmq' : 'kafka'),
  ]).filter(Boolean);
}

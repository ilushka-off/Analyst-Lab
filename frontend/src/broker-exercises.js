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
export function buildBrokerExercise(domainId, level, domainMetadata) {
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

export function getBrokerExercises(domainId, domainMetadata) {
  return GRADES.map(({ id }) => buildBrokerExercise(domainId, id, domainMetadata)).filter(Boolean);
}

import { getDomain } from './domains.js';
import { isGrade } from './grades.js';

export const REASONING_LABS = Object.freeze(['debug', 'test-design', 'change-impact']);

// These are case inputs, not assessor answers. Every identifier is synthetic.
const CASES = {
  bookstore: {
    noun: 'заказ', entity: 'orders', id: 'orderId', event: 'payment.confirmed', service: 'orders',
    symptom: 'Покупатель видит успешную оплату, но заказ 104 остаётся в NEW.',
    expected: 'Подтверждённая оплата переводит существующий заказ из NEW в PAID один раз.',
    initial: 'NEW', target: 'PAID', parent: 'customers', parentKey: 'customer_id',
    operation: 'создание заказа', endpoint: '/orders',
    spec: 'POST /orders принимает warehouseId, pickupPointId и items: массив из 1–20 позиций. bookId — положительный integer; quantity — integer 1–99. Одна книга встречается один раз. Все книги должны быть доступны на выбранном складе. Цену фиксирует сервер. Покупатель меняет только свои заказы. Доступный остаток книги 7 на складе 2 равен 3. При создании остаток резервируется атомарно; заказ без всех позиций не сохраняется.',
    bounds: 'quantity: 1 и 99 допустимы; items: 1 и 20 допустимы. Нет склада или книги → 404; неверный формат/диапазон/повтор книги → 400; недостаток остатка → 409. Успех → 201 с orderId и сохранённой ценой; чужой заказ → 403.',
    before: 'CREATE TABLE orders (id bigint PRIMARY KEY, warehouse_id bigint NOT NULL, status text NOT NULL);\nCREATE TABLE order_items (order_id bigint REFERENCES orders(id), book_id bigint, quantity int CHECK(quantity>0), PRIMARY KEY(order_id,book_id));\nPOST /orders {warehouseId, items} -> {orderId,status}\nGET /orders/{id} -> {orderId,warehouseId,status,items}\nEvent order.ready.v1 {eventId,orderId,warehouseId}\nКомпоненты: checkout, order-service, warehouse, pickup-point, reporting. Один заказ имеет один склад и одну выдачу.',
    change: 'Один заказ теперь собирается на нескольких складах и может выдаваться частями. Позиция может распределяться между складами; количество по частям должно совпадать с заказанным. Общая сумма заказа сохраняется.',
    slice: 'Первая версия поддерживает несколько частей, но только одну точку выдачи. Не меняйте оплату.',
  },
  booking: {
    noun: 'бронирование', entity: 'reservations', id: 'reservationId', event: 'reservation.confirmed', service: 'booking',
    symptom: 'Клиент получил подтверждение, но бронирование 104 всё ещё PENDING и отсутствует в расписании специалиста.',
    expected: 'Подтверждённая запись переводится из PENDING в CONFIRMED и занимает ровно одно место.',
    initial: 'PENDING', target: 'CONFIRMED', parent: 'slots', parentKey: 'slot_id',
    operation: 'бронирование последнего места', endpoint: '/reservations',
    spec: 'POST /reservations принимает slotId (положительный integer) и clientName (1–80 Unicode-символов после обрезки пробелов по краям). Клиент берётся из авторизации. Слот должен начинаться в будущем по серверному UTC, в точности в момент начала запись уже запрещена. Отменённая бронь не занимает место. В слоте 7 одно место; создание записи атомарно занимает его. Пользователь читает и отменяет только свою запись.',
    bounds: 'clientName: длины 1 и 80 допустимы, пустая строка после trim запрещена. Неверные данные → 400; нет слота → 404; занятый/начавшийся слот → 409; чужая запись → 403. Успех → 201 с reservationId и временем ISO 8601 UTC.',
    before: 'CREATE TABLE reservations (id bigint PRIMARY KEY, client_id bigint NOT NULL, slot_id bigint NOT NULL, status text NOT NULL);\nCREATE UNIQUE INDEX one_booking ON reservations(slot_id) WHERE status = \'CONFIRMED\';\nPOST /reservations {slotId} -> {reservationId,status}\nGET /slots -> [{slotId,available:boolean}]\nEvent reservation.confirmed.v1 {eventId,reservationId,slotId}\nКомпоненты: client-app, booking, schedule, notifications, reporting. Один слот вмещает одного клиента.',
    change: 'Добавлена групповая услуга: слот имеет вместимость N от 1 до 20 клиентов. Отмена освобождает одно место. Переполнение при конкурентной записи запрещено.',
    slice: 'Первая версия допускает групповую запись без листа ожидания. Старые слоты имеют вместимость 1.',
  },
  delivery: {
    noun: 'доставка', entity: 'deliveries', id: 'deliveryId', event: 'delivery.completed', service: 'delivery',
    symptom: 'Курьер завершил доставку 104, клиент получил чек, но приложение показывает DELIVERING.',
    expected: 'Подтверждение назначенного курьера переводит доставку из DELIVERING в DELIVERED; вознаграждение начисляется один раз.',
    initial: 'DELIVERING', target: 'DELIVERED', parent: 'couriers', parentKey: 'courier_id',
    operation: 'создание доставки', endpoint: '/deliveries',
    spec: 'POST /deliveries принимает restaurantId, items (1–30 позиций), address (5–200 Unicode-символов после trim). dishId — положительный integer, quantity — integer 1–10. Повтор dishId запрещён. Все блюда одного ресторана и доступны. Сумму считает сервер. Один клиент может читать только свои заказы. Для блюда 7 осталось 2 порции; резерв всех позиций и создание заказа выполняются атомарно.',
    bounds: 'quantity: 1 и 10 допустимы; items: 1 и 30; address: 5 и 200. Некорректный диапазон/чужой ресторан в составе → 400; нет ресторана/блюда → 404; закончились порции → 409; чужой заказ → 403. Успех → 201 с deliveryId и зафиксированной стоимостью.',
    before: 'CREATE TABLE deliveries (id bigint PRIMARY KEY, courier_id bigint, status text NOT NULL);\nCREATE TABLE courier_rewards (delivery_id bigint PRIMARY KEY REFERENCES deliveries(id), amount numeric(12,2));\nPOST /deliveries/{id}/assign {courierId}\nPOST /deliveries/{id}/complete -> {deliveryId,status}\nEvent delivery.completed.v1 {eventId,deliveryId,courierId}\nКомпоненты: dispatcher, courier-app, delivery, rewards, notifications. Хранится только текущий курьер.',
    change: 'Заказ можно переназначать курьеру. Нужна история назначений; старый курьер после переназначения не может завершить доставку. Вознаграждение получает фактически завершивший доставку курьер.',
    slice: 'Первая версия хранит историю и защищает одно переназначение, без маршрутов и геолокации.',
  },
  learning: {
    noun: 'учебная запись', entity: 'enrollments', id: 'enrollmentId', event: 'course.completed', service: 'learning',
    symptom: 'Студент завершил курс по записи 104, но запись остаётся ACTIVE и сертификат не появился.',
    expected: 'Завершённая запись переводится из ACTIVE в COMPLETED; сертификат выдаётся один раз.',
    initial: 'ACTIVE', target: 'COMPLETED', parent: 'courses', parentKey: 'course_id',
    operation: 'обновление прогресса урока', endpoint: '/progress',
    spec: 'PUT /progress/{enrollmentId}/{lessonId} принимает percent — integer 0–100. Студент берётся из авторизации и изменяет только свою активную запись. Урок должен принадлежать версии курса этой записи. Прогресс может только возрастать; меньшее значение отвергается. Проверка предыдущего значения и обновление атомарны. При 100 впервые сохраняется completedAt по серверному UTC; повтор 100 не меняет время. Для урока 7 текущий прогресс 50.',
    bounds: 'percent: 0 и 100 допустимы для новой записи; для заданного урока минимум 50. Неверный тип/диапазон → 400; нет записи или урока → 404; уменьшение/неактивная запись/урок другой версии → 409; чужая запись → 403. Успех → 200 с percent и completedAt (null до 100).',
    before: 'CREATE TABLE enrollments (id bigint PRIMARY KEY, student_id bigint NOT NULL, course_id bigint NOT NULL, status text NOT NULL);\nCREATE TABLE progress (enrollment_id bigint REFERENCES enrollments(id), lesson_id bigint, percent int CHECK(percent BETWEEN 0 AND 100), PRIMARY KEY(enrollment_id,lesson_id));\nGET /courses/{id}/lessons -> текущий список уроков\nPUT /progress/{enrollmentId}/{lessonId} {percent}\nEvent course.completed.v1 {eventId,enrollmentId,courseId}\nКомпоненты: catalog, learning, certificates, notifications, reporting. У курса только текущий список уроков.',
    change: 'Курс получает версии. Запись и сертификат относятся к определённой версии; публикация новой версии не меняет прогресс уже записанных студентов.',
    slice: 'Первая версия закрепляет версию при записи, без автоматического перевода студентов между версиями.',
  },
  warehouse: {
    noun: 'поступление', entity: 'receipts', id: 'receiptId', event: 'receipt.posted', service: 'stock',
    symptom: 'Документ поступления 104 проведён в интерфейсе, но остаток товара не увеличился и документ остаётся DRAFT в учётном сервисе.',
    expected: 'Проведение переводит документ из DRAFT в POSTED и увеличивает остаток на его количество один раз.',
    initial: 'DRAFT', target: 'POSTED', parent: 'warehouses', parentKey: 'warehouse_id',
    operation: 'проведение поступления', endpoint: '/receipts/104/post',
    spec: 'POST /receipts/{id}/post проводит черновик с 1–50 позициями. productId — положительный integer, quantity — integer 1–10000, price — decimal от 0.01 до 999999.99 с максимум двумя знаками после точки. Товар в документе не повторяется. Кладовщик работает только со своим складом. Проведение атомарно меняет остатки и статус; повтор проведения возвращает прежний результат без повторного увеличения. У документа 104 одна позиция: товар 7, количество 2; остаток до проведения 10.',
    bounds: 'Границы quantity: 1 и 10000; price: 0.01 и 999999.99; позиции: 1 и 50. Некорректные данные → 400; отсутствующий документ/товар → 404; чужой склад → 403; отменённый документ → 409. Успех и повтор → 200 со статусом POSTED; после одного проведения остаток товара 7 равен 12.',
    before: 'CREATE TABLE stock (warehouse_id bigint, product_id bigint, quantity int CHECK(quantity>=0), PRIMARY KEY(warehouse_id,product_id));\nCREATE TABLE receipts (id bigint PRIMARY KEY, warehouse_id bigint NOT NULL, status text NOT NULL);\nPOST /receipts/{id}/post -> {receiptId,status}\nGET /stock?warehouseId= -> [{productId,quantity}]\nEvent receipt.posted.v1 {eventId,receiptId,warehouseId,items:[{productId,quantity}]}\nКомпоненты: warehouse-ui, receipts, stock, purchasing, reporting. У товара один суммарный остаток на складе.',
    change: 'Добавлен учёт партий с датой годности. Остатки и списания учитывают партию; отгрузка выбирает ближайший срок годности и не использует просроченный товар.',
    slice: 'Первая версия хранит партию и срок годности для новых поступлений; согласуйте судьбу существующего остатка без этих данных.',
  },
};

const DEPTH = {
  debug: {
    junior: 'Сопоставьте один запрос, событие и ошибку БД. Опишите наблюдения, одну проверяемую гипотезу и безопасную следующую проверку. Достаточно одного инцидента.',
    middle: 'Разделите факты и гипотезы; приоритизируйте минимум две возможные причины. Проверьте границы транзакции и повтор обработки, предложите восстановление без повторного бизнес-эффекта.',
    middle_plus: 'Учитывайте повторы, конкурентную обработку и нарушение порядка событий. Объясните, какие дополнительные данные отличат гипотезы, и как проверить результат восстановления.',
    senior: 'Разберите совместимость версий при поэтапном выпуске, ограничьте область воздействия, предложите безопасное восстановление и критерии остановки/отката. Не считайте одиночную ошибку доказательством всей причины.',
  },
  'test-design': {
    junior: 'Подготовьте минимум пять кейсов: основной сценарий, невалидные данные и обе допустимые границы одного поля. Для каждого укажите исходные данные, шаги и ожидаемый результат.',
    middle: 'Подготовьте позитивные, негативные и граничные кейсы; добавьте авторизацию, повтор запроса и отсутствие объекта. Разделите классы эквивалентности и дайте приоритеты.',
    middle_plus: 'Добавьте воспроизводимый конкурентный сценарий с барьером запуска двух клиентов, повторы после потери ответа и проверку инвариантов БД. Укажите допустимые исходы обеих операций.',
    senior: 'Определите риск-ориентированную стратегию проверки и минимальный набор регрессии. Добавьте частичный сбой, совместимость старого клиента и диагностические свидетельства; поясните, какие проверки автоматизировать первыми.',
  },
  'change-impact': {
    junior: 'Выделите изменения данных и одного API. Назовите затронутые компоненты и минимум три проверки. Ограничьте первую версию явно заданным сценарием.',
    middle: 'Свяжите изменение правила с таблицами, API, событиями, компонентами и тестами. Отметьте несовместимые изменения и судьбу существующих данных; предложите порядок реализации.',
    middle_plus: 'Добавьте конкурентность, повтор/задержку событий и смешанную работу старой и новой версии. Разделите обязательные изменения и риски; предложите миграцию и проверки инвариантов.',
    senior: 'Составьте поэтапный план внедрения и отката с измеримыми условиями перехода. Укажите владельцев данных, потребителей, обратную совместимость, backfill, сверку данных и ограничения отката после появления новых записей.',
  },
};

const CHECKLISTS = {
  debug: ['Наблюдения привязаны к идентификаторам исходных материалов.', 'Гипотезы отделены от фактов и имеют приоритет.', 'Для каждой гипотезы есть проверка и различающий результат.', 'Восстановление учитывает повторный бизнес-эффект и сохранность данных.', 'Названы недостающие данные и способ подтвердить устранение причины.'],
  'test-design': ['У кейсов есть ID, предусловия, данные, шаги и ожидаемый результат.', 'Позитивные, негативные и граничные сценарии разделены.', 'Покрытие связано с конкретными правилами спецификации.', 'Проверяются состояние данных и бизнес-инварианты, а не только HTTP-код.', 'Приоритеты и допущения объяснены в пределах выбранного грейда.'],
  'change-impact': ['Связаны изменение правила и затронутые артефакты.', 'Рассмотрены таблицы, API, события, компоненты и тесты.', 'Есть последствия для существующих данных и потребителей.', 'Определены порядок миграции, совместимость и риски.', 'Есть проверяемые критерии завершения внедрения и восстановления.'],
};

const material = (id, title, source, format = 'text') => ({ id, title, source, format });

function debugMaterials(c, level) {
  const event = JSON.stringify({ eventId: 'evt-104', [c.id]: 104, version: 2, status: c.target, traceId: 'trace-104', [c.parentKey]: 7 });
  const failures = {
    junior: `BEGIN;\nUPDATE ${c.entity} SET status = '${c.target}', ${c.parentKey} = 7 WHERE id = 104;\nERROR SQLSTATE 23503: violates foreign key constraint ${c.entity}_${c.parentKey}_fk\nDETAIL Key (${c.parentKey})=(7) is not present in table ${c.parent}.\nROLLBACK;`,
    middle: `BEGIN;\nINSERT INTO processed_events(event_id) VALUES ('evt-104');\nCOMMIT;\nBEGIN;\nUPDATE ${c.entity} SET status = '${c.target}' WHERE id = 104;\nERROR SQLSTATE 40001: could not serialize access due to concurrent update\nROLLBACK;\nПовторная доставка: INSERT processed_events -> SQLSTATE 23505 duplicate key event_id=evt-104;`,
    middle_plus: `10:00:01.100 tx=A event=evt-104 version=2 BEGIN\n10:00:01.120 tx=B event=evt-103 version=1 BEGIN\n10:00:01.150 tx=A UPDATE ${c.entity} SET status='${c.target}',version=2 WHERE id=104; COMMIT\n10:00:01.160 tx=B UPDATE ${c.entity} SET status='${c.initial}',version=1 WHERE id=104;\n10:00:01.180 tx=C ERROR SQLSTATE 40001: could not serialize access due to concurrent update; ROLLBACK\n10:00:01.190 tx=B COMMIT;`,
    senior: `10:00:00 deploy ${c.service}-consumer v2 started, v1 still running\n10:00:01 trace=trace-104 consumer=v2 BEGIN\nUPDATE ${c.entity} SET status='${c.target}', processed_version=2 WHERE id=104;\nERROR SQLSTATE 42703: column processed_version does not exist\nROLLBACK;\n10:00:02 consumer=v1 handled event=evt-105 entity=105\n10:00:03 migration add_processed_version: waiting for table lock\nСнимок схемы replica-A: колонки id,status,version,${c.parentKey}; схема replica-B не приложена.`,
  };
  return [
    material('D1', 'D1 · Заявка и снимок состояния', `${c.symptom}\nОжидаемое правило: ${c.expected}\n10:00:04 SELECT id,status,version FROM ${c.entity} WHERE id=104 -> 104,${c.initial},1.\nЧасы сервисов синхронизированы; выдержки могут быть неполными. Ошибки не являются готовым заключением.`),
    material('D2', 'D2 · HTTP и корреляция', `10:00:00 POST /operations/104/confirm -> 202 {operationId:"op-104"}; X-Trace-Id: trace-104\n202 означает только принятие команды, а не завершение бизнес-операции.\n10:00:04 GET /${c.entity}/104 -> 200 {id:104,status:"${c.initial}"}\ntrace=trace-104 gateway -> command-service -> outbox; outbox опубликован.`),
    material('D3', 'D3 · Логи и SQL-ошибки', `service=${c.service} trace=trace-104 entity=104 event=evt-104\n${failures[level]}`, 'log'),
    material('D4', 'D4 · Kafka и контракт сообщения', `topic=${c.event} partition=2 offset=881 key=104\n${event}\n${level === 'middle_plus' ? 'Затем получено evt-103 version=1 с offset=882; источник — replay-job. Оба сообщения имеют key=104. Обработка слушателя параллельная, commit offset после возврата handler.' : 'Повтор evt-104 получен с offset=882. Доставка at-least-once; offset подтверждается после возврата обработчика.'}\n${level === 'junior' ? 'consumer вернул ошибку; offset не подтверждён, retries=3.' : level === 'middle' ? 'На повторе handler пишет already_processed и возвращает success; offset=882 подтверждён.' : level === 'senior' ? 'На v2 retries=12, lag=560; v1 lag=0. Данных о DLQ и других partition нет.' : 'Финальные логи двух handler: success; offset=882 подтверждён.'}`, 'json'),
  ];
}

function testMaterials(c, level) {
  const isAdvanced = ['middle_plus', 'senior'].includes(level);
  return [
    material('T1', 'T1 · Проверяемая спецификация', `${c.operation}.\n${c.spec}\n${c.bounds}`),
    material('T2', 'T2 · Повторы, состояние и конкуренция', `${c.endpoint}\n${c.entity === 'enrollments' ? 'Повтор PUT с тем же percent возвращает прежний результат и не меняет completedAt. Конкурентные обновления 75 и 100 не могут уменьшить итоговый прогресс.' : c.entity === 'receipts' ? 'Два параллельных проведения одного документа должны дать один эффект; оба клиента получают один и тот же POSTED. Повтор после таймаута не увеличивает остаток второй раз.' : 'Idempotency-Key обязателен: 8–64 ASCII-символа [A-Za-z0-9_-]. Повтор с тем же ключом и тем же нормализованным телом в течение 24 часов возвращает исходный статус/ответ; другой payload с тем же ключом → 409. Разные ключи означают разные намерения. Проверка доступности и резерв атомарны.'}\n${isAdvanced ? 'Тестовый стенд позволяет остановить ответ после commit, запустить два клиента через общий барьер и прочитать состояние данных. Рассмотрите конфликт на одном ресурсе и независимые ресурсы; фактическое расписание потоков непредсказуемо.' : 'Для проверки доступны HTTP-ответы и снимок данных до/после. Новые поля, не описанные в условии, не требуются.'}`),
    material('T3', 'T3 · Границы задания и допущения', `${level === 'senior' ? 'Старый клиент не передаёт необязательный X-Client-Version; поведение для него должно сохраниться. Возможен сбой между commit и отправкой ответа. Внешнее уведомление может повторяться, бизнес-эффект повторяться не должен. Укажите границу интеграционных и сквозных проверок.' : 'Окружение изолировано; время фиксируется на сервере, данные перед каждым кейсом восстанавливаются. Сетевые повторы возможны. Уведомления не являются подтверждением изменения основной записи.'}\nПравила этого упражнения имеют приоритет над базовым контекстом домена. Недостаточные правила оформляйте как вопросы/допущения, не как доказанный дефект.`),
  ];
}

function impactMaterials(c, level) {
  return [
    material('C1', 'C1 · Текущее состояние: данные и контракты', c.before, 'sql'),
    material('C2', 'C2 · Новое требование и границы первой версии', `${c.change}\n${c.slice}\n${level === 'junior' ? 'Сначала опишите один основной сценарий; миграцию существующих данных перечислите как отдельную обязательную работу.' : 'Текущие записи и внешние потребители должны продолжать работать. Изменение в исходные документы и историю задним числом не допускается.'}`),
    material('C3', 'C3 · Потребители и условия внедрения', `Старая мобильная версия читает прежний GET и может работать ещё 30 дней. Reporting загружает события v1 раз в час. Уведомления дедуплицируются по eventId. База содержит 100 000 действующих и 2 000 000 архивных записей.\n${level === 'middle_plus' || level === 'senior' ? 'Релиз по частям: старая и новая версии могут обрабатывать запросы одновременно; события могут задерживаться до суток и повторяться. Миграция не должна блокировать запись более 5 секунд. Нужна сверка результата backfill.' : 'Можно выпускать миграцию до приложения. Имена новых сущностей и полей выберите и объясните самостоятельно.'}\n${level === 'senior' ? 'Откат требуется оценить до выпуска. После запуска возможны данные, которые старая модель не представляет; определите условия остановки и какие этапы обратимы. Потеря подтверждённых действий недопустима.' : 'Не проектируйте всю инфраструктуру: достаточно зависимостей, последовательности изменений и проверок.'}`),
  ];
}

export function buildReasoningExercise(lab, domainId, level) {
  const c = CASES[domainId];
  if (!REASONING_LABS.includes(lab) || !c || !isGrade(level)) return undefined;
  const title = lab === 'debug' ? `Расследование: ${c.noun} не обновляется` : lab === 'test-design' ? `Тест-дизайн: ${c.operation}` : `Анализ изменений: ${c.noun}`;
  const scenario = lab === 'debug' ? c.symptom : lab === 'test-design' ? `Спроектируйте проверки операции «${c.operation}» по спецификации T1–T3.` : c.change;
  const deliverable = lab === 'debug' ? 'Результат: документ с хронологией, фактами, гипотезами, планом проверок и безопасным восстановлением. Ссылайтесь на материалы D1–D4. Запускать реальный SQL, HTTP или Kafka не требуется.' : lab === 'test-design' ? 'Результат: таблица или список тест-кейсов с ID, покрываемым правилом, предусловиями, данными, шагами, ожидаемым результатом и приоритетом. Свяжите проверки с T1–T3.' : 'Результат: матрица «правило → артефакт → изменение → риск → проверка», порядок внедрения и допущения. Используйте материалы C1–C3. Если нужна схема, используйте PlantUML.';
  return {
    id: `${lab}-${domainId}-${level}`, lab, domainId, level, title,
    description: `${scenario}\n\n${DEPTH[lab][level]}\n\n${deliverable}\n\nПредметная область: ${getDomain(domainId).title}. Условия этого упражнения расширяют базовый контекст; явно отметьте недостающие сведения.`,
    minutes: lab === 'test-design' ? (level === 'junior' ? 10 : 15) : level === 'junior' ? 15 : 20,
    starter: '', format: 'markdown', checklist: [...CHECKLISTS[lab]],
    caseMaterials: lab === 'debug' ? debugMaterials(c, level) : lab === 'test-design' ? testMaterials(c, level) : impactMaterials(c, level),
    changeRequest: `Дополнительное обсуждение: ${c.change} Объясните, какие из ваших выводов и проверок потребуют пересмотра.`,
  };
}

export const REASONING_HELP = {
  debug: ['Фиксируйте факты отдельно от причин. Привязывайте выводы к D1–D4; для гипотезы укажите проверку и результат, который её опровергнет. SQL и Kafka показаны как материалы, команды не исполняются.', '# Расследование задержки заметки\n\n## Факты и хронология\n- D1: наблюдение и время\n\n## Гипотезы\n| ID | Приоритет | Объяснение | Свидетельство |\n| --- | --- | --- | --- |\n\n## План проверок\n| Гипотеза | Проверка | Подтверждает | Опровергает |\n| --- | --- | --- | --- |\n\n## Восстановление и проверка результата\n\n## Недостающие данные'],
  'test-design': ['Тест-кейс должен позволять повторить проверку и отличить успех от ошибки. Для границы используйте значение на границе и соседние значения. Конкурентные проверки описывайте через барьер и инварианты, без ожидания определённого победителя.', '# Проверки переименования заметки\n\n## Покрытие правил\n\n## Тест-кейсы\n| ID | Тип | Правило | Предусловия и данные | Шаги | Ожидаемый результат | Приоритет |\n| --- | --- | --- | --- | --- | --- | --- |\n\n## Границы и негативные проверки\n\n## Повторы и конкурентность\n\n## Допущения'],
  'change-impact': ['Свяжите каждое новое правило с конкретными данными и потребителями. Разделяйте изменение контракта, миграцию данных и порядок включения поведения. Для схем используйте PlantUML; документ поддерживает Markdown, таблицы и блоки кода.', '# Влияние общего доступа к заметке\n\n## Матрица влияния\n| Правило | Артефакт | Изменение | Риск | Проверка |\n| --- | --- | --- | --- | --- |\n\n## Данные, API и события\n\n## Совместимость и миграция\n\n## Этапы внедрения и откат\n\n## Тесты и критерии завершения\n\n## Вопросы и допущения'],
};

const SECTIONS = {
  debug: '\n\n## Гипотеза\n\n### Свидетельства (D1–D4)\n\n### Проверка и различающие результаты\n\n### Безопасное восстановление\n',
  'test-design': '\n\n## Тест-кейс\n\n### ID и покрываемое правило\n\n### Предусловия и данные\n\n### Шаги\n\n### Ожидаемый результат и инварианты\n\n### Приоритет\n',
  'change-impact': '\n\n## Изменение\n\n### Затронутые данные, API, события и компоненты\n\n### Риск и совместимость\n\n### Миграция и порядок включения\n\n### Проверка и условие отката\n',
};
export function reasoningSection(lab) { return SECTIONS[lab] || ''; }

const COVERAGE = {
  debug: [[/факт|наблюден|хронолог/i, 'Факты и хронология'], [/гипотез/i, 'Гипотезы'], [/провер[ко]|опроверг/i, 'План проверок'], [/восстанов|устран|откат/i, 'Восстановление'], [/D[1-4]/i, 'Ссылки на материалы D1–D4']],
  'test-design': [[/предуслов|исходн.*данн/i, 'Предусловия и данные'], [/шаг|действи/i, 'Шаги'], [/ожидаем|результат/i, 'Ожидаемый результат'], [/границ|граничн/i, 'Граничные сценарии'], [/негатив|невалид|ошиб/i, 'Негативные сценарии'], [/приоритет|\bP[0-3]\b/i, 'Приоритеты']],
  'change-impact': [[/таблиц|схем|данн/i, 'Данные'], [/\bAPI\b|контракт/i, 'API и контракты'], [/событ|event/i, 'События'], [/компонент|сервис|потребител/i, 'Компоненты и потребители'], [/миграци|совместим|backfill/i, 'Миграция и совместимость'], [/тест|проверк/i, 'Проверки']],
};

export function inspectReasoningDocument(source, lab) {
  const text = String(source ?? '');
  const headings = [...text.matchAll(/^#{1,4}\s+(.+)$/gm)].map(match => match[1]);
  const coverage = (COVERAGE[lab] || []).map(([pattern, title]) => ({ title, present: pattern.test(text) }));
  return { headings, coverage, words: text.trim() ? text.trim().split(/\s+/).length : 0, warnings: text.trim() ? coverage.filter(item => !item.present).map(item => `Проверьте, нужен ли раздел «${item.title}».`) : [] };
}

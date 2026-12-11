import { getDomain } from './domains.js';
import { DATASET_VERSION, TABLES, SEED_SQL, SEED_POSTGRES_SQL, EXERCISES } from './sql-data.js';
import { withGradeExercises } from './sql-grade-exercises.js';

/** Fixed synthetic fixtures. Only our seed DDL differs by dialect; user SQL is never rewritten. */
const column = (name, type, extra = {}) => ({ name, type, nullable: false, ...extra });
const id = () => column('id', 'INTEGER', { pk: true });
const integer = (name, extra) => column(name, 'INTEGER', extra);
const text = (name, extra) => column(name, 'TEXT', extra);
const money = name => column(name, 'REAL', { postgresType: 'NUMERIC(12,2)' });
const moment = (name, extra) => column(name, 'TEXT', { postgresType: 'TIMESTAMP', ...extra });
const quoteId = value => `"${value.replaceAll('"', '""')}"`;
const literal = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${String(value).replaceAll("'", "''")}'`;

function seed(tables, postgres = false) {
  const statements = [postgres ? 'BEGIN;' : 'PRAGMA foreign_keys = ON;\nBEGIN;'];
  for (const table of tables) {
    const primary = table.columns.filter(item => item.pk);
    const fields = table.columns.map(item => {
      let ddl = `${quoteId(item.name)} ${postgres ? item.postgresType || item.type : item.type}`;
      if (!item.nullable) ddl += ' NOT NULL';
      if (item.pk && primary.length === 1) ddl += ' PRIMARY KEY';
      if (item.unique) ddl += ' UNIQUE';
      if (item.fk) { const [target, field] = item.fk.split('.'); ddl += ` REFERENCES ${quoteId(target)}(${quoteId(field)})`; }
      return ddl;
    });
    if (primary.length > 1) fields.push(`PRIMARY KEY (${primary.map(item => quoteId(item.name)).join(', ')})`);
    for (const names of table.uniqueKeys || []) fields.push(`UNIQUE (${names.map(quoteId).join(', ')})`);
    for (const fk of table.foreignKeys || []) fields.push(`FOREIGN KEY (${fk.columns.map(quoteId).join(', ')}) REFERENCES ${quoteId(fk.references.table)} (${fk.references.columns.map(quoteId).join(', ')})`);
    fields.push(...table.constraints || []);
    statements.push(`CREATE TABLE ${quoteId(table.name)} (\n  ${fields.join(',\n  ')}\n);`);
    if (table.rows.length) statements.push(`INSERT INTO ${quoteId(table.name)} (${table.columns.map(item => quoteId(item.name)).join(', ')}) VALUES\n${table.rows.map(row => `  (${row.map(literal).join(', ')})`).join(',\n')};`);
    statements.push(...table.indexes || []);
  }
  statements.push('COMMIT;');
  return statements.join('\n\n');
}

function dataset(domainId, definitions, exercises) {
  const domain = getDomain(domainId);
  return {
    id: domain.datasetId, domainId, title: domain.title,
    description: `${domain.summary} Все имена, цены и события в наборе синтетические; даты фиксированы в марте 2026 года.`,
    tables: definitions.map(({ rows, constraints, indexes, ...table }) => ({ ...table, rowCount: rows.length })),
    seedSql: seed(definitions), seedPostgresSql: seed(definitions, true), exercises: withGradeExercises(domainId, exercises), freeSql: '',
  };
}

const bookingTables = [
  {
    name: 'service', label: 'Услуги', description: 'Каталог услуг. base_price — текущая цена; согласованная цена записи хранится в reservation.',
    columns: [id(), text('title'), money('base_price')], constraints: ['CHECK (base_price >= 0)'],
    rows: [[1, 'Консультация', 3500], [2, 'Стрижка', 1600], [3, 'Массаж', 2500], [4, 'Маникюр', 1900], [5, 'Макияж', 3000]],
  },
  {
    name: 'specialist', label: 'Специалисты', description: 'Специалисты организации. У специалиста может не быть записей; расписание задаётся готовыми слотами.',
    columns: [id(), text('full_name')],
    rows: [[1, 'Анна Миронова'], [2, 'Илья Соколов'], [3, 'Мария Белова'], [4, 'Денис Крылов']],
  },
  {
    name: 'client', label: 'Клиенты', description: 'Клиенты, включая клиентов без бронирований и только с отменёнными записями. Email может отсутствовать.',
    columns: [id(), text('full_name'), text('email', { nullable: true, unique: true })],
    rows: [[1, 'Ольга Северова', 'olga@example.test'], [2, 'Павел Орлов', 'pavel@example.test'], [3, 'Елена Волкова', 'elena@example.test'], [4, 'Артём Лебедев', null], [5, 'Нина Зимина', 'nina@example.test'], [6, 'Роман Тихонов', null], [7, 'Светлана Новикова', 'svetlana@example.test']],
  },
  {
    name: 'slot', label: 'Временные слоты', description: 'Слот одной услуги у одного специалиста. Время местное, без смещения часового пояса; все примеры относятся к 18 марта 2026 года.',
    columns: [id(), integer('service_id', { fk: 'service.id' }), integer('specialist_id', { fk: 'specialist.id' }), moment('starts_at'), moment('ends_at')],
    constraints: ['CHECK (ends_at > starts_at)'],
    rows: [
      [1, 1, 1, '2026-03-18 09:00:00', '2026-03-18 10:00:00'],
      [2, 2, 2, '2026-03-18 09:00:00', '2026-03-18 10:00:00'],
      [3, 3, 3, '2026-03-18 09:00:00', '2026-03-18 10:00:00'],
      [4, 1, 1, '2026-03-18 10:00:00', '2026-03-18 11:00:00'],
      [5, 3, 3, '2026-03-18 10:00:00', '2026-03-18 11:00:00'],
      [6, 4, 2, '2026-03-18 10:00:00', '2026-03-18 11:00:00'],
      [7, 2, 1, '2026-03-18 11:00:00', '2026-03-18 12:00:00'],
      [8, 3, 2, '2026-03-18 11:00:00', '2026-03-18 12:00:00'],
      [9, 4, 1, '2026-03-18 12:00:00', '2026-03-18 13:00:00'],
      [10, 5, 4, '2026-03-18 12:00:00', '2026-03-18 13:00:00'],
    ],
  },
  {
    name: 'reservation', label: 'Бронирования', description: 'confirmed и completed занимают слот; cancelled сохраняется в истории, но слот не занимает. Частичный UNIQUE-индекс запрещает две неотменённые записи на слот.',
    columns: [id(), integer('slot_id', { fk: 'slot.id' }), integer('client_id', { fk: 'client.id' }), moment('created_at'), text('status'), money('agreed_price')],
    constraints: ["CHECK (status IN ('confirmed', 'completed', 'cancelled'))", 'CHECK (agreed_price >= 0)'],
    indexes: ["CREATE UNIQUE INDEX reservation_one_live_per_slot ON reservation(slot_id) WHERE status IN ('confirmed', 'completed');"],
    rows: [
      [101, 1, 1, '2026-03-10 10:00:00', 'completed', 3300],
      [102, 2, 2, '2026-03-10 11:00:00', 'confirmed', 1500],
      [103, 3, 3, '2026-03-11 09:00:00', 'cancelled', 2400],
      [104, 3, 1, '2026-03-12 09:00:00', 'confirmed', 2500],
      [105, 4, 4, '2026-03-12 10:00:00', 'cancelled', 3500],
      [106, 5, 3, '2026-03-13 12:00:00', 'completed', 2300],
      [107, 6, 7, '2026-03-14 08:00:00', 'confirmed', 1800],
      [108, 7, 2, '2026-03-14 09:00:00', 'completed', 1600],
      [109, 8, 5, '2026-03-15 12:00:00', 'cancelled', 2500],
      [110, 9, 4, '2026-03-16 13:00:00', 'confirmed', 1900],
    ],
  },
];

const bookingExercises = [
  {
    id: 'available-slots', title: 'Свободные слоты на дату', level: 'Средний', minutes: 10,
    description: 'Найдите все свободные слоты на 18 марта 2026 года. Слот свободен, если на него нет бронирования confirmed или completed; отменённые записи не мешают новой записи.\n\nКолонки: slot_id, service_name, specialist_name, starts_at, base_price. Используйте текущую цену услуги. Порядок: starts_at, затем slot_id по возрастанию.',
    starterSql: '-- Найдите слоты без неотменённых бронирований на указанную дату.\n',
    hint: 'Соедините слот с услугой и специалистом. Для занятости подходит NOT EXISTS со статусами confirmed и completed. Дату удобно ограничить полуинтервалом.',
    expectedColumns: ['slot_id', 'service_name', 'specialist_name', 'starts_at', 'base_price'], ordered: true,
    solutionSql: `SELECT s.id AS slot_id, v.title AS service_name, p.full_name AS specialist_name,
       s.starts_at, v.base_price
FROM slot AS s
JOIN service AS v ON v.id = s.service_id
JOIN specialist AS p ON p.id = s.specialist_id
WHERE s.starts_at >= '2026-03-18 00:00:00' AND s.starts_at < '2026-03-19 00:00:00'
  AND NOT EXISTS (
    SELECT 1 FROM reservation AS r
    WHERE r.slot_id = s.id AND r.status IN ('confirmed', 'completed')
  )
ORDER BY s.starts_at, slot_id;`,
  },
  {
    id: 'client-totals', title: 'Записи каждого клиента', level: 'Средний', minutes: 10,
    description: 'Для каждого клиента посчитайте число неотменённых бронирований и сумму согласованных цен. Учитывайте confirmed и completed. Сохраните клиентов без таких записей и выведите для них нули.\n\nКолонки: client_id, full_name, reservation_count, total_amount. Сумму округлите до двух знаков. Порядок: client_id по возрастанию.',
    starterSql: '-- Оставьте в результате всех клиентов, включая клиентов без записей.\n',
    hint: 'Фильтр статусов перенесите в ON для LEFT JOIN. Считайте идентификаторы бронирований, а сумму без совпадений замените на 0.',
    expectedColumns: ['client_id', 'full_name', 'reservation_count', 'total_amount'], ordered: true,
    solutionSql: `SELECT c.id AS client_id, c.full_name, COUNT(r.id) AS reservation_count,
       ROUND(COALESCE(SUM(r.agreed_price), 0), 2) AS total_amount
FROM client AS c
LEFT JOIN reservation AS r ON r.client_id = c.id AND r.status IN ('confirmed', 'completed')
GROUP BY c.id, c.full_name
ORDER BY client_id;`,
  },
  {
    id: 'services-without-completions', title: 'Услуги без завершённых записей', level: 'Средний', minutes: 10,
    description: 'Найдите услуги, у которых нет ни одного бронирования completed. Подтверждённая или отменённая запись не считается завершённой; услуга совсем без записей тоже должна попасть в результат.\n\nКолонки: service_id, title. Порядок: service_id по возрастанию.',
    starterSql: '-- Проверьте отсутствие завершённых бронирований услуги.\n',
    hint: 'Бронирование связано с услугой через slot. NOT EXISTS позволяет включить и услуги без единого бронирования.',
    expectedColumns: ['service_id', 'title'], ordered: true,
    solutionSql: `SELECT v.id AS service_id, v.title
FROM service AS v
WHERE NOT EXISTS (
  SELECT 1 FROM slot AS s
  JOIN reservation AS r ON r.slot_id = s.id
  WHERE s.service_id = v.id AND r.status = 'completed'
)
ORDER BY service_id;`,
  },
  {
    id: 'specialist-ranking', title: 'Специалисты по числу записей', level: 'Продвинутый', minutes: 15,
    description: 'Посчитайте неотменённые бронирования confirmed и completed у каждого специалиста, включая специалистов с нулём. Присвойте DENSE_RANK по убыванию количества и оставьте два лучших различных уровня. Одинаковое количество получает одинаковый ранг.\n\nКолонки: booking_rank, specialist_id, full_name, reservation_count. Порядок: booking_rank, затем specialist_id по возрастанию.',
    starterSql: '-- Сначала агрегируйте записи, затем присвойте ранги.\n',
    hint: 'Сохраните специалистов через LEFT JOIN; фильтр статусов относится к связи с reservation. Примените DENSE_RANK к уже полученным количествам.',
    expectedColumns: ['booking_rank', 'specialist_id', 'full_name', 'reservation_count'], ordered: true,
    solutionSql: `WITH counts AS (
  SELECT p.id AS specialist_id, p.full_name, COUNT(r.id) AS reservation_count
  FROM specialist AS p
  LEFT JOIN slot AS s ON s.specialist_id = p.id
  LEFT JOIN reservation AS r ON r.slot_id = s.id AND r.status IN ('confirmed', 'completed')
  GROUP BY p.id, p.full_name
), ranked AS (
  SELECT DENSE_RANK() OVER (ORDER BY reservation_count DESC) AS booking_rank,
         specialist_id, full_name, reservation_count FROM counts
)
SELECT booking_rank, specialist_id, full_name, reservation_count
FROM ranked WHERE booking_rank <= 2
ORDER BY booking_rank, specialist_id;`,
  },
];

const deliveryTables = [
  {
    name: 'restaurant', label: 'Рестораны', description: 'Рестораны, включая ресторан без заказов. Меню и заказы принадлежат конкретному ресторану.',
    columns: [id(), text('name'), text('address')],
    rows: [[1, 'Тёплый обед', 'Учебная улица, 1'], [2, 'Печь и тесто', 'Учебная улица, 2'], [3, 'Зелёный сад', 'Учебная улица, 3'], [4, 'Рисовый двор', 'Учебная улица, 4']],
  },
  {
    name: 'dish', label: 'Блюда', description: 'Блюдо одного ресторана. availability: available или hidden. Скрытое сейчас блюдо может присутствовать в старых заказах.',
    columns: [id(), integer('restaurant_id', { fk: 'restaurant.id' }), text('title'), money('current_price'), text('availability')],
    uniqueKeys: [['id', 'restaurant_id']],
    constraints: ['CHECK (current_price >= 0)', "CHECK (availability IN ('available', 'hidden'))"],
    rows: [[1, 1, 'Борщ', 350, 'available'], [2, 1, 'Котлета с пюре', 520, 'available'], [3, 1, 'Морс', 120, 'available'], [4, 2, 'Маргарита', 650, 'available'], [5, 2, 'Пепперони', 790, 'available'], [6, 2, 'Лимонад', 180, 'hidden'], [7, 3, 'Салат с авокадо', 500, 'available'], [8, 3, 'Овощной суп', 250, 'available'], [9, 3, 'Зелёный смузи', 300, 'available'], [10, 4, 'Ролл с огурцом', 590, 'available']],
  },
  {
    name: 'courier', label: 'Курьеры', description: 'Курьеры. Один курьер выполняет несколько заказов; у курьера может пока не быть доставленных заказов.',
    columns: [id(), text('full_name')],
    rows: [[1, 'Алексей Ветров'], [2, 'Виктория Полянская'], [3, 'Максим Речной'], [4, 'Софья Лесная']],
  },
  {
    name: 'orders', label: 'Заказы', description: 'Заказ одного ресторана. courier_id может отсутствовать в new/cancelled, но обязателен в delivering/delivered. Выручка в заданиях учитывает только delivered.',
    columns: [id(), integer('restaurant_id', { fk: 'restaurant.id' }), integer('courier_id', { fk: 'courier.id', nullable: true }), moment('created_at'), text('status'), text('delivery_address')],
    uniqueKeys: [['id', 'restaurant_id']],
    constraints: ["CHECK (status IN ('new', 'delivering', 'delivered', 'cancelled'))", "CHECK (status NOT IN ('delivering', 'delivered') OR courier_id IS NOT NULL)"],
    rows: [
      [101, 1, 1, '2026-03-01 12:00:00', 'delivered', 'Адрес Примеров, 1'],
      [102, 2, 2, '2026-03-02 13:00:00', 'delivered', 'Адрес Примеров, 2'],
      [103, 1, null, '2026-03-03 14:00:00', 'new', 'Адрес Примеров, 3'],
      [104, 3, 3, '2026-03-04 15:00:00', 'cancelled', 'Адрес Примеров, 4'],
      [105, 2, 1, '2026-03-05 16:00:00', 'delivering', 'Адрес Примеров, 5'],
      [106, 3, 2, '2026-03-06 17:00:00', 'delivered', 'Адрес Примеров, 6'],
      [107, 1, 3, '2026-03-07 18:00:00', 'delivered', 'Адрес Примеров, 7'],
      [108, 2, null, '2026-03-08 19:00:00', 'cancelled', 'Адрес Примеров, 8'],
      [109, 3, null, '2026-03-09 12:00:00', 'new', 'Адрес Примеров, 9'],
    ],
  },
  {
    name: 'order_item', label: 'Позиции заказов', description: 'PK: order_id + dish_id. restaurant_id обеспечивает составные FK к заказу и блюду: блюда чужого ресторана запрещены самой БД. unit_price — сохранённая цена.',
    columns: [integer('order_id', { pk: true, fk: 'orders.id' }), integer('dish_id', { pk: true, fk: 'dish.id' }), integer('restaurant_id', { fk: 'restaurant.id' }), integer('quantity'), money('unit_price')],
    foreignKeys: [
      { columns: ['order_id', 'restaurant_id'], references: { table: 'orders', columns: ['id', 'restaurant_id'] } },
      { columns: ['dish_id', 'restaurant_id'], references: { table: 'dish', columns: ['id', 'restaurant_id'] } },
    ],
    constraints: ['CHECK (quantity > 0)', 'CHECK (unit_price >= 0)'],
    rows: [[101, 1, 1, 2, 330], [101, 2, 1, 1, 500], [102, 4, 2, 1, 620], [102, 6, 2, 2, 160], [103, 3, 1, 2, 120], [104, 9, 3, 2, 290], [105, 5, 2, 2, 750], [105, 6, 2, 1, 180], [106, 7, 3, 1, 480], [106, 8, 3, 2, 220], [107, 1, 1, 1, 350], [107, 2, 1, 2, 520], [108, 5, 2, 1, 790], [109, 7, 3, 2, 500]],
  },
];

const deliveryExercises = [
  {
    id: 'available-menu', title: 'Доступное меню ресторана', level: 'Начальный', minutes: 5,
    description: 'Для ресторана id = 2 найдите доступные блюда availability = available с текущей ценой не выше 800.\n\nКолонки: dish_id, title, restaurant_name, current_price. Порядок: current_price, затем dish_id по возрастанию.',
    starterSql: '-- Отберите доступные блюда нужного ресторана.\n', hint: 'Соедините dish и restaurant, задайте три условия в WHERE и два поля сортировки.',
    expectedColumns: ['dish_id', 'title', 'restaurant_name', 'current_price'], ordered: true,
    solutionSql: `SELECT d.id AS dish_id, d.title, r.name AS restaurant_name, d.current_price
FROM dish AS d JOIN restaurant AS r ON r.id = d.restaurant_id
WHERE r.id = 2 AND d.availability = 'available' AND d.current_price <= 800
ORDER BY d.current_price, dish_id;`,
  },
  {
    id: 'restaurant-revenue', title: 'Выручка каждого ресторана', level: 'Средний', minutes: 10,
    description: 'Для каждого ресторана посчитайте число доставленных заказов и сумму их позиций. Учитывайте только delivered и цену order_item.unit_price. Ресторан без доставленных заказов оставьте с нулями.\n\nКолонки: restaurant_id, name, order_count, revenue. Сумму округлите до двух знаков. Порядок: restaurant_id по возрастанию.',
    starterSql: '-- Сохраните все рестораны и не посчитайте один заказ несколько раз.\n', hint: 'Фильтр delivered поместите в ON. После присоединения позиций для количества заказов понадобится COUNT(DISTINCT ...).',
    expectedColumns: ['restaurant_id', 'name', 'order_count', 'revenue'], ordered: true,
    solutionSql: `SELECT r.id AS restaurant_id, r.name, COUNT(DISTINCT o.id) AS order_count,
       ROUND(COALESCE(SUM(i.quantity * i.unit_price), 0), 2) AS revenue
FROM restaurant AS r
LEFT JOIN orders AS o ON o.restaurant_id = r.id AND o.status = 'delivered'
LEFT JOIN order_item AS i ON i.order_id = o.id
GROUP BY r.id, r.name
ORDER BY restaurant_id;`,
  },
  {
    id: 'undelivered-dishes', title: 'Блюда без доставленных покупок', level: 'Средний', minutes: 10,
    description: 'Найдите блюда, не встречающиеся ни в одном заказе delivered. Позиции только в new, delivering или cancelled не являются доставленной покупкой; блюда вообще без заказов тоже включите.\n\nКолонки: dish_id, title. Порядок: dish_id по возрастанию.',
    starterSql: '-- Найдите отсутствие доставленных заказов блюда.\n', hint: 'Проверьте NOT EXISTS по order_item и orders, связывая внутренний запрос с текущим блюдом.',
    expectedColumns: ['dish_id', 'title'], ordered: true,
    solutionSql: `SELECT d.id AS dish_id, d.title
FROM dish AS d
WHERE NOT EXISTS (
  SELECT 1 FROM order_item AS i JOIN orders AS o ON o.id = i.order_id
  WHERE i.dish_id = d.id AND o.status = 'delivered'
)
ORDER BY dish_id;`,
  },
  {
    id: 'latest-courier-order', title: 'Последняя доставка каждого курьера', level: 'Продвинутый', minutes: 15,
    description: 'Для каждого курьера найдите последний доставленный заказ по created_at. При одинаковом времени выбирайте больший id заказа. Используйте оконную функцию и сохраните курьеров без доставок: поля заказа у них NULL.\n\nКолонки: courier_id, full_name, order_id, created_at. Порядок: courier_id по возрастанию.',
    starterSql: '-- Пронумеруйте доставленные заказы внутри каждого курьера.\n', hint: 'ROW_NUMBER() разделите по courier_id и отсортируйте по created_at DESC, id DESC. Присоедините только rn = 1 ко всем курьерам через LEFT JOIN.',
    expectedColumns: ['courier_id', 'full_name', 'order_id', 'created_at'], ordered: true,
    solutionSql: `WITH ranked AS (
  SELECT id, courier_id, created_at,
         ROW_NUMBER() OVER (PARTITION BY courier_id ORDER BY created_at DESC, id DESC) AS rn
  FROM orders WHERE status = 'delivered'
)
SELECT c.id AS courier_id, c.full_name, r.id AS order_id, r.created_at
FROM courier AS c LEFT JOIN ranked AS r ON r.courier_id = c.id AND r.rn = 1
ORDER BY courier_id;`,
  },
];

const learningTables = [
  {
    name: 'course', label: 'Курсы', description: 'Курсы со статусами published и draft. Есть курс без записей студентов.',
    columns: [id(), text('title'), money('price'), text('status')], constraints: ['CHECK (price >= 0)', "CHECK (status IN ('published', 'draft'))"],
    rows: [[1, 'Основы SQL', 4900, 'published'], [2, 'Проектирование REST API', 7900, 'published'], [3, 'Python для аналитика', 5900, 'published'], [4, 'Основы продукта', 9900, 'draft']],
  },
  {
    name: 'lesson', label: 'Уроки', description: 'Урок принадлежит одному курсу. position уникален и положителен внутри курса.',
    columns: [id(), integer('course_id', { fk: 'course.id' }), text('title'), integer('position')],
    uniqueKeys: [['course_id', 'position'], ['id', 'course_id']], constraints: ['CHECK (position > 0)'],
    rows: [[11, 1, 'SELECT и WHERE', 1], [12, 1, 'JOIN', 2], [13, 1, 'Группировки', 3], [21, 2, 'Ресурсы и методы', 1], [22, 2, 'Ошибки API', 2], [23, 2, 'OpenAPI', 3], [31, 3, 'Типы данных', 1], [32, 3, 'Обработка таблиц', 2], [41, 4, 'Пользовательская проблема', 1]],
  },
  {
    name: 'student', label: 'Студенты', description: 'Студенты, включая студента без записей и студентов только с cancelled.',
    columns: [id(), text('full_name'), text('email', { unique: true })],
    rows: [[1, 'Анна Громова', 'anna@example.test'], [2, 'Илья Морозов', 'ilya@example.test'], [3, 'Мария Лукина', 'maria@example.test'], [4, 'Сергей Котов', 'sergey@example.test'], [5, 'Ольга Ясная', 'olga@example.test'], [6, 'Дмитрий Новиков', 'dmitry@example.test'], [7, 'Нина Полевая', 'nina@example.test']],
  },
  {
    name: 'enrollment', label: 'Записи на курсы', description: 'Одна запись для пары student_id + course_id. Статусы active, completed, cancelled. Отмена не удаляет исторический прогресс.',
    columns: [id(), integer('student_id', { fk: 'student.id' }), integer('course_id', { fk: 'course.id' }), moment('enrolled_at'), text('status')],
    uniqueKeys: [['student_id', 'course_id'], ['id', 'course_id']], constraints: ["CHECK (status IN ('active', 'completed', 'cancelled'))"],
    rows: [[101, 1, 1, '2026-03-01 10:00:00', 'completed'], [102, 2, 1, '2026-03-02 10:00:00', 'active'], [103, 3, 1, '2026-03-03 10:00:00', 'active'], [104, 1, 2, '2026-03-04 10:00:00', 'active'], [105, 4, 2, '2026-03-05 10:00:00', 'cancelled'], [106, 5, 2, '2026-03-06 10:00:00', 'active'], [107, 2, 3, '2026-03-07 10:00:00', 'completed'], [108, 6, 3, '2026-03-08 10:00:00', 'cancelled']],
  },
  {
    name: 'lesson_progress', label: 'Прогресс уроков', description: 'PK: enrollment_id + lesson_id. Составные FK гарантируют общий course_id записи и урока. Нет строки — урок не начинали. completed_at обязателен ровно при 100%.',
    columns: [integer('enrollment_id', { pk: true, fk: 'enrollment.id' }), integer('lesson_id', { pk: true, fk: 'lesson.id' }), integer('course_id', { fk: 'course.id' }), integer('percent_complete'), moment('last_seen_at'), moment('completed_at', { nullable: true })],
    foreignKeys: [
      { columns: ['enrollment_id', 'course_id'], references: { table: 'enrollment', columns: ['id', 'course_id'] } },
      { columns: ['lesson_id', 'course_id'], references: { table: 'lesson', columns: ['id', 'course_id'] } },
    ],
    constraints: ['CHECK (percent_complete >= 0 AND percent_complete <= 100)', 'CHECK ((percent_complete = 100 AND completed_at IS NOT NULL) OR (percent_complete < 100 AND completed_at IS NULL))'],
    rows: [
      [101, 11, 1, 100, '2026-03-02 12:00:00', '2026-03-02 12:00:00'],
      [101, 12, 1, 100, '2026-03-03 12:00:00', '2026-03-03 12:00:00'],
      [101, 13, 1, 100, '2026-03-04 12:00:00', '2026-03-04 12:00:00'],
      [102, 11, 1, 100, '2026-03-04 13:00:00', '2026-03-04 13:00:00'],
      [102, 12, 1, 50, '2026-03-05 13:00:00', null],
      [104, 21, 2, 100, '2026-03-06 14:00:00', '2026-03-06 14:00:00'],
      [104, 22, 2, 100, '2026-03-07 14:00:00', '2026-03-07 14:00:00'],
      [104, 23, 2, 20, '2026-03-08 14:00:00', null],
      [105, 21, 2, 100, '2026-03-07 15:00:00', '2026-03-07 15:00:00'],
      [106, 21, 2, 20, '2026-03-08 16:00:00', null],
      [107, 31, 3, 100, '2026-03-09 17:00:00', '2026-03-09 17:00:00'],
      [107, 32, 3, 100, '2026-03-10 17:00:00', '2026-03-10 17:00:00'],
      [108, 31, 3, 40, '2026-03-10 18:00:00', null],
    ],
  },
];

const learningExercises = [
  {
    id: 'published-courses', title: 'Доступные опубликованные курсы', level: 'Начальный', minutes: 5,
    description: 'Выведите опубликованные курсы status = published с ценой не выше 8000.\n\nКолонки: course_id, title, price. Порядок: price, затем course_id по возрастанию.',
    starterSql: '-- Отберите опубликованные курсы по цене.\n', hint: 'Нужны WHERE, псевдоним course_id и сортировка по двум полям.',
    expectedColumns: ['course_id', 'title', 'price'], ordered: true,
    solutionSql: `SELECT id AS course_id, title, price FROM course
WHERE status = 'published' AND price <= 8000
ORDER BY price, course_id;`,
  },
  {
    id: 'enrollment-progress', title: 'Прогресс каждой записи', level: 'Средний', minutes: 12,
    description: 'Для каждой неотменённой записи active или completed покажите количество уроков курса и число завершённых уроков с percent_complete = 100. Урок без строки прогресса не завершён; запись без прогресса должна остаться с нулём.\n\nКолонки: enrollment_id, student_name, course_title, lesson_count, completed_lessons. Порядок: enrollment_id по возрастанию.',
    starterSql: '-- Соедините все уроки курса с необязательным прогрессом записи.\n', hint: 'От enrollment перейдите к студенту и курсу. Уроки присоедините через LEFT JOIN, чтобы запись на курс без уроков осталась с нулями. LEFT JOIN прогресса задайте одновременно по enrollment_id и lesson_id; считайте COUNT(l.id), а завершённые уроки — через SUM(CASE...).',
    expectedColumns: ['enrollment_id', 'student_name', 'course_title', 'lesson_count', 'completed_lessons'], ordered: true,
    solutionSql: `SELECT e.id AS enrollment_id, s.full_name AS student_name, c.title AS course_title,
       COUNT(l.id) AS lesson_count,
       SUM(CASE WHEN p.percent_complete = 100 THEN 1 ELSE 0 END) AS completed_lessons
FROM enrollment AS e
JOIN student AS s ON s.id = e.student_id
JOIN course AS c ON c.id = e.course_id
LEFT JOIN lesson AS l ON l.course_id = c.id
LEFT JOIN lesson_progress AS p ON p.enrollment_id = e.id AND p.lesson_id = l.id
WHERE e.status IN ('active', 'completed')
GROUP BY e.id, s.full_name, c.title
ORDER BY enrollment_id;`,
  },
  {
    id: 'students-without-courses', title: 'Студенты без действующих записей', level: 'Средний', minutes: 10,
    description: 'Найдите студентов, у которых нет ни одной записи active или completed. Включите студентов только с cancelled и студентов вообще без записей.\n\nКолонки: student_id, full_name. Порядок: student_id по возрастанию.',
    starterSql: '-- Проверьте отсутствие неотменённых записей студента.\n', hint: 'NOT EXISTS должен учитывать нужные статусы внутри подзапроса, а не отбрасывать студента с любой исторической записью.',
    expectedColumns: ['student_id', 'full_name'], ordered: true,
    solutionSql: `SELECT s.id AS student_id, s.full_name FROM student AS s
WHERE NOT EXISTS (
  SELECT 1 FROM enrollment AS e
  WHERE e.student_id = s.id AND e.status IN ('active', 'completed')
)
ORDER BY student_id;`,
  },
  {
    id: 'course-progress-ranking', title: 'Курсы по завершённым урокам', level: 'Продвинутый', minutes: 15,
    description: 'Для каждого курса посчитайте суммарное число завершений уроков студентами с неотменёнными записями active или completed. Разные студенты, завершившие один урок, считаются отдельно. Включите курсы с нулём, затем через DENSE_RANK оставьте два лучших различных уровня.\n\nКолонки: progress_rank, course_id, title, completed_lessons. Порядок: progress_rank, затем course_id по возрастанию.',
    starterSql: '-- Агрегируйте завершения, затем ранжируйте курсы.\n', hint: 'Сохраните все курсы через LEFT JOIN. В присоединении прогресса ограничьте percent_complete = 100; COUNT считает совпавшие строки. DENSE_RANK сохраняет одинаковые уровни.',
    expectedColumns: ['progress_rank', 'course_id', 'title', 'completed_lessons'], ordered: true,
    solutionSql: `WITH totals AS (
  SELECT c.id AS course_id, c.title, COUNT(p.lesson_id) AS completed_lessons
  FROM course AS c
  LEFT JOIN enrollment AS e ON e.course_id = c.id AND e.status IN ('active', 'completed')
  LEFT JOIN lesson_progress AS p ON p.enrollment_id = e.id AND p.percent_complete = 100
  GROUP BY c.id, c.title
), ranked AS (
  SELECT DENSE_RANK() OVER (ORDER BY completed_lessons DESC) AS progress_rank,
         course_id, title, completed_lessons FROM totals
)
SELECT progress_rank, course_id, title, completed_lessons
FROM ranked WHERE progress_rank <= 2
ORDER BY progress_rank, course_id;`,
  },
];

const warehouseTables = [
  {
    name: 'product', label: 'Товары', description: 'Каталог товаров с уникальным SKU. Есть товар только в отменённом поступлении и товар без поступлений.',
    columns: [id(), text('sku', { unique: true }), text('name')],
    rows: [[1, 'SCAN-01', 'Сканер штрихкода'], [2, 'SCALE-01', 'Весы настольные'], [3, 'PRINT-01', 'Принтер этикеток'], [4, 'ROLL-01', 'Рулон этикеток'], [5, 'BOX-01', 'Коробка'], [6, 'TAPE-01', 'Упаковочная лента'], [7, 'RACK-01', 'Полка складская'], [8, 'MARK-01', 'Маркер']],
  },
  {
    name: 'warehouse', label: 'Склады', description: 'Склады. Остатки и пороги пополнения задаются отдельно для каждой пары склад–товар.',
    columns: [id(), text('name'), text('address')],
    rows: [[1, 'Основной', 'Учебный проезд, 1'], [2, 'Северный', 'Учебный проезд, 2'], [3, 'Упаковочный', 'Учебный проезд, 3']],
  },
  {
    name: 'supplier', label: 'Поставщики', description: 'Поставщики товаров. У одного поставщика есть только отменённое поступление.',
    columns: [id(), text('name')],
    rows: [[1, 'СеверТрейд'], [2, 'Техноснаб'], [3, 'ПакетОпт'], [4, 'РезервСнаб']],
  },
  {
    name: 'stock', label: 'Текущие остатки', description: 'PK: warehouse_id + product_id. quantity и reorder_level неотрицательны. Это текущий снимок после всех движений, а не сумма учебных приходов.',
    columns: [integer('warehouse_id', { pk: true, fk: 'warehouse.id' }), integer('product_id', { pk: true, fk: 'product.id' }), integer('quantity'), integer('reorder_level')],
    constraints: ['CHECK (quantity >= 0)', 'CHECK (reorder_level >= 0)'],
    rows: [[1, 1, 4, 5], [1, 2, 25, 10], [1, 3, 0, 2], [1, 4, 8, 8], [1, 5, 0, 20], [2, 1, 0, 3], [2, 2, 6, 8], [2, 3, 2, 2], [2, 7, 0, 1], [3, 5, 70, 50], [3, 6, 180, 100], [3, 8, 0, 0]],
  },
  {
    name: 'receipt', label: 'Поступления', description: 'Приходный документ одного поставщика на один склад. draft — черновик, posted — проведён, cancelled — отменён. Аналитика закупок учитывает posted.',
    columns: [id(), integer('supplier_id', { fk: 'supplier.id' }), integer('warehouse_id', { fk: 'warehouse.id' }), moment('created_at'), text('status')],
    constraints: ["CHECK (status IN ('draft', 'posted', 'cancelled'))"],
    rows: [[101, 1, 1, '2026-03-01 09:00:00', 'posted'], [102, 2, 2, '2026-03-02 10:00:00', 'posted'], [103, 1, 1, '2026-03-03 11:00:00', 'draft'], [104, 3, 3, '2026-03-04 12:00:00', 'posted'], [105, 4, 2, '2026-03-05 13:00:00', 'cancelled'], [106, 2, 1, '2026-03-06 14:00:00', 'posted'], [107, 3, 3, '2026-03-07 15:00:00', 'cancelled'], [108, 1, 2, '2026-03-08 16:00:00', 'posted']],
  },
  {
    name: 'receipt_item', label: 'Позиции поступлений', description: 'PK: receipt_id + product_id. Положительное количество и неотрицательная закупочная цена, сохранённая на момент документа.',
    columns: [integer('receipt_id', { pk: true, fk: 'receipt.id' }), integer('product_id', { pk: true, fk: 'product.id' }), integer('quantity'), money('unit_cost')],
    constraints: ['CHECK (quantity > 0)', 'CHECK (unit_cost >= 0)'],
    rows: [[101, 1, 10, 5000], [101, 2, 20, 1200], [102, 3, 5, 15000], [102, 4, 10, 700], [103, 5, 50, 100], [104, 5, 100, 95], [104, 6, 200, 40], [105, 7, 30, 500], [106, 1, 3, 4900], [106, 3, 2, 14500], [107, 6, 50, 45], [108, 2, 15, 1150], [108, 4, 20, 650]],
  },
];

const warehouseExercises = [
  {
    id: 'reorder-list', title: 'Что нужно пополнить', level: 'Начальный', minutes: 7,
    description: 'Найдите пары склад–товар, у которых quantity строго меньше reorder_level. Равенство порогу не включайте.\n\nКолонки: warehouse_id, warehouse_name, product_id, product_name, quantity, reorder_level. Порядок: warehouse_id, затем product_id по возрастанию.',
    starterSql: '-- Сравните текущий остаток с порогом и добавьте названия.\n', hint: 'Остатки находятся в stock, названия — в warehouse и product. Условие сравнивает два поля одной строки.',
    expectedColumns: ['warehouse_id', 'warehouse_name', 'product_id', 'product_name', 'quantity', 'reorder_level'], ordered: true,
    solutionSql: `SELECT w.id AS warehouse_id, w.name AS warehouse_name,
       p.id AS product_id, p.name AS product_name, s.quantity, s.reorder_level
FROM stock AS s
JOIN warehouse AS w ON w.id = s.warehouse_id
JOIN product AS p ON p.id = s.product_id
WHERE s.quantity < s.reorder_level
ORDER BY warehouse_id, product_id;`,
  },
  {
    id: 'posted-receipt-totals', title: 'Суммы проведённых поступлений', level: 'Средний', minutes: 10,
    description: 'Для каждого поступления posted посчитайте сумму количества товаров и закупочную стоимость по unit_cost. Черновики и отмены исключите. Добавьте название поставщика и склада.\n\nКолонки: receipt_id, supplier_name, warehouse_name, total_units, total_cost. Стоимость округлите до двух знаков. Порядок: receipt_id по возрастанию.',
    starterSql: '-- Агрегируйте позиции проведённых документов.\n', hint: 'Позиции присоедините через LEFT JOIN, чтобы сохранить каждый posted, включая документ без строк. Количество — SUM(quantity), стоимость — SUM(quantity * unit_cost); пустые суммы замените на 0 через COALESCE. Группируйте по документу и выводимым названиям.',
    expectedColumns: ['receipt_id', 'supplier_name', 'warehouse_name', 'total_units', 'total_cost'], ordered: true,
    solutionSql: `SELECT r.id AS receipt_id, s.name AS supplier_name, w.name AS warehouse_name,
       COALESCE(SUM(i.quantity), 0) AS total_units, ROUND(COALESCE(SUM(i.quantity * i.unit_cost), 0), 2) AS total_cost
FROM receipt AS r
JOIN supplier AS s ON s.id = r.supplier_id
JOIN warehouse AS w ON w.id = r.warehouse_id
LEFT JOIN receipt_item AS i ON i.receipt_id = r.id
WHERE r.status = 'posted'
GROUP BY r.id, s.name, w.name
ORDER BY receipt_id;`,
  },
  {
    id: 'products-without-receipts', title: 'Товары без проведённых поступлений', level: 'Средний', minutes: 10,
    description: 'Найдите товары, которых нет ни в одном поступлении posted. Товары только в draft или cancelled тоже включите, как и товары без документов. Не используйте текущий stock для этого вопроса.\n\nКолонки: product_id, sku, name. Порядок: product_id по возрастанию.',
    starterSql: '-- Проверьте отсутствие товара в проведённых документах.\n', hint: 'NOT EXISTS соединяет receipt_item с receipt и проверяет статус документа; наличие текущего остатка здесь ничего не доказывает.',
    expectedColumns: ['product_id', 'sku', 'name'], ordered: true,
    solutionSql: `SELECT p.id AS product_id, p.sku, p.name FROM product AS p
WHERE NOT EXISTS (
  SELECT 1 FROM receipt_item AS i JOIN receipt AS r ON r.id = i.receipt_id
  WHERE i.product_id = p.id AND r.status = 'posted'
)
ORDER BY product_id;`,
  },
  {
    id: 'supplier-ranking', title: 'Поставщики по закупочной сумме', level: 'Продвинутый', minutes: 15,
    description: 'Для каждого поставщика посчитайте стоимость всех поступлений posted. Поставщика без таких документов оставьте с нулём. Присвойте DENSE_RANK по убыванию суммы; одинаковые суммы получают одинаковый ранг.\n\nКолонки: purchase_rank, supplier_id, name, total_cost. Сумму округлите до двух знаков до ранжирования. Порядок: purchase_rank, затем supplier_id по возрастанию.',
    starterSql: '-- Посчитайте закупки по поставщикам, затем примените оконную функцию.\n', hint: 'Для сохранения поставщиков нужен LEFT JOIN с фильтром posted в ON. Агрегированную сумму используйте в DENSE_RANK во внешнем запросе.',
    expectedColumns: ['purchase_rank', 'supplier_id', 'name', 'total_cost'], ordered: true,
    solutionSql: `WITH totals AS (
  SELECT s.id AS supplier_id, s.name,
         ROUND(COALESCE(SUM(i.quantity * i.unit_cost), 0), 2) AS total_cost
  FROM supplier AS s
  LEFT JOIN receipt AS r ON r.supplier_id = s.id AND r.status = 'posted'
  LEFT JOIN receipt_item AS i ON i.receipt_id = r.id
  GROUP BY s.id, s.name
)
SELECT DENSE_RANK() OVER (ORDER BY total_cost DESC) AS purchase_rank,
       supplier_id, name, total_cost
FROM totals ORDER BY purchase_rank, supplier_id;`,
  },
];

export const SQL_DATASETS = [
  {
    id: DATASET_VERSION, domainId: 'bookstore', title: getDomain('bookstore').title,
    description: getDomain('bookstore').summary,
    tables: TABLES, seedSql: SEED_SQL, seedPostgresSql: SEED_POSTGRES_SQL, exercises: withGradeExercises('bookstore', EXERCISES),
    freeSql: '',
  },
  dataset('booking', bookingTables, bookingExercises),
  dataset('delivery', deliveryTables, deliveryExercises),
  dataset('learning', learningTables, learningExercises),
  dataset('warehouse', warehouseTables, warehouseExercises),
];

export function getSqlDataset(domainOrDatasetId = 'bookstore') {
  return SQL_DATASETS.find(item => item.domainId === domainOrDatasetId || item.id === domainOrDatasetId);
}

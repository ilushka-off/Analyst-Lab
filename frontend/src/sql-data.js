/** Fixed, synthetic training data. The schema and reference solutions are public. */
import { normalizeSqlExercise } from './sql-grade-exercises.js';

export const DATASET_VERSION = 'bookstore-v1';

export const SEED_SQL = `
PRAGMA foreign_keys = ON;
BEGIN TRANSACTION;

CREATE TABLE book (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  isbn TEXT UNIQUE,
  current_price REAL NOT NULL CHECK (current_price >= 0)
);

CREATE TABLE warehouse (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT NOT NULL
);

CREATE TABLE pickup_point (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT NOT NULL
);

CREATE TABLE stock (
  warehouse_id INTEGER NOT NULL REFERENCES warehouse(id),
  book_id INTEGER NOT NULL REFERENCES book(id),
  quantity INTEGER NOT NULL CHECK (quantity >= 0),
  PRIMARY KEY (warehouse_id, book_id)
);

CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  warehouse_id INTEGER NOT NULL REFERENCES warehouse(id),
  pickup_point_id INTEGER NOT NULL REFERENCES pickup_point(id),
  created_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed', 'paid', 'cancelled'))
);

CREATE TABLE order_item (
  order_id INTEGER NOT NULL REFERENCES orders(id),
  book_id INTEGER NOT NULL REFERENCES book(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price REAL NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (order_id, book_id)
);

-- Названия книг известны; цены, ISBN, адреса и покупки — учебные данные.
INSERT INTO book (id, title, isbn, current_price) VALUES
  (1, 'Мастер и Маргарита', '9785000000014', 790),
  (2, 'Преступление и наказание', '9785000000021', 690),
  (3, 'Евгений Онегин', '9785000000038', 590),
  (4, 'Отцы и дети', '9785000000045', 590),
  (5, 'Герой нашего времени', '9785000000052', 490),
  (6, 'Анна Каренина', '9785000000069', 890),
  (7, 'Война и мир', '9785000000076', 1290),
  (8, 'Собачье сердце', '9785000000083', 490),
  (9, 'Двенадцать стульев', '9785000000090', 790),
  (10, 'Обломов', '9785000000106', 690),
  (11, 'Мёртвые души', '9785000000113', 590),
  (12, 'Человек-амфибия', NULL, 590);

INSERT INTO warehouse (id, name, address) VALUES
  (1, 'Склад Центр', 'Москва, Учебная улица, 10'),
  (2, 'Склад Север', 'Санкт-Петербург, Книжная улица, 20'),
  (3, 'Склад Волга', 'Казань, Читательская улица, 30');

INSERT INTO pickup_point (id, name, address) VALUES
  (1, 'ПВЗ Арбат', 'Москва, улица Примеров, 1'),
  (2, 'ПВЗ Невский', 'Санкт-Петербург, улица Примеров, 2'),
  (3, 'ПВЗ Баумана', 'Казань, улица Примеров, 3');

-- Это текущие остатки, а не остатки на даты исторических заказов.
INSERT INTO stock (warehouse_id, book_id, quantity) VALUES
  (1, 1, 15), (1, 2, 8), (1, 3, 0), (1, 4, 12),
  (1, 7, 2), (1, 9, 5), (1, 10, 6), (1, 11, 0),
  (2, 1, 0), (2, 2, 20), (2, 3, 9), (2, 4, 0),
  (2, 5, 14), (2, 6, 4), (2, 10, 3), (2, 11, 7),
  (3, 1, 6), (3, 3, 12), (3, 5, 0), (3, 6, 5),
  (3, 7, 1), (3, 8, 11), (3, 9, 0), (3, 12, 0);

INSERT INTO orders (id, warehouse_id, pickup_point_id, created_at, status) VALUES
  (101, 1, 1, '2026-03-01 10:00:00', 'completed'),
  (102, 1, 2, '2026-03-02 11:15:00', 'paid'),
  (103, 2, 2, '2026-03-03 09:30:00', 'completed'),
  (104, 3, 3, '2026-03-04 15:45:00', 'cancelled'),
  (105, 2, 1, '2026-03-05 12:00:00', 'completed'),
  (106, 3, 3, '2026-03-06 18:20:00', 'paid'),
  (107, 1, 1, '2026-03-07 10:10:00', 'completed'),
  (108, 2, 3, '2026-03-08 16:40:00', 'cancelled'),
  (109, 3, 2, '2026-03-09 13:25:00', 'completed'),
  (110, 1, 3, '2026-03-10 14:50:00', 'paid'),
  (111, 2, 2, '2026-03-11 08:35:00', 'completed'),
  (112, 3, 1, '2026-03-12 17:05:00', 'completed'),
  (113, 1, 2, '2026-03-13 11:55:00', 'paid'),
  (114, 2, 3, '2026-03-14 19:10:00', 'cancelled');

INSERT INTO order_item (order_id, book_id, quantity, unit_price) VALUES
  (101, 1, 3, 750), (101, 2, 4, 650),
  (102, 1, 2, 790), (102, 3, 1, 550),
  (103, 2, 3, 650), (103, 4, 5, 590),
  (104, 11, 4, 550), (104, 1, 10, 790),
  (105, 3, 2, 590), (105, 5, 1, 490),
  (106, 1, 2, 790), (106, 6, 1, 850),
  (107, 2, 1, 690), (107, 7, 1, 1250),
  (108, 11, 2, 590), (108, 3, 5, 590),
  (109, 3, 3, 590), (109, 8, 1, 490),
  (110, 1, 1, 790), (110, 9, 3, 750),
  (111, 4, 1, 590), (111, 5, 2, 450),
  (112, 6, 1, 890), (112, 8, 1, 490),
  (113, 7, 1, 1290), (113, 10, 1, 650),
  (114, 11, 1, 590), (114, 2, 8, 690);

COMMIT;
`;

// Reuse the exact same fixtures with PostgreSQL-native schema types.
// Only our seed DDL is adapted; queries written by users run unchanged.
export const SEED_POSTGRES_SQL = SEED_SQL
  .replace(/^PRAGMA foreign_keys = ON;\n/m, '')
  .replace(/\b(current_price|unit_price) REAL\b/g, '$1 NUMERIC(12,2)')
  .replace('created_at TEXT NOT NULL', 'created_at TIMESTAMP NOT NULL');

export const TABLES = [
  {
    name: 'book', label: 'Книги', rowCount: 12,
    description: 'Каталог изданий. current_price — текущая цена в рублях. ISBN может отсутствовать.',
    columns: [
      { name: 'id', type: 'INTEGER', pk: true, nullable: false },
      { name: 'title', type: 'TEXT', nullable: false },
      { name: 'isbn', type: 'TEXT', nullable: true },
      { name: 'current_price', type: 'REAL', postgresType: 'NUMERIC(12,2)', nullable: false },
    ],
  },
  {
    name: 'warehouse', label: 'Склады', rowCount: 3,
    description: 'Склады магазина. Один заказ собирается на одном складе.',
    columns: [
      { name: 'id', type: 'INTEGER', pk: true, nullable: false },
      { name: 'name', type: 'TEXT', nullable: false },
      { name: 'address', type: 'TEXT', nullable: false },
    ],
  },
  {
    name: 'stock', label: 'Остатки', rowCount: 24,
    description: 'Текущий остаток книги на складе. Составной PK: warehouse_id + book_id. Нулевые остатки сохранены.',
    columns: [
      { name: 'warehouse_id', type: 'INTEGER', pk: true, fk: 'warehouse.id', nullable: false },
      { name: 'book_id', type: 'INTEGER', pk: true, fk: 'book.id', nullable: false },
      { name: 'quantity', type: 'INTEGER', nullable: false },
    ],
  },
  {
    name: 'pickup_point', label: 'Пункты выдачи', rowCount: 3,
    description: 'Места получения заказов. В каждом заказе выбран один ПВЗ.',
    columns: [
      { name: 'id', type: 'INTEGER', pk: true, nullable: false },
      { name: 'name', type: 'TEXT', nullable: false },
      { name: 'address', type: 'TEXT', nullable: false },
    ],
  },
  {
    name: 'orders', label: 'Заказы', rowCount: 14,
    description: 'Фиксированные даты марта 2026 года. Статусы: paid — оплачен, completed — завершен, cancelled — отменен. В заданиях продажи учитывают только paid и completed.',
    columns: [
      { name: 'id', type: 'INTEGER', pk: true, nullable: false },
      { name: 'warehouse_id', type: 'INTEGER', fk: 'warehouse.id', nullable: false },
      { name: 'pickup_point_id', type: 'INTEGER', fk: 'pickup_point.id', nullable: false },
      { name: 'created_at', type: 'TEXT', postgresType: 'TIMESTAMP', nullable: false },
      { name: 'status', type: 'TEXT', nullable: false },
    ],
  },
  {
    name: 'order_item', label: 'Позиции заказов', rowCount: 28,
    description: 'Составной PK: order_id + book_id. quantity — число экземпляров, unit_price — сохраненная цена одного экземпляра в рублях.',
    columns: [
      { name: 'order_id', type: 'INTEGER', pk: true, fk: 'orders.id', nullable: false },
      { name: 'book_id', type: 'INTEGER', pk: true, fk: 'book.id', nullable: false },
      { name: 'quantity', type: 'INTEGER', nullable: false },
      { name: 'unit_price', type: 'REAL', postgresType: 'NUMERIC(12,2)', nullable: false },
    ],
  },
];

export const EXERCISES = [
  {
    id: 'affordable-books',
    title: 'Пять доступных книг',
    level: 'Начальный',
    minutes: 5,
    description: 'Найдите пять самых дешевых книг с текущей ценой не выше 790 рублей. При одинаковой цене сначала должна идти книга с меньшим id.\n\nКолонки результата: book_id, title, current_price. Порядок: current_price по возрастанию, затем book_id по возрастанию. Верните только первые пять строк.',
    starterSql: '-- Найдите пять книг по условию. Напишите запрос ниже.\n',
    hint: 'Используйте WHERE, два поля в ORDER BY и LIMIT. Для id задайте псевдоним book_id.',
    expectedColumns: ['book_id', 'title', 'current_price'],
    solutionSql: `SELECT id AS book_id, title, current_price
FROM book
WHERE current_price <= 790
ORDER BY current_price ASC, book_id ASC
LIMIT 5;`,
    ordered: true,
  },
  {
    id: 'warehouse-stock',
    title: 'Что есть на складе',
    level: 'Начальный',
    minutes: 7,
    description: 'Для склада с id = 1 выведите книги, у которых текущий остаток строго больше нуля. Покажите название книги, название склада и количество экземпляров.\n\nКолонки результата: book_id, title, warehouse_name, quantity. Порядок: quantity по убыванию, затем book_id по возрастанию.',
    starterSql: '-- Объедините таблицы и выберите доступные остатки.\n',
    hint: 'Остатки находятся в stock, названия — в book и warehouse. Соединяйте по идентификаторам и отфильтруйте warehouse_id и quantity.',
    expectedColumns: ['book_id', 'title', 'warehouse_name', 'quantity'],
    solutionSql: `SELECT b.id AS book_id, b.title, w.name AS warehouse_name, s.quantity
FROM stock AS s
JOIN book AS b ON b.id = s.book_id
JOIN warehouse AS w ON w.id = s.warehouse_id
WHERE s.warehouse_id = 1 AND s.quantity > 0
ORDER BY s.quantity DESC, book_id ASC;`,
    ordered: true,
  },
  {
    id: 'order-totals',
    title: 'Стоимость каждого заказа',
    level: 'Средний',
    minutes: 10,
    description: 'Для каждого заказа в статусе paid или completed рассчитайте общее число экземпляров и сумму заказа в рублях. Используйте цену из order_item.unit_price на момент покупки, а не текущую цену каталога. Отмененные заказы исключите.\n\nКолонки результата: order_id, status, total_quantity, total_amount. Сумму округлите до двух знаков. Порядок: order_id по возрастанию.',
    starterSql: '-- Посчитайте количество экземпляров и сумму каждого заказа.\n',
    hint: 'SUM(quantity) считает экземпляры, COUNT(*) — строки. Стоимость позиции равна quantity * unit_price; суммы объединяются по заказу.',
    expectedColumns: ['order_id', 'status', 'total_quantity', 'total_amount'],
    solutionSql: `SELECT o.id AS order_id,
       o.status,
       SUM(oi.quantity) AS total_quantity,
       ROUND(SUM(oi.quantity * oi.unit_price), 2) AS total_amount
FROM orders AS o
JOIN order_item AS oi ON oi.order_id = o.id
WHERE o.status IN ('paid', 'completed')
GROUP BY o.id, o.status
ORDER BY order_id ASC;`,
    ordered: true,
  },
  {
    id: 'unsold-books',
    title: 'Книги без покупок',
    level: 'Средний',
    minutes: 10,
    description: 'С помощью LEFT JOIN найдите книги, которых нет ни в одном заказе со статусом paid или completed. Книга, встречающаяся только в cancelled, тоже считается книгой без покупок.\n\nКолонки результата: book_id, title. Порядок: book_id по возрастанию.',
    starterSql: '-- Найдите книги без покупок с учетом статусов заказов.\n',
    hint: 'Сначала получите набор проданных book_id с учетом нужных статусов. Присоедините его к полному каталогу через LEFT JOIN и найдите отсутствие совпадения.',
    expectedColumns: ['book_id', 'title'],
    solutionSql: `SELECT b.id AS book_id, b.title
FROM book AS b
LEFT JOIN (
  SELECT DISTINCT oi.book_id
  FROM order_item AS oi
  JOIN orders AS o ON o.id = oi.order_id
  WHERE o.status IN ('paid', 'completed')
) AS sold ON sold.book_id = b.id
WHERE sold.book_id IS NULL
ORDER BY book_id ASC;`,
    ordered: true,
  },
  {
    id: 'popular-books',
    title: 'Устойчивый спрос',
    level: 'Средний',
    minutes: 12,
    description: 'Найдите книги, у которых продано не меньше трех экземпляров суммарно и есть покупки минимум в двух разных заказах. Учитывайте только заказы paid и completed. Условия на группы задайте через HAVING.\n\nКолонки результата: book_id, title, units_sold, order_count. Порядок: units_sold по убыванию, затем book_id по возрастанию.',
    starterSql: '-- Найдите книги, удовлетворяющие обоим условиям спроса.\n',
    hint: 'Сгруппируйте продажи по книге. Для экземпляров нужна SUM, для разных заказов — COUNT(DISTINCT ...). Оба ограничения относятся к агрегатам.',
    expectedColumns: ['book_id', 'title', 'units_sold', 'order_count'],
    solutionSql: `SELECT b.id AS book_id,
       b.title,
       SUM(oi.quantity) AS units_sold,
       COUNT(DISTINCT o.id) AS order_count
FROM book AS b
JOIN order_item AS oi ON oi.book_id = b.id
JOIN orders AS o ON o.id = oi.order_id
WHERE o.status IN ('paid', 'completed')
GROUP BY b.id, b.title
HAVING SUM(oi.quantity) >= 3 AND COUNT(DISTINCT o.id) >= 2
ORDER BY units_sold DESC, book_id ASC;`,
    ordered: true,
  },
  {
    id: 'sales-ranking',
    title: 'Лидеры с одинаковым результатом',
    level: 'Продвинутый',
    minutes: 15,
    description: 'Используйте оконную функцию, чтобы найти книги с двумя наибольшими различными значениями числа проданных экземпляров. Учитывайте только paid и completed. Одинаковое число экземпляров получает одинаковый ранг, следующий ранг идет без пропуска: 1, 1, 2, 2. Сохраните все книги с рангом 1 или 2.\n\nКолонки результата: sales_rank, book_id, title, units_sold. Порядок: sales_rank по возрастанию, затем book_id по возрастанию. Речь идет о двух уровнях продаж, а не ровно о двух книгах.',
    starterSql: '-- Посчитайте продажи, затем присвойте ранги оконной функцией.\n',
    hint: 'Отдельно агрегируйте продажи по книге. DENSE_RANK() по убыванию units_sold сохраняет равные значения и не пропускает следующий ранг. Фильтруйте полученный ранг во внешнем запросе.',
    expectedColumns: ['sales_rank', 'book_id', 'title', 'units_sold'],
    solutionSql: `WITH sales AS (
  SELECT b.id AS book_id, b.title, SUM(oi.quantity) AS units_sold
  FROM book AS b
  JOIN order_item AS oi ON oi.book_id = b.id
  JOIN orders AS o ON o.id = oi.order_id
  WHERE o.status IN ('paid', 'completed')
  GROUP BY b.id, b.title
), ranked AS (
  SELECT DENSE_RANK() OVER (ORDER BY units_sold DESC) AS sales_rank,
         book_id, title, units_sold
  FROM sales
)
SELECT sales_rank, book_id, title, units_sold
FROM ranked
WHERE sales_rank <= 2
ORDER BY sales_rank ASC, book_id ASC;`,
    ordered: true,
  },
].map(normalizeSqlExercise);

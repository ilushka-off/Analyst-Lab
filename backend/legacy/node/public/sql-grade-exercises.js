import { gradeTitle } from './grades.js';

/** Additional queries use the same fixed datasets in PostgreSQL and SQLite. */
const EXTRA = {
  bookstore: [{
    id: 'sales-stock-audit', grade: 'senior', title: 'Продажи и текущий остаток без удвоения сумм', minutes: 20,
    description: 'Подготовьте отчёт по каждой книге, включая книги без продаж и без строк остатка. Продажи — только заказы paid и completed; сумма продажи берётся из quantity × unit_price позиции. Текущий остаток — сумма stock.quantity по всем складам. Независимые наборы позиций продаж и складских остатков не должны умножать друг друга.\n\nКолонки: book_id, title, sold_units, sales_amount, current_stock, sales_rank. При отсутствии данных количества и сумма равны 0. sales_rank — плотный ранг по sales_amount по убыванию, одинаковым суммам присваивается одинаковый ранг. Сумму округлите до двух знаков. Порядок: sales_rank, book_id.\n\nВ комментарии объясните, почему этот снимок stock не позволяет восстановить остаток на дату заказа, и как согласовать момент чтения таблиц при параллельной записи. Предложите один индекс для выбранного плана выполнения.',
    hint: 'Сначала получите по одной строке продаж и по одной строке остатка на книгу. Соедините агрегаты с полным каталогом, затем вычислите ранг.',
    expectedColumns: ['book_id', 'title', 'sold_units', 'sales_amount', 'current_stock', 'sales_rank'], ordered: true,
    solutionSql: `WITH sales AS (
  SELECT i.book_id, SUM(i.quantity) AS sold_units,
         SUM(i.quantity * i.unit_price) AS sales_amount
  FROM order_item AS i JOIN orders AS o ON o.id = i.order_id
  WHERE o.status IN ('paid', 'completed') GROUP BY i.book_id
), balances AS (
  SELECT book_id, SUM(quantity) AS current_stock FROM stock GROUP BY book_id
), totals AS (
  SELECT b.id AS book_id, b.title, COALESCE(s.sold_units, 0) AS sold_units,
         ROUND(COALESCE(s.sales_amount, 0), 2) AS sales_amount,
         COALESCE(t.current_stock, 0) AS current_stock
  FROM book AS b LEFT JOIN sales AS s ON s.book_id = b.id
  LEFT JOIN balances AS t ON t.book_id = b.id
)
SELECT book_id, title, sold_units, sales_amount, current_stock,
       DENSE_RANK() OVER (ORDER BY sales_amount DESC) AS sales_rank
FROM totals ORDER BY sales_rank, book_id;`,
  }],
  booking: [{
    id: 'service-price-list', grade: 'junior', title: 'Услуги стоимостью до 2500 рублей', minutes: 10,
    description: 'Покажите услуги, у которых текущая base_price не превышает 2500 рублей, включая границу 2500.\n\nКолонки: service_id, title, base_price. Порядок: base_price по возрастанию, затем service_id по возрастанию. Достаточно одного SELECT; бронирования и расписание в этом задании не нужны.',
    hint: 'Нужны фильтр по цене, псевдоним service_id и два поля сортировки.',
    expectedColumns: ['service_id', 'title', 'base_price'], ordered: true,
    solutionSql: `SELECT id AS service_id, title, base_price
FROM service WHERE base_price <= 2500 ORDER BY base_price, service_id;`,
  }, {
    id: 'schedule-load-audit', grade: 'senior', title: 'Загрузка специалистов и ближайшее свободное время', minutes: 20,
    description: 'На 18 марта 2026 года выведите всех специалистов, включая специалистов без слотов. Слот занят, если есть reservation со статусом confirmed или completed. Любое число cancelled не увеличивает число слотов и не мешает свободной записи.\n\nКолонки: specialist_id, full_name, slot_count, occupied_slots, occupancy_pct, next_free_at, load_rank. occupancy_pct = 100 × occupied_slots / slot_count, округлённый до двух знаков; при отсутствии слотов — 0. next_free_at — минимальный starts_at свободного слота за эту дату либо NULL. load_rank — плотный ранг по уже округлённому occupancy_pct по убыванию. Порядок: load_rank, specialist_id.\n\nВ комментарии объясните отличие отчёта от гарантии отсутствия двойной записи, назовите место проверки этой гарантии и предложите индекс для поиска занятости. Все времена в учебной базе местные; преобразование часовых поясов не требуется.',
    hint: 'Сначала сведите историю бронирований к признаку занятости одного слота. Затем считайте метрики специалиста; оконный ранг вычислите после агрегации.',
    expectedColumns: ['specialist_id', 'full_name', 'slot_count', 'occupied_slots', 'occupancy_pct', 'next_free_at', 'load_rank'], ordered: true,
    solutionSql: `WITH slot_state AS (
  SELECT s.id, s.specialist_id, s.starts_at,
         CASE WHEN EXISTS (SELECT 1 FROM reservation AS r
           WHERE r.slot_id = s.id AND r.status IN ('confirmed', 'completed')) THEN 1 ELSE 0 END AS occupied
  FROM slot AS s
  WHERE s.starts_at >= '2026-03-18 00:00:00' AND s.starts_at < '2026-03-19 00:00:00'
), totals AS (
  SELECT p.id AS specialist_id, p.full_name, COUNT(s.id) AS slot_count,
         COALESCE(SUM(s.occupied), 0) AS occupied_slots,
         ROUND(COALESCE(100.0 * SUM(s.occupied) / NULLIF(COUNT(s.id), 0), 0), 2) AS occupancy_pct,
         MIN(CASE WHEN s.occupied = 0 THEN s.starts_at END) AS next_free_at
  FROM specialist AS p LEFT JOIN slot_state AS s ON s.specialist_id = p.id
  GROUP BY p.id, p.full_name
)
SELECT specialist_id, full_name, slot_count, occupied_slots, occupancy_pct, next_free_at,
       DENSE_RANK() OVER (ORDER BY occupancy_pct DESC) AS load_rank
FROM totals ORDER BY load_rank, specialist_id;`,
  }],
  delivery: [{
    id: 'restaurant-top-revenue-share', grade: 'senior', title: 'Лидирующие блюда и доля в выручке ресторана', minutes: 20,
    description: 'Для каждого ресторана найдите блюда с максимальной выручкой среди его доставленных заказов. Учитывайте только orders.status = delivered и историческую цену order_item.unit_price. Если несколько блюд делят первое место, выведите каждое. Ресторан без доставленных заказов тоже должен присутствовать одной строкой.\n\nКолонки: restaurant_id, restaurant_name, dish_id, dish_title, dish_revenue, restaurant_revenue, revenue_share_pct. Для ресторана без продаж dish_id и dish_title равны NULL, остальные метрики равны 0. revenue_share_pct — доля выручки блюда в выручке всех блюд ресторана в процентах, округлённая до двух знаков; при нулевой выручке — 0. Денежные суммы округлите до двух знаков. Порядок: restaurant_id, dish_id по возрастанию.\n\nВ комментарии объясните порядок агрегации и ранжирования, поведение при равных суммах и почему фильтр текущей доступности блюда исказил бы историческую выручку.',
    hint: 'Получите выручку на уровне ресторан–блюдо, затем сумму и плотный ранг внутри ресторана. Полный список ресторанов нужен даже после отбора лидеров.',
    expectedColumns: ['restaurant_id', 'restaurant_name', 'dish_id', 'dish_title', 'dish_revenue', 'restaurant_revenue', 'revenue_share_pct'], ordered: true,
    solutionSql: `WITH dish_sales AS (
  SELECT o.restaurant_id, i.dish_id, SUM(i.quantity * i.unit_price) AS dish_revenue
  FROM orders AS o JOIN order_item AS i ON i.order_id = o.id
  WHERE o.status = 'delivered' GROUP BY o.restaurant_id, i.dish_id
), ranked AS (
  SELECT restaurant_id, dish_id, dish_revenue,
         SUM(dish_revenue) OVER (PARTITION BY restaurant_id) AS restaurant_revenue,
         DENSE_RANK() OVER (PARTITION BY restaurant_id ORDER BY dish_revenue DESC) AS revenue_rank
  FROM dish_sales
)
SELECT r.id AS restaurant_id, r.name AS restaurant_name, t.dish_id, d.title AS dish_title,
       ROUND(COALESCE(t.dish_revenue, 0), 2) AS dish_revenue,
       ROUND(COALESCE(t.restaurant_revenue, 0), 2) AS restaurant_revenue,
       ROUND(COALESCE(100.0 * t.dish_revenue / NULLIF(t.restaurant_revenue, 0), 0), 2) AS revenue_share_pct
FROM restaurant AS r LEFT JOIN ranked AS t ON t.restaurant_id = r.id AND t.revenue_rank = 1
LEFT JOIN dish AS d ON d.id = t.dish_id ORDER BY restaurant_id, dish_id;`,
  }],
  learning: [{
    id: 'course-completion-audit', grade: 'senior', title: 'Проверка фактического завершения курса', minutes: 20,
    description: 'Проверьте согласованность статуса enrollment с фактическим прогрессом по каждому курсу, включая курсы без записей. Учитывайте только active и completed; cancelled не участвует. Фактически завершённой считается запись, у которой все уроки её курса имеют percent_complete = 100. Отсутствие строки прогресса — незавершённый урок. Курс без уроков не считается завершённым.\n\nКолонки: course_id, title, enrollment_count, completed_by_progress, status_mismatches, completion_pct. Несоответствие — completed без фактического завершения либо active при фактическом завершении. completion_pct = 100 × completed_by_progress / enrollment_count, округлённый до двух знаков; без записей — 0. Порядок: course_id.\n\nВ комментарии объясните, почему нельзя сравнить COUNT(*) после общего JOIN со статусом записи; отметьте ограничение отчёта, если состав уроков менялся после выдачи сертификата, и предложите способ зафиксировать применённую версию курса.',
    hint: 'Посчитайте число уроков курса отдельно. Для каждой неотменённой записи посчитайте завершённые уроки и признак фактического завершения, затем агрегируйте по курсу.',
    expectedColumns: ['course_id', 'title', 'enrollment_count', 'completed_by_progress', 'status_mismatches', 'completion_pct'], ordered: true,
    solutionSql: `WITH lesson_counts AS (
  SELECT course_id, COUNT(*) AS lesson_count FROM lesson GROUP BY course_id
), completed_counts AS (
  SELECT enrollment_id, COUNT(*) AS completed_lessons
  FROM lesson_progress WHERE percent_complete = 100 GROUP BY enrollment_id
), assessed AS (
  SELECT e.id, e.course_id, e.status,
         CASE WHEN COALESCE(l.lesson_count, 0) > 0
           AND COALESCE(p.completed_lessons, 0) = l.lesson_count THEN 1 ELSE 0 END AS is_complete
  FROM enrollment AS e LEFT JOIN lesson_counts AS l ON l.course_id = e.course_id
  LEFT JOIN completed_counts AS p ON p.enrollment_id = e.id
  WHERE e.status IN ('active', 'completed')
)
SELECT c.id AS course_id, c.title, COUNT(a.id) AS enrollment_count,
       COALESCE(SUM(a.is_complete), 0) AS completed_by_progress,
       SUM(CASE WHEN (a.status = 'completed' AND a.is_complete = 0)
          OR (a.status = 'active' AND a.is_complete = 1) THEN 1 ELSE 0 END) AS status_mismatches,
       ROUND(COALESCE(100.0 * SUM(a.is_complete) / NULLIF(COUNT(a.id), 0), 0), 2) AS completion_pct
FROM course AS c LEFT JOIN assessed AS a ON a.course_id = c.id
GROUP BY c.id, c.title ORDER BY course_id;`,
  }],
  warehouse: [{
    id: 'replenishment-latest-cost', grade: 'senior', title: 'Дефицит и стоимость закупки по последней поставке', minutes: 20,
    description: 'Для каждой строки stock с quantity < reorder_level рассчитайте дефицит до порога и ориентировочную стоимость пополнения. Цена товара берётся из последнего по created_at проведённого поступления (posted) на любой склад строго до 10 марта 2026 года. Если даты равны, последним считается документ с большим receipt.id. Черновики и отмены не участвуют.\n\nКолонки: warehouse_id, warehouse_name, product_id, product_name, deficit, last_receipt_id, last_unit_cost, estimated_cost. deficit = reorder_level − quantity; estimated_cost = deficit × last_unit_cost, округлённый до двух знаков. При отсутствии подходящей поставки три последних поля равны NULL, строку дефицита сохраняйте. Порядок: warehouse_id, product_id.\n\nВ комментарии обоснуйте детерминированный выбор последней цены, предложите индекс и объясните, почему сумма поступлений не заменяет текущий снимок stock при наличии расходных движений вне учебного набора.',
    hint: 'Отранжируйте подходящие позиции по товару, времени документа и его id. Последнюю цену присоедините к дефицитным остаткам через LEFT JOIN.',
    expectedColumns: ['warehouse_id', 'warehouse_name', 'product_id', 'product_name', 'deficit', 'last_receipt_id', 'last_unit_cost', 'estimated_cost'], ordered: true,
    solutionSql: `WITH prices AS (
  SELECT i.product_id, r.id AS receipt_id, i.unit_cost,
         ROW_NUMBER() OVER (PARTITION BY i.product_id ORDER BY r.created_at DESC, r.id DESC) AS price_row
  FROM receipt AS r JOIN receipt_item AS i ON i.receipt_id = r.id
  WHERE r.status = 'posted' AND r.created_at < '2026-03-10 00:00:00'
)
SELECT s.warehouse_id, w.name AS warehouse_name, s.product_id, p.name AS product_name,
       s.reorder_level - s.quantity AS deficit, v.receipt_id AS last_receipt_id,
       v.unit_cost AS last_unit_cost,
       ROUND((s.reorder_level - s.quantity) * v.unit_cost, 2) AS estimated_cost
FROM stock AS s JOIN warehouse AS w ON w.id = s.warehouse_id
JOIN product AS p ON p.id = s.product_id
LEFT JOIN prices AS v ON v.product_id = s.product_id AND v.price_row = 1
WHERE s.quantity < s.reorder_level ORDER BY s.warehouse_id, s.product_id;`,
  }],
};

export function normalizeSqlExercise(item) {
  const grade = item.grade || ({ 'Начальный': 'junior', 'Средний': 'middle', 'Продвинутый': 'middle_plus' })[item.level];
  return { ...item, grade, level: gradeTitle(grade), legacyStarterSql: item.legacyStarterSql ?? item.starterSql ?? '', starterSql: '' };
}

export function withGradeExercises(domainId, existing) {
  return [...existing, ...(EXTRA[domainId] || [])].map(normalizeSqlExercise);
}

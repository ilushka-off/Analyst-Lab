# Лаборатории, предметные области и задачи Analyst Lab

Срез встроенного каталога исходного кода на **10 декабря 2026 года**. Документ описывает доступные форматы тренировок и полные списки заданий по предметным областям. Пользовательские задания и настройки доступности, сохранённые администратором в рабочей БД, в этот срез не входят. Динамически импортируемые пакеты добавляются поверх встроенного каталога и не входят в счётчик 388.

В каталоге **17 лабораторий**, **5 предметных областей**, **4 грейда** и **388 вариантов заданий**. Число 388 уже учитывает предметные области и грейды.

## 1. Лаборатории и их назначение

| Лаборатория | Для чего используется | Что получает студент в результате | Вариантов в каталоге |
|---|---|---|---:|
| **Broker Lab** (`broker`) | Тренировать доставку сообщений: Kafka V1 — ключ, партиции, offsets и rebalance; Kafka V2 — реплики, ISR, acks и отказы брокеров; RabbitMQ — direct routing, prefetch, ack/nack, повторы и DLQ. | Сохранённый JSON-сценарий с журналом и наблюдаемыми состояниями доставки. Реальный брокер не запускается. | 60 |
| **ER Lab** (`er`) | Проектировать модель данных по бизнес-условию: выделять сущности, ключи, обязательность и кратность связей, ограничения и историю изменений. | ER-модель в DBML и диаграмма с пояснением допущений. | 20 |
| **SQL Lab** (`sql`) | Писать запросы к подготовленной предметной базе: фильтровать и связывать данные, считать агрегаты, обрабатывать отсутствие строк, одинаковые результаты и NULL. | SQL-запрос и результат на учебных данных PostgreSQL или SQLite. | 28 |
| **API Lab** (`api`) | Проектировать HTTP API: операции, пути, параметры, модели запросов и ответов, ошибки, конфликты и поведение повторных запросов. | Контракт OpenAPI 3.1 в YAML/JSON, примеры и допущения. Реализация сервера в условие не входит. | 20 |
| **Sequence Lab** (`sequence`) | Описывать взаимодействие участников во времени, успешные и альтернативные сценарии, повторы запросов, конкуренцию и частичные сбои. | Диаграмма последовательности на PlantUML и пояснения к границам фиксации результата. | 20 |
| **Requirements Lab** (`requirements`) | Уточнять бизнес-запрос и превращать его в проверяемые требования: вопросы, правила, границы задачи, сценарии, ограничения и критерии приёмки. | Структурированный документ требований с отдельными подтверждёнными фактами, вопросами и допущениями. | 20 |
| **Review Lab** (`review`) | Находить существенные ошибки в готовых материалах и объяснять последствия, важность и способ исправления. | Замечания к модели, контракту или сценарию и исправленная версия выбранного фрагмента. | 20 |
| **Integration Lab** (`integration`) | Проектировать событийное взаимодействие: каналы, сообщения, идентификаторы, версии, повторную доставку и восстановление после сбоев. | Контракт AsyncAPI 3, пример JSON-сообщения и описание обработки ошибок. Реальный брокер не требуется. | 20 |
| **State Lab** (`state`) | Моделировать жизненный цикл объекта: различать состояния, события, условия и действия, разрешённые и запрещённые переходы. | JSON-модель состояний и проверка путей в симуляторе. Условия подтверждаются вручную. | 20 |
| **BPMN Lab** (`bpmn`) | Описывать бизнес-процесс с участниками, развилками, ожиданиями, обменом сообщениями и исключениями. | BPMN-модель и пояснение допущений. Исполняемый workflow-движок не требуется. | 20 |
| **Architecture Lab** (`architecture`) | Определять границы системы и компонентов, ответственность и владельцев данных, связи, компромиссы и поведение при отказах. | Контекстная или компонентная схема на PlantUML с обоснованием решения и альтернативы. | 20 |
| **Debug Lab** (`debug`) | Расследовать подготовленный инцидент по логам, запросам, событиям и ошибкам БД: отделять наблюдения от гипотез и выбирать различающие проверки. | Документ расследования с гипотезами, проверками, безопасным восстановлением и подтверждением результата. | 20 |
| **Test Design Lab** (`test-design`) | Проектировать проверки бизнес-операции: позитивные, негативные и граничные случаи, права, повторы, конкуренцию и частичные сбои. | Набор тест-кейсов с данными, шагами, ожидаемыми исходами, приоритетами и проверяемыми инвариантами. | 20 |
| **Change Impact Lab** (`change-impact`) | Оценивать последствия изменения бизнес-правила для данных, API, событий, компонентов, совместимости и миграции существующих данных. | Анализ затронутых артефактов и план изменения, проверки, внедрения и отката по глубине грейда. | 20 |
| **Customer Lab** (`customer`) | Тренировать интервью с учебным заказчиком: задавать вопросы по кейсу, подтверждать факты, уточнять правила и формулировать требования. | Журнал вопросов и ответов, требования со ссылками на подтверждённые факты и критерии приёмки. Для диалога нужна настроенная локальная модель. | 20 |
| **Observability Lab** (`observability`) | Разбирать подготовленные метрики, логи и traces: локализовать задержку, проверить гипотезы, предложить сигналы и оценить бизнес-результат восстановления. | Документ наблюдений, гипотез и проверок; на старших уровнях — SLO, пороги и условия восстановления. | 20 |
| **Data Flow Lab** (`data-flow`) | Проектировать поток данных от источника до потребителя: преобразования, зерно витрины, ключи, контракты, версии, качество и свежесть. | Диаграмма потока и lineage на PlantUML, описание схемы и проверок качества/сверки. | 20 |

Грейд определяет глубину задания, а не автоматическую итоговую оценку студента. Формальная проверка отдельного артефакта или SQL-результата не заменяет общую оценку подготовки.

### Грейды

| Грейд | Глубина задания |
|---|---|
| Junior (`junior`) | Явные требования, основной сценарий и базовые ограничения. |
| Middle (`middle`) | Самостоятельное решение, исключения и согласованность данных и контрактов. |
| Middle+ (`middle_plus`) | Конкуренция, повторы, частичные сбои и обоснование компромиссов. |
| Senior (`senior`) | Границы системы, эволюция решения, восстановление и управляемые риски. |

## 2. Предметные области и доступные задачи

Все 17 лабораторий представлены во всех пяти областях. Для Broker Lab есть двенадцать вариантов на область: Kafka V1, Kafka Cluster V2 и RabbitMQ на каждом из четырёх грейдов. Для остальных не-SQL лабораторий есть четыре варианта по грейдам. В SQL количество упражнений зависит от области. Senior Kafka Cluster включает сравнение настроенного minISR и `effectiveMinISR = min(minISR, RF)` по модели Kafka 4.4.0, в том числе при minISR>RF: полный ISR может обеспечить запись all, а отказ проверяется относительно эффективного порога. [Kafka 4.4.0: effectiveMinIsr](https://github.com/apache/kafka/blob/4.4.0/core/src/main/scala/kafka/cluster/Partition.scala#L221-L228).

| Предметная область | О чём кейсы | Основные сущности базового контекста | ER/API и другие не-SQL варианты | SQL | Всего |
|---|---|---|---:|---:|---:|
| **Книжный магазин** (`bookstore`) | Магазин продаёт издания, хранит их на нескольких складах и выдаёт заказы через ПВЗ. Важны текущие остатки, состав заказа и цена на момент покупки. | Книги, Склады, Остатки, ПВЗ, Заказы, Позиции заказа | 72 | 7 | 79 |
| **Бронирование услуг** (`booking`) | Клиенты записываются к специалистам на заранее созданные слоты услуг. Отмена сохраняется в истории, а освободившийся слот можно забронировать снова. | Услуги, Специалисты, Клиенты, Слоты, Бронирования | 72 | 6 | 78 |
| **Доставка еды** (`delivery`) | Рестораны публикуют блюда, принимают заказы и передают их курьерам. Заказ относится к одному ресторану, а курьер может быть ещё не назначен. | Рестораны, Блюда, Заказы, Позиции заказа, Курьеры | 72 | 5 | 77 |
| **Онлайн-обучение** (`learning`) | Студенты записываются на курсы и проходят уроки. Отдельно хранятся запись на курс и прогресс каждого урока, поэтому отсутствие прогресса не означает отсутствие записи. | Курсы, Уроки, Студенты, Записи на курс, Прогресс уроков | 72 | 5 | 77 |
| **Складской учёт** (`warehouse`) | Товары хранятся на нескольких складах и поступают от поставщиков по приходным документам. Текущие остатки отделены от истории поступлений и могут быть нулевыми. | Товары, Склады, Остатки, Поставщики, Поступления, Позиции поступления | 72 | 5 | 77 |

Ниже — полные названия встроенных заданий. Для поиска и сопоставления с кодом приведены их ID. Время — значение по умолчанию из каталога, а не обязательный регламент школы.

Базовый контекст ER/SQL, отдельное условие задания и дополнительные материалы могут описывать разный ограниченный срез одной области. Например, базовое ER-задание книжного магазина исключает покупателей, а отдельные задания по требованиям и диагностике могут включать клиента. При выполнении приоритет имеет конкретное условие.

### Книжный магазин

Всего: **75** вариантов.

| Лаборатория | Задание | Грейд | Минуты | ID задания |
|---|---|---|---:|---|
| Broker Lab | Kafka: ключ, партиция и offset | Junior | 15 | `broker-bookstore-junior` |
| Broker Lab | RabbitMQ: exchange, очередь и ack | Junior | 15 | `broker-bookstore-rabbitmq-junior` |
| Broker Lab | Kafka Cluster: партиции, реплики и первый отказ | Junior | 15 | `broker-bookstore-cluster-junior` |
| Broker Lab | RabbitMQ: ack, prefetch и повтор доставки | Middle | 20 | `broker-bookstore-middle` |
| Broker Lab | Kafka: commit и повтор после сбоя | Middle | 20 | `broker-bookstore-kafka-middle` |
| Broker Lab | Kafka Cluster: ISR, minISR и доступность записи | Middle | 20 | `broker-bookstore-cluster-middle` |
| Broker Lab | Kafka: сбой, rebalance и независимые группы | Middle+ | 20 | `broker-bookstore-middle_plus` |
| Broker Lab | RabbitMQ: конкурирующие потребители и DLQ | Middle+ | 20 | `broker-bookstore-rabbitmq-middle_plus` |
| Broker Lab | Kafka Cluster: acks, потеря хвоста и восстановление | Middle+ | 20 | `broker-bookstore-cluster-middle_plus` |
| Broker Lab | RabbitMQ: маршрутизация, конкуренция и DLQ | Senior | 20 | `broker-bookstore-senior` |
| Broker Lab | Kafka: перекос ключей и восстановление групп | Senior | 20 | `broker-bookstore-kafka-senior` |
| Broker Lab | Kafka Cluster: конфигурация и план отказоустойчивости | Senior | 20 | `broker-bookstore-cluster-senior` |
| ER Lab | Каталог книг и авторов | Junior | 15 | `er-bookstore-junior` |
| ER Lab | Интернет-магазин книг | Middle | 20 | `er-bookstore-middle` |
| ER Lab | Резервы книг и доступный остаток | Middle+ | 20 | `er-bookstore-middle_plus` |
| ER Lab | Частичное исполнение и возврат заказа | Senior | 20 | `er-bookstore-senior` |
| SQL Lab | Пять доступных книг | Junior | 5 | `affordable-books` |
| SQL Lab | Что есть на складе | Junior | 7 | `warehouse-stock` |
| SQL Lab | Стоимость каждого заказа | Middle | 10 | `order-totals` |
| SQL Lab | Книги без покупок | Middle | 10 | `unsold-books` |
| SQL Lab | Устойчивый спрос | Middle | 12 | `popular-books` |
| SQL Lab | Лидеры с одинаковым результатом | Middle+ | 15 | `sales-ranking` |
| SQL Lab | Продажи и текущий остаток без удвоения сумм | Senior | 20 | `sales-stock-audit` |
| API Lab | Чтение каталога книг | Junior | 15 | `api-bookstore-junior` |
| API Lab | API книжного магазина | Middle | 20 | `bookstore` |
| API Lab | Повтор оформления заказа | Middle+ | 20 | `api-bookstore-middle_plus` |
| API Lab | Асинхронный частичный возврат | Senior | 20 | `api-bookstore-senior` |
| Sequence Lab | Оформление заказа и недостаточный остаток | Junior | 15 | `sequence-bookstore-junior` |
| Sequence Lab | Созданный заказ и потерянный ответ | Middle | 20 | `sequence-bookstore-middle` |
| Sequence Lab | Два покупателя и последний экземпляр | Middle+ | 20 | `sequence-bookstore-middle_plus` |
| Sequence Lab | Поздняя оплата после освобождения резерва | Senior | 20 | `sequence-bookstore-senior` |
| Requirements Lab | Поиск книги в каталоге | Junior | 15 | `requirements-bookstore-junior` |
| Requirements Lab | Смена ПВЗ после оформления | Middle | 20 | `requirements-bookstore-middle` |
| Requirements Lab | Изменение количества во время сборки | Middle+ | 20 | `requirements-bookstore-middle_plus` |
| Requirements Lab | Частичная отмена многоскладского заказа | Senior | 20 | `requirements-bookstore-senior` |
| Review Lab | Состав и историческая цена | Junior | 10 | `review-bookstore-junior` |
| Review Lab | Создание и чтение заказа | Middle | 15 | `review-bookstore-middle` |
| Review Lab | Отмена заказа и повтор возврата | Middle+ | 20 | `review-bookstore-middle_plus` |
| Review Lab | Согласованность оформления | Senior | 15 | `review-bookstore-senior` |
| Integration Lab | Событие готовности заказа к выдаче | Junior | 15 | `integration-bookstore-junior` |
| Integration Lab | Повтор события об оплате заказа | Middle | 20 | `integration-bookstore-middle` |
| Integration Lab | Публикация заказа после сбоя отправителя | Middle+ | 20 | `integration-bookstore-middle_plus` |
| Integration Lab | Согласование склада и заказа по событиям | Senior | 20 | `integration-bookstore-senior` |
| State Lab | Жизненный цикл заказа | Junior | 10 | `state-bookstore-junior` |
| State Lab | Оплата и отмена заказа | Middle | 15 | `state-bookstore-middle` |
| State Lab | Возврат денег с неизвестным результатом | Middle+ | 20 | `state-bookstore-middle_plus` |
| State Lab | Частичная выдача заказа | Senior | 15 | `state-bookstore-senior` |
| BPMN Lab | Выдача заказа в ПВЗ | Junior | 15 | `bpmn-bookstore-junior` |
| BPMN Lab | Возврат книги и возврат денег | Middle | 20 | `bpmn-bookstore-middle` |
| BPMN Lab | Заказ ждёт ответа покупателя | Middle+ | 20 | `bpmn-bookstore-middle_plus` |
| BPMN Lab | Частичный возврат многоскладского заказа | Senior | 20 | `bpmn-bookstore-senior` |
| Architecture Lab | Контекст магазина книг | Junior | 15 | `architecture-bookstore-junior` |
| Architecture Lab | Каталог, заказы и остатки | Middle | 20 | `architecture-bookstore-middle` |
| Architecture Lab | Каталог доступен при сбое остатков | Middle+ | 20 | `architecture-bookstore-middle_plus` |
| Architecture Lab | Многоскладское исполнение заказа | Senior | 20 | `architecture-bookstore-senior` |
| Debug Lab | Расследование: заказ не обновляется | Junior | 15 | `debug-bookstore-junior` |
| Debug Lab | Расследование: заказ не обновляется | Middle | 20 | `debug-bookstore-middle` |
| Debug Lab | Расследование: заказ не обновляется | Middle+ | 20 | `debug-bookstore-middle_plus` |
| Debug Lab | Расследование: заказ не обновляется | Senior | 20 | `debug-bookstore-senior` |
| Test Design Lab | Тест-дизайн: создание заказа | Junior | 10 | `test-design-bookstore-junior` |
| Test Design Lab | Тест-дизайн: создание заказа | Middle | 15 | `test-design-bookstore-middle` |
| Test Design Lab | Тест-дизайн: создание заказа | Middle+ | 15 | `test-design-bookstore-middle_plus` |
| Test Design Lab | Тест-дизайн: создание заказа | Senior | 15 | `test-design-bookstore-senior` |
| Change Impact Lab | Анализ изменений: заказ | Junior | 15 | `change-impact-bookstore-junior` |
| Change Impact Lab | Анализ изменений: заказ | Middle | 20 | `change-impact-bookstore-middle` |
| Change Impact Lab | Анализ изменений: заказ | Middle+ | 20 | `change-impact-bookstore-middle_plus` |
| Change Impact Lab | Анализ изменений: заказ | Senior | 20 | `change-impact-bookstore-senior` |
| Customer Lab | Первое уточнение: смена ПВЗ после оформления | Junior | 15 | `customer-bookstore-junior` |
| Customer Lab | Правила и исключения: смена ПВЗ после оформления | Middle | 20 | `customer-bookstore-middle` |
| Customer Lab | Конфликт и совместимость: смена ПВЗ после оформления | Middle+ | 20 | `customer-bookstore-middle_plus` |
| Customer Lab | Цель и безопасный выпуск: смена ПВЗ после оформления | Senior | 20 | `customer-bookstore-senior` |
| Observability Lab | Локализация задержки: заказ | Junior | 15 | `observability-bookstore-junior` |
| Observability Lab | Сигнал и проверка гипотез: заказ | Middle | 20 | `observability-bookstore-middle` |
| Observability Lab | Асинхронный результат: заказ | Middle+ | 20 | `observability-bookstore-middle_plus` |
| Observability Lab | SLO и ограничение воздействия: заказ | Senior | 20 | `observability-bookstore-senior` |
| Data Flow Lab | Путь до витрины: заказ | Junior | 15 | `data-flow-bookstore-junior` |
| Data Flow Lab | Зерно и повторная доставка: заказ | Middle | 20 | `data-flow-bookstore-middle` |
| Data Flow Lab | Порядок, карантин и replay: заказ | Middle+ | 20 | `data-flow-bookstore-middle_plus` |
| Data Flow Lab | Эволюция и сверка: заказ | Senior | 20 | `data-flow-bookstore-senior` |

### Бронирование услуг

Всего: **74** варианта.

| Лаборатория | Задание | Грейд | Минуты | ID задания |
|---|---|---|---:|---|
| Broker Lab | Kafka: ключ, партиция и offset | Junior | 15 | `broker-booking-junior` |
| Broker Lab | RabbitMQ: exchange, очередь и ack | Junior | 15 | `broker-booking-rabbitmq-junior` |
| Broker Lab | Kafka Cluster: партиции, реплики и первый отказ | Junior | 15 | `broker-booking-cluster-junior` |
| Broker Lab | RabbitMQ: ack, prefetch и повтор доставки | Middle | 20 | `broker-booking-middle` |
| Broker Lab | Kafka: commit и повтор после сбоя | Middle | 20 | `broker-booking-kafka-middle` |
| Broker Lab | Kafka Cluster: ISR, minISR и доступность записи | Middle | 20 | `broker-booking-cluster-middle` |
| Broker Lab | Kafka: сбой, rebalance и независимые группы | Middle+ | 20 | `broker-booking-middle_plus` |
| Broker Lab | RabbitMQ: конкурирующие потребители и DLQ | Middle+ | 20 | `broker-booking-rabbitmq-middle_plus` |
| Broker Lab | Kafka Cluster: acks, потеря хвоста и восстановление | Middle+ | 20 | `broker-booking-cluster-middle_plus` |
| Broker Lab | RabbitMQ: маршрутизация, конкуренция и DLQ | Senior | 20 | `broker-booking-senior` |
| Broker Lab | Kafka: перекос ключей и восстановление групп | Senior | 20 | `broker-booking-kafka-senior` |
| Broker Lab | Kafka Cluster: конфигурация и план отказоустойчивости | Senior | 20 | `broker-booking-cluster-senior` |
| ER Lab | Услуги и специалисты | Junior | 15 | `er-booking-junior` |
| ER Lab | Бронирование услуг | Middle | 20 | `er-booking-middle` |
| ER Lab | Временное удержание слота и бронь | Middle+ | 20 | `er-booking-middle_plus` |
| ER Lab | Групповые занятия и лист ожидания | Senior | 20 | `er-booking-senior` |
| SQL Lab | Свободные слоты на дату | Middle | 10 | `available-slots` |
| SQL Lab | Записи каждого клиента | Middle | 10 | `client-totals` |
| SQL Lab | Услуги без завершённых записей | Middle | 10 | `services-without-completions` |
| SQL Lab | Специалисты по числу записей | Middle+ | 15 | `specialist-ranking` |
| SQL Lab | Услуги стоимостью до 2500 рублей | Junior | 10 | `service-price-list` |
| SQL Lab | Загрузка специалистов и ближайшее свободное время | Senior | 20 | `schedule-load-audit` |
| API Lab | Просмотр доступных слотов | Junior | 15 | `api-booking-junior` |
| API Lab | API бронирования времени | Middle | 20 | `booking` |
| API Lab | Перенос бронирования с проверкой версии | Middle+ | 20 | `api-booking-middle_plus` |
| API Lab | Массовый перенос записей специалиста | Senior | 20 | `api-booking-senior` |
| Sequence Lab | Бронирование свободного слота | Junior | 15 | `sequence-booking-junior` |
| Sequence Lab | Повтор запроса бронирования | Middle | 20 | `sequence-booking-middle` |
| Sequence Lab | Бронь создана, уведомление не отправлено | Middle+ | 20 | `sequence-booking-middle_plus` |
| Sequence Lab | Конкурентный перенос записи | Senior | 20 | `sequence-booking-senior` |
| Requirements Lab | Показ свободного времени | Junior | 15 | `requirements-booking-junior` |
| Requirements Lab | Самостоятельный перенос записи | Middle | 20 | `requirements-booking-middle` |
| Requirements Lab | Отмена на границе разрешённого срока | Middle+ | 20 | `requirements-booking-middle_plus` |
| Requirements Lab | Групповые занятия и лист ожидания | Senior | 20 | `requirements-booking-senior` |
| Review Lab | История и занятость слота | Junior | 10 | `review-booking-junior` |
| Review Lab | Перенос записи | Middle | 15 | `review-booking-middle` |
| Review Lab | Удержание и подтверждение слота | Middle+ | 20 | `review-booking-middle_plus` |
| Review Lab | Конкуренция и уведомление | Senior | 15 | `review-booking-senior` |
| Integration Lab | Уведомление специалиста о записи | Junior | 15 | `integration-booking-junior` |
| Integration Lab | Повторное событие об отмене | Middle | 20 | `integration-booking-middle` |
| Integration Lab | Изменение контакта после создания брони | Middle+ | 20 | `integration-booking-middle_plus` |
| Integration Lab | Переносы приходят не по порядку | Senior | 20 | `integration-booking-senior` |
| State Lab | Подтверждена, завершена, отменена | Junior | 10 | `state-booking-junior` |
| State Lab | Перенос с сохранением исходной записи | Middle | 15 | `state-booking-middle` |
| State Lab | Временное удержание слота | Middle+ | 20 | `state-booking-middle_plus` |
| State Lab | Приглашение из листа ожидания | Senior | 15 | `state-booking-senior` |
| BPMN Lab | Запись через администратора | Junior | 15 | `bpmn-booking-junior` |
| BPMN Lab | Отмена специалистом | Middle | 20 | `bpmn-booking-middle` |
| BPMN Lab | Перенос записи при недоступном клиенте | Middle+ | 20 | `bpmn-booking-middle_plus` |
| BPMN Lab | Освободившееся место и очередь | Senior | 20 | `bpmn-booking-senior` |
| Architecture Lab | Контекст сервиса записи | Junior | 15 | `architecture-booking-junior` |
| Architecture Lab | Расписание и конкурентная запись | Middle | 20 | `architecture-booking-middle` |
| Architecture Lab | Устаревший список свободных слотов | Middle+ | 20 | `architecture-booking-middle_plus` |
| Architecture Lab | Несколько филиалов и часовые пояса | Senior | 20 | `architecture-booking-senior` |
| Debug Lab | Расследование: бронирование не обновляется | Junior | 15 | `debug-booking-junior` |
| Debug Lab | Расследование: бронирование не обновляется | Middle | 20 | `debug-booking-middle` |
| Debug Lab | Расследование: бронирование не обновляется | Middle+ | 20 | `debug-booking-middle_plus` |
| Debug Lab | Расследование: бронирование не обновляется | Senior | 20 | `debug-booking-senior` |
| Test Design Lab | Тест-дизайн: бронирование последнего места | Junior | 10 | `test-design-booking-junior` |
| Test Design Lab | Тест-дизайн: бронирование последнего места | Middle | 15 | `test-design-booking-middle` |
| Test Design Lab | Тест-дизайн: бронирование последнего места | Middle+ | 15 | `test-design-booking-middle_plus` |
| Test Design Lab | Тест-дизайн: бронирование последнего места | Senior | 15 | `test-design-booking-senior` |
| Change Impact Lab | Анализ изменений: бронирование | Junior | 15 | `change-impact-booking-junior` |
| Change Impact Lab | Анализ изменений: бронирование | Middle | 20 | `change-impact-booking-middle` |
| Change Impact Lab | Анализ изменений: бронирование | Middle+ | 20 | `change-impact-booking-middle_plus` |
| Change Impact Lab | Анализ изменений: бронирование | Senior | 20 | `change-impact-booking-senior` |
| Customer Lab | Первое уточнение: перенос записи | Junior | 15 | `customer-booking-junior` |
| Customer Lab | Правила и исключения: перенос записи | Middle | 20 | `customer-booking-middle` |
| Customer Lab | Конфликт и совместимость: перенос записи | Middle+ | 20 | `customer-booking-middle_plus` |
| Customer Lab | Цель и безопасный выпуск: перенос записи | Senior | 20 | `customer-booking-senior` |
| Observability Lab | Локализация задержки: бронирование | Junior | 15 | `observability-booking-junior` |
| Observability Lab | Сигнал и проверка гипотез: бронирование | Middle | 20 | `observability-booking-middle` |
| Observability Lab | Асинхронный результат: бронирование | Middle+ | 20 | `observability-booking-middle_plus` |
| Observability Lab | SLO и ограничение воздействия: бронирование | Senior | 20 | `observability-booking-senior` |
| Data Flow Lab | Путь до витрины: бронирование | Junior | 15 | `data-flow-booking-junior` |
| Data Flow Lab | Зерно и повторная доставка: бронирование | Middle | 20 | `data-flow-booking-middle` |
| Data Flow Lab | Порядок, карантин и replay: бронирование | Middle+ | 20 | `data-flow-booking-middle_plus` |
| Data Flow Lab | Эволюция и сверка: бронирование | Senior | 20 | `data-flow-booking-senior` |

### Доставка еды

Всего: **73** варианта.

| Лаборатория | Задание | Грейд | Минуты | ID задания |
|---|---|---|---:|---|
| Broker Lab | Kafka: ключ, партиция и offset | Junior | 15 | `broker-delivery-junior` |
| Broker Lab | RabbitMQ: exchange, очередь и ack | Junior | 15 | `broker-delivery-rabbitmq-junior` |
| Broker Lab | Kafka Cluster: партиции, реплики и первый отказ | Junior | 15 | `broker-delivery-cluster-junior` |
| Broker Lab | RabbitMQ: ack, prefetch и повтор доставки | Middle | 20 | `broker-delivery-middle` |
| Broker Lab | Kafka: commit и повтор после сбоя | Middle | 20 | `broker-delivery-kafka-middle` |
| Broker Lab | Kafka Cluster: ISR, minISR и доступность записи | Middle | 20 | `broker-delivery-cluster-middle` |
| Broker Lab | Kafka: сбой, rebalance и независимые группы | Middle+ | 20 | `broker-delivery-middle_plus` |
| Broker Lab | RabbitMQ: конкурирующие потребители и DLQ | Middle+ | 20 | `broker-delivery-rabbitmq-middle_plus` |
| Broker Lab | Kafka Cluster: acks, потеря хвоста и восстановление | Middle+ | 20 | `broker-delivery-cluster-middle_plus` |
| Broker Lab | RabbitMQ: маршрутизация, конкуренция и DLQ | Senior | 20 | `broker-delivery-senior` |
| Broker Lab | Kafka: перекос ключей и восстановление групп | Senior | 20 | `broker-delivery-kafka-senior` |
| Broker Lab | Kafka Cluster: конфигурация и план отказоустойчивости | Senior | 20 | `broker-delivery-cluster-senior` |
| ER Lab | Ресторан и позиции заказа | Junior | 15 | `er-delivery-junior` |
| ER Lab | Доставка еды из ресторанов | Middle | 20 | `er-delivery-middle` |
| ER Lab | История назначений курьеров | Middle+ | 20 | `er-delivery-middle_plus` |
| ER Lab | Единая покупка из нескольких ресторанов | Senior | 20 | `er-delivery-senior` |
| SQL Lab | Доступное меню ресторана | Junior | 5 | `available-menu` |
| SQL Lab | Выручка каждого ресторана | Middle | 10 | `restaurant-revenue` |
| SQL Lab | Блюда без доставленных покупок | Middle | 10 | `undelivered-dishes` |
| SQL Lab | Последняя доставка каждого курьера | Middle+ | 15 | `latest-courier-order` |
| SQL Lab | Лидирующие блюда и доля в выручке ресторана | Senior | 20 | `restaurant-top-revenue-share` |
| API Lab | Меню выбранного ресторана | Junior | 15 | `api-delivery-junior` |
| API Lab | API доставки еды | Middle | 20 | `delivery` |
| API Lab | Принятие назначения курьером | Middle+ | 20 | `api-delivery-middle_plus` |
| API Lab | Контракт внешней курьерской службы | Senior | 20 | `api-delivery-senior` |
| Sequence Lab | Оформление заказа в ресторане | Junior | 15 | `sequence-delivery-junior` |
| Sequence Lab | Двойное принятие заказа курьером | Middle | 20 | `sequence-delivery-middle` |
| Sequence Lab | Два курьера принимают один заказ | Middle+ | 20 | `sequence-delivery-middle_plus` |
| Sequence Lab | Отмена во время подтверждения ресторана | Senior | 20 | `sequence-delivery-senior` |
| Requirements Lab | Фильтр доступных блюд | Junior | 15 | `requirements-delivery-junior` |
| Requirements Lab | Замена блюда в заказе | Middle | 20 | `requirements-delivery-middle` |
| Requirements Lab | Клиент меняет адрес после назначения | Middle+ | 20 | `requirements-delivery-middle_plus` |
| Requirements Lab | Обещанный срок и опоздание доставки | Senior | 20 | `requirements-delivery-senior` |
| Review Lab | Ресторан, блюда и курьер | Junior | 10 | `review-delivery-junior` |
| Review Lab | Получение и принятие доставки | Middle | 15 | `review-delivery-middle` |
| Review Lab | Принятие предложения на доставку | Middle+ | 20 | `review-delivery-middle_plus` |
| Review Lab | Переназначение и начисление | Senior | 15 | `review-delivery-senior` |
| Integration Lab | Назначение курьера | Junior | 15 | `integration-delivery-junior` |
| Integration Lab | Повтор подтверждения доставки | Middle | 20 | `integration-delivery-middle` |
| Integration Lab | Ресторан временно не принимает события | Middle+ | 20 | `integration-delivery-middle_plus` |
| Integration Lab | Смена курьера и запоздавший статус | Senior | 20 | `integration-delivery-senior` |
| State Lab | От создания до доставки | Junior | 10 | `state-delivery-junior` |
| State Lab | Подтверждение замены блюда | Middle | 15 | `state-delivery-middle` |
| State Lab | Назначение курьера с подтверждением | Middle+ | 20 | `state-delivery-middle_plus` |
| State Lab | Повторная попытка вручения | Senior | 15 | `state-delivery-senior` |
| BPMN Lab | Приём заказа рестораном | Junior | 15 | `bpmn-delivery-junior` |
| BPMN Lab | Согласование замены блюда | Middle | 20 | `bpmn-delivery-middle` |
| BPMN Lab | Курьер не подтвердил назначение | Middle+ | 20 | `bpmn-delivery-middle_plus` |
| BPMN Lab | Претензия по неполной доставке | Senior | 20 | `bpmn-delivery-senior` |
| Architecture Lab | Контекст доставки еды | Junior | 15 | `architecture-delivery-junior` |
| Architecture Lab | Меню, заказ и назначение курьера | Middle | 20 | `architecture-delivery-middle` |
| Architecture Lab | Приём заказа при сбое назначения | Middle+ | 20 | `architecture-delivery-middle_plus` |
| Architecture Lab | Смена исполнителя без потери заказа | Senior | 20 | `architecture-delivery-senior` |
| Debug Lab | Расследование: доставка не обновляется | Junior | 15 | `debug-delivery-junior` |
| Debug Lab | Расследование: доставка не обновляется | Middle | 20 | `debug-delivery-middle` |
| Debug Lab | Расследование: доставка не обновляется | Middle+ | 20 | `debug-delivery-middle_plus` |
| Debug Lab | Расследование: доставка не обновляется | Senior | 20 | `debug-delivery-senior` |
| Test Design Lab | Тест-дизайн: создание доставки | Junior | 10 | `test-design-delivery-junior` |
| Test Design Lab | Тест-дизайн: создание доставки | Middle | 15 | `test-design-delivery-middle` |
| Test Design Lab | Тест-дизайн: создание доставки | Middle+ | 15 | `test-design-delivery-middle_plus` |
| Test Design Lab | Тест-дизайн: создание доставки | Senior | 15 | `test-design-delivery-senior` |
| Change Impact Lab | Анализ изменений: доставка | Junior | 15 | `change-impact-delivery-junior` |
| Change Impact Lab | Анализ изменений: доставка | Middle | 20 | `change-impact-delivery-middle` |
| Change Impact Lab | Анализ изменений: доставка | Middle+ | 20 | `change-impact-delivery-middle_plus` |
| Change Impact Lab | Анализ изменений: доставка | Senior | 20 | `change-impact-delivery-senior` |
| Customer Lab | Первое уточнение: уточнение адреса доставки | Junior | 15 | `customer-delivery-junior` |
| Customer Lab | Правила и исключения: уточнение адреса доставки | Middle | 20 | `customer-delivery-middle` |
| Customer Lab | Конфликт и совместимость: уточнение адреса доставки | Middle+ | 20 | `customer-delivery-middle_plus` |
| Customer Lab | Цель и безопасный выпуск: уточнение адреса доставки | Senior | 20 | `customer-delivery-senior` |
| Observability Lab | Локализация задержки: доставка | Junior | 15 | `observability-delivery-junior` |
| Observability Lab | Сигнал и проверка гипотез: доставка | Middle | 20 | `observability-delivery-middle` |
| Observability Lab | Асинхронный результат: доставка | Middle+ | 20 | `observability-delivery-middle_plus` |
| Observability Lab | SLO и ограничение воздействия: доставка | Senior | 20 | `observability-delivery-senior` |
| Data Flow Lab | Путь до витрины: доставка | Junior | 15 | `data-flow-delivery-junior` |
| Data Flow Lab | Зерно и повторная доставка: доставка | Middle | 20 | `data-flow-delivery-middle` |
| Data Flow Lab | Порядок, карантин и replay: доставка | Middle+ | 20 | `data-flow-delivery-middle_plus` |
| Data Flow Lab | Эволюция и сверка: доставка | Senior | 20 | `data-flow-delivery-senior` |

### Онлайн-обучение

Всего: **73** варианта.

| Лаборатория | Задание | Грейд | Минуты | ID задания |
|---|---|---|---:|---|
| Broker Lab | Kafka: ключ, партиция и offset | Junior | 15 | `broker-learning-junior` |
| Broker Lab | RabbitMQ: exchange, очередь и ack | Junior | 15 | `broker-learning-rabbitmq-junior` |
| Broker Lab | Kafka Cluster: партиции, реплики и первый отказ | Junior | 15 | `broker-learning-cluster-junior` |
| Broker Lab | RabbitMQ: ack, prefetch и повтор доставки | Middle | 20 | `broker-learning-middle` |
| Broker Lab | Kafka: commit и повтор после сбоя | Middle | 20 | `broker-learning-kafka-middle` |
| Broker Lab | Kafka Cluster: ISR, minISR и доступность записи | Middle | 20 | `broker-learning-cluster-middle` |
| Broker Lab | Kafka: сбой, rebalance и независимые группы | Middle+ | 20 | `broker-learning-middle_plus` |
| Broker Lab | RabbitMQ: конкурирующие потребители и DLQ | Middle+ | 20 | `broker-learning-rabbitmq-middle_plus` |
| Broker Lab | Kafka Cluster: acks, потеря хвоста и восстановление | Middle+ | 20 | `broker-learning-cluster-middle_plus` |
| Broker Lab | RabbitMQ: маршрутизация, конкуренция и DLQ | Senior | 20 | `broker-learning-senior` |
| Broker Lab | Kafka: перекос ключей и восстановление групп | Senior | 20 | `broker-learning-kafka-senior` |
| Broker Lab | Kafka Cluster: конфигурация и план отказоустойчивости | Senior | 20 | `broker-learning-cluster-senior` |
| ER Lab | Курсы, уроки и записи студентов | Junior | 15 | `er-learning-junior` |
| ER Lab | Курсы и прогресс обучения | Middle | 20 | `er-learning-middle` |
| ER Lab | Версии работы и решения куратора | Middle+ | 20 | `er-learning-middle_plus` |
| ER Lab | Редакции курсов и исторические сертификаты | Senior | 20 | `er-learning-senior` |
| SQL Lab | Доступные опубликованные курсы | Junior | 5 | `published-courses` |
| SQL Lab | Прогресс каждой записи | Middle | 12 | `enrollment-progress` |
| SQL Lab | Студенты без действующих записей | Middle | 10 | `students-without-courses` |
| SQL Lab | Курсы по завершённым урокам | Middle+ | 15 | `course-progress-ranking` |
| SQL Lab | Проверка фактического завершения курса | Senior | 20 | `course-completion-audit` |
| API Lab | Каталог курсов и список уроков | Junior | 15 | `api-learning-junior` |
| API Lab | API онлайн-обучения | Middle | 20 | `learning` |
| API Lab | Сохранение прогресса с двух устройств | Middle+ | 20 | `api-learning-middle_plus` |
| API Lab | Асинхронная выдача сертификата | Senior | 20 | `api-learning-senior` |
| Sequence Lab | Запись на опубликованный курс | Junior | 15 | `sequence-learning-junior` |
| Sequence Lab | Повтор сохранения прогресса | Middle | 20 | `sequence-learning-middle` |
| Sequence Lab | Прогресс сохранён, сертификат не создан | Middle+ | 20 | `sequence-learning-middle_plus` |
| Sequence Lab | Завершение курса во время смены редакции | Senior | 20 | `sequence-learning-senior` |
| Requirements Lab | Показ прогресса курса | Junior | 15 | `requirements-learning-junior` |
| Requirements Lab | Возобновление отменённой записи | Middle | 20 | `requirements-learning-middle` |
| Requirements Lab | Срок сдачи и повторная отправка работы | Middle+ | 20 | `requirements-learning-middle_plus` |
| Requirements Lab | Сертификаты при обновлении курса | Senior | 20 | `requirements-learning-senior` |
| Review Lab | Запись и прогресс урока | Junior | 10 | `review-learning-junior` |
| Review Lab | Обновление прогресса | Middle | 15 | `review-learning-middle` |
| Review Lab | Конфликт версий практической работы | Middle+ | 20 | `review-learning-middle_plus` |
| Review Lab | Сертификат и версия курса | Senior | 15 | `review-learning-senior` |
| Integration Lab | Событие завершения урока | Junior | 15 | `integration-learning-junior` |
| Integration Lab | Повтор выдачи сертификата | Middle | 20 | `integration-learning-middle` |
| Integration Lab | Урок завершён, событие потеряно при отправке | Middle+ | 20 | `integration-learning-middle_plus` |
| Integration Lab | Прогресс с нескольких устройств | Senior | 20 | `integration-learning-senior` |
| State Lab | Жизненный цикл записи на курс | Junior | 10 | `state-learning-junior` |
| State Lab | Проверка задания куратором | Middle | 15 | `state-learning-middle` |
| State Lab | Попытка теста и истечение времени | Middle+ | 20 | `state-learning-middle_plus` |
| State Lab | Сертификат и исправление результата | Senior | 15 | `state-learning-senior` |
| BPMN Lab | Зачисление на курс | Junior | 15 | `bpmn-learning-junior` |
| BPMN Lab | Проверка практической работы | Middle | 20 | `bpmn-learning-middle` |
| BPMN Lab | Работа сдана, куратор не отвечает | Middle+ | 20 | `bpmn-learning-middle_plus` |
| BPMN Lab | Апелляция на результат | Senior | 20 | `bpmn-learning-senior` |
| Architecture Lab | Контекст онлайн-школы | Junior | 15 | `architecture-learning-junior` |
| Architecture Lab | Каталог, доступ и прогресс | Middle | 20 | `architecture-learning-middle` |
| Architecture Lab | Завершение обучения при сбое сертификатов | Middle+ | 20 | `architecture-learning-middle_plus` |
| Architecture Lab | Версии курсов и исторический прогресс | Senior | 20 | `architecture-learning-senior` |
| Debug Lab | Расследование: учебная запись не обновляется | Junior | 15 | `debug-learning-junior` |
| Debug Lab | Расследование: учебная запись не обновляется | Middle | 20 | `debug-learning-middle` |
| Debug Lab | Расследование: учебная запись не обновляется | Middle+ | 20 | `debug-learning-middle_plus` |
| Debug Lab | Расследование: учебная запись не обновляется | Senior | 20 | `debug-learning-senior` |
| Test Design Lab | Тест-дизайн: обновление прогресса урока | Junior | 10 | `test-design-learning-junior` |
| Test Design Lab | Тест-дизайн: обновление прогресса урока | Middle | 15 | `test-design-learning-middle` |
| Test Design Lab | Тест-дизайн: обновление прогресса урока | Middle+ | 15 | `test-design-learning-middle_plus` |
| Test Design Lab | Тест-дизайн: обновление прогресса урока | Senior | 15 | `test-design-learning-senior` |
| Change Impact Lab | Анализ изменений: учебная запись | Junior | 15 | `change-impact-learning-junior` |
| Change Impact Lab | Анализ изменений: учебная запись | Middle | 20 | `change-impact-learning-middle` |
| Change Impact Lab | Анализ изменений: учебная запись | Middle+ | 20 | `change-impact-learning-middle_plus` |
| Change Impact Lab | Анализ изменений: учебная запись | Senior | 20 | `change-impact-learning-senior` |
| Customer Lab | Первое уточнение: пауза обучения | Junior | 15 | `customer-learning-junior` |
| Customer Lab | Правила и исключения: пауза обучения | Middle | 20 | `customer-learning-middle` |
| Customer Lab | Конфликт и совместимость: пауза обучения | Middle+ | 20 | `customer-learning-middle_plus` |
| Customer Lab | Цель и безопасный выпуск: пауза обучения | Senior | 20 | `customer-learning-senior` |
| Observability Lab | Локализация задержки: учебная запись | Junior | 15 | `observability-learning-junior` |
| Observability Lab | Сигнал и проверка гипотез: учебная запись | Middle | 20 | `observability-learning-middle` |
| Observability Lab | Асинхронный результат: учебная запись | Middle+ | 20 | `observability-learning-middle_plus` |
| Observability Lab | SLO и ограничение воздействия: учебная запись | Senior | 20 | `observability-learning-senior` |
| Data Flow Lab | Путь до витрины: учебная запись | Junior | 15 | `data-flow-learning-junior` |
| Data Flow Lab | Зерно и повторная доставка: учебная запись | Middle | 20 | `data-flow-learning-middle` |
| Data Flow Lab | Порядок, карантин и replay: учебная запись | Middle+ | 20 | `data-flow-learning-middle_plus` |
| Data Flow Lab | Эволюция и сверка: учебная запись | Senior | 20 | `data-flow-learning-senior` |

### Складской учёт

Всего: **73** варианта.

| Лаборатория | Задание | Грейд | Минуты | ID задания |
|---|---|---|---:|---|
| Broker Lab | Kafka: ключ, партиция и offset | Junior | 15 | `broker-warehouse-junior` |
| Broker Lab | RabbitMQ: exchange, очередь и ack | Junior | 15 | `broker-warehouse-rabbitmq-junior` |
| Broker Lab | Kafka Cluster: партиции, реплики и первый отказ | Junior | 15 | `broker-warehouse-cluster-junior` |
| Broker Lab | RabbitMQ: ack, prefetch и повтор доставки | Middle | 20 | `broker-warehouse-middle` |
| Broker Lab | Kafka: commit и повтор после сбоя | Middle | 20 | `broker-warehouse-kafka-middle` |
| Broker Lab | Kafka Cluster: ISR, minISR и доступность записи | Middle | 20 | `broker-warehouse-cluster-middle` |
| Broker Lab | Kafka: сбой, rebalance и независимые группы | Middle+ | 20 | `broker-warehouse-middle_plus` |
| Broker Lab | RabbitMQ: конкурирующие потребители и DLQ | Middle+ | 20 | `broker-warehouse-rabbitmq-middle_plus` |
| Broker Lab | Kafka Cluster: acks, потеря хвоста и восстановление | Middle+ | 20 | `broker-warehouse-cluster-middle_plus` |
| Broker Lab | RabbitMQ: маршрутизация, конкуренция и DLQ | Senior | 20 | `broker-warehouse-senior` |
| Broker Lab | Kafka: перекос ключей и восстановление групп | Senior | 20 | `broker-warehouse-kafka-senior` |
| Broker Lab | Kafka Cluster: конфигурация и план отказоустойчивости | Senior | 20 | `broker-warehouse-cluster-senior` |
| ER Lab | Товары на складах | Junior | 15 | `er-warehouse-junior` |
| ER Lab | Остатки и поступления товаров | Middle | 20 | `er-warehouse-middle` |
| ER Lab | Проведение документа и журнал движений | Middle+ | 20 | `er-warehouse-middle_plus` |
| ER Lab | Партии и переход от суммарных остатков | Senior | 20 | `er-warehouse-senior` |
| SQL Lab | Что нужно пополнить | Junior | 7 | `reorder-list` |
| SQL Lab | Суммы проведённых поступлений | Middle | 10 | `posted-receipt-totals` |
| SQL Lab | Товары без проведённых поступлений | Middle | 10 | `products-without-receipts` |
| SQL Lab | Поставщики по закупочной сумме | Middle+ | 15 | `supplier-ranking` |
| SQL Lab | Дефицит и стоимость закупки по последней поставке | Senior | 20 | `replenishment-latest-cost` |
| API Lab | Просмотр складских остатков | Junior | 15 | `api-warehouse-junior` |
| API Lab | API складского учёта | Middle | 20 | `warehouse` |
| API Lab | Проведение поступления с защитой от повтора | Middle+ | 20 | `api-warehouse-middle_plus` |
| API Lab | Импорт большой поставки | Senior | 20 | `api-warehouse-senior` |
| Sequence Lab | Создание поступления на склад | Junior | 15 | `sequence-warehouse-junior` |
| Sequence Lab | Повтор проведения поступления | Middle | 20 | `sequence-warehouse-middle` |
| Sequence Lab | Проведение и правка одного документа | Middle+ | 20 | `sequence-warehouse-middle_plus` |
| Sequence Lab | Параллельное списание последнего остатка | Senior | 20 | `sequence-warehouse-senior` |
| Requirements Lab | Список товаров для пополнения | Junior | 15 | `requirements-warehouse-junior` |
| Requirements Lab | Исправление проведённого поступления | Middle | 20 | `requirements-warehouse-middle` |
| Requirements Lab | Перемещение между складами при частичном приёме | Middle+ | 20 | `requirements-warehouse-middle_plus` |
| Requirements Lab | Учёт партий со сроком годности | Senior | 20 | `requirements-warehouse-senior` |
| Review Lab | Остаток и поступление | Junior | 10 | `review-warehouse-junior` |
| Review Lab | Проведение и правка документа | Middle | 15 | `review-warehouse-middle` |
| Review Lab | Гонка правки и проведения документа | Middle+ | 20 | `review-warehouse-middle_plus` |
| Review Lab | Снимки и движения | Senior | 15 | `review-warehouse-senior` |
| Integration Lab | Событие проведённого поступления | Junior | 15 | `integration-warehouse-junior` |
| Integration Lab | Повтор события движения остатков | Middle | 20 | `integration-warehouse-middle` |
| Integration Lab | Проведение сохранено, закупки не уведомлены | Middle+ | 20 | `integration-warehouse-middle_plus` |
| Integration Lab | Восстановление пропущенных движений | Senior | 20 | `integration-warehouse-senior` |
| State Lab | Черновик и проведённый документ | Junior | 10 | `state-warehouse-junior` |
| State Lab | Корректировка поступления | Middle | 15 | `state-warehouse-middle` |
| State Lab | Перемещение товара с частичным приёмом | Middle+ | 20 | `state-warehouse-middle_plus` |
| State Lab | Инвентаризация с согласованием | Senior | 15 | `state-warehouse-senior` |
| BPMN Lab | Приёмка поступления | Junior | 15 | `bpmn-warehouse-junior` |
| BPMN Lab | Согласование расхождения при приёмке | Middle | 20 | `bpmn-warehouse-middle` |
| BPMN Lab | Расхождение при приёмке поставки | Middle+ | 20 | `bpmn-warehouse-middle_plus` |
| BPMN Lab | Инвентаризация и повторный пересчёт | Senior | 20 | `bpmn-warehouse-senior` |
| Architecture Lab | Контекст складского учёта | Junior | 15 | `architecture-warehouse-junior` |
| Architecture Lab | Документы, движения и текущий остаток | Middle | 20 | `architecture-warehouse-middle` |
| Architecture Lab | Остатки для витрины и проведение документов | Middle+ | 20 | `architecture-warehouse-middle_plus` |
| Architecture Lab | Несколько складов и работа при обрыве связи | Senior | 20 | `architecture-warehouse-senior` |
| Debug Lab | Расследование: поступление не обновляется | Junior | 15 | `debug-warehouse-junior` |
| Debug Lab | Расследование: поступление не обновляется | Middle | 20 | `debug-warehouse-middle` |
| Debug Lab | Расследование: поступление не обновляется | Middle+ | 20 | `debug-warehouse-middle_plus` |
| Debug Lab | Расследование: поступление не обновляется | Senior | 20 | `debug-warehouse-senior` |
| Test Design Lab | Тест-дизайн: проведение поступления | Junior | 10 | `test-design-warehouse-junior` |
| Test Design Lab | Тест-дизайн: проведение поступления | Middle | 15 | `test-design-warehouse-middle` |
| Test Design Lab | Тест-дизайн: проведение поступления | Middle+ | 15 | `test-design-warehouse-middle_plus` |
| Test Design Lab | Тест-дизайн: проведение поступления | Senior | 15 | `test-design-warehouse-senior` |
| Change Impact Lab | Анализ изменений: поступление | Junior | 15 | `change-impact-warehouse-junior` |
| Change Impact Lab | Анализ изменений: поступление | Middle | 20 | `change-impact-warehouse-middle` |
| Change Impact Lab | Анализ изменений: поступление | Middle+ | 20 | `change-impact-warehouse-middle_plus` |
| Change Impact Lab | Анализ изменений: поступление | Senior | 20 | `change-impact-warehouse-senior` |
| Customer Lab | Первое уточнение: исправление поступления | Junior | 15 | `customer-warehouse-junior` |
| Customer Lab | Правила и исключения: исправление поступления | Middle | 20 | `customer-warehouse-middle` |
| Customer Lab | Конфликт и совместимость: исправление поступления | Middle+ | 20 | `customer-warehouse-middle_plus` |
| Customer Lab | Цель и безопасный выпуск: исправление поступления | Senior | 20 | `customer-warehouse-senior` |
| Observability Lab | Локализация задержки: поступление | Junior | 15 | `observability-warehouse-junior` |
| Observability Lab | Сигнал и проверка гипотез: поступление | Middle | 20 | `observability-warehouse-middle` |
| Observability Lab | Асинхронный результат: поступление | Middle+ | 20 | `observability-warehouse-middle_plus` |
| Observability Lab | SLO и ограничение воздействия: поступление | Senior | 20 | `observability-warehouse-senior` |
| Data Flow Lab | Путь до витрины: поступление | Junior | 15 | `data-flow-warehouse-junior` |
| Data Flow Lab | Зерно и повторная доставка: поступление | Middle | 20 | `data-flow-warehouse-middle` |
| Data Flow Lab | Порядок, карантин и replay: поступление | Middle+ | 20 | `data-flow-warehouse-middle_plus` |
| Data Flow Lab | Эволюция и сверка: поступление | Senior | 20 | `data-flow-warehouse-senior` |

## Как устроен пул заданий

| Группа | Как устроены условия | Что означает вариант по грейду | Количество |
|---|---|---|---:|
| ER, API, Sequence, Requirements, Review, Integration, State, BPMN, Architecture | Условия выбираются по лаборатории и предметной области. Для ER/API базовый Middle берётся из описания области, остальные грейды — из дополнительных сценариев. | Меняются сценарий, ограничения и ожидаемая глубина результата. | 180 |
| Debug, Test Design, Change Impact | Для каждой области задан исходный бизнес-кейс и материалы. Общий генератор добавляет глубину разбора по грейду. | Название может повторяться, но ID, ожидаемый объём и материалы/условия уровня различаются. Это варианты одного контекста, а не четыре независимых бизнес-кейса. | 60 |
| Customer, Observability, Data Flow | Общие генераторы используют предметные факты, операцию, источники и потребителей своей области. | Усложняются вопросы к заказчику, анализ наблюдаемости либо поток данных и требования к нему. | 60 |
| Broker | Один контекст области, по нейтральному JSON-профилю Kafka и RabbitMQ на каждом грейде и последовательность действий в симуляторе. | Двенадцать вариантов на область: пять областей × четыре грейда × три учебных профиля. Глубина меняется от доставки и подтверждения к сбоям, независимым группам/очередям и восстановлению. | 60 |
| SQL | Подготовленные схемы, данные и упражнения по каждой области. | Упражнения распределены по четырём грейдам; у одной области может быть несколько задач одного грейда. | 28 |
| **Итого** | **Все области и грейды уже включены** | **Повторно умножать на 5 областей или 4 грейда не нужно** | **388** |

Customer Lab использует учебные факты кейса и локальный inference-сервис. Наличие задания в каталоге само по себе не подтверждает доступность модели в конкретном запущенном окружении.

## Источники и проверка полноты

- [Основной каталог: MODULES, DOMAINS, LEVELS, getExercises](../frontend/src/assessment-catalog.js).
- [Предметные области и базовые ER/API-условия](../frontend/src/domains.js).
- [Broker Lab: генератор заданий](../frontend/src/broker-exercises.js), [модель и сценарий демонстрации](broker-lab.md).
- [Импорт JSON/XLSX/CSV](catalog-import.md): пользовательские пакеты не меняют перечисленные встроенные ID.
- [Грейды](../frontend/src/grades.js).
- [Дополнительные задания по грейдам](../frontend/src/grade-exercises.js).
- [SQL-данные книжного магазина](../frontend/src/sql-data.js) и [SQL-наборы остальных областей](../frontend/src/sql-domains.js).
- [Генератор Debug, Test Design и Change Impact](../frontend/src/reasoning-labs.js).
- [Генератор Customer, Observability и Data Flow](../frontend/src/p2-labs.js), [факты учебного заказчика](../backend/data/customer-scenarios.json).

Полные таблицы получены вызовом `getExercises(lab.id, domain.id)` для каждой пары лаборатория–область. Проверены уникальность ключа `(lab, domainId, id)`, наличие грейда и названия, число строк по лабораториям/областям и совпадение множества ID в Markdown с исходным каталогом.

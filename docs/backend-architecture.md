# Архитектура Python backend

Обновлено: 7 декабря 2026 года. Backend использует FastAPI, PostgreSQL, Redis и MinIO. Архитектурный образец — переданный пользователем `news-main.zip`: изучены исходники `src/api/v1`, `services`, `db/repositories`, `db/models`, `schemas`, `storages` и `db/session.py`. Архив читался как данные; его entrypoint, миграции, примеры credentials и настройки не запускались.

## Слои и зависимости

```text
backend/app/
  main.py                 жизненный цикл приложения и граница ASGI
  api/router.py           единое подключение маршрутов
  api/v1/                 тонкие HTTP-обработчики и Depends-провайдеры
  schemas/                Pydantic DTO входящих запросов
  services/               классы бизнес-сервисов и идентификация
  db/models/              типизированные контракты PostgreSQL-строк
  db/repositories/        именованные параметризованные операции и блокировки
  db/session.py           psycopg pool, транзакции, deadline и отмена
  storages/s3.py          boto3-адаптер приватных MinIO-объектов и версий
  storages/catalog.py     Redis-кэш и воспроизводимый fallback каталога
  workers/media.py        отдельный обработчик долговечных AV/HLS-заданий
  media/                  конфигурация и ограниченные AV/format/HLS utilities;
                          прежние router/storage/worker — compatibility imports
```

HTTP-обработчик получает сервис через `Depends`; провайдер выдаёт request-scoped соединение и создаёт `Service(Repository(database), ...)`. Валидация транспортного DTO выполняется Pydantic и действующей строгой JSON-границей. Сервис принимает решение о правах, квотах, версиях, таймере или публикации, а repository выполняет SQL с параметрами. SQL находится в `db/repositories`, включая операции фонового worker. S3 и Redis не заменяют repository и не принимают решений о роли пользователя.

| Участок | Канонический код | Ответственность |
| --- | --- | --- |
| Аккаунты | `api/v1/accounts.py`, `services/accounts.py`, `services/identity.py`, `db/repositories/accounts.py` | Cookie-сессии, scrypt-пароли, роли и отзыв доступа |
| Обучение | `api/v1/learning.py`, `services/learning.py`, `services/learning_structure.py`, `db/repositories/learning*.py` | Курсы, темы, группы, зачисления, назначения, уроки и личная практика |
| Каталог лаборатории | `api/v1/labs.py`, `services/labs.py`, `schemas/catalog.py`, `storages/catalog.py` | Публичные задания одной лаборатории, фильтры области/грейда и текущие права аккаунта/комнаты |
| Интервью | `api/v1/interviews.py`, `services/interviews.py`, `db/repositories/interviews.py` | CAS, попытки, история, deadline и закрытая оценка |
| Live | `api/v1/live.py`, `services/live.py`, `db/repositories/live.py` | Прежние ER/SQL/API-комнаты и их разрешения |
| Материалы | `api/v1/media.py`, `services/media.py`, `db/repositories/media.py` | Upload, ACL урока, версии, HLS mapping и удаление |
| Объекты | `storages/s3.py` | Presigned POST, конкретные версии, скрытые GET/HEAD-подписи, очистка |
| Очередь | `workers/media.py` | AV, проверка формата, FFmpeg HLS, lease heartbeat, публикация и повторы |

Это слои модульного монолита и общей Python-библиотеки worker. Они не являются отдельными HTTP-микросервисами. API и worker — разные процессы с отдельными PostgreSQL-соединениями; MinIO и ClamAV — внешние сервисы хранения и проверки.

`GET /api/labs/{lab}/exercises` и запрос одного задания возвращают только выбранную лабораторию. Публичный DTO исключает закрытую оценку, а проверка аккаунта или комнаты выполняется перед чтением кэша. Общий ресурс `/api/interviews/{id}` сохраняет единую revision/CAS для собеседования из разных лабораторий. [Контракт, примеры frontend-загрузки и обновление Redis](lab-scoped-api.md).

## Сохранение транзакционных гарантий

Из образца перенесён способ разделения ответственности и внедрения зависимостей. Драйвер PostgreSQL оставлен **psycopg 3**; ORM SQLAlchemy и async-сессии образца автоматически не копировались. Действующие синхронные FastAPI-обработчики выполняются в thread pool, а PostgreSQL pool ограничивает число соединений.

Это сохраняет проверенные контракты Analyst Lab: точные JSON-строки и scrypt-хэши, `auth_version`, `FOR SHARE`/`FOR UPDATE`, advisory locks, CAS revision, порядок истории, идемпотентность и отмену просроченного запроса. Repository не делает скрытый commit: границу транзакции задаёт сервис или worker. Старый запрос не может отменить соединение, уже выданное другому пользователю.

Внешние маршруты `/api/account`, `/api/learning`, `/api/interviews`, `/api/live/rooms`, `/api/media` сохранены. Старые импорты `app.accounts.*`, `app.learning.*`, `app.interviews.*`, `app.live.*`, `app.media.router/storage/worker`, `app.core.database/catalog` служат совместимыми ссылками на канонический код, а не второй реализацией правил. Старый запуск `python -m app.media.worker` вызывает канонический worker.

## Обработка материалов

PostgreSQL владеет состоянием upload/job и отображением каждого HLS-файла в конкретную MinIO-версию. ClamAV проверяет байты через INSTREAM до запуска форматного парсера. Worker создаёт HLS в ограниченном процессе FFmpeg, затем загружает оригинал и все результаты под отдельным поколением. Только текущий fencing token и актуальные права загрузившего пользователя разрешают одну транзакцию публикации.

Браузер получает только URL Analyst Lab. Каждый плейлист и сегмент снова проходит cookie/ACL; API передаёт внутренний X-Accel-Redirect только nginx с закрытым relay-токеном. Redis остаётся восстанавливаемым кэшем каталога, не хранит очередь или подтверждённый прогресс.

Настройки среды, S3/DB/relay credentials и базы ClamAV не включаются в frontend. Парсерам и FFmpeg не передаются credentials worker; сетевые протоколы входного видео отключены, выходные пути и имена плейлистов формирует сервер.

## Проверка

Канонические маршруты, транзакции, прежние импорты и media worker проверяются общими регрессионными наборами и отдельными AV/HLS-сценариями на localhost. Конкретные результаты финальной приёмки, состояние антивирусной базы и границы эксплуатационных проверок находятся в [отчёте материалов](media-storage.md). [C4-модель](architecture/README.md) показывает контейнеры, слои API и защищённую доставку HLS.

# Локальные логи и трассы

Текущий проект: `/Users/ilyagorbunov/Documents/analyst-lab`, учебный раздел — http://127.0.0.1:8088/learning. После переключения на Bearer обновите ранее открытые вкладки один раз, чтобы загрузилась новая сборка; существующая HttpOnly сессия может выполнить refresh без сброса пароля. Приложение работает нативно: nginx, FastAPI, PostgreSQL, Redis, MinIO и ClamAV. Контур мониторинга состоит из трёх реально запускаемых контейнеров Grafana/Loki/Tempo и нативного Grafana Alloy. Это не подтверждает работоспособность всего основного приложения в Compose.

## Вход и запуск

Grafana: **http://127.0.0.1:3300**. Dashboard: http://127.0.0.1:3300/d/analyst-local-observability . Имя и случайный пароль находятся только в приватном `.local/observability/grafana-credentials.md` (`0600`). Анонимный вход выключен. Учётные записи курсанта/преподавателя/администратора приложения — отдельный файл `.local/demo-credentials.md`.

```bash
cd /Users/ilyagorbunov/Documents/analyst-lab
npm run local:start
npm run observability:start
npm run observability:status
npm run observability:logs
```

Установленный Docker Desktop должен быть запущен. Команда start повторно использует существующие volumes, пароль, конфигурацию и positions; не создаёт дубликаты собственных процессов. Пароль не передаётся в аргументах процесса. Закрытие просмотра логов не выключает сервисы.

```bash
npm run observability:stop
# Повторный запуск с сохранением данных:
npm run observability:start
```

Stop останавливает только проект `analyst-observe-e90abe06238b`, его нативный collector и maintainer. Приложение, PostgreSQL, Redis, MinIO, аккаунты и ответы не удаляются. Отдельная системная автозагрузка не добавлялась; после перезагрузки используйте команды start. Общая установленная Ollama 11434 администрируется отдельно и не скачивается этими командами.

## Сервисы

| Компонент | Версия | Loopback-порт | Хранение |
| --- | --- | --- | --- |
| Grafana | 13.3.0 | 3300 | собственный Docker volume |
| Loki | 3.7.11 | 3310 | собственный Docker volume, retention 72 часа |
| Tempo | 2.10.8 | 3320; OTLP gRPC 14317 | собственный Docker volume, retention 72 часа |
| Alloy, нативный macOS arm64 | 1.22.0 | UI 12345; OTLP HTTP 14318 | приватные persistent positions профиля |

Все опубликованные порты привязаны к `127.0.0.1`. Loki и Tempo не имеют отдельной пользовательской авторизации: loopback — граница локального стенда. Для внешней публикации нужны отдельные решения TLS и контроля доступа.

Контейнерные образы закреплены digest в `configs/observability/images.lock.json`. Нативный Alloy закреплён официальным release и SHA в `native-alloy.lock.json`; установленный binary находится в постоянном каталоге профиля `~/Library/Application Support/AnalystLab/e90abe06238b/observability/bin/`. Официальная контрольная сумма архива проверена до установки. Контейнеры не получают DATABASE_URL, S3/Redis-пароли, app env или весь `.local`.

Нативный collector выбран после реальной ошибки чтения Docker bind mount: на этом Mac контейнер видел нулевую/устаревшую версию открытого файла в Documents/File Provider, хотя host продолжал писать. Raw PostgreSQL-файл не монтируется в Docker. Опциональный Docker Alloy не запущен; активный collector читает только четыре разрешённых безопасных JSON-файла на host. При первом переходе на native Alloy история до его старта намеренно не импортировалась; последующие positions сохраняются между перезапусками. Доставка best effort, без гарантии exactly once.

## Что видно в Grafana

Dashboard содержит события по сервисам, ошибки, HTTP p95, PostgreSQL p95, HTTP 4xx/5xx и журнал с переходом по TraceID. В Explore выберите Loki и выполните:

```logql
{profile="uat", service=~"frontend|nginx|api|postgres"} | json
```

В JSON доступны `event`, `level`, `method`, нормализованный `path`, `status`, `duration_ms`, `trace_id`, `span_id`, `request_id`; у безопасных ошибок — тип и код. TraceID открывает provisioned datasource Tempo. PostgreSQL-график отражает duration-события API-соединений с валидным TraceID; это не метрика всей нагрузки PostgreSQL и не полный аудит SQL. Поиск конкретной трассы:

```logql
{profile="uat"} | json | trace_id="<32 hex символа>"
```

Loki индексирует только `service`, `env`, `profile`, `level`. TraceID, request ID, URL-параметры, пользовательские идентификаторы и сообщения не становятся labels. Frontend отправляет ограниченные события в same-origin telemetry endpoint; они сохраняются в безопасном API JSON-потоке с `service=frontend`, а не в отдельном браузерном файле.

Браузер создаёт настоящие client spans и W3C traceparent; API продолжает server span и создаёт DB spans с родительскими связями. OTLP поступает в Alloy и Tempo. Nginx проверяет формат traceparent, назначает request ID и связывает JSON access log с трассой. Отдельный nginx span не создаётся: нативный nginx собран без OpenTelemetry module.

## PostgreSQL и защита данных в логах

В собственном PostgreSQL 55542 включён **только duration-поток**. Не включаются SQL statements, параметры или тексты DB ERROR. `log_min_messages=LOG` подавляет raw ERROR с потенциальными значениями из cast/duplicate-key; `log_min_error_statement=PANIC`, `log_statement=none`, statement sampling выключен, длина параметров — 0. Исходные параметры сохранены в `.local/observability/postgres-before.json`. Stop отключает duration и сохраняет защитные настройки; восстановление старого небезопасного error logging не выполняется автоматически.

API задаёт `application_name=analyst_api trace=<32hex>` в связанном DB-контексте и сбрасывает его перед возвратом соединения в pool. Maintainer принимает только полную строку разрешённого native duration-формата, числовое время и валидный TraceID; произвольные строки, SQL suffix, ERROR и частичные/слишком длинные строки отбрасываются. Он пишет отдельный безопасный JSON spool `.local/runtime/postgres.log`, который читает Alloy. Ошибки БД представлены безопасными `error_type`/SQLSTATE в API-событиях и spans, без `str(exception)`, SQL или bind values.

Access logs не содержат query string, Authorization/Cookie, request body, referrer или произвольного пути. До записи nginx stderr проходит allowlist-нормализацию: в файл попадает общий безопасный тип ошибки, а не исходная строка с request URI/headers. Frontend telemetry ограничена схемой, размером, числом событий, rate limit и bounded queue; ответы курсанта и введённые тексты не передаются. При недоступном collector приложение продолжает работать, очередь ограничена и часть telemetry может быть потеряна.

## Файлы, ротация и ограничения

App logs — `.local/runtime/api.log`, `nginx.log`, `worker.log`; безопасный PG spool — `.local/runtime/postgres.log`. Логи Alloy/maintainer — `.local/observability/alloy.log`, `maintenance.log`, `collector-launcher.log`. Native raw PG log находится в постоянном каталоге профиля `postgres/postgres.log`; это не источник для Grafana напрямую. Для обычного терминального просмотра сохраняются `npm run logs`, его per-service варианты и [инструкция запуска](local-run-logs.md).

JSON app/spool и native Alloy logs ограничены ротацией по 10 MiB с тремя резервными файлами. Docker logs имеют 10 MiB × 3. Raw PostgreSQL проверяется maintainer каждые 10 секунд: copy-truncate при 10 MiB и три ограниченные резервные копии. Активный файл может вырасти на объём одного интервала; во время copy-truncate возможен пропуск строк. Сохранение позиции после flush уменьшает повторную отправку, но crash между flush и сохранением позиции может дать дубликат. Retention 72 часа в Loki/Tempo применяется фоновыми механизмами, а не является жёсткой квотой диска.

Следите за свободным местом: текущий MinIO блокирует новые uploads при достижении собственного порога свободного диска. Порог не уменьшался. Мониторинг не заменяет off-host backup, production alerting, нагрузочную проверку или проверку полного core Compose.

Контракт авторизации приложения описан в [Bearer API](api-bearer-auth.md). Bearer относится к Analyst Lab API; Grafana использует собственную локальную учётную запись.

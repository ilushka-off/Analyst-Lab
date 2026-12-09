# Локальная наблюдаемость и сквозная трассировка

Рабочий контур: browser → nginx → FastAPI → PostgreSQL; JSON-логи собираются в Loki, настоящие spans — в Tempo, просмотр — в Grafana. Это локальная диагностика на loopback, без ngrok. Доступы Grafana и команды жизненного цикла описывает отдельная ops-инструкция; пароль не попадает в frontend или этот документ.

## Что считается trace

`trace_id` — 32 шестнадцатеричных символа всей операции, `span_id` — 16 символов одного её участка. `parent_span_id` связывает участки. В браузере каждый same-origin API fetch получает отдельный CLIENT span; FastAPI извлекает W3C `traceparent`, создаёт дочерний SERVER span, а psycopg-вызовы — дочерние CLIENT spans `postgresql SELECT/UPDATE/…`. В Tempo видна настоящая иерархия, а не только одинаковая строка в логах.

DB spans создаёт клиент PostgreSQL внутри API process (`service.name=api`). Это не вымышленный OTel-agent внутри PostgreSQL: самостоятельное подтверждение сервера — его duration-only логи с тем же trace ID в `application_name`. nginx тоже связывает access log по trace ID/request ID, но не создаёт собственного span без дополнительного nginx-модуля.

`request_id` nginx генерирует отдельно. Trace context не является учётными данными и не доказывает личность: клиент может прислать свой trace ID. Авторизацию по account Bearer/guest capability сервер проверяет независимо.

![Поток трассировки](architecture/c4/06-observability-tracing.png)

[PlantUML](architecture/c4/06-observability-tracing.puml) · [SVG](architecture/c4/06-observability-tracing.svg)

Протоколы: [W3C Trace Context](https://www.w3.org/TR/trace-context/), [Python OpenTelemetry](https://opentelemetry.io/docs/languages/python/instrumentation/), [OTLP HTTP JSON encoding](https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding).

## Настройка и границы экспорта

Трассировка включается явно `ANALYST_TELEMETRY_ENABLED=1`. По умолчанию она выключена и не требует работающего collector. Локальный exporter получает фиксированный `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:14318/v1/traces`. В `/api/telemetry/config` браузер получает только boolean `enabled`, без адреса collector, паролей или иных настроек.

Backend использует закреплённые OpenTelemetry SDK/HTTP exporter 1.46.1 из настоящего uv.lock; прежние версии зависимостей сохранены. Не используется auto-instrumentation, которая могла бы записать полный SQL/URL/параметры. Provider привязан к экземпляру приложения; context переносится в Starlette threadpool и не используется как identity.

Shell `OTEL_*_HEADERS`, proxy/netrc, client certificate, CA override и произвольные `OTEL_RESOURCE_ATTRIBUTES` намеренно не наследуются для этого локального экспорта. В SDK 1.46 даже пустой headers dictionary сам по себе не запрещает merge переменных окружения, поэтому отдельная requests Session ограничивает реальные wire headers, отключает trust_env/redirects и сбрасывает cert/auth/cookies/proxies. Экспорт использует protobuf без сжатия. Отрицательный тест проверяет PreparedRequest, TLS/proxy kwargs и protobuf с секретами-«канарейками» в окружении.

## Какие данные разрешены

JSON envelope: `timestamp`, `service`, `env`, `level`, `event`, `method`, `path`, `status`, `duration_ms`, `trace_id`, `span_id`, `request_id`; при ошибке — тип исключения и безопасный код. Level нормализован в lowercase. `path` — только фиксированный маршрут/шаблон: идентификаторы заменяются, query/fragment исключаются.

Для SQL сохраняются операция, время, `db.system.name=postgresql`, статус и при наличии SQLSTATE из пяти uppercase букв/цифр. Нет `db.statement`, параметров, DSN, пароля, `str(exception)` или stack trace. `application_name` устанавливается bound `set_config` на заимствованном соединении: `analyst_api trace=<32hex>` (меньше 63 байт). Reset callback psycopg_pool выполняется после commit/rollback, до повторного использования соединения. Ошибка reset заставляет pool выбросить соединение; отменённый запрос не должен оставлять свой trace следующему пользователю.

Frontend записывает navigation, безопасный тип error/unhandledrejection и API fetch status/timing. Нет replay, DOM, console capture, email, текста редактора, error.message/stack, request/response body, cookies, Authorization или signed URL. API-клиентский span создаётся для same-origin `/api/`; telemetry endpoints, health и storage upload с `credentials: omit` исключены. Никаких изменений cross-origin presigned S3 POST.

Loki labels ограничены низкой кардинальностью `service/env/profile/level`. Trace ID, span ID, request ID остаются полями, не labels. PostgreSQL collector оставляет только проверенные duration/severity/SQLSTATE/correlation fields, не сырой SQL/message. Логи worker доступны отдельно; причинная связь enqueue→фоновой media job пока не передаётся через очередь и не обещается как готовая distributed trace.

## Приём браузерных событий и отказ collector

`POST /api/telemetry/traces` — строгий same-origin endpoint, а не raw OTLP proxy. Anonymous доступ нужен для диагностирования страницы входа. Origin проверяется; body ограничен 16 KiB уже в request boundary, пачка — 1–10 событий, PostgreSQL IP quota — 120 пачек/минуту. Неизвестные поля, свободные labels, message/stack/body/query отклоняются. Время ограничено: начало не старше пяти минут, конец не дальше 30 секунд в будущем, длительность не больше 120 секунд; trace/span IDs должны быть непустыми hex, error type — из закрытого списка.

После проверки сервер самостоятельно строит OTLP HTTP JSON spans с фиксированным `service.name=frontend`. Browser headers/имена сервисов/export URL не принимаются от клиента. Эти события остаются недоверенными пользовательскими диагностическими данными, а не журналом действий для доказательства авторства.

Ограничения очередей: browser — 50 событий (старые отбрасываются), batch максимум 10/отправка раз в две секунды, diagnostic fetch timeout две секунды; server browser relay — 256 пачек без ожидания, drop при переполнении/ошибке collector; SDK — 512 spans, batch64, export timeout две секунды. Сбой наблюдаемости не повторяет действия пользователя, не разлогинивает его и не очищает черновик. Телеметрия best effort: при отказе или shutdown часть диагностических событий может потеряться; аккаунты, прогресс и media jobs от этого не теряются.

## Browser Bearer и намеренные native запросы

Account access token хранится только в closure памяти `auth-client.js`. Refresh использует HttpOnly cookie через same-origin POST; singleflight, epoch/stale-response guards и actor acknowledgement защищают переход между аккаунтами. В BroadcastChannel передаётся только notice без токена/PII; session mutations сериализованы в вкладке и через Web Locks. Сетевой сбой отличается от подтверждённой потери входа. Logout выполняется один раз как явный session-control запрос, включая истёкшую сессию; сетевой сбой не считается успешным выходом.

Для отложенных изменений InterviewClient фиксирует участника при постановке в очередь, включая гостевого observer: транспорт привязывает фактический actor к ответу, не меняя JSON DTO. expectedActorId передаётся только как metadata транспорта и повторно проверяется перед отправкой/401 retry. Общее подтверждение нового входа B не разрешает отправку старого намерения A; read-only poll другого участника закрывает старую комнату.

Все обычные JSON fetch callers переведены на общий `authFetch`: `learning-app.js`, `interview-client.js`, `live-session.js`, `account-permissions.js`. Остальные лабораторные запросы используют эти helpers. Default transport в работающем приложении всегда Bearer-aware. Protocol unit tests старых state machines отдельно внедряют контролируемый транспорт; это не production auth bypass.

Намеренно остаются native запросами:

- S3 upload — `lesson-media.js`, presigned form, `credentials: omit`, без account Authorization/traceparent.
- HLS/document/iframe browser GET — cookie navigation exception, отдельная серверная ACL; metadata/init/complete JSON используют Bearer.
- Публичный telemetry config/ingest — собственный bounded transport без recursion; browser access не пересылается collector.
- Vendor workers/static resources — обычные публичные assets, не account API.

Guest interview shell публична, данные комнаты защищены capability. Перед iframe parent получает scoped nav grant; HttpOnly guest cookie действует только `/guest-lab/{room}/` пять минут. Guest live использует `/live` bootstrap и `/guest-live/{room}/{lab}`. В query нет capability. Legacy `#live` после account-gate redirect наследуется браузером и classic navigation bootstrap переносит его в `/live`; обычные лабораторные страницы остаются gated. Candidate может быть анонимным; observer требует текущий staff account. Открытие shell не выдаёт непубличные ответы и оценки комнаты; ACL проверяется на API, а публичная статика и учебные datasets не являются границей авторизации.

## Проверка поставки

Действующая frontend-сборка: `c2af59e27085e802e0520cec`, 524 файла; схема PostgreSQL — 008. Полный JS — 502 PASS/0 skipped; syntax — 98 модулей; targeted auth/actor-binding/telemetry/routing — 54 PASS; отдельные SDK/privacy tests — 13 PASS. Независимый полный Python-прогон backend/tests и backend/tools/tests: **545 PASS, 0 FAIL, 0 ERROR, 0 SKIP**, включая девять ACL-проверок настоящих закреплённых HLS-версий. Одно предупреждение библиотеки тестового HTTP-клиента, без ошибки теста. Проверены fresh guest Chrome/iframe, отрицательные роли/области capability, смена участника без переноса старого действия, privacy и отказ collector с сохранением ввода.

В Grafana нужный API log открывается в Loki, затем поле trace_id ведёт к Tempo. Правильный результат для одной новой UI API операции: frontend CLIENT → api SERVER → `postgresql SELECT` CLIENT плюс строка native PG duration с тем же trace_id. HTTP 200 одного `/healthz` или просто наличие строки trace_id недостаточны для такого подтверждения.


### Подтверждённая сквозная операция

После перезагрузки на localhost получена настоящая трасса `8b31b9a15970f95919b31a0b64cbe021`: frontend CLIENT `5ca4dd812e874937` → api SERVER `0926fdde1caac24f` → четыре PostgreSQL CLIENT spans. В Tempo — шесть spans; соответствующие JSON-логи в Loki: frontend — 1, api — 5, nginx — 1, postgres — 13. Индексируемые labels — только env/level/profile/service; trace/request IDs остаются полями/structured metadata. Проверен переход Loki → Tempo в интерфейсе Grafana.

Локальные доказательства: [actual-trace.json](../.sites-runtime/observability-qa/app-browser/actual-trace.json), [снимок реальной операции](../.sites-runtime/observability-qa/app-browser/actual-statistics-trace.png). Эти диагностические материалы не содержат credentials и не являются частью публичной статики приложения.

### Документы и видео после ротации внутреннего ключа

После последней ротации media-relay ключа выполнен отдельный реальный Chrome-прогон: **3/3 PASS, 0 ошибок JavaScript страницы**. JSON metadata запрашиваются с account Bearer; документ открывается нативной навигацией с HttpOnly cookie и возвращает точные закреплённые PDF-байты. HLS master/variant/segment загружены через cookie-проверку без Authorization, видео действительно воспроизводится (currentTime 0,2502 с; readyState 4; 640×360). Ответы Range в Chrome — HTTP 206. Отдельно проверены отказ неверного relay-header и успешный новый header/nginx proxy. Полные 545/502 наборы были выполнены до этой ротации конфигурации; продуктовый код и frontend-сборка при ротации не менялись.

Использовались только новые QA UUID: PDF и секундное видео прошли настоящий upload → ClamAV → FFmpeg/HLS в отдельной схеме; браузерный QA-урок ссылался на те же неизменяемые, закреплённые версии. После завершения общего QA и header-proof собственные public-указатели, версии S3 и схемы удалены точечно, без обычного soft-delete/worker и без изменения прежних материалов. Финальная дополнительная проверка очистила девять версий и одну схему; первая проверка ранее очистила 11 версий и две схемы, включая незавершённую QA-попытку. Исходные media_assets/media_renditions совпали с хэшами до проверки.

Постоянные локальные доказательства: [браузерный отчёт](../.sites-runtime/observability-qa/browser-media-after-rotation/report.json), [снимок просмотра](../.sites-runtime/observability-qa/browser-media-after-rotation/student-native-media-dark.png), [точечная очистка](../.sites-runtime/observability-qa/browser-media-after-rotation/cleanup-report.json). Строки подключения и точные приватные manifests хранятся отдельно в .local с правами 0600; в этот документ они не включаются.


Финальная независимая проверка после всей точечной очистки (08.12.2026, 14:59:03 UTC): все **18 исходных business-таблиц действующего профиля совпали с baseline полностью**. Аккаунты, уроки, задания, сдачи и прогресс сохранены. Старый профиль не запускался после перезагрузки; для него подтверждены неизменные хэши 15 закрытых файлов, а повторная SQL-проверка после перезагрузки не заявляется. [Полный QA-отчёт](observability-qa.md) · [финальная приёмка](../.sites-runtime/observability-qa/final-acceptance.json).

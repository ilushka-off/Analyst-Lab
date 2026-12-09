# Analyst Lab: готовность архитектуры к production

Проверка 8 декабря 2026 года. Исходники: `/Users/ilyagorbunov/Documents/analyst-lab`, AL-006, schema 007, frontend `e9b6f64875c151202e8cf60b`. Это read-only ревизия исходников, конфигурации и существующих QA-отчётов. Новые нагрузочные испытания, проникновение, изменение аккаунтов и повторный запуск контейнеров не выполнялись.

Стек nginx → модульный FastAPI → PostgreSQL + Redis + S3 подходит для production. Переписывание монолита на микросервисы или внедрение Kubernetes не требуется. Сейчас подтверждён качественный локальный стенд; основной разрыв до внешней эксплуатации — доверие к email, внешний HTTPS-контур, восстановление данных и эксплуатация под нагрузкой.

`P0` ниже означает «закрыть перед внешним доступом и реальными учебными данными», а не обнаруженный удалённый взлом нынешнего localhost. `P1` — до регулярной эксплуатации с обещаниями доступности. Очерёдность внутри уровня отражает рекомендуемый порядок.

## Приоритеты

| № | Приоритет | Реальное ограничение | Минимальный следующий шаг |
|---|---|---|---|
| 1 | P0 | Email используется как доверенный идентификатор без проверки владения | Подтверждение адреса либо адресные одноразовые приглашения; до этого закрытая регистрация |
| 2 | P0 | Поставка настроена на loopback HTTP, а не внешний HTTPS | Отдельный production edge, origin и HTTPS-маршрут загрузки в S3 |
| 3 | P0 | Backup/restore остаётся ручным и локальным; нет заданных RPO/RTO | Автоматическая внешняя копия PostgreSQL + S3, проверяемое восстановление |
| 4 | P1 | Native launcher — удобный запуск, но не полноценный supervisor | Управление процессами, restart/backoff, component readiness и failure smoke |
| 5 | P1 | Логи есть, но нет сквозной диагностики и эксплуатационных сигналов | Request ID, структурированные ошибки, базовые метрики и алерты |
| 6 | P1 | S3-контур опирается на архивированный community MinIO | Выбрать сопровождаемое S3-размещение и проверить совместимость |
| 7 | P1 | Локальная модель привязана к одному loopback и одному inference slot на процесс | Зафиксировать топологию, лимит мощности и SLO; затем gateway/очередь при росте |
| 8 | P1 | Протестирован native release; автоматический production pipeline не представлен | CI для реального runtime, immutable artifact, проверка образов и происхождения |

## 1. Email пока не доказывает личность

**Доказательство.** [Регистрация](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/services/accounts.py:93) нормализует email, создаёт student и сразу выдаёт сессию. В [account_users](/Users/ilyagorbunov/Documents/analyst-lab/backend/migrations/001_initial.sql:7) нет состояния подтверждения адреса. [Зачисление в группу](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/services/learning_structure.py:149) находит аккаунт по email и проверяет только роль student; [SQL поиска](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/db/repositories/learning_structure.py:70) не проверяет владение адресом.

**Влияние.** На внешнем стенде человек может первым зарегистрировать ещё свободный чужой email. Если преподаватель затем зачислит этот адрес, назначения получит зарегистрировавший его человек. Администратор также может ошибочно повысить такой аккаунт, доверившись адресу. Это не захват существующего аккаунта и не автоматическое повышение роли: проверка admin и запрет самоназначения staff уже есть. Сейчас вход доступен через loopback; внешнюю эксплуатацию этого сценария не утверждаем.

**Путь.** Подтверждать адрес до зачисления/назначения прав либо создавать членство через одноразовое адресное приглашение с TTL и привязкой к подтверждённому пользователю. Для закрытого пилота достаточно отключить саморегистрацию и выдавать проверенные аккаунты. Позднее — восстановление доступа, MFA для staff и журнал изменения ролей. Верификация адреса должна предшествовать доверию к нему: [OWASP Email Verification](https://cheatsheetseries.owasp.org/cheatsheets/Email_Validation_and_Verification_Cheat_Sheet.html).

Общий вход между уроками и лабораториями уже реализован общей cookie на одном origin и соответствует согласованному смыслу SSO. OIDC/внешний IdP нужен при отдельном требовании корпоративной федерации, а не ради названия SSO.

## 2. Нет законченного внешнего HTTPS-контура

**Доказательство.** [nginx template](/Users/ilyagorbunov/Documents/analyst-lab/configs/nginx/nginx.conf.template:66) слушает обычный HTTP, без TLS-конфигурации. [Compose](/Users/ilyagorbunov/Documents/analyst-lab/configs/compose.yml:57) по умолчанию использует `http://localhost:8080`, а браузерный S3 endpoint — `http://localhost:9000`. Публикация nginx ограничена loopback, поэтому это текущая намеренная локальная конфигурация. [Cookie](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/services/identity.py:145) уже HttpOnly/SameSite=Lax и автоматически получает Secure при HTTPS PUBLIC_ORIGIN.

**Влияние.** Одного проброса порта наружу недостаточно: HTTP не защищает сессии, внешний браузер не достигает localhost S3 на сервере, а HTTPS-страница не должна загружать материал через HTTP endpoint. Просто заменить переменную на HTTPS без реального TLS тоже нельзя — Secure cookie перестанет работать по HTTP.

**Путь.** TLS на nginx или внешнем балансировщике, сертификаты/renewal, redirect HTTP→HTTPS; `PUBLIC_ORIGIN=https://analyst.example.test`, HTTPS upload endpoint, точный CORS origin и ограниченный список доверенных proxy. Добавлять HSTS после проверки корректной TLS-схемы. PostgreSQL/Redis/MinIO остаются в приватной сети; при переносе между машинами отдельно проверяются TLS и аутентификация этих соединений. Библиотеки уже поддерживают HTTPS/rediss, архитектуру менять не нужно. [Официальная настройка HTTPS nginx](https://nginx.org/en/docs/http/configuring_https_servers.html).

## 3. Сохранность данных пока не оформлена как эксплуатационный процесс

**Доказательство.** [Runbook](/Users/ilyagorbunov/Documents/analyst-lab/docs/uv-local-install.md:100) содержит корректный ручной `pg_dump`; [восстановление](/Users/ilyagorbunov/Documents/analyst-lab/docs/uv-local-install.md:124) описано как отдельный осознанный шаг. [Compose volumes](/Users/ilyagorbunov/Documents/analyst-lab/configs/compose.yml:220) локальны. MinIO запускается как [один server /data](/Users/ilyagorbunov/Documents/analyst-lab/configs/storage/Dockerfile:25). В поставке нет расписания off-host backup, политики хранения и измеренных RPO/RTO. Предыдущий QA действительно восстанавливал копию в отдельную БД — это полезное доказательство, но не непрерывная защита новых данных.

**Влияние.** Потеря хоста или диска может одновременно затронуть PostgreSQL, объекты уроков и локальные копии. Backup только PostgreSQL не восстановит документы/HLS: БД ссылается на конкретные S3 keys/versions. Versioning и очистка карантина не заменяют внешнюю резервную копию.

**Путь.** Задать допустимую потерю данных и время восстановления; автоматизировать зашифрованные внешние копии PostgreSQL, объектов/версий S3 и нужной приватной конфигурации, ограничить доступ и срок хранения. Регулярно восстанавливать в отдельную среду и проверять аккаунт, прогресс, документ и HLS. Для малого RPO — base backup + WAL/PITR; для пилота могут быть достаточны более простые регулярные дампы при явно принятом RPO. Один сервер допустим при согласованном SLA. [PostgreSQL 18: continuous archiving/PITR](https://www.postgresql.org/docs/18/continuous-archiving.html).

## 4. Процессы и readiness требуют production-режима

**Доказательство.** [Native launcher](/Users/ilyagorbunov/Documents/analyst-lab/backend/tools/run_local.py:93) при завершении одного дочернего процесса прекращает приложение, без собственного restart/backoff. Новый [detached helper](/Users/ilyagorbunov/Documents/analyst-lab/backend/tools/runtime_local.py:49) уже позволяет `npm run local:start/status/stop/restart` и сохраняет запуск после закрытия терминала. Это не автоматический supervisor после сбоя или перезагрузки. [API launcher](/Users/ilyagorbunov/Documents/analyst-lab/backend/tools/serve.py:32) запускает один Uvicorn process. Compose уже имеет `restart: unless-stopped`, однако [worker healthcheck выключен](/Users/ilyagorbunov/Documents/analyst-lab/configs/compose.yml:185); [nginx /healthz](/Users/ilyagorbunov/Documents/analyst-lab/configs/nginx/nginx.conf.template:86) всегда возвращает 200. [API /healthz](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/main.py:149) проверяет PostgreSQL и допускает Redis fallback, но не подтверждает движение очереди материалов.

**Влияние.** Web health может оставаться зелёным при остановленной обработке файлов. После аварии launcher нужен ручной повторный запуск или внешний service manager; detached сам по себе не даёт restart/backoff/readiness/HA. Увеличение API workers без расчёта пула умножает подключения: [пул](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/db/session.py:58) создаётся на процесс, default max=10, отдельно нужны подключения worker и heartbeat.

**Путь.** На одном VM достаточно service manager или проверенного Compose: автозапуск, restart/backoff, корректное завершение, отдельные readiness/liveness и heartbeat worker. Проверить падение API/worker, рестарт PG/Redis/MinIO и штатный shutdown под запросами. Настроить workers/pool по измеренной нагрузке, не увеличивать их наугад. Контейнерный запуск пока не проверен из-за недоступного daemon, а не признан сломанным. [FastAPI: deployment concepts](https://fastapi.tiangolo.com/deployment/concepts/).

## 5. Локальные логи ещё не дают эксплуатационной наблюдаемости

**Доказательство.** [nginx log_format](/Users/ilyagorbunov/Documents/analyst-lab/configs/nginx/nginx.conf.template:11) содержит метод/URI/status/bytes, но не request ID и длительность. [Uvicorn access log](/Users/ilyagorbunov/Documents/analyst-lab/backend/tools/serve.py:34) отключён. [Ошибки API](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/main.py:102) пишут только класс исключения; [worker](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/workers/media.py:397) также пишет класс. Экспортёр метрик/трасс в предоставленных исходниках не найден. Новые [runtime logs](/Users/ilyagorbunov/Documents/analyst-lab/backend/tools/runtime_logs.py:1) уже дают приватные файлы stdout/stderr, ограниченную ротацию и [команду просмотра](/Users/ilyagorbunov/Documents/analyst-lab/scripts/tail-local.mjs:38) `npm run logs`; они не добавляют middleware/метрики/корреляцию. Поэтому проблема — не отсутствие логов, а их недостаточная связь с запросами и эксплуатационными сигналами.

**Влияние.** Трудно связать пользовательскую ошибку, SQL timeout и worker job; зависший карантин может обнаружить пользователь, а не оператор. `/healthz` сам по себе не показывает рост задержки, очередь и близкое заполнение диска.

**Путь.** Без записи паролей, cookie, токенов, текстов ответов и полных sensitive query: request/correlation ID, структурированные коды ошибок, latency/status, pool saturation, Redis fallback, возраст старейшей media job, AV daily age, retries, disk/S3 capacity, LLM busy/timeout. Начать с нескольких метрик и алертов; трассы добавить по необходимости. [OpenTelemetry: observability](https://opentelemetry.io/docs/concepts/observability-primer/).

## 6. Для S3 нужен план сопровождения, а не только закреплённый бинарник

**Доказательство.** [Storage Dockerfile](/Users/ilyagorbunov/Documents/analyst-lab/configs/storage/Dockerfile:1) собирает закреплённые версии community MinIO/mc. Проверенный [официальный репозиторий MinIO](https://github.com/minio/minio) помечен archived/read-only. Это конкретный риск жизненного цикла зависимости, а не обнаруженная уязвимость установленной версии.

**Влияние.** Pin делает поставку воспроизводимой, но не обеспечивает исправление будущих проблем или техническую поддержку. Один локальный volume также не является подтверждением требуемой долговечности хранилища.

**Путь.** До внешней эксплуатации выбрать сопровождаемое S3-размещение: поддерживаемый продукт/managed S3 либо собственное размещение с явным владельцем сопровождения. Сохранить существующий S3 adapter и проверить version IDs, scoped policy, CORS/presigned POST, range reads, HLS и удаление версий на выбранном сервисе. Не заменять хранилище вслепую: текущая модель прав и versioning уже работает. Следить за фактическими байтами вместе с HLS/версиями, не только лимитом размера исходника.

## 7. Заказчик-LLM рассчитан на локальную мощность

**Доказательство.** [Settings модели](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/services/customer_model.py:24) принимают только HTTP literal loopback. [Inference slot](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/services/customer_model.py:47) — BoundedSemaphore(1) экземпляра процесса; второй параллельный вопрос получает 429. [Native Ollama](/Users/ilyagorbunov/Documents/analyst-lab/backend/tools/customer_services.py:48) настроена на одну параллельную генерацию. В Compose нет отдельного Ollama service/endpoint; loopback контейнера API не означает loopback Mac. При этом [rate quotas](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/services/customer.py:138) уже хранятся в PostgreSQL и действуют между workers/restarts — они не process-local.

**Влияние.** Это ожидаемая безопасная деградация локального стенда, но одновременное занятие группы упрётся в busy/timeout. Несколько API processes размножат semaphore, а не увеличат мощность модели. Перенос API в контейнер без отдельного решения топологии не подключит автоматически модель хоста.

**Путь.** Сначала измерить время ответа/VRAM/RAM и зафиксировать допустимую одновременность. Для пилота оставить один worker/локальную модель и честное сообщение busy. Для большего класса — выделенный inference gateway/доступная в выбранной топологии модель, общий лимит/ограниченная очередь, timeout/cancel и нагрузочный тест. Изменять loopback allowlist можно только вместе с сетевой политикой и фиксированной конфигурацией endpoint. [Ollama FAQ: parallel requests/queue](https://docs.ollama.com/faq).

## 8. Production release ещё нужно сделать повторяемым и проверяемым

**Доказательство.** [QA AL-006](/Users/ilyagorbunov/Documents/analyst-lab/docs/al006-qa.md:13) фиксирует 452 backend и 478 JS тестов плюс реальный native full-media UAT. [Ограничение Docker QA](/Users/ilyagorbunov/Documents/analyst-lab/docs/al006-release.md:41) указано честно. В предоставленном проекте нет workflow автоматического CI; внешний CI вне этой поставки не проверен. [ZIP verifier](/Users/ilyagorbunov/Documents/analyst-lab/scripts/package-release.py:65) проверяет CRC/состав/SHA-256, а [manifest](/Users/ilyagorbunov/Documents/analyst-lab/scripts/package-release.py:107) не содержит подписи происхождения. [Docker base images](/Users/ilyagorbunov/Documents/analyst-lab/configs/docker/backend.Dockerfile:1) закреплены тегами, не digest; apt-пакеты не дают битовую идентичность между сборками.

**Влияние.** Хороший локальный прогон не проверяет конкретный Linux runtime image. SHA-256 обнаруживает отличие от доверенного manifest, но изменяемый manifest сам не удостоверяет автора. Обновление base tag/OS-пакетов может поменять выпуск без изменения uv.lock.

**Путь.** Pipeline на чистом runner: locked dependencies, проверки JS/Python/миграций, реальный запуск целевого runtime, PDF→AV и video→HLS smoke, ACL, backup restore, затем выпуск одного immutable image/artifact. Проверка зависимостей/образов, SBOM, digest и подпись/attestation; разворачивать тот же проверенный digest, с rollback-планом. [GitHub: artifact provenance](https://docs.github.com/en/actions/concepts/security/artifact-attestations). Это пример механизма, не требование использовать именно GitHub.

Frontend не нужно переписывать ради framework: hash assets, локальные vendor, темы и браузерные проверки уже есть. [API image](/Users/ilyagorbunov/Documents/analyst-lab/configs/docker/backend.Dockerfile:12) не содержит Node/legacy/frontend source. Legacy включён в исходный UAT ZIP для прежних тестов; это не доказывает его присутствие в работающем API. Для production стоит разделить developer/UAT source bundle и runtime artifact, сохранив регрессии.

## Что уже сделано правильно и не требует «замены ради production»

- **Данные/SQL:** параметризованные bind values; транзакции и locks для ролей/сдач; [ограниченный pool/timeouts](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/db/session.py:58). [Upgrade](/Users/ilyagorbunov/Documents/analyst-lab/backend/tools/upgrade_db.py:17) сериализован advisory lock, проверяет migration checksums, не переинициализирует базу. Runtime использует ограниченную app-роль.
- **Авторизация:** сессии/роли читаются из PostgreSQL, session token хранится как hash; scrypt с солью и constant-time compare; password jobs ограничены. Роль меняет только admin, последние admin/сессии защищены. Origin/Fetch-Site проверяется для mutations: [CSRF boundary](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/core/http.py:58). Отдельно проверены ACL, SQL injection, CSRF, неизменяемые сдачи и смена actor; новый аудит эти тесты не подменяет.
- **Redis:** [immutable catalog cache](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/storages/catalog.py:17), а не хранилище аккаунтов/прогресса/очереди. [ACL/eviction](/Users/ilyagorbunov/Documents/analyst-lab/configs/redis/entrypoint.sh:9), TTL, namespace по checksum и bounded fallback есть. Отключённые RDB/AOF здесь допустимы; [Redis прямо допускает no persistence для cache](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/). Требование «включить AOF всем сервисам» было бы неверным.
- **Медиа:** durable PG jobs, [SKIP LOCKED](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/db/repositories/media.py:58), lease fencing и [heartbeat](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/workers/media.py:204); AV до парсеров/публикации; retries stale/unavailable scanner; лимиты процессов/диска/HLS, очистка карантина/старых объектов. [Owner upload quota](/Users/ilyagorbunov/Documents/analyst-lab/backend/app/services/media.py:108) уже есть: 2 GiB исходников, 20 pending, 50 файлов на урок. Нельзя писать, что очереди/ограничений/очистки нет.
- **Секреты/поставка:** приватные локальные файлы 0600, отдельные runtime/scoped storage credentials; UAT ZIP исключает machine state и генерирует demo credentials после установки. uv используется с настоящим lock; это управляемый virtualenv, а не отказ от virtualenv. [Astral: project environments](https://docs.astral.sh/uv/guides/projects/).

## Порядок работ

1. Перед внешним пилотом: email trust, HTTPS/origin/S3 upload и автоматический проверяемый backup.
2. Для регулярной работы: supervisor/readiness, метрики/алерты и решение по сопровождаемому S3.
3. До масштабирования класса: нагрузка HTTP/SQL/media/LLM, бюджет соединений и inference topology.
4. Закрепить это pipeline целевого runtime, выпуском по digest и повторяемым restore/rollback.

Эта ревизия не добавляет функции и не меняет текущий бэклог автоматически. Пункты — предложение отдельного production-направления; mobile, микросервисы и Kubernetes в обязательный объём не входят.

## Дополнение 8 декабря 2026 года: локальный контур наблюдаемости

После исходной ревизии в новом профиле 8088 установлен Bearer API (схема 008) и реально запущены Grafana/Loki/Tempo в отдельном Compose-проекте, нативный Alloy и базовые frontend/API/DB traces. [Текущий контракт и ограничения](observability.md), [авторизация](api-bearer-auth.md). Docker daemon теперь доступен; утверждение о его недоступности выше относится к моменту исходной проверки. Core приложение остаётся нативным, runtime полного core Compose не подтверждён. Это изменение не закрывает off-host backups, production TLS/SSO, метрики/алерты, отказоустойчивость и нагрузочные риски из ревизии. После отдельно согласованной очистки build-cache снято ограничение диска: текущий полный Python-набор прошёл 545/545, JS — 502/502; [текущий QA-отчёт](observability-qa.md) подтверждает браузерную приёмку и точное совпадение 18 исходных бизнес-таблиц активного профиля после cleanup. Зафиксирован отдельный эксплуатационный остаток диагностики: один `local:start` после stop вернул ненулевой код без сохранённого stderr; повтор с тем же конфигом восстановил сервис, причина не установлена.

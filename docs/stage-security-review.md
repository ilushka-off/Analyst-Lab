# Stage: границы доверия и проверка безопасности

Дата: 8 декабря 2026 года. Этап 1 из 4. Пользователь выбрал отдельный stage на этом Mac: новая PostgreSQL, MinIO и Grafana с тремя новыми ролями. Аккаунты, работы, контент, настройки и сессии из native/UAT/copy не переносятся; прежние контуры сохраняются отдельно. Публичный сервер и домен не разворачиваются. Нагрузочный тест, сканирование уязвимостей и очистка репозитория относятся к следующим этапам.

Это условия приёмки сетевой архитектуры и результат узких изменений приложения. Фактический результат запуска и сетевых проверок фиксируется в [stage-qa.md](stage-qa.md); утверждения «всё безопасно» или «production готов» из этой ревизии не следуют.

## Матрица доступа

| Инициатор | Назначение | Разрешённый путь | Условие |
|---|---|---|---|
| Браузер пользователя | Frontend и API | Один HTTPS origin через nginx | Сертификат проверяется; cookie Secure/HttpOnly; Bearer для JSON API |
| Браузер преподавателя/админа | Загрузка исходного файла | Отдельный HTTPS upload origin, POST в quarantine bucket | Короткая подписанная policy, точные key/MIME/размер; CORS только origin приложения |
| nginx | API | Приватный HTTP 3001 | Только фиксированный upstream, перезаписанный X-Forwarded-For; API доверяет конкретному IP proxy |
| nginx | MinIO | Приватный S3 9000 для авторизованного внутреннего relay | Сначала API проверяет роль/урок/группу; подписанный read URL не возвращается браузеру |
| API | PostgreSQL, Redis, MinIO | Приватные 5432, 6379, 9000 | Отдельные сетевые зоны; application credentials без PG owner/S3 root |
| Media worker | PostgreSQL, MinIO, ClamAV | Приватные 5432, 9000, 3310 | Сканирование до парсеров и публикации; worker не открывает порт на host |
| ClamAV updater | Источник сигнатур | Контролируемый выход для обновлений | Scanner/updater не получают PG, Redis или S3 credentials; фактическое ограничение egress описывает Compose |
| API/браузер через API | Collector | Приватный OTLP ingest | Только проверенные trace IDs/allowlisted spans; browser не отправляет произвольный OTLP напрямую |
| Alloy | Сервисные логи, Loki/Tempo | Read-only безопасные JSON spools и внутренние ingest endpoints | Без Docker socket, приватных env/relay mounts, raw SQL и тел запросов |
| Оператор | Grafana и административные интерфейсы | Только loopback, отдельный вход | Не публикуются наружу вместе с приложением; локальные приватные credentials |
| API | Локальная модель | Только literal loopback фиксированного relay | Не разрешать пользовательские URL/redirect/proxy env; opt-in egress не должен незаметно открывать API весь Интернет |

Точные номера host-портов, имена сетей и фактические bindings проверяются по итоговому Compose и runtime. Docker bridge изолирует участников сетей, но не является ACL отдельных TCP-портов между участниками одной сети. Указанная матрица требует отдельного сегмента для каждого доверенного пути и проверки негативных маршрутов; один общий backplane ей не соответствует.

## Закрытая регистрация

Добавлен `REGISTRATION_ENABLED=0|1`. Совместимый default — `1`; stage обязан явно выставлять `0`. Любое другое значение останавливает запуск, чтобы опечатка не открыла регистрацию. `GET /api/account/config` возвращает ровно `{registrationEnabled: boolean}`, с `private, no-store`, без секретов или инфраструктурных адресов. При `0` прямой `POST /api/account/register` получает `403 REGISTRATION_DISABLED` до password hashing, rate-limit или создания аккаунта/сессии. API сохраняет прежний контракт Bearer и WWW-Authenticate для настоящих 401.

На странице обучения регистрация скрыта до успешного чтения capability. Закрытая регистрация или сбой capability оставляет вход существующим пользователям и понятное сообщение; клавиатура не переводит фокус на скрытую вкладку. Серверный запрет остаётся обязательным независимо от UI.

Причина ограничения: неподтверждённый email нельзя использовать как доказательство личности при зачислении и назначении staff. Для этого закрытого локального stage выдаются три новые учётные записи. SMTP, верификация email, приглашения, восстановление пароля, MFA и внешний OIDC не считаются реализованными.

Проверено целевым прогоном: 23 Python tests passed (случайные схемы отдельной localhost PostgreSQL), 43 JS tests passed, синтаксис learning-app.js. Запрет прямого register не меняет account_users, account_sessions или rate-limit; вход и learning API доступны трём существующим ролям тестовой схемы. Независимый QA повторил registration/account subset: 16 passed. Это регрессия исходников; браузерная проверка stage и свежих ролей отдельно указана в stage-qa.

## Liveness media worker

Опциональный `ANALYST_WORKER_HEARTBEAT_PATH` включает private marker в заранее созданном tmpfs. Без переменной файлы не создаются и прежние native/UAT профили сохраняют поведение. Основной цикл и успешное fenced lease renewal во время долгого AV/HLS атомарно обновляют JSON 0600 с PID, временем создания процесса и monotonic timestamp; payload, object keys и секреты в нём отсутствуют.

Healthcheck `python -m app.workers.heartbeat --path /run/analyst/worker-heartbeat.json --max-age 90` проверяет ограниченный размер, обычный приватный файл без symlink/FIFO, свежесть, живой PID, совпадение start time и владельца. Старый marker, PID reuse, небезопасные права и ошибки дают ненулевой код без вывода содержимого. Сбой записи marker не ослабляет durable PG lease, fencing или правила публикации.

Проверено: 21 passed в targeted worker suite, включая настоящий FFmpeg и PostgreSQL lease fencing, обновление marker при долгой работе, stale/dead/reused PID, FIFO без зависания, symlink, private mode, bounded CLI и disabled mode. Liveness не означает успешную обработку задания, свежие AV-базы или пустой quarantine. Docker помечает unhealthy; restart policy сама по себе не перезапускает контейнер только из-за unhealthy.

## Два фиксированных звена локальной модели

Добавлен stage-only `configs/stage/model_bridge.py`. Режим `loopback` слушает `127.0.0.1:11434` в namespace API и обращается только к `http://model-gateway:11435`. Режим `gateway` слушает приватный `0.0.0.0:11435` и обращается только к `http://host.docker.internal:11434`. Внешняя сеть нужна gateway; API сохраняет только internal сети. Gateway не получает DB/S3/relay credentials. Адреса и режимы не выбираются запросом или переменной upstream.

Оба звена разрешают только `GET /api/tags` и `POST /api/chat`, без query, absolute URL или других методов. Ограничены тело 128 KiB, ответ 2 MiB, две inference slots и восемь connection handlers; slow-client timeout 10 секунд, streaming budget 40 секунд и I/O timeout 8 секунд. Дублированный Content-Length и Transfer-Encoding отклоняются. Authorization/Cookie/Host/trace заголовки клиента не переносятся; redirects, proxy env и сжатые ответы не принимаются; prompt, metadata и upstream errors не логируются.

Проверено 35 tests passed: stage bridge contract и прежние Customer Lab ACL/SSRF. Это не подменяет runtime inference через обе сети. Фиксированный HTTP proxy ограничивает приложение, но не является firewall allowlist адресов для полностью скомпрометированного gateway. Общий host Ollama остаётся внешней по отношению к stage платформенной зависимостью; stage не изменяет его модели, настройки или историю.

## Результат проверки stage-конфигурации

Первый review обнаружил общую сеть приложения с unauthenticated Loki/Tempo. Исправление: API/worker отправляют telemetry в отдельной internal `ingest` сети; Alloy соединяет ingest с отдельной `observe`, где находятся Grafana/Loki/Tempo. У приложения нет сетевого членства observe. Для реального запрета нужен runtime direct-IP negative test, а не только отсутствие DNS имени.

Санитайзер stage spools закрыт фиксированными event/method/error_type enum; неизвестный тип ошибки становится `OtherError`, `error_code` допускает только SQLSTATE из пяти символов. Нет свободных message/body/SQL/URL fields. Неверный JSON либо service/path с объектом или массивом не роняет capture. Из строк worker сохраняются только полный known `worker.ready` и `worker.retry` с типом из enum. 17 targeted privacy tests passed; исходные worker/HTTP/DB payloads не переносятся в лог.

До окончания runtime QA матрица выше остаётся проверяемым контрактом. Отдельно проверяется разделение MinIO S3 и console по интерфейсам: один контейнер на общей objects-сети без interface bind позволял бы приложению открыть private console login на 9001. Наличие пароля и loopback host binding само по себе не означает «console достижима только из ops».

Пользователь выбрал CA **только файлом**. Keychain, System trust и user trust не изменяются; автоматическая установка CA в следующих этапах также не разрешена. Локальный CA имеет private key 0600 и leaf SAN для четырёх stage hostnames; CA не содержит nameConstraints. В контейнер nginx попадают только leaf stage.crt/stage.key, а не CA private key.

curl/httpx проверяют цепочку через явный CA file, hostname/SNI и срок действия. Для UI допускается отдельный приватный Chrome profile с exact leaf SPKI pin после независимой CA-проверки сервера и совпадения DER SHA-256. Нельзя использовать глобальный ignoreTLS или Playwright ignoreHTTPSErrors. SPKI exception браузера не равен обычной WebPKI-проверке; стандартный Chrome без выбранного профиля продолжит показывать unknown-CA warning — это принятое пользователем ограничение.

## Секреты и сохранность

- Новые stage инфраструктурные credentials и три новых пароля не наследуются из localhost-профилей, не включаются в image, публичные env examples, отчёты или презентацию. Приватные файлы 0600, каталоги 0700. _FILE mounts и сброс uid уменьшают доступ приложения, но не защищают от root/Docker administrator хоста.
- Runtime использует PG application role без SUPERUSER/CREATEDB/CREATEROLE и ограниченный Redis ACL. MinIO root нужен только хранилищу/one-shot provisioning. Приложение получает scoped principal для двух private versioned buckets; это не полный storage administrator.
- API access tokens остаются короткими opaque Bearer, refresh parent — HttpOnly-cookie; роль/version читается из PostgreSQL. Redis остаётся заменяемым cache, не источником прогресса или очереди.
- Начальный stage пустой. Будущая проверка backup/restore должна охватывать PostgreSQL и конкретные S3 object versions вместе, в отдельном recovery-контуре. Локальная копия на том же Mac не защищает от потери Mac/диска.
- Исходные native8088, fresh8180, copy8181 и native monitoring не меняются ради stage. Очистка допускается только следующим отдельным этапом после stage QA.

## Ограничения, которые нельзя скрывать архитектурой

Stage на одном Mac с Compose не предоставляет отказоустойчивость, автоматический failover, внешнюю резервную копию, измеренные RPS/TPS или гарантию доступности. Внутренний HTTP внутри одного Docker-host не равен TLS между машинами. Текущий доступ пользователя — localhost, без ngrok и публичных портов. Доверие локальному CA должно быть явным; тесты не должны заменять проверку TLS глобальным ignoreTLS.

Сопровождение image/dependency graph, SBOM, сканирование образов, аудит ACL/CSRF/SQLi/bruteforce и нагрузочные пределы фиксируются на этапе 3. Нельзя объявить отсутствие уязвимостей по одним unit tests. Текущий community MinIO требует отдельного решения по сопровождению перед внешней промышленной эксплуатацией. Обновления ClamAV и fail-closed quarantine должны оставаться включёнными; лимиты FFmpeg/RSS/AS/disk и SSRF allowlist нельзя ослаблять ради прохождения healthcheck.


## Итог приёмки этапа 1

Фактический QA подтвердил 43 directed allow/deny probes, в том числе raw-IP запреты nginx→PG/Redis, API/worker→Loki/Tempo/Grafana/MinIO console и доступ ops proxy→console. MinIO S3 слушает только objects IP на9000, console — отдельный storage-admin IP на9001. Пять опубликованных host ports привязаны к127.0.0.1. Это проверенные направления на этом Docker Desktop, не исчерпывающий Internet scan. [Доказательство](../.sites-runtime/stage-qa/stage-network.json).

API/worker/nginx/admin proxy/MinIO/model gateway проверены как nonroot, CapEff0, NoNewPrivs1. **Исключение:** официальный ClamAV сохраняет root init/tail с default capability set; clamd/freshclam работают uid1000/caps0. Контейнер без privileged/Docker socket/PG/S3 credentials/host data, изолирован в scan/update сетях. Для локального закрытого stage это явно принятое ограничение; лишние rootcaps, включая NET_RAW, увеличивают blast radius при компрометации supervisor. На этапе3 — candidate `cap_drop ALL` с только доказанными bootstrap/signalling caps и полноценным AV/updater/restart regression. Пока runtime ClamAV ради этого не меняется. Нельзя описывать все процессы контура как nonroot/cap0.

Grafana реально проверена через strict CA file TLS: anonymous API401, operator200, private Loki/Tempo datasources; присутствуют пять запрошенных потоков frontend/nginx/API/PostgreSQL/worker. Один настоящий браузерный trace найден в frontend1/nginx1/API12/PG37 log records и в Tempo как frontend→API→PostgreSQL spans. nginx здесь коррелированный log hop, отдельный nginx span не реализован. Найдены реальные worker.job.started/worker.job.published после AV-проверки нового TXT. В sampled evidence нет raw SQL/auth/body attribute keys и известных текущих stage secrets. Это выборочная проверка фактических событий, не доказательство отсутствия любой возможной утечки. [Доказательство](../.sites-runtime/stage-qa/stage-observability.json).

Исправлены два дефекта наблюдаемости: Alloy теперь периодически обнаруживает новые logfiles через local.file_match, а p95 LogQL агрегирует по service и не превращает trace metadata в сотни metric series. Панели Grafana используют настоящие данные; ноль error events отображается как0, latency без samples не подменяется нулём. Операторский UI login→dashboard→Explore прошёл:6 panel queries и2 Explore queries без ошибок. [UI proof](../.sites-runtime/stage-qa/stage-grafana-screen.json), [экран](../.sites-runtime/stage-qa/stage-grafana.png).

Launcher до запуска отдельного Chrome проверяет все четыре фиксированных stage origins: соединение только127.0.0.1 с настоящим hostname/SNI, strict CA/expiry и точное совпадение выданного DER с локальным leaf. Подмена origin/cert, ошибкаTLS и небезопасные cert files закрывают запуск (5 targeted refusal tests). Профиль приватный0700; после этого разрешён только SPKI exception для данного leaf key. Ни keychain/user/System trust, ни CA private key для браузера не используются. [Strict TLS proof](../.sites-runtime/stage-qa/stage-browser-preflight.json).

Нагрузочные испытания, active vulnerability scans, supply-chain scans и отказные кампании ещё не выполнены в рамках этого security review. Следующий отдельный этап — согласованная очистка; после его gate выполняется [план этапа3](stage-testing-plan.md). Ограничения single Mac, file-only CA/browser exception, общей host-модели, отсутствия off-host backup/HA и сопровождения community storage остаются явными.

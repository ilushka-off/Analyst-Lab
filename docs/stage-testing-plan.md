# Этап 3: план проверок stage

План подготовлен 8 декабря 2026 года. **Нагрузочные тесты и сканеры по этому документу ещё не запускались.** Они начинаются после приёмки этапов 1 (stage) и 2 (очистка). Фактические результаты, версии инструментов, параметры и ограничения войдут в отдельный отчёт.

## Область и сохранность

Цель — только новый localhost stage: HTTPS приложения, upload origin и операторские Grafana/MinIO endpoints из его manifest. Никакого ngrok, внешних продуктов, других локальных профилей 8088/8180/8181, общего Docker daemon или чужих сервисов в attack scope. Ollama — общая зависимость Mac; проверяется только штатный ограниченный Customer Lab через stage, без прямой нагрузки на другие клиенты или изменения модели.

До теста фиксируются release image IDs, migration checksums, свободные диск/RAM, активные фоновые контуры и исходные counters. Создаются отдельные QA/load users и datasets внутри stage с manifest точных ID/key/version; три выданные роли и рабочие данные не сбрасываются. Логи/артефакты исключают passwords, Bearer, cookies, presigned fields/URLs и содержимое работ. Секреты остаются в приватных файлах 0600. Остановка теста сохраняет диагностику; fixture teardown удаляет только зарегистрированные объекты, без truncate/prune.

CA используется только файлом, с проверкой hostname/SNI/expiry. Browser UI — отдельный профиль с проверенным leaf SPKI; trust stores не меняются. Этот browser exception не выдаётся за обычную WebPKI-проверку.

## Функциональный regression и UI

Запустить необходимый backend/JS regression по финальному после очистки source artifact. Пройти вход/выход/refresh, три роли, регистрацию403, роли/группы/назначения, сдачу→комментарий→доработку→повторную сдачу→зачёт, сохранение и смену аккаунта в нескольких browser contexts. Проверить таймер и продление преподавателем, staff-only sharing, скрытие задач, уроки/документы/HLS и все лаборатории. Desktop UI: светлая/тёмная темы, keyboard focus, 1024/1440 ширины, zoom200%, отсутствие горизонтального переполнения и ошибок console/network. Мобильная поддержка исключена из объёма по прежнему решению пользователя.

## RPS, TPS и пределы

**RPS** — завершённые HTTP requests в секунду с отдельно указанными route/mix/status и latency. **Business TPS** — успешно подтверждённые операции учебного сценария в секунду (например создание работы, сохранение, сдача). `pg_stat_database.xact_commit` — отдельный технический показатель PostgreSQL; его нельзя выдавать за число сданных заданий: чтения, rate limits и telemetry тоже создают транзакции.

Сценарии разделить, чтобы результат можно было объяснить:

| Профиль | Сценарий | Что измеряем |
|---|---|---|
| Read | Авторизованные catalog/learning/work reads с прогретым cache | RPS, p50/p95/p99, errors, PG pool/CPU, Redis hit/fallback |
| Write | Собственные уникальные работы: start/save/submit с корректными revision | Business TPS, latency, conflicts/locks, целостность версий |
| Classroom | Чтения + сохранения + сдачи несколькими student actors, teacher review | Устойчивость общей нагрузки и прав, без случайного изменения чужого actor |
| Media | Отдельно документы, AV, video→HLS, range playback | Upload throughput, queue lag, processing time, RSS/tmpfs/disk, отказ при недоступном scanner |
| Customer | Штатный inference через stage с ограниченным параллелизмом | Latency/busy429/timeouts, CPU/RAM; отдельно от общего API RPS |

Сначала smoke одного пользователя и прогрев. Затем ступени с небольшого числа параллельных пользователей с паузой на стабилизацию и ограниченным общим временем. Следующая ступень допускается только при сохранении error/latency/resource бюджета. Конкретные уровни фиксируются перед запуском по состоянию Mac; заранее обещанные RPS без измерения не назначаются. Login выполняется до steady-state, access refresh — по контракту, а не паролем на каждый request. Не отключать rate limits, telemetry, AV или лимиты FFmpeg ради красивого числа.

Перед запуском отдельно согласуются численные stop budgets: допустимые5xx/error ratio, p95/timeout, минимально свободный диск, верхняя длина очереди и steady-state duration каждой ступени. Отчёт всегда указывает sample size; p95 по недостаточной выборке не выдаётся за устойчивый предел. Source/dependency scans можно вести отдельно, но нагрузочный window исключает active abuse, outages, media/LLM concurrency и посторонние QA mutations; эти сценарии выполняются после throughput измерений.

Записать successful/failed/throttled отдельно, throughput и latency в одной временной шкале с CPU/RSS/disk, соединениями/locks и очередью. Использовать фиксированный route mix, dataset, duration и результат каждого шага. Прервать рост при устойчивых5xx/ошибках целостности, заполнении диска, AV stale, неконтролируемой очереди, заметном влиянии на другие рабочие профили или потере readiness. Capacity укажем как **измеренную на этом Mac и этой конфигурации**, с фоновыми контурами и same-host load generator; это не production benchmark.

## Безопасность

| Область | Проверки | Критерий |
|---|---|---|
| Authentication | Bearer401/WWW-Authenticate, cookie-only JSON, expiry/revocation/logout, duplicate headers | Нет fallback или echo credentials;403/404 не переименовываются в401 |
| Authorization | Student/teacher/admin, owner/group/lesson ACL, IDOR, hidden tasks, scoped guest links | Нет чтения/записи чужой работы, staff sharing или обхода media ACL |
| CSRF/CORS/proxy | Origin/Fetch-Site, refresh/logout, upload CORS, spoofed Forwarded/XFF | Exact origin; proxy доверяется только по своему IP; upload не переносит account credentials |
| SQLi/XSS/paths | Вводы поиска/фильтров/комментариев, lab artifacts, object IDs, HLS paths, redirect targets | Параметризованный SQL, безопасное отображение, отсутствие traversal/open redirect |
| Bruteforce/abuse | Ограниченный последовательный тест неверных входов и подтверждение429 | Лимит сохраняется в PG, не сбрасывается worker restart; тест не блокирует выданные demo roles |
| Files/AV/HLS | Безопасный EICAR fixture, mime/size mismatch, stale/unavailable scanner, range/HLS generation ACL | Quarantine fail closed; нет выдачи unscanned file, FFmpeg/RSS/AS/disk/protocol guards сохраняются |
| Network/runtime | Directed raw-IP allow/deny, console interface binds, egress, UID/caps/NoNewPrivs, read-only mounts | Только ожидаемые пути; нет public PG/Redis/S3/OTLP/Docker socket; API не читает Loki/Tempo/console |
| Supply chain | Dependency/lock, image/OS vulnerability scan, secrets/source/SBOM inventory | Находки привязаны к версии и reachable code; фиксируются remediation/принятые ограничения |

Динамический scanner запускается только в зафиксированном stage context с учётными записями минимальных прав, scope allowlist и лимитами скорости. Сперва passive/baseline, затем только ограниченные авторизованные active checks с воспроизводимыми fixtures. Сканирование не доказывает отсутствие уязвимостей; отчёт различает подтверждённую проблему, false positive, непроверенную достижимость и принятое ограничение. Не логировать атакующие payloads, если в них есть credentials или личные данные.

## Отказ, восстановление и наблюдаемость

Повторить безопасный restart/readiness, Redis outage/fallback и краткую недоступность scanner/model/collector в новом stage. Работа не должна публиковать непроверенный файл или повторно применять бизнес-действие после сетевой ошибки. Проверить durable job lease fencing, контроль старых media generations, ограниченную очередь telemetry и отсутствие raw SQL/body/token в Loki/Tempo.

Backup PostgreSQL и private S3 versions восстанавливается в отдельный recovery контур, с проверкой роли, прогресса, документа и HLS byte hashes. Это проверка восстановления, не off-host backup и не HA. Сохранить измеренное время и формулировку RPO/RTO, которые действительно подтверждены сценарием.

## Выход этапа

Отчёт содержит test matrix PASS/FAIL/NOT RUN, route mix/duration/concurrency/RPS/TPS/latency/errors, ограничения окружения, конкретные vulnerability findings и исправления с повторным целевым тестом, diagram/repository соответствие фактическому runtime, backup proof и оставшийся backlog. Презентация этапа4 использует только эти подтверждённые факты, с явными ограничениями single-host stage, CA-file browser режима и общей локальной модели.

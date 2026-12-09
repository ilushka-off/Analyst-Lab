# Этап 3: отчёт проверок stage

Обновление 9 декабря 2026 года: нагрузка и post-load security завершены, PG+S3 restore и точный общий cleanup подтверждены. Остались только исходные три аккаунта, остальные business-таблицы и S3 versions пусты, stage healthy. **Полная приёмка Stage 3 с живым Customer остаётся незавершённой:** пользователь отложил её из-за RAM. Остальные локальные работы завершены. [Итог и новые operator/configuration tests](stage-closeout.md). Прежние измерения ниже не выдаются за новые прогоны.

## Подтверждённый текущий результат

| Область | Факт | Доказательство |
|---|---|---|
| Полный Python backend + operator tools | **668 из 668 PASS**,0 failed,0 errors,0 skipped; один завершённый прогон текущего исправленного source за 122.674 с | [Финальный 668](../.sites-runtime/stage-tests/qa/postfix-full-python-regression.json) |
| DatabasePool fix | URI/keyword/dict DSN options сохраняются; controlled timeouts добавляются последними; no-options поведение побайтно прежнее.7 новых tests включены в 668 | [Target8](../.sites-runtime/stage-tests/qa/pool-target-regression.json) |
| Реальный runtime | Тестировался deployed backend image `b13320c…`, source pool SHA `8c29a5b…`; толькоAPI/worker/relay обновлены с сохранением данных и sessions | [Build](../.sites-runtime/stage-tests/backend-deployment/build.json), [deployment](../.sites-runtime/stage-tests/backend-deployment/deployment.json) |
| JavaScript/syntax |502 JS tests и 98 syntax checks приняты на этапе 2; соответствующий frontend source не менялся, результаты переиспользованы отдельно | [Gate2](../.sites-runtime/stage-qa/stage2-gate.json) |
| Браузер |95 завершённых checks,0 product failures;16 labs smoke, основной учебный workflow, PDF/HLS+ACL, роли, sharing/hiding и статистика | [UI report](../.sites-runtime/stage-tests/ui/report.json), [подробный UI отчёт](stage-ui-test-report.md) |
| Desktop geometry |19 routes ×4 измерения; все76 сочетаний подтверждены после LOAD_DONE | [UI report](../.sites-runtime/stage-tests/ui/report.json) |
| Python fixtures teardown |188registered asset UUIDs; удалено 18 точных versions,0 own S3 осталось.8 чужих UI versions сохранены точно. Own runner/proxy/Redis/network/QA DB/role удалены | [Exact cleanup](../.sites-runtime/stage-tests/qa/python-fixture-cleanup.json) |

668 — число уникальных cases единственного финального текущего прогона. Targeted и прерванные попытки к нему не прибавляются. Предыдущие 646 PASS относились к source до исправления и не используются как оценка нового кода.

## Изоляция полного Python regression

Source/tests подключались только для чтения; host private profiles и runtime evidence были закрыты tmpfs. Secrets поступали из 600 файла в память bootstrap и отсутствовали в Docker Config.Env. Тесты работали в отдельной UUID-базе PostgreSQL с отдельным владельцем без SUPERUSER, собственном Redis64 MiB и случайных schemas. Через loopback forward подтверждены exact DB/user/owner; production `analyst` запрещает QA-роли дажеCONNECT. Host PostgreSQL port не публиковался, production DB не являлась target тестов.

Реальный stage MinIO использовался только для зарегистрированных UUID. ID записывался доupload; окончательное удаление выполнялось по точным key/version с сохранением остальных versions. UI/load actors, graph, работы и media не входили в Python cleanup.

Runner:1280 MiB,1 CPU, read-only filesystem, capabilities dropped, NoNewPrivs, native Linux tmpfs для locks. Parent watchdog: case60 с, overall600 с, no-progress90 с; disk stop13 GiB и RAM stop1,5 GiB. Прогон прошёл без OOM/guard stop; минимальная доступная host RAM **3.22 GiB**, disk **16.96 GiB**. Loopback PostgreSQL relay работал отдельным OS process и завершался в bounded finally.

## Найденное и исправленное

DatabasePool keyword `options` заменял доверенные DSN options и терял`search_path`. На отдельной QA-схеме direct psycopg использовал нужную схему, а pool попадал в public. [Reproducer](../.sites-runtime/stage-tests/qa/database-pool-options-probe.json). Исправление разбирает DSN штатным psycopg parser, сохраняет options и добавляет statement/lock/idle timeouts последними; отключить их через DSN невозможно. Real integration проверил`1234ms/5s/30s` и отказ startup на неверной schema ledger. Private600backup исходного файла и SHA до/после сохранены.

Setup и инфраструктурные ошибки сохранены отдельно: direct FFmpeg вместо production wrapper; URI spaces, privileged dummy port, Linux/private/tmp и umask; observer collision с intentionally patched stdlib; host-bind advisory locks. Source/tests не ослаблялись для прохождения. В первом post-fix batch same-process relay блокировал legacy libpq cancellation. Точный bounded reproducer подтвердил: thread в том жеPID превышает 2 с; отдельный процесс отменяет тот же запрос за 0,0023 с. [Proxy proof](../.sites-runtime/stage-tests/qa/cancel-proxy-reproducer.json). Код отмены запросов приложения не менялся.

Прерванные попытки — NOT PASS и не заменяют финальный 668: [setup0tests](../.sites-runtime/stage-tests/qa/python-harness-attempt1-direct-ffmpeg.json), [observer partial](../.sites-runtime/stage-tests/qa/python-regression-attempt2-observer.json), [чистый pre-fix661](../.sites-runtime/stage-tests/qa/full-python-regression.json), [focused15](../.sites-runtime/stage-tests/qa/focused-python-regression.json), [proxy-stalled batch](../.sites-runtime/stage-tests/qa/postfix-full-attempt1-proxy-stall.json).

## UI и реальные сценарии

Один private headless Chrome/context последовательно; перед запуском strict CA-file preflight и точный leaf SPKI. Global ignoreTLS/ignoreHTTPSErrors не применялись, trust stores не менялись. Это pinned UI, обычное browser WebPKI доверие не заявляется.

Подтверждён полный учебный цикл course/topic/group/enrollment/assignment → draft/save/submit → teacher comment/return с временем → resubmit/accept → точная статистика; первая сдача сохранила hash. Отдельно проверены timer/extension, student-sharing403 и staff sharing, admin hide/restore с сохранением начатой работы, реальные PDF/HLS bytes/playback/range и ACL. Использовались 4 новых fake QA actors; исходные 3account rows сохранялись. Реальных password login использовано 4.

Desktop:1440/1024, light/dark, keyboard focus, отсутствие horizontal overflow, console/static errors; phone scope исключён.200% проверялся как **layout equivalent**: CSS viewport720×500, deviceScaleFactor2 через CDP, mobile=false. Native Chrome toolbar zoom не заявляется.

Скриншоты содержат fake names, без auth/tokens/passwords/private emails и видимых private grading rubrics. SQL`SELECT1ASverified` — engine smoke, а не решение показанного агрегатного задания. ER capture для deck —`er-editor-preview-ready.png`; незавершённые/cropped captures исключены. Каталог после LOAD_DONE подтверждён во всех четырёх сочетаниях; Customer inference остаётся ресурсным блокером, отложенным пользователем.

## Нагрузка, безопасность и финальная приёмка

В exclusive load window прекращены pytest, Chrome, scans, builds, media/model concurrency, outages и QA mutations. Разрешены только статические metadata/docs. Измеряемая нагрузка выполняется отдельно; RPS, business TPS и технические PostgreSQL commits будут приведены раздельно с sample size, latency/errors и ограничениями same-host Mac.

[Security report](stage-security-test-report.md) содержит подтверждённые исправления ingress/ClamAV/Grafana, actual image findings и production limitations. Общий нольCVE не заявляется. Active checks/outages выполняются после LOAD_DONE на собственных fixtures.

Нагрузка, security, backup/recovery и общий exact teardown теперь подтверждены: [окончательная read-only сверка](../.sites-runtime/stage-tests/finalization/ui-final-state.json). Три исходных account rows совпали со Stage 1, остальные17business tables/media jobs и S3 versions/delete markers — 0. Customer valid reply/save/readback остаётся BLOCKED_RESOURCE; пользователь выбрал завершить остальные работы без нового inference. Это не полный PASS Gate 3. Старые native8088/Alloy и другие профили не запускались ради новой приёмки; прежние результаты не выдаются за свежие. См. [закрытие локальных работ](stage-closeout.md).

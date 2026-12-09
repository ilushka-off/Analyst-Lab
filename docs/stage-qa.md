# Приёмка локального stage — этап 1

Этап 1 принят 8 декабря 2026 года после реального развёртывания, независимых функциональных проверок, восстановления резервной копии и отдельно согласованного удаления собственных QA-данных. [Машиночитаемый gate](../.sites-runtime/stage-qa/stage1-gate.json). Очистка репозитория, нагрузочный прогон и активное сканирование уязвимостей в этот отчёт не входят: это следующие этапы.

## Что оставлено работающим

Новый Compose project: `analyst-stage-a5c30662`. Работают 14 сервисов; `storage-init` и `init-observe` завершились с кодом 0. Все настроенные healthchecks успешны. Worker дополнительно проверен настоящими заданиями, а не только heartbeat.

| Назначение | Адрес |
| --- | --- |
| Продукт | https://stage.localhost:8443/learning |
| Только подписанный upload | https://upload.stage.localhost:9443 |
| Новая stage Grafana | https://grafana.stage.localhost:7300 |
| Консоль нового MinIO | https://minio.stage.localhost:7301 |

Все опубликованные порты привязаны к loopback. PostgreSQL, Redis, API, ClamAV, S3 data endpoint, Loki, Tempo и OTLP напрямую на host не опубликованы. [Архитектура и команды](stage.md) · [C4 PlantUML](architecture/c4/06-stage-containers.puml).

В живой stage-базе оставлены ровно три новых аккаунта — admin, teacher и student. Курсов, тем, групп, уроков, домашних заданий, работ, истории и медиа нет. Оба private buckets пусты, включая object versions и delete markers. Значения учётных данных находятся только в `.local/stage/local/credentials.md`, `.local/stage/local/accounts.json` и отдельных файлах `secrets/`, с правами 0600.

## Проверенные результаты

| Область | Результат | Доказательство |
| --- | --- | --- |
| Чистая установка | 3 новые роли, остальные 17 business-таблиц пусты, migrations 001–008; отдельный private dump | [Начальный снимок](../.sites-runtime/stage-qa/stage-data-clean.json) |
| HTTPS | Все четыре origins: strict CA chain, hostname, SNI, expiry и точное совпадение server leaf DER, TLSv1.3. Неверное имя и неизвестная CA отклонены | [TLS](../.sites-runtime/stage-qa/stage-tls.json) |
| Авторизация | 35 проверок: вход трёх ролей, Bearer, единственный безопасный challenge на 401, отсутствие cookie fallback, refresh с прежней cookie, foreign Origin 403, RBAC 403, закрытая регистрация, Secure/HttpOnly/SameSite cookie. После cleanup повторено 35 проверок | [Первый прогон](../.sites-runtime/stage-qa/stage-http.json), [финальный](../.sites-runtime/stage-qa/stage-http-final.json) |
| Сетевые границы | 43 конечные направленные TCP-пробы разрешённых и запрещённых связей. Edge не достигает PG/Redis; API и worker не достигают Loki/Grafana/MinIO console/host Ollama напрямую. S3 и console привязаны к разным private интерфейсам | [Матрица](../.sites-runtime/stage-qa/stage-network.json) |
| Права процессов | Наблюдены все 14 сервисов. Процессы приложений, кроме явно перечисленного vendor supervisor ClamAV, non-root, CapEff=0 и NoNewPrivs=1 | [Полный inventory и исключения](../.sites-runtime/stage-qa/stage-process-privileges.json) |
| UI | 15 проверок трёх ролей, закрытой регистрации, клавиатуры, статистики, тем, desktop layout, cookie/storage и logout; шесть teacher shell. Нет page errors и static failures. Статистика дождалась конечного пустого результата с активными кнопками | [Браузерный отчёт](../.sites-runtime/stage-qa/ui/report.json) |
| Документы и видео | Настоящие HTTPS signed upload, CORS, ClamAV и FFmpeg/HLS. PDF, видео и admin TXT стали clean/ready; EICAR получил infected/rejected. Дополнительный tiny TXT подтвердил semantic worker events | [Медиа](../.sites-runtime/stage-qa/stage-media.json), [worker logs](../.sites-runtime/stage-qa/stage-observability.json) |
| ACL медиа | Anonymous и студент до публикации не читают документ/master/variant/segment; GET/HEAD/range защищены. После публикации доступ есть, после unpublish закрывается на каждом уровне. Неверный явный Bearer не подменяется cookie | [Медиа ACL](../.sites-runtime/stage-qa/stage-media.json) |
| Реальный просмотр | Chrome открыл PDF с точным SHA256 и проиграл HLS: readyState 4, 640×360, currentTime > 0,1. JSON metadata использует Bearer, binary requests — cookie ACL | [Browser media](../.sites-runtime/stage-qa/media-ui/report.json) |
| MinIO | Реальный HTTPS console login 204 и authenticated bucket list 200; два ожидаемых buckets. Runtime policy: versioning Enabled, public policy отсутствует, ACL только canonical owner, anonymous list 403 | [Консоль](../.sites-runtime/stage-qa/minio-console.json), [финальное состояние](../.sites-runtime/stage-qa/stage-final-runtime.json) |
| Локальная модель | Настоящий authenticated Customer request через два фиксированных звена дал 200 за 8,271 с; ответ сохранён в собственной практике. В доказательстве только длина и hashes | [Customer и сохранение](../.sites-runtime/stage-qa/stage-customer-work.json) |
| Grafana и trace | Именно stage frontend/nginx/API/PostgreSQL/worker поступают в новый Loki. Общий trace frontend→API→PostgreSQL client spans; nginx даёт коррелированный log. Worker job started/published реально наблюдены. Anonymous Grafana 401, authenticated 200 | [Наблюдаемость](../.sites-runtime/stage-qa/stage-observability.json) |
| Grafana UI | Dashboard и Explore видны, шесть panel queries и две Explore queries без ошибок | [Grafana UI](../.sites-runtime/stage-qa/stage-grafana-screen.json) |
| Перезапуск | После реального coordinated stop/start тот же подготовленный Bearer дал 200; та же parent cookie выполнила refresh без замены. Saved work и PDF/original/master/variant/segment hashes точные; все 18 business-таблиц и ledger совпали | [Persistence](../.sites-runtime/stage-qa/stage-restart-persistence.json) |
| Backup/restore | Private PG dump 77 600 B и offline MinIO TAR 880 640 B. Отдельная QA БД совпала по 18 таблицам и ledger; отдельный непубличный MinIO — по 10 version IDs и 739 616 B. Live не перезаписывался | [Roundtrip](../.sites-runtime/stage-qa/stage-backup-restore.json) |
| Удаление QA fixtures | После явного согласия пользователя удалены только 5 media, 5 jobs, 5 renditions, 1 lesson, 1 practice, 1 history и 9 точных object versions. Все 25 незатронутых rowsets совпали; 18 business-таблиц вернулись к исходным 3 аккаунтам/0 контента | [Точный scope](../.sites-runtime/stage-qa/stage-cleanup-review.json), [результат](../.sites-runtime/stage-qa/stage-cleanup.json) |
| Секреты в артефактах | В 36 новых публичных текстовых артефактах не найдено 32 известных значений stage-ключей, паролей и QA-токенов. Raw replies/дампы/точные приватные manifests не публикуются | [Проверка](../.sites-runtime/stage-qa/public-secret-scan.json) |

HTTPS впервые выявил реальную несовместимость leaf-сертификата со strict Python 3.14: отсутствовал Authority Key Identifier. Leaf перевыпущен с AKI/SKI под той же CA и тем же ключом; после этого строгие проверки прошли без ослабления verify flags. Первая попытка backup остановилась на слишком широком QA-запросе GetBucketVersioning; stage автоматически возобновился. QA-helper использует разрешённые ListBucketVersions/GetObjectVersion, IAM приложения не расширялся. Повторный roundtrip успешен.

Независимые targeted Python-прогоны: 16 account/registration, 35 model/Customer и 18 privacy/heartbeat — 69 разных проверок. Дополнительно lead выполнил 58 source-проверок stage-инфраструктуры; эти наборы частично пересекаются и не суммируются. Подготовительный heartbeat/HLS прогон дал 8 passed и 3 fixture setup errors из-за отсутствовавших явных MinIO test settings; он не представлен как успешный полный прогон. Реальные stage AV/HLS/jobs и restart проверены отдельно выше. Прежние 576 Python-тестов относятся к предыдущей задаче, новый полный прогон здесь не заявляется.

## CA только файлом

Пользователь выбрал не добавлять CA в login/System Keychain или доверие браузера. Отрицательные проверки подтвердили отсутствие нашей CA в обоих Keychain. Transport проверялся клиентом с явным CA-файлом и обязательными hostname/SNI/expiry.

UI проверялся в отдельном Chrome-профиле с исключением только точного SPKI подготовленного leaf-сертификата. `ignoreHTTPSErrors=true` и глобальный `--ignore-certificate-errors` не применялись. Это **pinned UI**, а не обычная browser WebPKI validation: `browserWebPKIValidated=false`. Обычный браузер без этого временного профиля может показать предупреждение. Изолированный launcher сначала независимо проверяет все четыре TLS endpoints и совпадение DER. Сертификат leaf действителен до 7 января 2027 года.

## Сохранность прежних контуров

До начала работ независимо сняты read-only snapshots и три private backups с правами 0600. Native `127.0.0.1:8088` и copy `localhost:8181` совпадают по 18 таблицам: 3 прежних аккаунта, 1 работа и 1 история. Fresh Docker `localhost:8180` содержит другой набор из 3 demo-аккаунтов. Ничего из них не импортировалось в новый stage и не объединялось по email.

После всех работ каждый из трёх исходных наборов точно совпал со своим baseline по 18 таблицам и schema ledger. Все 27 critical private hashes/modes сохранились. Старые offline private файлы также совпали, старый 8080 не запускался; свежей SQL-проверки его выключенной БД нет. Восемь прежних readiness endpoints дали 200. [Baseline](../.sites-runtime/stage-qa/baseline.json) · [Финальная сохранность](../.sites-runtime/stage-qa/preservation.json).

## Границы результата

- Это изолированный локальный stage на одном Mac, с loopback входом. Удалённый host, публичный домен, интернет-доступ, HA и failover не разворачивались.
- CA остаётся файлом; обычное browser WebPKI доверие отсутствует по выбору пользователя.
- Docker bridge networks обеспечивают разделение зон, а не универсальный per-port firewall. FreshClam и фиксированный model gateway имеют egress сети; фиксированный upstream ограничивает приложение, а не все возможные OS destinations.
- Docker init PID1 у wrapper-сервисов остаётся root с ограниченными capabilities. Официальный ClamAV supervisor имеет vendor default capabilities; исключение явно отражено в полном inventory. Не заявляется, что каждый процесс всех контейнеров non-root.
- Worker semantic logs есть, но сквозной async trace от upload до worker job не реализован. PostgreSQL представлен client spans в API, nginx — коррелированными логами.
- Backup находится на том же Mac, не зашифрован и не отправлен off-host. Проверено восстановление отдельной копии; полномасштабный DR, RTO/RPO и потеря host не проверялись. Private backups, отдельная restore QA БД, остановленный QA MinIO, его том и private QA network сохранены как доказательство; продукт их не использует.
- Перед следующим этапом свободно около 15 GiB. Исходные данные и backup не являются кандидатами для автоматической очистки. Нужен аккуратный запас для сборок и нагрузки.
- RPS/TPS, длительная нагрузка, CVE/scanners, активное тестирование уязвимостей и отказов относятся к этапу 3 и пока не выполнялись.

Далее по согласованному порядку: этап 2 — очистка репозитория и отделение deploy/runtime от development/evidence; этап 3 — нагрузка и безопасность с отчётом по RPS/TPS и ограничениям; этап 4 — клиентская презентация PPTX + PDF и окончательные архитектура/структура репозитория.

# QA локальной наблюдаемости и Bearer API

Проверка 8 декабря 2026 года выполнена на `http://127.0.0.1:8088`, без ngrok. Установленная сборка — `c2af59e27085e802e0520cec`, 524 файла frontend; PostgreSQL schema 008. Основное приложение работает нативно на Mac. Реально запущенный Compose-контур содержит Grafana/Loki/Tempo; collector — нативный Alloy 1.22.0 с проверенной закреплённой контрольной суммой.

## Серверные и JavaScript-тесты

Итоговый полный прогон **545 passed, 0 failed, 0 errors, 0 skipped**, 85,86 секунды; одно предупреждение зависимости. Область: `backend/tests` и `backend/tools/tests`, включая миграции, ограничения слоёв, установку/запуск/журналы, Bearer, guest HTML, реальный PostgreSQL pool, AV/MinIO/HLS и все девять ACL-сценариев зачисления с реальными закреплёнными HLS-версиями.

Воспроизведение использовало текущий `backend/.venv/bin/python`, pytest с `backend/pytest.ini`, явный test DSN только собственного PostgreSQL 55542, собственный Redis/S3 namespace и `ANALYST_MEDIA_QA_SOURCE_DATABASE_URL`. Последний указывал на созданную для этой проверки схему с `search_path` и read-only транзакциями. Исходный MP4 прошёл нормальные upload/init/complete API, реальный ClamAV и FFmpeg до `ready`; готовые флаги не подставлялись. Старые настройки/медиа установки 8080 не использовались как fixture. Секретные URL не приведены здесь.

Frontend-агент зафиксировал для той же сборки **502 JavaScript-теста**, 0 пропусков, 98 синтаксических проверок. В эти числа входят собственные targeted-тесты; их нельзя складывать с полными прогонами. Независимые 30 telemetry/pool, 2 logout и прежние 31 real media также входят в последующий полный Python-прогон и не добавляются к 545.

Первый незавершённый полный прогон до освобождения места дал **495 passed / 41 failed / 9 errors**. 39 ошибок тестов были связаны с ответами MinIO 507, один тест обнаружил SQL вне repository, ещё один использовал старый индекс middleware в timeout harness. Девять ошибок требовали явной собственной HLS source fixture. SQL перенесён в repository, harness исправлен на выбор `RequestBoundary`, место освобождено только согласованным удалением Docker build cache; финальный прогон выше устранил все эти отказы.

## Реальный браузер и авторизация

После перезагрузки Mac независимый скрытый Chrome выполнил **15 проверок**, без неожиданных page errors. Единственный TypeError был вызван намеренно как privacy-canary. Шесть неуспешных промежуточных попыток относились к QA harness: различию Fetch/Playwright `ok`, представлению structured metadata Loki, имени поля `runs` и названию кнопки начала. Исправление harness сопровождалось успешной содержательной повторной проверкой; открытых продуктовых дефектов по этим случаям не осталось.

Проверено:

- Курсант, преподаватель и администратор получают JSON с явным account Bearer. Cookie-only и неверный Bearer дают 401 без fallback; HTML navigation cookie остаётся отдельным исключением. Студенту закрыты административные пользователи и приватная оценка.
- Bearer-only logout отзывает parent session: прежний access и refresh после него дают 401. UI logout очищает истёкшую cookie без обязательного успешного refresh. Полный кодовый прогон дополнительно проверяет expiry, revoke, свежие роли, duplicate headers, Origin и лимиты.
- Anonymous candidate получает только свою комнату и разрешённую scoped HTML лабораторию. Guest navigation cookie не авторизует JSON; другая комната/лаборатория и обычные gated shell недоступны. Анонимный и student observer отклоняются; staff observer использует account Bearer и отдельную capability.
- Свежий анонимный browser context реально открыл iframe Debug Lab, начал задание и редактировал ответ. Предыдущий агентский прогон до reboot отдельно дал 17/17: шесть shell/theme/logout и новые/старые Live ER/SQL/API с сохранением. Его не выдаём за свежий post-reboot прогон.
- При очереди приватной оценки A смена аккаунта на B и глобальное подтверждение B до poll комнаты не отправляют старое действие. Проверены account-bound работа и guest observer через фактический default client: **0 PUT**. Для исходной учебной работы дополнительно стоял сетевой запрет PUT, данные не менялись.
- Между двумя вкладками смена преподавателя на администратора очищает старый private editor DOM. Access, refresh-cookie значения и пароли не найдены в localStorage/sessionStorage; токены не сохранялись в HAR/trace/cookie-файлы.

## Реальная сквозная трасса и Grafana

Новая post-reboot операция `GET /api/learning/statistics`:

| Участок | Идентификатор |
| --- | --- |
| Trace | `8b31b9a15970f95919b31a0b64cbe021` |
| frontend CLIENT | `5ca4dd812e874937` |
| API SERVER, parent = frontend | `0926fdde1caac24f` |
| PostgreSQL CLIENT, parent = API | `54cc5bedadd35ea5`, `1850062a6c76f122`, `ccadae15b39e7001`, `3134fef57addd2c5` |

Tempo содержит шесть настоящих spans. В Loki найдены относящиеся к той же операции frontend 1 / API 5 / nginx 1 / PostgreSQL 13 строк, каждая — корректный JSON. PostgreSQL подтвердил trace собственным `application_name` и duration-потоком. Nginx даёт коррелированные access/error логи; собственного nginx span здесь нет.

В реальной Grafana пройдены вход, provisioned dashboard и **переход из строки Loki через derived field «Open trace» к этой самой иерархии Tempo**. На всех четырёх свежих источниках `| json | __error__ != ""` не возвращает ошибок. Индексируемые Loki labels проверены через `/series`: только `env/level/profile/service`; trace/span/request ID находятся в structured metadata/JSON. `query_range` может представлять metadata вместе с полями stream — это не доказательство индексирования.

[Трасса в Grafana](../.sites-runtime/observability-qa/grafana-postboot/grafana-derived-tempo-chain.png) · [Loki и derived field](../.sites-runtime/observability-qa/grafana-postboot/grafana-loki-derived-field.png) · [JSON-доказательство цепочки](../.sites-runtime/observability-qa/app-browser/actual-trace.json).

## Privacy и отказ сборщика

Реальные invalid cast `22P02` и duplicate-key `23505` содержали закрытые контрольные значения в PostgreSQL exception primary/detail, но эти значения отсутствуют в raw PG, Loki и Tempo. Новая trace проверки — `6d70a8482e81817062a76ffd05d8a7bd`; пришли 16 native PG строк. SQL statement/bind values/DSN не экспортировались. Реальные pooled success/error/cancel/concurrency и reset `application_name` проверены в полном прогоне.

Независимый parser fixture отвергает prefix/suffix/raw SQL/error/нулевой trace/слишком длинные строки, удерживает неполную строку, повторно использует сохранённую позицию без replay и ограничивает rotation. Raw PG не читается Alloy: collector получает только allowlisted JSON spool. Реальная ошибка nginx stderr при буферизации ограниченного запроса проверяется отдельно от unit-теста; query/body/Cookie canary не сохраняются.

Frontend реально отправил failed request и намеренный unhandled TypeError: доставлен только тип `type_error`, без message, textarea, тела, query или credentials. Контрольные значения проверены в локальных журналах, свежем Loki и 36 доступных Tempo traces. Полный поиск синтетических маркеров по свежему Loki также пустой. Native PostgreSQL error privacy проверена отдельно от обычного успешного SELECT bind.

Native Alloy остановлен только собственным scoped lifecycle. Пока он был недоступен, обычные API-запросы завершались менее чем за пять секунд, вход и несохранённый lesson draft в DOM/local outbox сохранились; Save не нажимался. После collector-start реальные API/PG логи и Tempo возобновились. Для ранее зафиксированной трассы число строк осталось 20, повторного потока не наблюдалось. Это наблюдение не является гарантией exactly-once. Trace Tempo, записанная до reboot (`1cda320c1ca7eec9f7080a251c1600c3`), после него по-прежнему доступна.

Grafana/Loki/Tempo имеют отдельные persistent volumes и только loopback bindings. Native Alloy проверен по PID/create time/UID, SHA binary, приватному state 0700 и отсутствию DB/Redis/S3 env. Grafana credentials и приватные настройки имеют mode 0600. CLI `logs all` и каждый из 11 сервисов читаются с маскированием; SIGINT завершает viewer, сохраняя PID/create time работающего приложения.

## Медиа, сохранность и итог

После финальной замены внутреннего relay key повторены **3/3 настоящих browser media проверки**, без page errors: PDF передан native cookie GET с кодом 200 и точным SHA исходных 431 байта; HLS master/variant/segment передавались как native Range 206, Chrome воспроизвёл видео (`currentTime=0.2502`, `readyState=4`, 640×360). JSON metadata использует Bearer; native binary — отдельную cookie ACL. [Отчёт](../.sites-runtime/observability-qa/browser-media-after-rotation/report.json) · [скриншот](../.sites-runtime/observability-qa/browser-media-after-rotation/student-native-media-dark.png).

В ходе QA внутренний MEDIA_RELAY_TOKEN был ошибочно раскрыт чтением private config в служебном tool output. Секрет не переносился в публичные документы. Для устранения выполнена ротация **только этого ключа**: mode 0600, свежие API/worker загрузили единственный новый ключ, nginx config перерисован. Неверный relay отклоняется; 404 намеренно не раскрывает существование media. Новый direct relay даёт 200 и внутренний redirect, настоящий nginx — PDF 200; post-rotation browser HLS также воспроизводится. Ops-проверка сохранила действительность Bearer и refresh cookie после reload. Пароли, guest capabilities и Grafana password не заменялись. Точный запрос с раскрытым старым ключом **не проведён**: ключ хранился только в памяти прежнего helper и был утрачен при его завершении; его не восстанавливали из чата или tool output. Подтверждены смена одного поля, новый fingerprint, загрузка свежим процессом, single-key constant-time comparison без dual-key fallback и отрицательный запрос с другим неверным ключом. Первый start после смены вернул nonzero без диагностического stderr; конкретная причина не установлена. Forward restore успешно поднял текущий launcher PID 18851. Дополнительные полные 545/502 не повторялись после изменения private config; код остался прежним.

Все собственные public lesson/asset refs и связанные history удалены только по зафиксированным UUID. Первая media подготовка очистила 11 точных S3 versions и две свои схемы; повторная после ротации — 9 версий и одну схему. Для точных ключей нет оставшихся versions/delete markers; user objects и общие volumes не удалялись. [Финальная media очистка](../.sites-runtime/observability-qa/browser-media-after-rotation/cleanup-report.json).

**Финальная сверка 8 декабря, 17:59 МСК: все 18 исходных бизнес-таблиц активной установки совпадают с baseline по числу строк и SHA256 полного содержимого**, включая аккаунты, config/state/history и прогресс. Private account credentials/installation settings сохранены. Из контролируемых private файлов изменены только согласованные nginx config, PostgreSQL duration logging policy и MEDIA_RELAY_TOKEN; migration 008 additive.

У старой установки 8080 все 15 исходных private file hashes и права совпадают. После reboot её PostgreSQL намеренно не запускался: свежего post-reboot SQL-сравнения старых 18 таблиц нет. Последняя проверка до reboot показывала точное совпадение всех 18; перезапускались только сервисы новой установки. Не заявляется сохранение старых PID через перезагрузку ОС.

[Итоговая сохранность](../.sites-runtime/observability-qa/preservation-postboot.json) · [Браузерная приёмка](../.sites-runtime/observability-qa/browser-acceptance-summary.json) · [Проверка потоков](../.sites-runtime/observability-qa/stream-delivery-postboot.json).

**Приёмка согласованного локального объёма завершена.** Grafana/Loki/Tempo/native Alloy и приложение оставлены работающими. Секреты доступны только в соответствующих private файлах; их значения в этот отчёт не включены.

## Практические границы

- Подтверждён нативный Mac-контур приложения и Compose-контур наблюдаемости; core app Compose runtime не запускался в этой проверке.
- При первом переходе с Docker bind mount на native Alloy старый участок логов намеренно не импортирован. Далее позиции сохраняются. Телеметрия best effort: при отказе/rotation/crash возможны пропуски или дубликаты; retention 72 часа проверен как конфигурация, без ожидания трёх суток.
- Nginx не создаёт span; media worker не получает причинную trace propagation через очередь. PostgreSQL поток duration-only, не полный SQL audit.
- Анонимный telemetry endpoint ограничен схемой/Origin/размером/rate и остаётся недоверенным диагностическим источником. Trace ID не является доказательством личности.
- Bearer API — локальные непрозрачные access tokens, не OAuth/OIDC. Для mutations сохранён обязательный same-Origin, включая ручной CLI; cookie-only разрешён лишь control-plane/HTML/native media по описанным правилам. Ответы 401 пока не добавляют `WWW-Authenticate: Bearer`.
- Grafana требует входа; отдельная авторизация Loki/Tempo не включена, они доступны только через loopback. Удалённая публикация, production TLS/alerting и длительная нагрузочная проверка не входят в эту приёмку.

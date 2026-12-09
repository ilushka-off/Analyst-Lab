# Нагрузочные измерения Stage Analyst Lab

Измерения: 2026-12-09T09:51:35.703332+00:00 — 2026-12-09T10:02:59.612887+00:00 (UTC); старт 2026-12-09T12:51:35.703343+03:00 (Москва). Только `https://stage.localhost:8443`, Docker project `analyst-stage-a5c30662`.

Подтверждена проверенная ступень **100.00 RPS** чтения за 60 с: 6000 запросов, p95 8.69 мс.
Подтверждена проверенная ступень **10.00 принятых SAVE TPS** за 120 с: 1200 подтверждённых сохранений, p95 24.95 мс; финальные artifact/revision повторно прочитаны.

Это проверенная нижняя граница на данном Mac. Максимальная вместимость, количество одновременно обучающихся и production SLA этим ограниченным тестом не определялись.

## Методика

RPS — HTTP responses, завершённые внутри заранее заданного steady-state окна, делённые на длительность окна. Успешные ответы и прочие статусы посчитаны раздельно. SAVE TPS — только HTTP 200 сохранения с ожидаемой ревизией +1 и точным принятым artifact; число сданных заданий или окончивших обучение сюда не относится. Latency/status включают все попытки, в том числе завершившиеся после окна; поздние ответы указаны отдельно.

Чтение: 40% авторизованных списков заданий, 20% карточек заданий, 20% `/api/learning` с собственной practice, 20% собственной работы. На ступенях участвуют соответственно первые 1/4/8/16 лабораторий; последняя ступень охватывает все 16. Каждый из 16 отдельных student actors владеет одной уникальной practice. Данные небольшие: одна работа на пользователя, синтетический draft около 1.3 KiB. Нагрузочный тест измеряет persistence API; SQL лаборатория выполняет exercise SQL в браузерном WASM, а не в PostgreSQL приложения.

TLS только 1.3, CA только файлом, chain/hostname/SNI/expiry проверяются клиентом. Resolver меняет loopback только внутри тестового процесса. Входы и legitimate parent-cookie refresh выполняются вне steady-state; каждый активный actor и все четыре категории маршрутов прогреваются перед ступенью. Private cookies/credentials/UUID registry имеют 0600, каталог 0700. Auth, rate limits, telemetry, AV и FFmpeg guards сохранены. Practice штатно untimed; тест не продлевал и не отключал серверные deadlines.

План: READ 5/20/50/100 RPS × 60 с, actors 1/4/8/16; SAVE 2/5/10 TPS × 120 с, actors 1/4/8. Idle baseline 30 с; warm/cool между ступенями. Следующая ступень допускается только при сохранении численных budgets. p95 публикуется при n≥200, p99 при n≥1000. Generator lag p95>50 мс, пропуск расписания из-за занятого actor либо sustained CPU клиента >90% одного ядра делают измерение непригодным для capacity claim.

## Результаты

| Профиль | Цель | Завершено HTTP RPS | Принято SAVE TPS | Actors / peak in-flight | n | p50 / p95 / p99, мс | 5xx/transport | 429 | Lag p95, мс | Результат |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| read-5 | 5 | 5.00 | 0.00 | 1 / 1 | 300 | 13.08 / 22.79 / — | 0 | 0 | 2.41 | VALID |
| read-20 | 20 | 20.00 | 0.00 | 4 / 2 | 1200 | 10.43 / 19.52 / 25.03 | 0 | 0 | 2.38 | VALID |
| read-50 | 50 | 50.00 | 0.00 | 8 / 4 | 3000 | 6.18 / 11.33 / 20.81 | 0 | 0 | 2.37 | VALID |
| read-100 | 100 | 100.00 | 0.00 | 16 / 5 | 6000 | 4.54 / 8.69 / 16.62 | 0 | 0 | 1.48 | VALID |
| save-2 | 2 | 2.00 | 2.00 | 1 / 1 | 240 | 21.69 / 27.77 / — | 0 | 0 | 2.80 | VALID |
| save-5 | 5 | 5.00 | 5.00 | 4 / 1 | 600 | 19.29 / 25.09 / — | 0 | 0 | 2.43 | VALID |
| save-10 | 10 | 10.00 | 10.00 | 8 / 1 | 1200 | 17.99 / 24.95 / 31.87 | 0 | 0 | 2.39 | VALID |

Всего за семь ступеней: 12540 HTTP samples, 2040 принятых SAVE; late completions 0, skipped schedules 0. Общая длительность от metadata start до завершения — 683.91 с при бюджете 780 с.

Resource stop reason: `None`. Все route/status counts, late completions, skipped schedules, byte counts, полные latency samples и cumulative histograms сохранены в JSON/CSV.

![Read throughput / latency](../.sites-runtime/stage-tests/load/read-throughput-latency.svg)

![SAVE throughput / latency](../.sites-runtime/stage-tests/load/save-throughput-latency.svg)

## Целостность после нагрузки

В 2026-12-09T10:05:53.949921+00:00 отдельный read-only query подтвердил все 16 зарегистрированных works: точные owner/practice/artifact, ожидаемые финальные sequence/revision, штатный untimed status; дополнительных own works нет. 2040 принятых измеренных SAVE + 17 подготовительных SAVE дают ровно 2057 итоговых draft sequences; у каждой работы revision = sequence + 1 после start. Все три исходные account rows точно совпали с сохранённым Stage 1 baseline.

[Безличное доказательство целостности](../.sites-runtime/stage-tests/load/integrity.json). UUID, credentials и содержимое работ в публичный отчёт не включены. Тестовые actors/works сохранены до SECURITY_DONE и явного root cleanup GO; результат точного удаления будет записан отдельно в teardown.json.

## Ресурсы и PostgreSQL

Хост: Mac15,13, arm64, 8 CPU, 16.00 GiB RAM. Docker: 8 CPU, 7.65 GiB RAM. Generator на том же Mac. Native 8088/API3008/PG и old Alloy были выключены до этого этапа; UAT8180/copy8181 и прежняя observability оставались включены.

Во время записи: CPU хоста максимум 58.10%; минимум available RAM 3.73 GiB, swap free 1259.88 MiB, свободного диска 16.94 GiB. Readiness/OOM/AV freshness проверялись вместе с каждым снимком. Docker working set и сумма process RSS записаны отдельно; RSS включает общие отображения и не равен cgroup working set.

Idle PostgreSQL baseline: 5.88 technical commits/s, по 20.06 с между snapshot queries внутри 30-секундного idle окна. Включает фон и сам монитор.

`pg_stat_database.xact_commit` — только техническая метрика. Она включает read/auth/telemetry, фоновые worker/health запросы и сам монитор (один snapshot query примерно каждые 10 с); это не business TPS. Connections/waiting locks/blockers и commits каждой ступени находятся в `results.json` и ресурсной временной шкале. Redis INFO недоступен роли cache по least-privilege ACL; ACL не расширяли, cache hit ratio не заявляется.

![Host resource timeline](../.sites-runtime/stage-tests/load/resources-timeline.svg)

### Отдельная техническая метрика PostgreSQL

| Ступень | sampled seconds | xact_commit delta | technical commits/s | max connections | max waiting locks / blockers |
|---|---:|---:|---:|---:|---:|
| read-5 | 50.01 | 1086 | 21.72 | 10 | 0 / 0 |
| read-20 | 49.96 | 3931 | 78.68 | 10 | 0 / 0 |
| read-50 | 49.89 | 9478 | 189.97 | 10 | 0 / 0 |
| read-100 | 50.02 | 19432 | 388.45 | 10 | 0 / 0 |
| save-2 | 109.93 | 958 | 8.71 | 10 | 0 / 0 |
| save-5 | 109.94 | 1949 | 17.73 | 10 | 0 / 0 |
| save-10 | 110.07 | 3600 | 32.71 | 10 | 0 / 0 |

Это наблюдаемые PostgreSQL commits в интервалах между resource snapshots; на них влияют несколько SQL statements, auth/telemetry и background activity. Они не равны принятым SAVE TPS.

## Защитные бюджеты

Старт: disk≥16 GiB, available RAM≥2 GiB, swap free≥512 MiB, 14 running ready + 2 successful init, свежая AV DB по действующему runtime порогу. Немедленная остановка при ACL/data error, OOM, потере readiness/AV, disk<13 GiB, RAM<1 GiB, swap free<256 MiB или потере resource monitor. RAM<1.5 GiB 30 с, swapout>128 MiB/30 с, container memory>95% 30 с, host CPU>90% 60 с также останавливают тест. CPU>90% 30 с либо RAM<2 GiB запрещают рост.

HTTP stop: ≥3 unexpected 5xx/transport за 30 с либо ≥1% при n≥100; 429≥5% запрещает рост. Read p95>2 с или SAVE p95>3 с в двух 30-секундных окнах останавливают рост. Request timeout 10 с. Бюджеты фиксированы до измерений в `configuration.json` и продублированы в runtime metadata.

Клиент: Python 3.14.0, httpx 0.29.0, psutil 7.2.2; наблюдались TLSv1.3, HTTP/1.1. HTTP/1.1 keepalive, одно соединение на actor; версия и reuse counters сохранены в JSON. Максимум CPU клиента по ступеням 32.30% одного ядра, RSS 46.19 MiB. Байты — request body и decoded response body, без headers/TLS overhead.

При сравнении задержек ступеней учитываются расширение набора лабораторий и последовательный прогрев. Уровни actors 1/4/8/16 и фактический peak in-flight приведены раздельно; число actors не является результатом теста максимального числа пользователей.

## Границы и воспроизводимость

- Classroom throughput: **NOT RUN**. Полный submit/review lifecycle проверяется отдельной функциональной QA; SAVE TPS не переименован в classroom TPS.
- Media/AV/HLS и Customer inference исключены из RPS/TPS окна и проверяются отдельно после LOAD_DONE. Нельзя смешивать их одиночную latency с API throughput или выдавать один sample за p95.
- Ограниченные 60/120-секундные окна, небольшой набор данных, локальный shared-host generator, действующая telemetry и фоновые старые контуры. Soak, публичная сеть, production масштаб и максимальная ёмкость не проверялись.
- Script SHA-256 `17f71644f87bc9e09d3cf3236902a5923c959cfcd2a9b6174711ee81c7ef620a`; source snapshot SHA-256 `01485e0ffd9b87ba344726d5be7ed3517ee6cc442c974fe1eaf8da99401568f8`; catalog SHA-256 `92ac78e403ec1939f83f429c57fdbde082fadb5b949fda7653ab05e0d7c4abb8`. Полные фактические image IDs/limits: `run-metadata.json`.
- Воспроизведение: `backend/.venv/bin/python backend/tools/stage_load.py prepare`, `smoke`, `all-actors-smoke`; после resource/config freeze и EXCLUSIVE_GO — `run --exclusive-go`. Завершить точным `teardown` после согласованных отчётов/screens. Оригинальные три аккаунта, старые контуры, credentials, backups/restore и S3 не являются целью удаления.

## Артефакты

[Sanitized results](../.sites-runtime/stage-tests/load/results.json) · [Configuration](../.sites-runtime/stage-tests/load/configuration.json) · [Resource CSV](../.sites-runtime/stage-tests/load/resources.csv) · [Runtime hashes / images](../.sites-runtime/stage-tests/load/run-metadata.json). По каждой ступени: `<step>.json` и `<step>-samples.csv`. Графики — SVG и, при доступном renderer, PNG. Private fixture registry остаётся только в `.local/stage-tests/load/registry.json`; итог точного удаления — `teardown.json`.

## Закрытие fixtures — 9 декабря

После сохранения результатов удалены только 16 зарегистрированных load actors, их 16 works и 69 history rows; исходные три account rows сохранились точно. Отдельный UI cleanup и финальная общая read-only сверка подтвердили чистый stage. Измерения нагрузки не повторялись. [Teardown](../.sites-runtime/stage-tests/load/teardown.json) · [Общий итог](stage-closeout.md).

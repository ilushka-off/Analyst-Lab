# Локальный мониторинг и Bearer API — 8 декабря 2026

Установлено в `/Users/ilyagorbunov/Documents/analyst-lab`, сборка frontend `c2af59e27085e802e0520cec`, 524 файла, PostgreSQL schema 008. Работа выполнена специализированными агентами backend/ops, frontend/tracing/auth и независимым QA. Все проверки выполнялись локально, без ngrok.

## Открыть и пользоваться

- Приложение: http://127.0.0.1:8088/learning . Три тестовые роли и их сохранённые пароли — приватный `.local/demo-credentials.md` (`0600`).
- Grafana: http://127.0.0.1:3300/d/analyst-local-observability . Отдельный вход — `.local/observability/grafana-credentials.md` (`0600`).
- Dashboard «Analyst Lab · локальные логи и трассы»: в панели логов выберите TraceID → **Open trace**, чтобы открыть связанную трассу в Tempo.
- Ранее открытые вкладки приложения обновите один раз. Существующая HttpOnly сессия может получить Bearer через refresh без изменения пароля.

```bash
cd /Users/ilyagorbunov/Documents/analyst-lab
npm run local:status
npm run observability:status
npm run observability:logs
```

После перезагрузки: запустить установленный Docker Desktop, выполнить `npm run local:start` и `npm run observability:start`. Остановка мониторинга — `npm run observability:stop`; повторный start использует сохранённые данные/positions. Приложением отдельно управляют `local:start`, `local:stop`, `local:restart`. Терминальные логи приложения — `npm run logs`; закрытие просмотра логов не останавливает сервисы. Общая установленная Ollama 11434 — отдельная dependency, её веса не скачиваются этими командами.

## Что изменено

Grafana 13.3.0, Loki 3.7.11 и Tempo 2.10.8 работают в собственном Compose-проекте. Native Alloy 1.22.0 проверен по официальной SHA и запущен отдельно на macOS arm64; Docker bind mount открытого native log оказался устаревающим на этом Mac, поэтому контейнерный collector не используется. Приложение продолжает работать нативно. Все открытые порты — loopback, а основное приложение в полном core Compose этим релизом не объявляется проверенным.

Реальные frontend/API/DB spans имеют TraceID, SpanID и родительские связи. Nginx добавляет request ID и коррелируемый JSON access log; отдельного nginx span нет. Native PostgreSQL даёт разрешённые duration-события с trace application_name. Maintainer преобразует их в безопасный JSON spool, Alloy отправляет его в Loki, Grafana связывает запись с Tempo. Frontend, nginx, API и PostgreSQL доступны как отдельные service-потоки. TraceID/request ID — поля/metadata, не высококардинальные Loki labels.

Ни SQL/параметры, ни request body, cookie/Bearer, query string или тексты ответов курсанта не входят в наблюдаемость. DB ERROR primary/detail подавлены до raw PostgreSQL-файла, а API пишет безопасные тип/SQLSTATE без исходного exception. Логи nginx stderr также проходят allowlist до записи. Loki/Tempo retention — 72 часа; app/spool/Alloy logs и Docker logs ротируются. Ограничения copy-truncate, burst между проверками и best-effort delivery описаны в [инструкции](observability.md).

Защищённые JSON API Analyst Lab требуют короткоживущий непрозрачный Bearer. Cookie используется для явного refresh, HTML navigation и оговорённых binary media GET/HEAD; cookie-only JSON получает 401. Access живёт до 15 минут, parent — абсолютные 7 дней, роли/отзыв проверяются свежим PostgreSQL JOIN. Токен браузера хранится только в памяти. Logout отзывает parent и access даже у API-клиента без cookie. Guest capabilities отделены от account Bearer; scoped guest HTML handshake сохраняет анонимное прохождение candidate и требует staff для observer. Очередь изменения ответа/оценки закрепляет прежнего автора и не переносится на другой аккаунт после смены cookie.

Миграция 008 добавляет только account access tokens и индексы/связи. Пароли, исходные задания и ответы не пересоздаются. Схемы 001–007 не переписывались; runtime grants для новой таблицы выданы явно. Перед переключением сохранён приватный dump `.local/backups/pre-bearer-cutover-20261208T121840Z.dump`. Никакого восстановления старого полного dump поверх новых пользовательских записей не выполнялось.

## Проверки

Полный Python-набор `backend/tests` + `backend/tools/tests`: **545 passed, 0 failed, 0 errors, 0 skipped**, 85,86 секунды. Включены реальные storage/AV/HLS и все девять HLS source/ACL cases, ранее остановленные недостатком свободного диска. Полный JavaScript-набор: **502 passed, 0 failed, 0 skipped**; 98 модулей прошли syntax check. SDK/actor/guest unit-наборы входят в соответствующие проверки и не прибавляются повторно к итоговым числам.

Независимый QA завершил **15 свежих post-reboot браузерных проверок**, **3 проверки Grafana** с настоящим переходом Loki→Tempo и **3 проверки native media после ротации**. Это отдельные области, их не складывают с полными кодовыми наборами. Реальная операция frontend→API→PostgreSQL дала шесть spans с правильными parent IDs и четыре корректных JSON-потока Loki. Проверены privacy canaries в raw logs/Loki/Tempo, роли/гостевые границы, смена аккаунта, отказ collector без потери ввода, persistent positions и CLI log viewer/SIGINT.

**Приёмка завершена. 08.12.2026 в 17:59 МСК все 18 исходных бизнес-таблиц активной установки совпали с baseline по числу строк и SHA256 полного содержимого**, включая аккаунты, исходные задания, config/state/history и прогресс. Все собственные media/public refs, точные S3 versions/delete markers и тестовые схемы очищены по зафиксированным UUID. Старые 15 private file hashes отдельной установки 8080 совпали; её PostgreSQL после reboot не запускался, поэтому нового post-reboot SQL-сравнения старых 18 таблиц нет. Последняя проверка до reboot показывала точное совпадение. Приложение 8088 (detached PID 18851), Grafana/Loki/Tempo/native Alloy оставлены работающими. Секретные значения отсутствуют в проверенных 2210 публичных текстовых файлах и runtime logs, private settings/credentials — 0600.

[Итоговый QA-отчёт](observability-qa.md) · [Машинная приёмка](../.sites-runtime/observability-qa/final-acceptance.json).

## Ротация служебного ключа

Во время QA один служебный nginx→API relay key оказался в выводе инструмента. Заменено только поле `MEDIA_RELAY_TOKEN` собственного профиля; API/worker и private nginx render загружены с новым единственным значением. Пользовательские пароли, родительские сессии, room capabilities и вход Grafana не ротировались. Тот же действительный Bearer после reload дал 200, та же cookie выполнила refresh 200. Случайный неверный relay получил 404, новый — internal 200, настоящий nginx вернул PDF 200; повторная native browser проверка документа/HLS после ротации — 3/3 без ошибок.

Значения ключей не включены в отчёт, только хеши и статусы в приватном `.sites-runtime/observability/relay-rotation.json`. Исходный раскрытый ключ после прерывания первого helper не сохранился в RAM; отдельный запрос именно с ним не выполнялся. Отзыв обеспечен однополевой заменой и проверкой единственного нового значения в реальных процессах и render, без fallback на прежний ключ. Проверен отказ случайного неверного значения. Для дополнительного proof старый ключ не восстанавливался из chat/tool output и не искался по посторонним секретным файлам.

При первом start после stop зафиксирован ненулевой выход; stderr первого helper не был сохранён, причина не установлена. Повторный start с тем же новым конфигом восстановил приложение. Открытый эксплуатационный пункт — улучшить сохранение причины отказа и диагностику restart; гипотеза TIME_WAIT не объявляется установленной причиной. Дополнительный product patch и повтор полного набора тестов ради конфигурационной ротации не выполнялись.

## Согласованная очистка диска

После отдельного ответа пользователя «Удалить только этот кэш Docker» удалены ровно **598 ID** неиспользуемого/unshared build-cache локального builder desktop-linux: **16 304 302 821 байт** по BuildKit, оставшийся cache — 0. Scoped ID-фильтр исключал новые записи. Images, containers и volumes остались теми же, опциональный образ Docker Alloy сохранён. Другие package caches, рабочие копии, БД, S3, backups, credentials и QA evidence не удалялись этой операцией.

После отложенного освобождения Docker VM на host зафиксировано **35 974 569 984 байт** свободного места; все восемь проверяемых endpoints оставались готовы. Это замер в момент операции, а не постоянная гарантия свободного объёма. Приватный исходный список: `.local/observability/cleanup-cache-inventory.json`; полный отчёт с точными ID/командами/тремя проходами: `.local/observability/cleanup-cache-operation.json` (`0600`). Age-фильтр первого прохода удержал родителей после обновления их LastUsed во время GC; продолжение сохранило тот же approved ID set, inactive/unshared guards и все прочие exclusions.

## Ограничения и остаток

Согласованный функциональный объём AL-005 и AL-006 завершён; мобильная адаптация исключена по запросу пользователя. Расширение курса/новый контент, автоматическая оценка, дополнительные отчёты, production TLS/внешний корпоративный SSO, off-host backups, метрики/алерты и отказоустойчивость требуют отдельного объёма. Мониторинг — локальный контур, не production observability SLA; полная нагрузка и core Compose runtime не проверены. Текущий Bearer не является OAuth/OIDC; generic 401 пока не добавляет WWW-Authenticate challenge (явное logout-исключение описано отдельно в API guide). Первая смена collector имеет намеренный cutoff истории; доставка и copy-truncate не exactly once.

[Текущий бэклог](backlog.md), [полный guide мониторинга](observability.md), [Bearer и гостевые исключения](api-bearer-auth.md), [терминальные логи](local-run-logs.md), [историческая production-ревизия с текущим дополнением](production-readiness-review.md).

# QA трёх технических доработок

Проверено 8 декабря 2026 года на localhost, без ngrok: безопасный `WWW-Authenticate` для 401, диагностика нативного запуска и настоящий полный Compose-контур. Аккаунты и ответы основной установки сохранены. Функциональная приёмка завершена; собственные QA-данные после отдельного согласия пользователя удалены строго по утверждённому списку.

## Проверенные контуры

| Контур | Адрес | Учётные данные |
| --- | --- | --- |
| Основной нативный | http://127.0.0.1:8088/learning | `.local/demo-credentials.md`, прежние значения |
| Свежий Docker | http://localhost:8180/learning | `.local/core-compose/uat/demo-credentials.md`, отдельные demo-аккаунты |
| Восстановленная Docker-копия | http://localhost:8181/learning | Те же аккаунты и пароли, что в основном нативном |
| Существующая Grafana | http://127.0.0.1:3300 | `.local/observability/grafana-credentials.md` |

Значения секретов в этот документ не включены. Контуры 8180 и 8181 используют разные базы; для одновременного входа в них нужны отдельные браузерные профили/приватные контексты: cookie не привязаны к порту. Нативный стенд использует другой hostname (`127.0.0.1`). Старый 8080 не запускался.

## Кодовые проверки

Окончательный полный Python-прогон: **576 passed, 0 failed, 0 errors, 0 skipped**, 95,31 секунды, одно предупреждение зависимости. Область — `backend/tests` и `backend/tools/tests`, включая реальные PostgreSQL/MinIO/ClamAV/FFmpeg, собственную read-only HLS source fixture для девяти ACL-сценариев, новые HTTP и диагностику запуска.

[Итог полного прогона](../.sites-runtime/technical-qa/full-python-final.json). Полный журнал хранится приватно: `.local/technical-qa/full-python-final.log`, mode 0600. Явный test DSN указывал только на тестовую БД 55542; реальные bytes прошли upload→AV→HLS, готовые флаги не подставлялись. После прогона удалены только девять собственных S3 versions и одна своя тестовая схема.

Независимые 10 HTTP cases, четыре OS-process fault cases и targeted-прогоны входят в 576, их нельзя прибавлять к полному числу. Промежуточный полный прогон дал 574 passed / 1 failed: собственная schema-fault fixture зависела от окружения соседних тестов и получала ValueError до проверки схемы. Фикстура получила явные Settings/model settings; повторная проверка порядка и окончательный полный прогон выше прошли.

Frontend JS не изменялся: прежние 502 JavaScript-теста относятся к предыдущей проверке и здесь не объявляются новым прогоном. Вместо повторения неизменённого набора выполнены реальные browser/container проверки ниже.

## 401 и диагностика запуска

На 401 добавляется один безопасный Bearer challenge с фиксированным realm; поддерживается прежний явный `Bearer` у session-control отказа. Basic, произвольные атрибуты/token/error_description из нестандартного ответа не сохраняются. No-store и существующий Vary сохранены; 200/403/404 не получают challenge.

Через реальный nginx каждого контура проверены три роли: cookie-only и неверный Bearer дают 401 без fallback; студент получает 403 на административный API; Origin и строгие фильтры отвергают неверный ввод. Дублированный Authorization отклоняется nginx кодом 400, а на прямой API-границе — 401 с одним challenge. Это разные уровни отказа, их статусы не подменялись в отчёте.

Нативный запуск реально переведён с прежнего launcher 18851 на wrapper v2 25554. **Тот же Bearer после restart дал 200; та же parent cookie успешно выполнила refresh и не была заменена.** Собственная проверочная сессия затем закрыта. API, worker, nginx и shared model восстановились; PostgreSQL/Redis/MinIO и native Alloy сохранили свои идентичности.

Реальные собственные fixture-процессы проверили занятый порт, child crash с exit code, timeout с сохранением управляемого PID, позднюю готовность без дубля процесса, два конкурирующих CLI и отказ сигналить неподходящему живому PID. Реальная неправильная PostgreSQL-схема вызвала диагностируемый startup failure. Закрытый capture сохранил код/класс/стадию, не SQL, пароль или DSN. `launcher.log` ограничен 256 KiB с двумя резервными файлами; `last-start.json` и `runner-exit.json` доступны после завершения child.

Историческая причина прежнего start refusal остаётся неизвестной: старого stderr не было. Новая диагностика проверена воспроизводимыми отказами; неизвестная историческая причина не объявляется установленной.

[Диагностика запуска](native-startup-diagnostics.md) · [Непрерывность сессии](../.sites-runtime/technical-qa/session-continuity.json) · [Нативный HTTP](../.sites-runtime/technical-qa/native-http-probe.json).

## Реальный полный Compose

Свежий проект `analyst-core-uat-e90abe06` собран и поднят с отдельными volumes, secret-файлами 0600 и новым набором credentials. Реально запущены восемь core-компонентов: PostgreSQL, Redis, API, MinIO, storage-init, ClamAV/freshclam, media-worker и nginx. Storage-init завершился с exit 0; долгоживущие сервисы проверены по readiness, worker — по process state и настоящему выполненному job. Это runtime-проверка, не только `compose config`.

Все опубликованные порты — loopback. У nginx и model bridge нет DB/S3 credentials; нативные инфраструктурные секреты не импортированы в container env или image metadata. Runtime DB role не superuser, не создаёт роли/БД и не имеет CREATE в public schema. Реальные clamd и freshclam работают. Проведены canary-проверки настоящих PostgreSQL invalid-cast/unique ошибок и nginx body-buffer stderr: закрытые значения не найдены в Docker logs; SQL statements/parameters не экспортируются.

Реальный скрытый Chrome: **12/12** проверок свежего контура — три роли, statistics/role UI/theme/logout и шесть teacher shell, без page errors и ошибок static assets. [Browser report](../.sites-runtime/technical-qa/core-ui-fresh/report.json).

Upload PDF и 1-секундного видео прошёл через настоящий API/S3, Docker ClamAV и worker. EICAR отклонён; anonymous, student upload, неверный Origin и просмотр после unpublish проверены отрицательно. Chrome выполнил **3/3** media-проверки: PDF native cookie 200 с точным hash; HLS master/variant/segment 200/206 и реальное воспроизведение (`currentTime=0.2397`, `readyState=4`, 640×360). JSON metadata использует Bearer; native binary — отдельную cookie ACL.

Изначальная Docker HLS-проба обнаружила настоящую Linux-проблему: неограниченный входной decoder thread pool не укладывался в AS 1 GiB. Добавлен `-threads 2` **перед** `-i`; encoder threads 2/filter threads 1, AS/RSS/time/disk guards сохранены. Новая загрузка в перестроенный Docker worker успешно прошла весь путь. На нативном worker дополнительный restart не требовался: helper запускается новым `python -m app.media.transcode` на каждый job.

[Core media](../.sites-runtime/technical-qa/core-media/report.json) · [Изоляция](../.sites-runtime/technical-qa/core-isolation.json) · [Privacy Docker logs](../.sites-runtime/technical-qa/core-log-privacy.json).

## Сохранение и полный restart

Перед действиями сняты свежий снимок 18 нативных таблиц и custom pg_dump 18.7, mode 0600. Дамп восстановлен только в отдельную `analyst_copy`, с runtime grants и ledger 001–008. **Все 18 таблиц копии совпали по числу строк и SHA256 полного содержимого до browser-проверок и после них/restart.** Два независимых browser context вошли прежними credentials, прочитали сохранённый ответ с тем же SHA256, не получили private assessment; второй вход не отозвал первый. Presence/answer mutations в исходной работе не отправлялись.

Выполнен настоящий whole-core stop/start через поддерживаемую команду, с сохранением volumes и секретов. Default core проверен отдельно от model opt-in. После restart тот же Bearer дал 200, та же cookie — refresh 200; PDF/master/variant/segment совпали по SHA. Все 18 fresh business tables, включая тогда ещё сохранённые QA materials, совпали через этот restart.

После отдельного согласия пользователя удалены только утверждённые четыре QA media, один урок, четыре jobs, пять renditions, одна Customer practice с одной history и семь точных S3 versions. Guard проверил UUID/references/снимок; 19 незатронутых rowsets совпали до/после очистки, для 11 известных object keys нет оставшихся versions/markers. Users, roles и quota tables не удалялись. Полного исторического SHA-снимка fresh seed до появления QA materials не было: его точное «восстановление» не выдумывается. Проверены незатронутые rowsets непосредственно вокруг cleanup, оставшиеся seed UUID/роли/счётчики и отсутствие согласованных QA refs.

Финально: **18 нативных таблиц и все 20 critical private hashes/modes совпадают с baseline; 18 copy-таблиц совпадают с оригинальным дампом.** У старого остановленного проекта совпадают 15 private hashes/modes; свежего SQL-сравнения старой БД нет, она не запускалась. Основной 8088, Grafana/Loki/Tempo/native Alloy и новые контуры оставлены работающими.

[Нативная сохранность](../.sites-runtime/technical-qa/native-preservation.json) · [Копия](../.sites-runtime/technical-qa/compose-copy-preservation.json) · [Два устройства](../.sites-runtime/technical-qa/core-copy-progress/report.json) · [Whole-core persistence](../.sites-runtime/technical-qa/core-restart-persistence.json) · [Очистка](../.sites-runtime/technical-qa/core-cleanup.json) · [Оставшиеся fresh data](../.sites-runtime/technical-qa/core-fresh-final.json).

## Optional local model и границы

После default-core приёмки отдельно включён optional local-model profile. Он использует существующую Ollama/Qwen на этом Mac через фиксированный bridge в API network namespace; API сохраняет literal-loopback endpoint. Новые веса не скачивались. Настоящий authenticated Customer request дал 200 за 8121 ms, Ollama `qwen3:4b-instruct` вернула непустой ответ, сохранение дало 200. В доказательстве сохранены только длина и SHA ответа; собственная practice затем удалена по согласованному списку.

Bridge реально слушает только `127.0.0.1:11434`, не публикуется на host, не получает DB/S3 secrets. `/api/tags` работает; query/неразрешённые пути/скачивание моделей отклоняются 404, неверное тело — 400, превышение лимита — 413, canary отсутствует в logs. [Model proof](../.sites-runtime/technical-qa/core-model.json) · [Независимый bridge QA](../.sites-runtime/technical-qa/model-bridge-qa.json).

Default core без этого optional profile не обещает работающий AI: нужны существующая host Ollama и установленная модель. Проверена Docker Desktop среда Mac; отдельный deployment на другом host/production TLS/длительная нагрузка здесь не проверялись. Native Grafana продолжает наблюдать нативный контур; автоматический импорт Docker core logs в неё в этой задаче не заявляется. Все три запрошенные технические задачи закрыты.

# Полный локальный Docker Compose

Проверено 08.12.2026 на Docker Desktop/macOS ARM64: настоящий build и запуск всех восьми core-сервисов, вход трёх ролей, PostgreSQL 001–008, загрузка документов, ClamAV, HLS и сохранность после полного stop/start. Это отдельный контур; нативная установка на 8088 и Grafana не переключаются на Docker. [Итог выпуска](technical-release.md) · [Независимый QA](technical-qa.md).

## Уже работающие адреса

| Контур | Адрес | Приватный файл входа |
| --- | --- | --- |
| Основной нативный | http://127.0.0.1:8088/learning | `.local/demo-credentials.md` |
| Свежий Docker `uat` | http://localhost:8180/learning | `.local/core-compose/uat/demo-credentials.md` |
| Docker-копия сохранённых аккаунтов и ответа | http://localhost:8181/learning | `.local/demo-credentials.md`, прежние значения |
| Grafana существующего мониторинга | http://127.0.0.1:3300 | `.local/observability/grafana-credentials.md` |
| MinIO нового Docker-контура | http://localhost:9100, консоль http://localhost:9101 | private `compose.env`; не выводить его содержимое |

У свежего и скопированного Docker-контуров разные базы и пароли. Cookie не привязаны к порту: для одновременной проверки 8180 и 8181 используйте отдельные браузерные профили или приватные контексты. Нативный контур использует другой hostname. Базы и файлы между контурами автоматически не синхронизируются.

## Команды текущего профиля

В терминале перейдите в корень проекта:

```bash
cd /Users/ilyagorbunov/Documents/analyst-lab
npm run compose:status
npm run compose:logs
```

`compose:logs` показывает последние 30 строк и продолжает читать логи; Ctrl+C закрывает только просмотр. Управление восемью core-сервисами и уже настроенной копией:

```bash
npm run compose:start
npm run compose:restart
npm run compose:stop
```

Команды сохраняют тома, аккаунты, ответы и ключи. Они ограничены собственным Compose project, не управляют native 8088, прежним 8080 или Grafana. В текущем профиле включён optional local-model; `start`/`restart` сохраняют этот выбор. Смотрите состояние через `status`: `start` может пересоздать sidecar, чтобы присоединить его к текущему сетевому пространству API, и прервать выполняющийся запрос модели.

Для явного выбора профиля к любой команде добавьте `-- --profile uat`, например `npm run compose:status -- --profile uat`. Приватный `.local/core-compose/uat/copy.override.yaml` автоматически подключает существующую копию `api-copy`/`nginx-copy`; отдельного `copy` action нет. Он не создаётся обычным fresh setup. На подготовленном стенде копия работает на 8181.

## Воспроизводимая новая установка

Нужны работающий Docker Desktop с Compose v2, Node.js и uv для локального управляющего инструмента. Первичная сборка загружает закреплённые зависимости и образы; не запускайте два профиля на одинаковых портах. Из корня проекта:

```bash
npm run compose:setup
npm run compose:build
npm run compose:start
# Только для явной тестовой установки, не обычного production up:
npm run compose:demo
```

`setup` создаёт случайные отдельные ключи и ownership manifest, mode 0600 в каталоге 0700. Повторный setup не заменяет существующие ключи. `demo` использует явный seed: три роли, учебный курс, группа и два домашних задания. Пароли записываются только в `.local/core-compose/uat/demo-credentials.md` и `.json`; имеющиеся аккаунты не сбрасываются. Обычный start не создаёт demo-аккаунты. Не публикуйте `.local/` и не передавайте пароль в аргументе командной строки.

В образ включён интерактивный bootstrap первого администратора. Для текущего project вместо demo можно выполнить:

```bash
docker compose --project-name analyst-core-uat-e90abe06   --env-file .local/core-compose/uat/compose.env   -f configs/compose.yml exec api   /app/backend/.venv/bin/python backend/tools/bootstrap_admin.py   --email admin@example.test --name Administrator
```

Пароль вводится скрыто; существующую учётную запись эта команда не изменяет. Для другой установки берите её project name из `compose:status`, не подставляйте текущий project вслепую.

## Сервисы, хранение и границы

Восемь core-сервисов: `postgres`, `redis`, `api`, `minio`, `storage-init`, `clamav`, `media-worker`, `nginx`. `storage-init` штатно завершается с кодом 0. ClamAV image запускает clamd и FreshClam. Worker проверен настоящими заданиями; отсутствие healthcheck у worker не подменяется обещанием его готовности. API/worker используют среду, установленную uv из lock; read-only контейнер выполняет её Python напрямую.

Снаружи доступны только loopback nginx/MinIO. PostgreSQL, Redis, API и ClamAV не публикуются на хост. Runtime PostgreSQL использует ограниченную роль; owner не передаётся API. Init применяет 001–008 и grants только на пустом томе. Для существующей базы нужна отдельная maintenance-миграция, а не удаление тома. MinIO root есть только у MinIO/storage-init; API/worker получают scoped app credentials. Relay token появляется в закрытом runtime nginx, не в build layer.

Аккаунты, работы и очередь медиа сохраняются в PostgreSQL, объекты — в MinIO, определения AV — в отдельном томе. Redis — восстанавливаемый кэш. Stop/restart не удаляют volumes; инструмент не предоставляет reset/prune/down-v. Собственная копия `analyst_copy` восстановлена из проверенного дампа, её 18 бизнес-таблиц совпадают с оригиналом; она использует только отдельное Docker-хранилище, без подключения к native S3. Это проверочная копия, не автоматический план миграции.

Docker logs ограничены 10 MiB × 3 на сервис. nginx stderr санитизируется до записи Docker engine; URI query, тела и auth headers не журналируются. PostgreSQL подавляет SQL и raw error values до записи; тип/SQLSTATE диагностируются безопасно через API. Логи Docker не подключались автоматически к существующей Grafana: для них используйте `compose:logs`; native monitoring продолжает работать отдельно.

Настоящий Linux HLS исправлен без снятия лимитов: decoder `-threads 2` задаётся до входа, encoder/filter остаются ограничены; Docker wrapper ограничивает glibc arenas. AS/RSS 1 GiB, CPU/time/disk guards сохранены. Реальный новый upload прошёл AV→HLS→воспроизведение, EICAR отклонён. Размер свободного места должен оставаться выше порога MinIO; volume/cache cleanup не выполняется командами запуска.

## Optional Customer Lab с уже установленной моделью

На проверенном Mac существующая Ollama слушает 127.0.0.1:11434 и использует сохранённую Qwen3 4B Instruct. Новые веса не скачивались. Явное включение/выключение:

```bash
npm run compose:start -- --model
npm run compose:start -- --no-model
```

Override `configs/compose.local-model.yml` только при opt-in добавляет API frontplane. Sidecar `local-model` разделяет network namespace API, слушает лишь 127.0.0.1:11434 внутри него и передаёт только GET `/api/tags` и POST `/api/chat` фиксированной `host.docker.internal:11434`. Нет произвольного destination, redirect/proxy-env или внешнего порта; заданы лимиты размера, два запроса и timeout 40 секунд. Основная SSRF-проверка API с literal-loopback остаётся прежней. После пересоздания API helper пересоздаёт sidecar для актуального namespace.

Default core без этого optional override остаётся с внутренним API network; Customer Lab тогда требует отдельно настроенного inference-сервиса и может сообщать о недоступности модели. Реальная optional-проверка прошла через обычную student practice/Customer API и сохранение ответа: 200, около 8,1 секунды, 94 символа ответа. Это не автоматическое оценивание решений.

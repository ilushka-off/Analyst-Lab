# Локальный запуск и просмотр логов

Проект: `/Users/ilyagorbunov/Documents/analyst-lab`. Это отдельная установка из архива, а не переезд прежних приватных данных. Исторический стенд `http://localhost:8080` — отдельная установка; её аккаунты, ответы и ключи не копировались и не менялись. После перезагрузки его не запускают автоматически командами нового профиля.

## Адреса и вход

Новый учебный раздел: **http://127.0.0.1:8088/learning**. Входы администратора, преподавателя и курсанта: `.local/demo-credentials.md`; случайные пароли и JSON имеют права `0600`. Консоль MinIO: `http://127.0.0.1:9029`, приватные подключения — `.local/connection-credentials.md`.

| Сервис | Адрес |
| --- | --- |
| nginx / сайт | `127.0.0.1:8088` |
| FastAPI | `127.0.0.1:3008` |
| PostgreSQL | `127.0.0.1:55542` |
| Redis | `127.0.0.1:56489` |
| MinIO S3 / console | `127.0.0.1:9028` / `9029` |
| ClamAV | приватный Unix socket в каталоге данных профиля |
| Ollama / Qwen3 | **общий установленный** `127.0.0.1:11434`, веса не скачивались |

Установка `uat`, UUID `e90abe06238b4481bfbac7f4e8d2f59a`; постоянные данные: `~/Library/Application Support/AnalystLab/e90abe06238b`. Порт модели 11438 из первоначального шаблона не используется: в приватном `installation.json` явно выбран уже установленный inference-сервис 11434. Остальные данные и доступы у профиля собственные. `local:status` и doctor показывают общий endpoint модели и её готовность.

## Команды

Из корня проекта:

```bash
cd /Users/ilyagorbunov/Documents/analyst-lab
npm run local:status
npm run local:start
npm run logs
```

`local:start` запускает приложение отдельно от терминала; команда возвращается после готовности. Повторный start не создаёт дубликаты. `local:status` только читает процессы и loopback readiness. Закрытие окна с логами не выключает приложение.

```bash
npm run local:stop
npm run local:restart
```

Stop штатно завершает **только свой** launcher/nginx/API/media worker. Проверяются installation UUID, PID, время создания процесса, cwd и путь скрипта. PID, занятый чужим процессом, не завершается. PostgreSQL, Redis, MinIO, ClamAV/updater и общая Ollama сохраняются для повторного запуска; stop не удаляет данные и не вращает секреты. Системная автозагрузка не добавлялась.

Для foreground-запуска вместо фонового launcher сначала выполните `npm run local:stop`, затем `npm start`; Ctrl+C завершает foreground-приложение. Не запускайте одновременно два launcher на одних портах. Для раздельных файлов при foreground можно явно выбрать `ANALYST_SERVICE_LOGS=1 npm start`.

## Логи в одном окне и по сервисам

```bash
npm run logs                       # всё, последние 20 строк и live follow
npm run logs -- nginx              # HTTP method/path/status/bytes/duration
npm run logs -- api                 # runtime/errors; HTTP-запросы — в nginx
npm run logs -- worker
npm run logs -- postgres
npm run logs -- redis
npm run logs -- minio
npm run logs -- clamav
npm run logs -- freshclam
npm run logs -- updater
npm run logs -- model              # общий Ollama, только чтение
npm run logs -- launcher
npm run logs -- all --once --lines 5
npm run logs -- all --list          # точные пути и отсутствующие пока файлы
```

Ctrl+C останавливает **только просмотрщик**. Файлы, которые ещё не созданы, отмечаются `waiting`; follow продолжает ждать. Все строки имеют префикс сервиса. Известные приватные значения и credential-URI маскируются перед показом; управляющие terminal-последовательности удаляются. Незавершённые начальные/чрезмерно длинные строки пропускаются целиком, UTF-8 границы сохраняются. Просмотрщик не записывает агрегированный дамп логов.

API и worker не получают дополнительных debug/body-логов. nginx пишет method, `$uri` без query, status, bytes и duration; Authorization, Cookie и тело запроса не добавлялись. Proxy-процессы получают минимальный allowlist окружения; DB/Redis/S3 ключи им не передаются. Renderer получает только необходимый внутренний relay token дополнительно к минимальному окружению. Это локальные диагностические журналы, а не внедрение metrics/tracing/alerts.

## Файлы

В проекте `.local/runtime/`: `launcher.log`, `api.log`, `worker.log`, `nginx.log`; ownership процесса — `launcher.json` (0600). API/worker/nginx ограничены 10 МиБ на файл с тремя предыдущими файлами (`.1`–`.3`), максимум 40 МиБ на сервис. Секреты из окружения маскируются до записи. Launcher пишет только сообщения запуска; его предыдущий журнал сохраняется при повторном старте, если размер превысил 10 МиБ.

В постоянном каталоге профиля:

- `postgres/postgres.log`;
- `redis/redis.log`;
- `minio/minio.log`;
- `clamav/clamd.log`, `clamd-process.log`, `freshclam.log`;
- `clamav/updater-process.log`, `updater-state.json`.

Общий Ollama: `~/Library/Application Support/Analyst Lab/ollama/server.log`. Это единственный общий сервис и журнал; команды start/stop профиля не завершают его. Политики и размеры прежних daemon-логов глобально не перенастраивались.

## Проверка и сохранность

```bash
node scripts/uv-run.mjs python backend/tools/doctor.py --configured
npm run local:status
```

Используются Python 3.14 и uv 0.13.13 с собственным `backend/.venv`, PostgreSQL 18.7, Redis, nginx, MinIO, ClamAV и HLS worker. Миграции 001–007 проверяются по checksum. Первый bootstrap создал только новые demo-данные. Повторный init или seed для обычного старта не нужен.

Перед перезапуском QA сохраняет реальный ответ нового курсанта и сравнивает исходные business-таблицы, приватные файлы и фоновые процессы. Доказательства — `.sites-runtime/local-startup` и независимый отчёт запуска. Прежний :8080 проверяется отдельно на точную сохранность.

## Grafana и трассы

Для Loki/Tempo и Grafana используйте [отдельную инструкцию](observability.md). `npm run observability:start/status/stop/logs` — четыре отдельных aliases (например `npm run observability:status`); они управляют только контуром мониторинга. Текущие JSON API используют [Bearer](api-bearer-auth.md); файл входа в Grafana `.local/observability/grafana-credentials.md` не относится к API-учётной записи.

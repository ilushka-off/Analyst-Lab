# Установка Analyst Lab с uv и отдельным локальным профилем

Основной путь для macOS — нативный запуск через nginx на loopback, без ngrok. Архив содержит исходники, готовый frontend, `package-lock.json`, `backend/pyproject.toml` и настоящий `backend/uv.lock`. Он не содержит баз, пользовательских файлов, моделей, антивирусных определений, ключей, паролей, `.local` и Python-окружений.

## Что устанавливается

Python **3.14**, uv **0.13.13**, Node.js **22.13+**, PostgreSQL **18+** со встроенной collation `pg_unicode_fast`, Redis, nginx. Для полного контура уроков также нужны MinIO/mc, FFmpeg/ffprobe и ClamAV: `clamd`, `clamscan`, `sigtool`, `freshclam`. На Mac поддерживаются стандартные Homebrew-пути PostgreSQL 18, nginx, Redis, FFmpeg и ClamAV; иные пути добавьте в `PATH`. Installer проверяет наличие программ и отказывает до создания сервисов при отсутствии обязательной программы. Он не устанавливает Homebrew, Docker Desktop или гигабайты моделей автоматически.

uv управляет собственным виртуальным окружением. Отдельно создавать или активировать venv и запускать pip больше не нужно. Единственный источник Python-зависимостей — `pyproject.toml` и `uv.lock`: 35 прежних версий сохранены, добавлены `tzdata==2026.6` и Windows-only `colorama==0.4.6`. `requirements.lock` оставлен как генерируемый совместимый экспорт, а не второй способ установки.

Установите закреплённый uv из [официальной инструкции Astral](https://docs.astral.sh/uv/getting-started/installation/). Можно сначала сохранить и просмотреть installer:

```bash
curl -LsSf https://astral.sh/uv/0.13.13/install.sh -o /tmp/analyst-install-uv.sh
less /tmp/analyst-install-uv.sh
sh /tmp/analyst-install-uv.sh
export PATH="$HOME/.local/bin:$PATH"
uv --version
```

Исполняемый файл остаётся в постоянном `~/.local/bin`, вне временной папки проекта. Если Python 3.14 ещё отсутствует, установите его отдельно, например `uv python install 3.14`. Bootstrap сам Python не скачивает и ясно отказывает, если подходящий interpreter недоступен. Подробнее: [проекты uv](https://docs.astral.sh/uv/guides/projects/), [параметры CLI](https://docs.astral.sh/uv/reference/cli/).

MinIO/mc можно предоставить готовыми доверенными исполняемыми файлами. Закреплённая сборка официальных исходников описана в `configs/storage/Dockerfile`: Go 1.26.5, MinIO `v0.0.0-20260212201848-7aac2a2c5b7c`, mc `v0.0.0-20251106162529-77f82e18b540`. ZIP не поставляет нативные бинарные файлы. Существующие системные программы и общий кэш uv допустимы; конфигурацию или пароли другой установки читать не требуется.

## Новая установка из ZIP

Распакуйте архив в новую папку. Все команды ниже выполняются из её корня. Готовая статика и браузерные библиотеки уже включены. Node нужен launcher и nginx renderer; для готового UAT-запуска устанавливать npm-пакеты не требуется. `npm ci` нужен разработчику для тестов, обновления vendor-библиотек и инструментов разработки.

```bash
node scripts/setup-local.mjs --profile uat \
  --minio-binary /absolute/path/to/minio \
  --mc-binary /absolute/path/to/mc \
  --clamav-database /absolute/path/to/signed-cvd-directory \
  --demo
node scripts/uv-run.mjs python backend/tools/doctor.py --configured
npm start
```

Папка определений должна содержать официальные подписанные `main.cvd`, `daily.cvd`, `bytecode.cvd`. Они копируются в профиль, заново проверяются `sigtool` и ClamAV, а daily обязана быть свежей — не старше семи суток. Неподписанные CLD не принимаются. Вместо `--clamav-database` можно явно выбрать `--download-av`: скачивание официальных определений зависит от сети и cooldown CDN. При временной недоступности обновления файлы не публикуются без проверки. Не копируйте чужие `services.json` или `media-services.json`.

Адрес новой установки: **http://127.0.0.1:8088/learning**. По умолчанию используются API 3008, PostgreSQL 55542, Redis 56489, MinIO 9028, console 9029, необязательная модель 11438. Все сервисы слушают loopback. `PUBLIC_ORIGIN` закреплён в профиле. У текущего основного стенда другой hostname — `http://localhost:8080`, поэтому его cookie не заменяются новой установкой. Cookie не изолируются портом: для нескольких одновременных UAT-профилей на `127.0.0.1` используйте отдельные профили браузера.

Для своих портов и короткого пути данных укажите все настройки при первом запуске:

```bash
node scripts/setup-local.mjs --profile uat-second \
  --data-dir /private/tmp/analyst-uat-data \
  --http-port 8188 --api-port 3018 \
  --postgres-port 55538 --redis-port 56438 \
  --minio-port 9038 --minio-console-port 9039 --model-port 11448 \
  --minio-binary /absolute/path/to/minio --mc-binary /absolute/path/to/mc \
  --clamav-database /absolute/path/to/signed-cvd-directory --demo
```

По умолчанию постоянные данные лежат в `~/Library/Application Support/AnalystLab/<12 hex>`. Полный installation UUID, пути, порты и origin сохраняются в приватном `.local/installation.json`. Длина пути Unix socket проверяется до запуска. Повторный bootstrap требует те же profile/порты/путь и использует сохранённые ключи; занятые чужими процессами порты и непустой каталог без manifest не переиспользуются. Для другого профиля распакуйте архив в другую папку. Удаление `.local` не является сбросом данных: без исходного manifest installer откажет восстанавливать владение наугад.

Bootstrap очищает наследуемые DATABASE/Redis/S3/MEDIA, PIP и UV index-настройки, создаёт собственное `backend/.venv` из lock и не следует symlink на прежний venv. Runtime применяет manifest и собственные приватные файлы профиля. У каждого профиля свои PostgreSQL, Redis, MinIO data/ключи/buckets, ClamAV socket/definitions/PID/state и updater. Bootstrap не меняет системный LaunchAgent основного стенда и не добавляет автозагрузку. Ctrl+C завершает frontend proxy/API/worker launcher; PostgreSQL, Redis, MinIO и собственный AV supervisor сохраняются для повторного запуска. Не завершайте процессы других установок по имени.

## Пароли и повторный запуск

`--demo` применяется явно только к пустой базе. Создаются администратор, преподаватель, курсант, курс/тема/группа и два назначенных задания. Случайные пароли записываются **после распаковки** в `.local/demo-credentials.md` и `.local/demo-credentials.json`, права `0600`; соединения PostgreSQL/Redis/MinIO — в `.local/connection-credentials.md`, также `0600`. Эти файлы приватны и не входят в публичный ZIP. Пароли в stdout не выводятся.

Повторный запуск `--demo` не меняет пароли, роли и прогресс. Если marker демоданных уже существует, а файл паролей потерян, installer откажет и предложит восстановить credentials: новый пароль для существующих пользователей молча не создаётся. Обычный повторный запуск — `npm start`; заново инициализировать БД не нужно. Создание собственного первого администратора без demo: `npm run account:bootstrap -- --email admin@example.test --name "Администратор"` — пароль вводится интерактивно.

## Необязательная локальная модель

Ollama и модель не входят в архив. Установите Ollama по [официальной инструкции](https://docs.ollama.com/quickstart), затем используйте **порт этого профиля**:

```bash
OLLAMA_HOST=127.0.0.1:11438 OLLAMA_NO_CLOUD=1 ollama serve
# В другом терминале:
OLLAMA_HOST=127.0.0.1:11438 ollama pull qwen3:4b-instruct
```

Без модели остальные разделы работают; разговор с заказчиком сообщит о недоступности локального сервиса. При изменённом `--model-port` замените порт в этих командах. Launcher новой установки не использует незаметно модель основного стенда на 11434.

## Рабочие команды и существующий стенд

`npm start`, `npm run dev`, `npm run start:api`, `npm run db:upgrade`, `npm run account:bootstrap`, `npm run storage:setup`, `npm run db:import` используют `scripts/uv-run.mjs`. Он находит закреплённый uv в PATH или `~/.local/bin`, выставляет корень проекта как cwd и запускает `uv run --project backend --locked`. `--project` сам по себе меняет выбор проекта, а не cwd: относительные пути инструментов в ручной команде рассчитываются из корня репозитория.

В существующем стенде сохраняются прежние PostgreSQL/MinIO/ClamAV данные и `.local/services.json`. Перед переключением выполняются backup и QA; новая постоянная uv-среда создаётся отдельно от прежнего `venv`, а `.local/uv-environment.json` с приватным полем `path` указывает launcher на неё. Старое окружение можно сохранить для отката. После переключения API, worker и существующий AV LaunchAgent должны использовать новый постоянный interpreter. Обновление уже существующего verified AV job выполняется из основного проекта:

```bash
node scripts/uv-run.mjs python backend/tools/antivirus_updater.py install
node scripts/uv-run.mjs python backend/tools/antivirus_updater.py status
```

Эти команды не нужны clean UAT-профилю. Миграция прежней SQLite — отдельная явная операция `npm run db:import -- --help`, с backup и сверкой по [отчёту миграции](fastapi-migration.md); не запускайте повторную пустую инициализацию на существующих данных.

Проверки: `npm test`, `npm run check`, `uv lock --project backend --check`; Python `npm run test:backend` требует изолированных TEST_DATABASE_URL и REDIS_URL. Обновление совместимого экспорта — `uv export --project backend --locked --all-groups --no-hashes --no-emit-project --format requirements-txt -o backend/requirements.lock`.

## Docker

Dockerfile использует официальный uv 0.13.13 и `uv sync --frozen --no-dev`; runtime выполняет `uv run --frozen --no-sync` без записи зависимостей в read-only контейнер. См. [интеграцию uv с Docker](https://docs.astral.sh/uv/guides/integration/docker/) и [конфигурацию проекта](../configs/README.md). PostgreSQL init включает миграции 001–007 и ограниченную app-роль. На этом Mac Docker daemon недоступен: контейнерный build/run не подтверждён; проверяемый full-stack путь — новая нативная установка. Тяжёлая установка Docker Desktop автоматически не выполняется.

## Остановка, резервная копия и обновление профиля

Для обычной остановки приложения нажмите Ctrl+C в терминале `npm start`: launcher штатно завершает nginx, API и media worker. При повторном `npm start` используются те же данные. Нативные PostgreSQL/Redis/MinIO и собственный AV supervisor сохраняются; не завершайте их общими `killall` и не удаляйте каталог профиля. Перед обновлением остановите приложение и сохраните приватные `.local` и постоянный каталог данных профиля; копирование работающей PostgreSQL data-папки не заменяет `pg_dump`.

Согласованный PostgreSQL backup с паролем только в окружении дочернего процесса, без DSN в argv (из корня установки):

```bash
node scripts/uv-run.mjs python - <<'PY'
import json, os, subprocess
from pathlib import Path
from datetime import datetime, timezone
from urllib.parse import urlsplit, unquote
import sys
sys.path.insert(0, 'backend/tools')
from local_services import binary
settings = json.loads(Path('.local/services.json').read_text())
u = urlsplit(settings['migration_database_url'])
target = Path('.local/backups') / ('manual-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '.dump')
target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
os.close(os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
env = {**os.environ, 'PGHOST': u.hostname, 'PGPORT': str(u.port),
       'PGUSER': unquote(u.username), 'PGPASSWORD': unquote(u.password),
       'PGDATABASE': unquote(u.path.lstrip('/'))}
subprocess.run([binary('pg_dump'), '--format=custom', '--file', str(target)], env=env, check=True)
print('Private backup:', target)
PY
```

Сохраните эту копию, `.local` и MinIO/AV данные приватно вне распаковываемого ZIP. Для восстановления нужен отдельный осознанный `pg_restore` в выбранную пустую БД и проверка данных; installer не восстанавливает и не сбрасывает чужую БД автоматически.

Обновление исходников/готовой статики выполняется с сохранением своих `.local`, data и файлов rollback. Затем из корня:

```bash
uv sync --project backend --locked
npm run db:upgrade
node scripts/uv-run.mjs python backend/tools/doctor.py --configured
npm start
```

`db:upgrade` проверяет checksums уже применённых миграций и добавляет только отсутствующие по порядку. Он не создаёт demo-аккаунтов и не переинициализирует прогресс. Для обычного повторного запуска после обновления достаточно `npm start`. Для прежнего основного стенда с `.local/uv-environment.json` используйте launcher/wrapper, сохраняющий постоянную uv-среду; локальный `uv sync` без этого override не переключает уже работающий сервер.

Для просмотра паролей **только своей** свежей установки откройте `.local/demo-credentials.md` или выполните `cat .local/demo-credentials.md`. Входы: `admin.demo@analyst.local`, `teacher.demo@analyst.local`, `student.demo@analyst.local`; пароли индивидуальны для установки. Соединения — `.local/connection-credentials.md`.

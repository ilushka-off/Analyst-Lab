# Этап 2 — состав stage-поставки и обратимая очистка

8 декабря 2026 года. Этап 1 принят независимым QA; этот этап отделяет developer source от переносимой stage-поставки. Нагрузочные тесты, CVE/scanners и презентация относятся к следующим этапам.

## Что изменено

Удалены только четыре независимо проверенных файла общей величиной **492276 байт**:

| Путь | Причина |
|---|---|
| `configs/nginx/Dockerfile` | Orphan-оболочка с несуществующими `public/deploy`; действующая сборка использует `configs/docker/frontend.Dockerfile` |
| `.DS_Store` | Локальные метаданные Finder |
| `.srl` | Случайный публичный OpenSSL serial; stage использует явный random `-set_serial` |
| `release-manifest.json` | Устаревший generated manifest прежнего UAT ZIP; runtime его не читает |

Перед удалением проверены каждый SHA-256, размер и отсутствие symlink. Exact proposal и операция: `.sites-runtime/stage-cleanup/proposal.json` и `cleanup.json`. Проверенная обратимая копия удаляемых и меняемых исходников — приватный `.local/stage-cleanup/source-backup-manifest.json` и указанный в нём архив (`0600`, 236440 байт). Дополнительные before-копии изменённых operator tools и provenance QA-checker перечислены в source history; исходные backup/restore данные приложения не входят в этот source rollback.

Все `backend/legacy` исходники сохранены ради regression/catalog/migration reference. Framework-часть остаётся архивной и не обещается как работающее deployment. Сохранены тесты, документация, лицензии, весь frontend vendor, browser SQLite/WASM и PostgreSQL/PGlite, Mermaid для прежних ответов, текущие immutable graphs `frontend/dist`, приватные профили, базы, документы, прогресс и uv environments. `.idea` не удалялась. Docker prune, `down -v`, сбросы БД и удаление чужих caches не выполнялись.

## Зависимости и developer-команды

Прямые npm dependencies сокращены **29 → 10**, lock graph — **621 → 178** dependency paths. Убраны 19 неиспользуемых текущим стеком пакетов Next/React/Vinext/Vite/Cloudflare/Drizzle и framework tooling. Девять browser/test libraries и esbuild сохранены. Lock перестроен offline; новых путей или изменённых версий оставшихся пакетов нет. Неиспользуемые override-группы удалены вместе с их framework graph.

`install-ci.mjs`, Linux installer и pnpm wrapper больше не требуют Vinext: общий `verify-node-dependencies.mjs` проверяет точные версии текущего developer graph и esbuild. Старый Worker CLI в legacy helper не объявляется действующим способом запуска. Python graph не сокращался: прямые зависимости имеют реальные imports, `tzdata` нужен для переносимого `zoneinfo`; authoritative source остаётся `pyproject.toml` + `uv.lock`, requirements export сохранён для совместимости.

QA подтвердил offline `install:ci` (153 packages reused, 0 downloaded), **502/502 JS**, syntax check **98 модулей**. Каталог проверен read-only: 16 modules, 328 exercises, 1312 assessments, fingerprint `522af1e826f2f7db7c9ac07f08746ece469f73c37bad202c2af9cb7fe97aaf18`.

Сохранённый `check:classic` приведён к текущему Bearer 401 и теперь поддерживает strict local HTTPS с явным CA:

```bash
CLASSIC_ORIGIN=https://stage.localhost:8443 \
CLASSIC_CA_FILE=.local/stage/local/pki/ca.crt npm run check:classic
```

Проверены 9 положительных сценариев и 3 fail-closed случая; TLS/hostname проверка не выключается.

## Переносимый source/deployment ZIP

Текущий архив: `releases/analyst-lab-stage-source.zip` — **14650298 байт**, **674 файла**.

SHA-256: `9164355e02deda8b99d4e8f122d4d69fa8fc272b77907f1734d4885d5255ed76`.

```bash
# Сборка нового имени: существующий архив не перезаписывается
python3 scripts/package-stage-release.py --out releases/analyst-lab-stage-new.zip
python3 scripts/package-stage-release.py --verify releases/analyst-lab-stage-source.zip
```

Packager использует allowlist и детерминированные порядок, timestamps и modes. Включены frontend source/vendor/licenses, FastAPI source, PostgreSQL migrations, uv lock, точные Docker COPY/Compose bind файлы, stage lifecycle и bounded recovery operator tool, C4 и purpose README. Generated package.json содержит только поддерживаемые stage/build-команды; его npm graph пуст: для stage build не требуется npm install. Backend dependencies устанавливает frozen uv внутри Docker. Base images собираются из включённых Dockerfiles, а не ссылаются на чужие локальные UAT image IDs.

**Не включены** `.env`, `.local`, секреты/аккаунты/CA keys, БД/S3/backup/profile/QA recordings, virtualenv, node_modules, legacy/tests, исторические developer docs, frontend/dist или Docker image exports. Все требуемые browser assets и 13 лицензий остаются. Архив рассчитан на свежую отдельную установку с доступными портами; исходные рабочие данные автоматически не переносятся. Для обновления существующего стенда нужны сохранённые private manifests/volumes и совместимый rollout assets, а не распаковка поверх работающей установки.

Verify проверяет exact member set, canonical paths, regular0644/0755 без links/special bits, SHA/размеры, обязательные UI/backend/vendor/migration entrypoints, отсутствие native/data/key payloads и совпадений с 42 известными актуальными secret values в памяти. Сами значения не выводятся. Отдельно отклонены forged ZIP с удалённым source tree, private suffix, ELF, alias path и FIFO. Это контроль состава и целостности; manifest не заменяет цифровую подпись издателя или CVE-аудит.

## Build context и runtime

`.dockerignore` стал runtime allowlist. В Docker context допускаются только требуемые COPY paths; tests/docs/legacy/private state и caches отсутствуют. Исходные tests/docs сохраняются в репозитории. Текущий `frontend/dist` остаётся источником старых graphs для уже открытых страниц при обычном upgrade; свежий deployment ZIP не включает dist и строит свой текущий graph из source. `frontend/src` и `backend/app` этой очисткой не менялись.

Во время проверки найден узкий lifecycle дефект: standalone restore наследовал image-level Compose project/service labels. Теперь `own_resources()` берёт точные IDs из фактического Compose `ps --all --quiet` и для каждого по-прежнему проверяет project/service/config-hash/container-number/exact working_dir/config_files. Реальный inventory: 16 managed, отдельно одна остановленная restore-копия. Будущие restore-контейнеры очищают inherited Compose labels; существующий restore/volume не менялся. Проверены selector и foreign-label collisions. Неожиданные selected provenance по-прежнему останавливают действие.

Source/package guard subset: **36 passed**. Для ZIP выполнены независимый allowlist/source/COPY/bind/license/secrets review и extracted frontend/CLI checks. Полностью холодная установка другого Mac не заявляется. Cached Docker build/runtime layer acceptance зависит от дискового бюджета: при свободном месте ниже 13 GiB build/pull приостанавливается. До итогового QA этот пункт нельзя считать подтверждённым; фактический результат находится в `.sites-runtime/stage-cleanup/final-acceptance.json`.

## Структура после очистки

```text
frontend/                         # действующий browser source/build/vendor
backend/app/                      # FastAPI modular monolith + media worker
backend/data/                     # catalog и customer scenarios
backend/migrations/               # PostgreSQL 001–008, без новой schema migration
backend/tools/                    # запуск, stage, миграции и operator utilities
backend/tests/, tools/tests/      # developer verification, вне runtime images
backend/legacy/node/              # сохранённый regression/reference archive
configs/docker,nginx,storage/     # действующие image/proxy/S3 builds
configs/stage/                    # standalone TLS/network/log/model/Grafana stage
configs/postgres,redis,clamav/    # init/ACL/scanner configuration
configs/observability/            # общие pinned configs/images
scripts/package-stage-release.py # строгая stage source-поставка
scripts/package-release.py       # прежняя отдельная developer/UAT поставка
scripts/verify-node-dependencies.mjs
scripts/install-ci.*              # developer npm install без framework dependency
scripts/check-classic.mjs         # текущий local HTTP/HTTPS contract checker
releases/                        # generated ZIP, не runtime/build context
.local/                          # private state/data/credentials/backups; вне поставки
.sites-runtime/                  # безопасные evidence/QA outputs; вне поставки
```

Source rollback выполняется по exact private archive manifest с проверкой SHA перед восстановлением каждого изменённого файла; это не restore PostgreSQL или S3. Не подменяйте текущие данные source-архивом. Итоговый cleanup review и QA задают переход к этапу 3; сам этот этап нагрузочные тесты или сканеры не запускал.

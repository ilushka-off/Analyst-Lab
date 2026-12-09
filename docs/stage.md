# Изолированный stage Analyst Lab

8 декабря 2026 года. Этап 1: stage развернут на этом Mac в отдельном Docker Compose project `analyst-stage-a5c30662`. Полная приёмка и доказательства находятся в [stage QA](stage-qa.md); сетевые границы — в [security review](stage-security-review.md). Нагрузочные измерения и сканирование уязвимостей относятся к следующему отдельному этапу и здесь не объявляются завершёнными.

По решению пользователя база, MinIO и Grafana созданы с нуля. Созданы три новые учётные записи: `admin`, `teacher`, `student`. Курсы, уроки, домашние задания, документы, видео, диалоги и прогресс из других установок не переносились. Собственный тестовый контент QA учитывается отдельно в отчёте. Native 8088, прежний Docker 8180, восстановленная копия 8181 и native Grafana 3300 независимы от stage.

## Вход и TLS

| Назначение | Адрес | Внешний доступ |
|---|---|---|
| Приложение | https://stage.localhost:8443/learning | Только loopback этого Mac |
| Upload gateway | https://upload.stage.localhost:9443 | Только POST/OPTIONS bucket `analyst-quarantine` |
| Grafana stage | https://grafana.stage.localhost:7300 | Только loopback, отдельный admin |
| MinIO console | https://minio.stage.localhost:7301 | Только loopback, отдельный storage principal |
| HTTP redirect | http://stage.localhost:8083 | Переводит на app HTTPS |

Все host bindings — `127.0.0.1`. Stage не открыт в Интернет или LAN. PostgreSQL, Redis, S3 API, clamd, Ollama gateway, OTLP, Loki и Tempo не публикуются на хосте. `.localhost` обрабатывается Chromium как loopback; для CLI без такого DNS-поведения используйте явный `--resolve` с сохранением имени TLS.

Пользователь выбрал **CA только файлом**. В Keychain, системное и пользовательское хранилища доверия сертификаты не добавлялись. Обычный браузер поэтому показывает предупреждение о неизвестном issuer. Для stage предусмотрен отдельный Chrome-профиль с pin точного публичного ключа leaf-сертификата:

```bash
npm run stage:browser
npm run stage:browser -- --page grafana
npm run stage:browser -- --page minio
```

Личные профили Chrome не используются. Каталог профиля — `.local/stage/local/browser-profile`, mode `0700`. Launcher сначала проверяет все четыре реальные TLS listeners через CA-файл со strict проверкой цепочки/hostname/SNI/срока и сравнивает каждый DER с локальным leaf, затем вычисляет SHA-256 SPKI и передаёт только `--ignore-certificate-errors-spki-list=<exact leaf pin>`. Общий `--ignore-certificate-errors` не используется. Это выбранный режим локального UI, а не утверждение о публично доверенном PKI. Проверка цепочки, имени/SNI и срока через Python/OpenSSL с CA-файлом фиксируется QA отдельно от UI-проверки с pin.

```bash
curl --cacert .local/stage/local/pki/ca.crt \
  --resolve stage.localhost:8443:127.0.0.1 \
  https://stage.localhost:8443/api/account/config
```

CA действует год, leaf — 30 дней; в leaf заданы SAN четырёх stage-имён, serverAuth, SKI и AKI. Не отключайте strict X.509 validation. При перевыпуске сначала проверьте новую цепочку/имена/срок, затем пересоздайте только stage nginx/admin-proxy: это обновляет bind mounts и приватные копии сертификата в tmpfs. Закройте отдельный stage Chrome и запустите launcher снова, если изменился leaf public key. Рабочие ключи и пароли не включаются в Git, образы или публичные отчёты.

Учётные данные находятся только в `.local/stage/local/credentials.md` и `accounts.json` (`0600`), инфраструктурные секреты — в отдельных файлах `secrets/` (`0600`, каталог `0700`). Обычный запуск не меняет пароли. Саморегистрация отключена серверным `REGISTRATION_ENABLED=0`; UI получает единственный публичный capability `registrationEnabled=false`.

## Архитектура C4

Классический модульный монолит: статическая сборка frontend и nginx, один FastAPI API с модулями accounts/learning/interviews/live/labs/customer/media/statistics; отдельный media worker выполняет AV и HLS. PostgreSQL хранит подтверждённые данные и durable jobs. Redis хранит только восстанавливаемый кэш каталога. Отдельные сервисы добавлены для разных прав, протоколов и эксплуатационных задач; Kubernetes и разбиение бизнес-модулей на микросервисы не вводились.

![C2 — stage](architecture/c4/06-stage-containers.png)

[PlantUML source](architecture/c4/06-stage-containers.puml) · [Масштабируемый SVG](architecture/c4/06-stage-containers.svg). Диаграмма строится локальным закреплённым PlantUML/C4; сетевые include и внешние renderer не требуются.

| Сеть | Подсеть | Подключённые роли |
|---|---|---|
| web | 172.30.96.0/28, internal | nginx `.2`, API `.3` |
| database | 172.30.96.16/28, internal | API `.18`, worker `.19`, PostgreSQL `.20` |
| cache | 172.30.96.32/28, internal | API `.34`, Redis `.36` |
| objects | 172.30.96.48/28, internal | nginx `.50`, API `.51`, worker `.52`, MinIO S3 `.53`, one-shot storage-init |
| scan | 172.30.96.64/28, internal | worker `.67`, ClamAV `.68` |
| observe | 172.30.96.80/28, internal | Alloy, Loki, Tempo, Grafana, admin proxy |
| inference | 172.30.96.96/28, internal | API namespace / loopback relay, model gateway |
| ingest | 172.30.96.112/28, internal | API, worker, Alloy; API не подключён к Loki/Tempo/Grafana |
| storage-admin | 172.30.96.128/28, internal | admin proxy `.130`, MinIO console `.131` |
| edge | Docker bridge | Только nginx; loopback host ingress |
| management | Docker bridge | Только admin proxy; loopback host ingress |
| av-updates | Docker bridge | Только ClamAV/FreshClam |
| model-egress | Docker bridge | Только model gateway → установленная Ollama Mac |

Docker internal networks задают L3-зоны. Это не ACL каждого порта и не отдельная VM: контейнеры одной зоны могут обращаться к её слушающим портам. У MinIO дополнительно S3 слушает только `.53:9000`, console — только `.131:9001`; app/data-контейнеры не имеют console-сети. API и worker не получают прямого внешнего маршрута через edge/management/update/model-egress сети. Изоляция проверяется направленными allow/deny соединениями в QA.

Внешний nginx всегда переписывает X-Forwarded-For фактическим peer, а API доверяет ровно IP nginx. TLS терминируется на самом frontend nginx. Bearer необходим JSON API; refresh использует HttpOnly Secure cookie, актуальные роли и права читаются PostgreSQL. Изолированные stage hostnames предотвращают смешивание cookie с прежними `localhost`/`127.0.0.1` профилями; cookie не разделяются по портам.

Upload gateway сохраняет публичный Host POST-policy, передаёт Origin для CORS, удаляет Cookie/Authorization/trace headers, не допускает GET, listing, console или другие buckets. Документы и каждый уровень HLS читаются через app API с актуальной ACL-проверкой; S3 signed GET не выдаётся браузеру.

Customer использует две короткие фиксированные связи: API literal loopback → relay в том же network namespace → gateway по internal inference network → установленная `host.docker.internal:11434`. Веса не скачиваются и не копируются; stage-диалоги находятся только в новой PostgreSQL. У relay/gateway нет DB/S3 credentials; доступны только GET `/api/tags` и POST `/api/chat`, ограничены слоты, соединения, размеры и время. Upstream не выбирается пользователем или env, redirects и proxy env выключены. Gateway имеет host egress, но application allowlist не заменяет OS destination firewall. Производительность общей Mac-модели делится с другими стендами.

ClamAV использует проверенный официальный daemon/FreshClam lifecycle и собственный volume. Updater имеет исходящий доступ; нельзя называть его network firewall «только CDN», такой destination ACL здесь не включён. Scanner не находится в database/cache сетях. Устаревшие или недоступные определения сохраняют файл в очереди без публикации.

## Наблюдаемость stage

Grafana, Loki, Tempo и Alloy созданы с новыми томами и новым администратором. Dashboard UID `analyst-stage-observability`, запросы `profile="stage"`. Native Grafana/Alloy не переиспользуются для stage-данных.

API, frontend events через API, nginx, PostgreSQL и worker пишут безопасные структурированные события. Stage runner сохраняет только разрешённые поля: тип события, уровень, нормализованный маршрут, status/duration, trace/span/request ID, SQLSTATE и закрытый error type. Тела запросов, email, пароли, cookie, Bearer, SQL text/parameters, object keys и подписанные query не сохраняются. Нераспознанный stdout/stderr превращается в общее событие. PostgreSQL server logs дают duration/SQLSTATE без исходного SQL/ошибочного значения.

Логи пишутся в отдельные named volumes внутри Docker VM и читаются Alloy только read-only. Docker socket не монтируется. Для каждого файла — 4 MiB и три архивных файла; Docker logs также 4 MiB × 3. Loki/Tempo retention — 72 часа. Traces включают frontend client → API server → PostgreSQL client spans; nginx коррелирует лог по trace ID. Сам PostgreSQL не выдаётся за серверный OTel span. Сбои telemetry не переигрывают бизнес-запросы.

Для фактически взятой job worker дополнительно пишет только закрытые `worker.job.started` и `worker.job.published`/`worker.job.not_published` с duration: без job/asset IDs, filenames, ключей или payload. Событие публикации появляется только после успешного `_finish`; отказ fencing не выдаётся за публикацию. Без stage/telemetry env эти события выключены.

Worker health — свежий приватный heartbeat с PID/process-start identity, обновляемый основным loop и fenced lease renew. Это liveness, а не подтверждение успешной обработки: возраст jobs, retries, свежесть AV и S3 capacity требуют отдельной операционной проверки. `/healthz` nginx подтверждает работу web-процесса; API health подтверждает PostgreSQL и сообщает Redis fallback. Итоговый stage readiness проверяет весь набор сервисов, а QA — прикладные сценарии.

## Запуск, остановка и диагностика

Для первой установки нужны Docker Desktop с Compose v2 и доступной памятью/диском, Python 3 со стандартной библиотекой, OpenSSL, Node/npm для команд `npm run`; Google Chrome нужен только для UI launcher. Host uv и ранее собранный core Docker не обязательны: Python/uv/Node для runtime и сборки поставляются в Docker base stages.

`stage:build` самостоятельно собирает четыре base image из текущих `configs/docker/backend.Dockerfile`, `configs/docker/frontend.Dockerfile` и `configs/storage/Dockerfile` (targets minio/client), назначает собственные `analyst-stage-base-*:<manifest release>` tags и затем собирает stage wrappers. Backend использует frozen `backend/uv.lock`, Go storage modules явно закреплены; текущая сборка использовала подходящие cached layers, а не зависела от IDs чужого Compose project. На холодной машине необходим доступ к container registries, uv package index, Go modules и apt/apk mirrors. Полностью холодный сетевой bootstrap на другом Mac в этой приёмке не выполнялся. Mutable base tags/OS packages пока не обещают битовую идентичность; окончательные image IDs и source manifest следует сохранять после QA.

Из корня `/Users/ilyagorbunov/Documents/analyst-lab`:

```bash
# Первичная подготовка: новые secrets/CA/профиль, существующие не заменяет
npm run stage:prepare
npm run stage:build
npm run stage:start
# Явно создать только три роли; повтор проверяет прежние ID/пароли
npm run stage:accounts

npm run stage:status
npm run stage:logs
npm run stage:logs -- --service api
npm run stage:logs -- --service media-worker
npm run stage:restart
npm run stage:stop
```

Stop останавливает только контейнеры этого stage project. Volumes, accounts, progress, secrets и сертификаты остаются. Start/restart не seed-ят учебный контент. Команды проверяют приватные metadata и Docker project ownership; пересоздание API сопровождается повторным созданием loopback model sidecar, чтобы он не остался в старом network namespace.

Просмотр логов проверяет project ownership и не удерживает control lock: его можно оставить открытым при отдельном start/stop/restart.

В `.local/stage/local/diagnostics/` сохраняется ограниченная приватная диагностика неуспешных команд с удалением известных secret values. Не выводите `docker compose config`, `docker inspect` environment или raw private файлы в общий лог; используйте `stage:status`, разрешённые поля и безопасные отчёты. Хост и Docker administrator остаются доверенными: файловые секреты защищают от попадания в image/Config.Env, но не от администратора компьютера.

## Резервная копия, restore и rollback

PostgreSQL dump без объектов недостаточен: метаданные ссылаются на конкретные S3 version IDs. Для согласованного локального снимка:

1. Убедиться, что выбран именно manifest этого stage и Docker project ownership совпадает. Записать время, схему, список версий объектов и hashes; сделать приватный каталог backup `0700`.
2. Остановить **только stage** nginx, API, worker и MinIO. PostgreSQL остаётся запущенным. Не останавливать native/UAT/copy и не менять исходные БД.
3. Получить `pg_dump -Fc` stage database ролью owner внутри PostgreSQL-контейнера в файл `0600`; пароль читать из mounted secret, не передавать в аргументах/логах.
4. При остановленном MinIO архивировать целиком его stage volume read-only, включая `.minio.sys` и versioned storage metadata. Не использовать `mc mirror` как обещание сохранения прежних version IDs. Сохранить private archive `0600`, SHA-256 и manifest соответствия PostgreSQL/S3.
5. Запустить тот же stage и дождаться health; обновить model relay после API recreation. Проверить вход, сохранённый прогресс, документ и каждый уровень HLS.
6. Restore-тест выполнять в **отдельной** PostgreSQL database и новом MinIO volume/контейнере без host ports. Восстановление не должно идти поверх live stage. Сверить таблицы и точные object key/version/bytes, затем авторизованный просмотр.

Для этого небольшого проверочного stage выполнен отдельный ограниченный helper:

```bash
# Согласованное окно: кратко останавливает только stage writers/storage,
# возобновляет stage и восстанавливает только новые QA DB/MinIO resources.
python3 backend/tools/stage_backup_qa.py roundtrip
```

Helper проверяет manifest/project ownership, берёт тот же control lock, сохраняет private snapshot в `.local/stage-qa/backup-<uuid>/` и публикует только безопасный summary `.sites-runtime/stage-qa/stage-backup-restore.json`. Пределы QA inventory — 128 versions, 32 MiB на version, 64 MiB суммарно; это bounded приёмочный инструмент, а не неограниченный production backup scheduler. Restore MinIO не имеет host ports и после проверки остановлен; QA DB/volume/network и backup остаются с manifest/owner label, ничего автоматически не удаляется. Не запускайте roundtrip одновременно с ручной записью или другим QA maintenance.

Точные результаты отдельной QA restore-копии фиксируются в [stage QA](stage-qa.md). Сохраняйте связанный backup configuration/секретов приватно; без storage principal и matching configuration восстановление неполно. Удаление QA fixtures/backups/volumes требует точного списка и проверенного владения; глобальные `prune`, `down -v` и сброс действующей БД в этом lifecycle отсутствуют.

Это локальная проверяемая копия, а не off-host disaster recovery. Scheduled encrypted off-host backups, принятые RPO/RTO, WAL/PITR и внешние оповещения ещё требуются перед эксплуатацией с ценными внешними данными. Один Mac и локальные volumes не дают HA или защиты от потери всего диска.

Rollback stage-релиза: сохранить связанный PG/S3 snapshot до изменения схемы, вернуть предыдущие проверенные image IDs/digests и конфиги, проверить совместимость схемы. Схемы изменять только forward migration с checksum/advisory lock; необратимое изменение требует restore в отдельную среду и явного переключения. Для этого нового stage достаточно `stage:stop`, чтобы вернуться к прежним независимым адресам без обратного переноса данных.

## Файлы проекта и границы production

```text
frontend/                         # исходники и сборщик web UI
backend/
  app/api/v1/                     # HTTP-контракты
  app/services/                   # бизнес-правила
  app/db/repositories/            # параметризованные SQL и транзакции
  app/storages/                   # S3 и Redis
  app/workers/                    # AV/HLS и heartbeat
  app/core/                       # настройки, HTTP-граница, telemetry
  migrations/                     # PostgreSQL 001–008
  tools/stage.py                  # изолированный stage lifecycle
  tools/stage_backup_qa.py        # coordinated backup + isolated bounded QA restore
configs/
  stage/compose.yml               # standalone stage, без наследования UAT ports/networks
  stage/Dockerfile                # runtime wrappers поверх общих base images
  stage/entrypoint.py             # _FILE bootstrap, permanent uid drop, safe log capture
  stage/model_bridge.py           # две фиксированные model связи
  stage/alloy.alloy               # только stage named log volumes / OTLP
  stage/grafana/                  # только stage datasource/dashboard provisioning
  docker/                        # общие frontend/backend base images
  nginx/                         # общие proxy/HTML/media ACL конфиги
  postgres/                      # fresh-volume init migrations/grants
  redis/                         # bounded cache ACL
  storage/                       # MinIO/mc и scoped bucket policy
  clamav/                        # scanner limits
  observability/                 # общие pinned Loki/Tempo configs/images
docs/stage.md                    # этот текущий runbook/архитектура
docs/stage-qa.md                  # независимая приёмка
docs/stage-security-review.md     # границы и ограничения безопасности
docs/architecture/c4/06-stage-*   # локальные PlantUML/SVG/PNG
.local/stage/local/              # private runtime, secrets, credentials, CA, diagnostics
.sites-runtime/stage-qa/          # только безопасные проверочные артефакты
```

Этап 2 отдельно согласует удаление лишних файлов и разделение source/runtime artifacts. Этот этап не удаляет архивы, тесты, локальные базы и данные других профилей. Для настоящего remote stage потребуется отдельный домен/публичный или корпоративный TLS, host firewall/VPN и review bind addresses; простая замена `127.0.0.1` на `0.0.0.0` не считается переносом.

Дальнейшие ограничения: один Mac/Compose без HA; конечная ёмкость общей Ollama; ограниченный диск и порог заполнения MinIO; MinIO community lifecycle требует решения о сопровождении; app quotas не являются WAF; исходящий доступ updater/gateway не ограничен destination firewall; внешний OIDC/email verification не добавлялись. Производительность, TPS/RPS, CVE/SBOM и adversarial security testing будут измерены и оформлены на этапе 3. Ни «production ready», ни фиксированное число пользователей до этих измерений не заявляются.

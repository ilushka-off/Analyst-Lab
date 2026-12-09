# Подготовка внешней production-конфигурации

Этот комплект готовит проверяемые настройки отдельного внешнего окружения. Он не меняет работающий stage, не выполняет запросы к провайдерам, не переносит данные и не устанавливает расписания. Stage TLS, закрытая регистрация, роли, Bearer/refresh и локальный PG+S3 restore уже реализованы; их приёмка не означает готовность внешнего production.

## 1. Заполнить приватный файл

Скопируйте `configs/production/production.env.example` **за пределы Git** в файл оператора с правами `0600`. Каталог с ним должен быть приватным. Файл содержит прикладные имена `Settings`/`MediaSettings` и отдельные операционные параметры; он не является готовым Compose overlay. Секреты в репозиторий не добавляются. В настоящем deployment выбранный secret manager/service manager передаёт прикладные переменные процессу; операционные ключи сами по себе не запускают backup или alerting.

```bash
install -m 600 configs/production/production.env.example /private/operator/analyst-production.env
# Заполнить значения в приватном редакторе; не выводить файл или DSN в логи.
python3 backend/tools/production_preflight.py --env-file /private/operator/analyst-production.env
```

Указать нужно следующие реальные значения:

| Группа | Обязательные настройки и проверка оператора |
|---|---|
| HTTPS | `PUBLIC_ORIGIN`, `S3_ENDPOINT_INTERNAL`, `S3_UPLOAD_ENDPOINT_PUBLIC`, `GRAFANA_ORIGIN`: реальные HTTPS origins без path/query/credentials. Публичный DNS, сертификат/renewal, redirect и доступность проверяются отдельно. Loopback, private IP и reserved example/test domains не принимаются как внешние origins. |
| Edge | `TRUST_PROXY`: только точные неповторяющиеся IP фактических edge proxies. Для nginx на том же хосте допустим точный `127.0.0.1` или `::1`; приложение не публикуется напрямую. Edge перезаписывает forwarding headers. CIDR, обобщённый `loopback`, wildcard, link-local/multicast и unspecified IP не принимаются. |
| Идентификация | `REGISTRATION_ENABLED=0`; аккаунты выдаются после проверки личности/адреса по выбранной процедуре. Имеющийся вход не является внешним OIDC/SAML. Tenant, client, callback и provisioning требуют отдельного решения. |
| PostgreSQL | `DATABASE_URL`: runtime-пользователь без owner/superuser прав, пароль, `sslmode=verify-full`. Query-параметры, подменяющие authority (`user/password/host/hostaddr/port/dbname/service/servicefile/passfile`), отклоняются: проверяемые пользователь, пароль и адрес задаются в authority URL. Percent-encoded имена ролей декодируются перед проверкой. Установить CA/hostname verification и проверить фактические grants/schema ledger. `DB_POOL_MIN/MAX` задаются по числу процессов и общему бюджету соединений. |
| Redis | `REDIS_URL`: `rediss://`, выделенный ACL user, пароль; certificate/hostname verification не отключаются. Реальные ACL, CA и failover проверяются отдельно. |
| Managed S3 | Отдельные private quarantine/media buckets, versioning, public-access block и минимальная policy приложения; корректные CORS для точного app origin. Префлайт проверяет конфигурацию и явные policy flags, но не делает S3 API запросов. |
| Секреты | S3 access/secret и 43-символьный URL-safe `MEDIA_RELAY_TOKEN`; пароли PG/Redis минимум 20 символов. Сроки/ротация и фактические права secret store требуют проверки оператора. |

Формат файла — буквальные `KEY=value`, необязательные совпадающие кавычки вокруг значения и отдельные строки комментариев. Shell expansion, `export`, многострочные значения и неизвестные ключи не поддерживаются; переменные из окружения процесса не подмешиваются. DSN-пароли со специальными символами должны быть URL encoded.

## 2. Задать резервирование и доказать восстановление

Шаблон предлагает исходную политику: `BACKUP_INTERVAL_MINUTES=60`, `BACKUP_RPO_MINUTES=60`, `BACKUP_RTO_MINUTES=240`, retention 30 дней и restore drill каждые 30 дней. Это **предложенные параметры, а не измеренные гарантии**; владелец сервиса должен принять или изменить их.

`BACKUP_DESTINATION` — отдельный S3 bucket/prefix в независимом аккаунте/failure domain. Он не должен совпадать с media/quarantine. `BACKUP_AGE_RECIPIENT` — настоящий публичный X25519 recipient age с корректной checksum; приватный ключ восстановления хранится отдельно от исходного хоста и bucket writer. Private key или passphrase в этот env не добавляются.

`BACKUP_SCOPE=postgresql,s3-versions,private-config` означает связанную копию БД, всех необходимых object versions и matching configuration/секретов. Копии PostgreSQL без объектов недостаточно. Локальный helper `backend/tools/stage_backup_qa.py roundtrip` уже подтверждает bounded restore в отдельные ресурсы; он не отправляет off-host копию и не заменяет production backup scheduler.

Перед запуском с ценными внешними данными оператор должен:

1. Настроить согласованный snapshot/export и age encryption до передачи; не писать plaintext в публичный bucket.
2. Установить реальное расписание, retry/failure signal, retention и ограничения backup writer; отдельные права restore/retention не выдавать приложению.
3. Восстановить из внешней зашифрованной копии на отдельном хосте с отдельными credentials. Проверить PG/schema/accounts/progress, exact S3 versions, PDF и HLS ACL/readback.
4. Измерить фактическую потерю данных и время восстановления, сравнить с RPO/RTO, сохранить обезличенный принятый отчёт. Префлайт этого не выполняет и не считает доказанным.

## 3. Настроить наблюдаемость и AV warning

Указать существующий `GRAFANA_CONTACT_POINT_UID` и абсолютный путь `GRAFANA_CONTACT_SECRET_FILE`, который deployment отдельно provision-ит как приватный secret. Проверка не открывает этот secret и не отправляет уведомление. Contact point, notification policy и доставки нужно проверить реальным тестовым уведомлением и отказом доставки в выбранном окружении.

Предложенный early-warning — возраст AV daily от трёх дней (`AV_WARNING_AGE_SECONDS=259200`). Предел публикации — не больше семи дней (`MEDIA_AV_MAX_DB_AGE_SECONDS=604800`); warning обязан быть раньше cutoff. Действующий worker продолжает самостоятельно fail-closed проверку реальной VERSION перед сканированием; этот комплект не меняет его код, AV cooldown или freshness guard.

Для production нужны отдельные сигналы: возраст/доступность scanner, отсутствие свежего наблюдения, worker heartbeat/queue age, disk/S3 capacity, backup age/failure, API error/latency и collector availability. Loki/Tempo stage существуют, но данный комплект **не provision-ит и не обещает работающие AV alert rules или внешнюю доставку**. Настройки thresholds/contact — вход для отдельного deployment monitoring.

Можно проверить уже полученное оператором наблюдение **без сети и без сканирования**:

```bash
python3 backend/tools/production_preflight.py \
  --env-file /private/operator/analyst-production.env \
  --av-observation /private/operator/av-observation.json
```

Схема — `configs/production/av-observation.example.json`; оба времени заполняются UTC ISO-8601 с timezone, version — положительное целое, доступность — boolean. Файл `0600`. Наблюдение должно быть получено доверенным оператором из фактически загруженной clamd VERSION; копия старой metadata не подтверждает текущий scanner. По умолчанию observation старше пяти минут, будущее время, недоступность, warning age и stale age дают ненулевой exit. Сам preflight не связывается с clamd, не будит updater и не подтверждает происхождение наблюдения.

## 4. Закрыть release gates

`configs/production/dependency-gates.json` перечисляет обязательные gates поддержки storage, унаследованных OS/parser packages и embedded XML/Wasm. `status=open` блокирует префлайт. `productionReady:true` в manifest не обходит проверку.

Будущее закрытие каждого gate требует `status=closed`, непустого `evidence` с относительными публичными путями и SHA-256. JSON proof обязан содержать `accepted:true` и точный `gateId`. Префлайт проверяет путь, отсутствие symlink/private targets, hash и acceptance tag. **Смысл exit criteria, происхождение и достаточность доказательств проверяет reviewer**; произвольная запись этих полей не является независимой security certification. См. `docs/dependency-release-gates.md`.

## Результат и границы

Exit `1` / `BLOCKED` содержит только имена известных полей/gates и фиксированные коды проблем: значений секретов, DSN, исходного текста исключений и содержимого proof в stdout нет. Примеры с `CHANGE_ME` намеренно не проходят.

Exit `0` / `CONFIGURATION_CHECKS_PASSED` означает только успешную **офлайн-проверку настройки** и integrity указанного gate evidence. `productionReady` остаётся `false`; в JSON перечислено, что не проверено. DNS/TLS runtime, реальная минимальность ролей, внешний backup/restore, alert delivery, IdP и все внешние promises требуют отдельной фактической приёмки. Текущий stage/runtime, его данные, credentials и принятая регрессия этим инструментом не меняются.

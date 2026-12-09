# Этап 3: проверка безопасности stage

9 декабря 2026 года. **Статус: SECURITY_DONE, 9 декабря 2026 10:31:59UTC. Ограниченные проверки безопасности после нагрузки завершены, собственные fixtures удалены, все14 сервисов восстановлены.** Это результат security subset; общая приёмка этапа3, shared fixture teardown и Customer resource issue остаются у координатора. Отсутствие всех уязвимостей и готовность к внешнему production не заявляются.

Область: только отдельный local Mac Compose project `analyst-stage-a5c30662`, его фактические immutable image IDs и разрешённые исходники. Native/UAT/copy, прежние credentials/volumes/backups не сканировались и не менялись. CA используется только файлом, trust stores не меняются. Пароли, cookie, токены, presigned policy, raw proxy config и содержимое работ в отчёт не включены.

## Инструменты и воспроизводимость

Trivy **0.77.0**, macOS ARM64, официальный release от 1 декабря 2026. Binary tarball SHA-256 `83a0ed9b360e31c07b9bdfed3dadea01136f83fbe3b7f6f57112b2aa033783c5` совпал с официальным checksums; SHA-256 самого checksums `8bae635124385ea8e63dfbf5308ea30df8de6326a01be38368360b67de65977a`. Sigstore attestation отдельно не проверялась. Установка находится только в private `.local/stage3/tools`; глобальные пакеты/Brew не менялись. [Официальный release](https://github.com/aquasecurity/trivy/releases/tag/v0.77.0).

CVE DB schema2: UpdatedAt `2026-12-09T01:22:29.458653649Z`, DownloadedAt `2026-12-09T08:10:45.938021Z`. Database скачана из default официального mirror `mirror.gcr.io/aquasec/trivy-db:2`. [Доказательства установки](../.sites-runtime/stage-tests/security/scanner-install.json), [версия и время базы](../.sites-runtime/stage-tests/security/scanner-database.json).

Каждый фактический stage image проверялся один раз последовательно, `--image-src docker`, только immutable ID, `--parallel 1`, `--offline-scan`, без registry pull, Java DB и active exploit. Scanner: `GOMAXPROCS=2`, `GOMEMLIMIT=512MiB`. CycloneDX SBOM создан из того же Trivy JSON; второй независимый scanner не использовался. Это SCA по обнаруженным package metadata/Go build info, не доказательство отсутствия всех vendored/самособранных C/Wasm компонентов. [Покрытие Trivy](https://trivy.dev/docs/latest/coverage/language/).

Прямой scan Grafana 1.34GiB прерван budget guard: sampled temporary peak **1,098,921,984 bytes (1.023GiB)**, то есть примерно на24MiB выше целевого1GiB между секундными samples. Temporary файлы автоматически удалились. Overshoot сохранён, соблюдение абсолютного лимита для этой неудачной попытки не заявляется. Следующие oversized saves не запускались. Успешные остальные image scans имели sampled temp не более642MiB. Для Grafana применён ограниченный read-only extraction: фактическая `/lib/apk/db/installed`, Alpine release и основной Go executable458,617,524bytes. Их пути, hashes и ограничения — [inventory](../.sites-runtime/stage-tests/security/grafana-selected-inventory.json). Это **частичное покрытие**, не полный scan всех слоёв/всех plugins.

После сохранения отчётов удалены только собственные public extraction caches и скачанный tarball; DB, binary, SBOM, source backups и весь stage business state сохранены. [Cleanup proof](../.sites-runtime/stage-tests/security/audit-cache-cleanup.json). Не выполнялись global prune или очистка чужих caches.

## Исходники и dependencies

| Проверка | Результат | Ограничение |
|---|---|---|
| `backend/uv.lock` | 43 production entries, 0 совпадений CVE DB | Включает project entry; actual runtime42 distributions совпадают по name/version; dev group не runtime |
| npm Trivy lock | 151 production packages, 0 совпадений CVE DB | Это один advisory source и его поддержка npm graph |
| npm audit | 178 paths, 10 direct packages, 0 текущих advisories | Включает dev/optional; результат на дату проверки |
| npm provenance | Все resolved tarballs HTTPS, все integrity SHA-512 | Registry integrity не равен review исходников автора |
| Vendored files | SQL.js/Wasm, PGlite16, YAML73, Mermaid293, formatter, BPMN совпали с installed locked packages | PlantUML transformations проверяются отдельно |
| PlantUML provenance | Все12 записанных SHA-256 совпали; C4 mutable URL защищён pinned hash | Graphviz14.1.1/Expat2.7.3 внутри Wasm не имеют полного обычного npm advisory покрытия |
| Generic secrets | 0 pattern matches в674 разрешённых source files | Private `.local`, runtime artifacts и user data не target |
| Known stage secrets | 12 значений сравнивались только в памяти, 0 совпадающих source files | Проверяется известный набор, не все мыслимые secrets |

[Lock CVE report](../.sites-runtime/stage-tests/security/source-lock-vulnerabilities.json), [source SBOM](../.sites-runtime/stage-tests/security/source-lock-sbom.cdx.json), [npm audit](../.sites-runtime/stage-tests/security/npm-audit.json), [provenance](../.sites-runtime/stage-tests/security/source-provenance.json), [actual Python](../.sites-runtime/stage-tests/security/actual-python-inventory.json), [generic scan](../.sites-runtime/stage-tests/security/source-static-scan.json), [known secret scan](../.sites-runtime/stage-tests/security/known-secret-source-scan.json).

Generic Dockerfile check дал3 findings: HIGH `USER root` в stage wrapper и два LOW отсутствующего Dockerfile HEALTHCHECK. Они не скрыты: wrappers действительно стартуют root для чтения file secrets/chown, затем permanent uid drop/caps0/NNP; Docker init и vendor ClamAV supervisor остаются отдельными root exceptions. Compose содержит healthchecks для long-running services; one-shot storage/init не нужно выдавать за постоянно здоровые приложения. Это runtime-specific triage generic rule, а не исправление самого scanner finding. Ранее принятые process/network proofs остаются связанными с теми же образами; новые cap/ingress изменения проверяются отдельно.

## Фактические image findings до nginx remediation

Числа — **occurrences** `(image, package, CVE)`, а не число успешных атак. Один CVE может повторяться в нескольких OS packages и образах; общий inherited backend graph трёх разных immutable images не суммируется как три разных дефекта. Матрица содержит severity scanner; upstream severity может отличаться. До Grafana fallback:12 полных образов,5,028 occurrences,779 уникальных CVE IDs,2,208 unique package/version/CVE;34 CRITICAL occurrences. Grafana добавляет42 occurrences. Оставшиеся package findings требуют triage, их reachability по умолчанию UNKNOWN.

| Services | Image prefix | Покрытие | C / H / M / L / U |
|---|---|---|---|
| tempo | `432b0c85b622` | full image | 0 / 23 / 25 / 5 / 12 |
| loki | `18be97919805` | full image | 0 / 0 / 1 / 0 / 8 |
| redis | `bb98a61ea4cc` | full image | 0 / 3 / 0 / 0 / 0 |
| storage-init | `088b07ccbb5b` | full image | 3 / 145 / 265 / 202 / 31 |
| admin-proxy, nginx | `daf39b0f6c21` | full image | 9 / 85 / 109 / 109 / 2 |
| minio | `e9cc44020aec` | full image | 8 / 163 / 275 / 204 / 31 |
| clamav | `c1b47937ca66` | full image | 1 / 56 / 100 / 138 / 20 |
| postgres | `1d7be1e6d722` | full image | 4 / 136 / 328 / 237 / 38 |
| init-observe | `4ec9e9ab8b9c` | full image | 3 / 83 / 341 / 245 / 51 |
| model-gateway | `00372f2f3640` | full image | 3 / 83 / 341 / 245 / 51 |
| model-relay, api, media-worker | `43e4d83015b0` | full image | 3 / 83 / 341 / 245 / 51 |
| alloy | `69252c90fc2f` | full image | 0 / 2 / 67 / 5 / 9 |
| Grafana | `625647dd3ed9` | partial rootfs: 47 OS + 521 Go | 0 / 9 / 14 / 10 / 9 |

[Индекс точных IDs и результатов](../.sites-runtime/stage-tests/security/image-scan-index.json). Для каждого успешного полного image рядом находятся `image-<64hex>.json` и `.cdx.json`. [Полная triage матрица](../.sites-runtime/stage-tests/security/vulnerability-triage.json). QA-only Stage2 build images не добавлены к production totals; actual stage init images включены. Historical gateway image ID отдельно проверен; mutable tag не подменял actual ID.

## Критические findings и решение

1. **nginx1.28.2-r1, reachable/UNKNOWN rewrite path.** `CVE-2026-42945` затрагивает rewrite; frontend фактически содержит rewrite directives. Точный exploit не запускался. Другие matched nginx criticals требуют HTTP/2, HTTP/3, mail или AIO: фактический `nginx -T` обеих ingress roles подтвердил их отсутствие. Это снижает применимость конкретных feature-gated CVE, но не делает installed vulnerable nginx приемлемым для внешнего production. Официальный [nginx advisory index](https://nginx.org/en/security_advisories.html) перечисляет затронутые версии/функции. Planned stage fix: nginx1.28.3-r12 из Alpine3.23 security backports; версия содержит r8 fixes и более поздние backports. Public index availability закреплена SHA-256 в [package proof](../.sites-runtime/stage-tests/security/apk-patch-availability.json). **Remediation PASS**: итог и live image ID приведены ниже.
2. **OpenSSL libssl3/libcrypto3 3.5.5-r0:** `CVE-2026-31789` severity CRITICAL в package feed, но upstream описывает32-bit overflow при печати/логировании X509 OCTET STRING >1GiB. Actual images ARM64: эта конкретная предпосылка отсутствует. Уязвимая версия всё равно обновляется до3.5.10-r0 вместе с ingress. [OpenSSL primary advisory](https://openssl-library.org/news/secadv/20260407.txt).
3. **brotli-libs1.2.0-r0:** `CVE-2026-111497`, decoder OOB write, scanner fix1.2.1-r0. Installed package найден в ingress; его вызов текущими routes не доказан, UNKNOWN до upgrade. Target1.2.1-r0.
4. **MinIO `v0.0.0-20260212201848-7aac2a2c5b7c`:** scanner critical matches `CVE-2026-33322`/`33419` имеют primary upstream **Moderate**, OIDC JWT algorithm confusion и LDAP enumeration/bruteforce. Read-only admin config query подтвердил пустые OIDC config URL/LDAP server address и `enable!=on`; environment тоже не включает их. Эти specific feature paths сейчас disabled. [OIDC primary](https://github.com/minio/minio/security/advisories/GHSA-5cx5-wh4m-82fh), [LDAP primary](https://github.com/minio/minio/security/advisories/GHSA-jv87-32hw-hh99). При этом community repository archived, current supported patch назван для AIStor; текущий Go build содержит также другие high/critical dependencies. **Production blocker: принять поддерживаемую storage/update strategy, совместимость лицензии/данных и миграционный тест.** Локальный loopback scope не устраняет риск поддержки. В этом этапе Go/MinIO не пересобирались и версии данных не менялись.
5. **libxml22.9.14-based distro builds**, `CVE-2026-6653`: matched critical DoS/UAF; Debian tracker считает current bookworm/trixie vulnerable и помечает minor/no-dsa/postponed. XML parsers в AV/FFmpeg stack потенциально могут видеть загруженные файлы; точный vulnerable call stack не доказан. Caps0 и limits ограничивают последствия, не устраняют дефект. Нужен обновлённый vendor base/patch и отдельная parser regression. [Debian primary tracker](https://security-tracker.debian.org/tracker/CVE-2026-6653).
6. **Bookworm zlib1g CVE-2023-45853:** package-level critical относится к contrib/minizip; Debian прямо отмечает, что affected MiniZip не собирается в binary packages этой suite. Это distro-specific non-applicability для найденного zlib1g, не глобальная suppression всех zip findings. [Debian tracker](https://security-tracker.debian.org/tracker/CVE-2023-45853).
7. **libsqlite3 CVE-2025-7458:** требует выполнения attacker-controlled SQL в native SQLite library. Современный backend PostgreSQL; student SQL exercises исполняются в browser Wasm/PGlite и не считаются серверной SQL injection. Source runtime не импортирует sqlite3. Exact unused-native-library reachability остаётся documented not-exercised; библиотека в образах требует базового обновления. [Debian tracker](https://security-tracker.debian.org/tracker/CVE-2025-7458).

[Actual feature booleans](../.sites-runtime/stage-tests/security/feature-reachability.json) получены из `nginx -T` и MinIO admin GET только в памяти; raw private config не сохранён. Binary package findings остальных hundreds CVE не объявляются false positive на основании этих семи примеров. Remediation backlog должен сохранять UNKNOWN и inherited OS packages.

## Исправление nginx: фактический результат

Source `configs/stage/Dockerfile` теперь удаляет4 доказанно не загруженных динамических module packages и закрепляет nginx1.28.3-r12, libssl3/libcrypto3 3.5.10-r0, brotli-libs1.2.1-r0. Единственная wrapper build6.534сек использовала прежний base image `a70c97db1241…`, без сборки Go/MinIO. Новый image **`sha256:00d2a86c49eb66cc022ef30f8f53c0e03f5d51e73321bc76c0060835ff031e85`** установлен в nginx и admin-proxy. Стандартный alias `analyst-stage-frontend:a5c3066249c2` указывает на этот image; обычные stage start/restart не возвращают старую версию. Дополнительно retained unique tag `…-security1`; прежний `daf39b0f6c21…` сохранён для rollback. Source pins применятся и при следующем stage build.

Повторный scan тем же scanner/DB: **0 CRITICAL** в этом новом image, все8 прежних critical CVE IDs (9 package occurrences) больше не matched. Остаются29HIGH/50MEDIUM/62LOW/2UNKNOWN: «все уязвимости закрыты» не заявляется. После narrow recreation только двух ingress: strict CA/hostname/SNI/expiry/DER4 origins PASS;517 non-HTML assets48,242,988bytes совпали по SHA-256; весь asset manifest идентичен прежнему runtime (build2619a7f430ddeb4573c44b4b). Anonymous API даёт401 с допустимым fixed Bearer challenge; все3 прежних parent cookies refresh200 + роль/me200, без новых password logins. Grafana anonymous401/operator200; MinIO login204 и список двух private buckets200. Ни API, ни worker, ни database/storage не пересоздавались при ingress switch.

[Полный patch/build/rescan/smoke proof](../.sites-runtime/stage-tests/security/nginx-security-patch.json), [actual fields](../.sites-runtime/stage-tests/security/patched-runtime-fields.json), [все14 process privileges](../.sites-runtime/stage-tests/security/stage-process-privileges.json). Smoke assertion первоначально принимал только `Bearer`, исправлен под оба ранее утверждённых fixed challenge варианта (`Bearer` и `Bearer realm="analyst-lab"`); это ошибка harness, не изменение auth контракта приложения.

**Текущий оставшийся CVE inventory:**13 фактических unique images (11 direct full scans +1 audited dependency-inventory reuse для code-only backend +1 partial Grafana),4,899 occurrences:25CRITICAL /815HIGH /2,148MEDIUM /1,598LOW /313UNKNOWN. Это дедупликация по образам с заменой старого ingress на patched image, не сумма старых и новых отчётов. [Current triage](../.sites-runtime/stage-tests/security/current-vulnerability-triage.json). Manual Wasm finding учитывается дополнительно.

## Ручная проверка embedded Wasm

Проверенный provenance подтверждает Expat2.7.3 в Graphviz/Viz.js3.24.0. Это уже конкретный manual finding, а не только отсутствие scanner покрытия: [upstream changelog](https://github.com/libexpat/libexpat/blob/master/expat/Changes) перечисляет CVE-2026-24515 и CVE-2026-25210, исправленные2.7.4, и последующие security fixes. Первая требует определённых external-entity/unknown-encoding callbacks; фактический vulnerable Graphviz→Expat call path не подтверждён и exploit не запускался. Потенциальный browser-worker DoS остаётся open/UNKNOWN, native host RCE не заявляется. Source renderer ограничивает50,000chars/1,200lines и прекращает disposable WebWorker после20сек; внешние ресурсы запрещены. Эти меры ограничивают работу renderer, но не заменяют обновление embedded library. Remediation: совместимый Viz.js/Graphviz/Expat update с provenance/hash и PlantUML/C4/SVG/timeout regressions. [Manual proof](../.sites-runtime/stage-tests/security/vendored-wasm-manual-findings.json).

Реальный render boundary: сохранённый student source (включая просмотр преподавателем) → disposable worker → PlantUML/DOT/Graphviz → SVG string → `cleanSvg` → `document.importNode` в live DOM. Это **не inert img**. Sanitizer удаляет active element blacklist, event attributes, внешние href/URLs/CSS imports; разрешает fragment links и ограниченный PNG data. SVG export сериализует уже очищенный preview DOM в download Blob. Подтверждённого stored XSS нет; complete sanitizer correctness и точный malicious-source exploit пока не доказаны. Они остаются bounded post-load browser checks.

Публичная metadata: latest `@plantuml/core` всё ещё1.2026.10; latest совместимый `@viz-js/viz`3.31.0 содержит Graphviz16.1.0 и Expat2.8.5, что подтверждает [официальный release](https://github.com/mdaines/viz-js/releases/tag/release-viz-3.31.0). Expat latest2.11.0 опубликован позже. Поэтому обновление только Viz3.31 уменьшило бы старые matches, но не закрывало бы все post2.8.5 security fixes; partial upgrade ради числа не делалось. Полностью исправленный официальный совместимый binary не найден; custom Emscripten/Wasm rebuild требует отдельной воспроизводимой цепочки и ресурсов. **Browser production gate:** обновление embedded XML engine и фактические teacher-review SVG/XSS/timeout regressions. [Публичная metadata](../.sites-runtime/stage-tests/security/viz-upgrade-metadata.json).

## Runtime hardening с повторной проверкой

**Grafana:** memory limit256→512MiB, без reservation; прежние credentials и data volume. Узко пересоздан только Grafana. Это увеличение предела памяти, не доказательство нагрузки512MiB или устранения найденных зависимостей.

**ClamAV1.5.5:** vendor `/init` требует chown/install ownership, daemon uid/gid drop и signalling. `cap_drop ALL`, добавлены ровно `CHOWN,DAC_OVERRIDE,FOWNER,SETUID,SETGID,KILL`. Root supervisor tail фактически CapEff`0xeb`; clamd/freshclam uid1000 CapEff0/NoNewPrivs1. Root exception сохранена явно. NET_RAW/NET_BIND_SERVICE/MKNOD/SETFCAP/CHROOT удалены. Реальный INSTREAM: clean accepted и EICAR detected до и после узкого restart, health после restart healthy. Данные и конфигурация AV guards/FFmpeg не ослаблялись.

**FreshClam: неполный результат.** Реально пробуждён updater, но CDN ранее вернул429/403 и записал cooldown до **2026-12-10 08:10:54 UTC**. Свежая база28205 от8 декабря06:27:31UTC (~26ч при проверке) проходит текущий7-day freshness guard; detection работает. Новое скачивание/установка definitions **не подтверждены**. Cooldown не обходился, proxy/identity/IP rotation и repeated fetch не применялись. Штатный daemon сохранён; следующий разрешённый retry — после cooldown, с дальнейшим контролем7-day stale fail-closed. Нужна эксплуатационная стратегия официального CDN/зеркала и alert на возраст definitions до внешнего запуска. [ClamAV database update documentation](https://docs.clamav.net/faq/faq-cvd.html).

[Hardening/restart/EICAR evidence](../.sites-runtime/stage-tests/security/runtime-hardening.json). Private source backup hashes сохранены. После изменений Compose/Dockerfile source ZIP этапа2 с hash9164355… больше не представляет текущий source; финальный пакет пересобирается после завершения этапа3.

## Итог после LOAD_DONE

Нагрузка завершена в10:03UTC; security active checks выполнялись после этого окна. Source приложения во время active checks не менялся. Browser и временный Docker client закрыты; Redis/collector/model/ClamAV восстановлены,14 long-running services running, все настроенные healthchecks healthy, два initializers exit0. Повторный strict TLS preflight четырёх origins PASS. [Final evidence](../.sites-runtime/stage-tests/security/active-final.json).

| Проверка | Результат | Фактическое покрытие и предел |
|---|---|---|
| Auth/roles/IDOR | PASS82 checks |84 bounded HTTP requests; owner/other positive controls200; account-owned API read/write/presence/history403/401; все16 benchmark rows byte-identical |
| Student copied candidate/view/account/native URLs | PASS | Account-owned work не принимает legacy capability или header spoof; common public HTML shell200 не содержит данных работы; native login302/other student generic shell200 всё равно имеет API403; sharing/shell grants403 |
| Bearer/CSRF/CORS/proxy | PASS | Cookie-only JSON401, fixed WWW challenge/noBasic, duplicate Authorization400 earlynginx, bad/duplicateOrigin/FetchSite403; OPTIONS foreign204 без allow-origin — browser deny, exact origin granted |
| Некорректные IDs/paths/SQL selector strings | PASS |400/404, no500 и отсутствие business mutations. Browser SQL exercises не выдаются за server SQL injection |
| Media/HLS ACL | PASS94 checks |6 file/master/variant/segment paths: GET/HEAD/Range, anonymous401/unassigned404; unpublish immediately revokes; publication, payload и byte hashes восстановлены; stale generation404, traversal denied, invalid/duplicateRange416 |
| Actual EICAR/MIME/signed size | PASS11 checks |Real worker infected/rejected, object_key NULL, job failed, no content; MIME mismatch400, signed policy size mismatch403 |
| Actual scanner outage/fail-closed | PASS12 checks |16.574сек outage/recovery: asset processing/unavailable, queued scan_unavailable, attempts0, scanRetries1, no object/content; после восстановления ready/clean и bytes exact |
| AV stale freshness guard | PASS с ограничением |Реальная VERSION28205 fresh; runtime scanner_version с reference time+9days отвергнут как scan_database_stale. Production clock/DB не менялись; live stale-database deployment не создавался, соответствующие queue scenarios покрыты backend668 |
| Redis outage/fallback | PASS |Core catalog/identity200, catalog bytes exact; восстановлен healthy. Это bounded failure check, не новый throughput benchmark |
| Alloy collector outage | PASS |Core API200/catalog unchanged, collector restarted; без replay business mutation. Длительная потеря/полнота telemetry backlog не измерялась |
| Model gateway outage/fixed-target protocol | PASS с ограничением |Stopped gateway: relay502, core API200; restored GET tags200.7 runtime negative requests отвергнуты до upstream: absolute/query/alternate paths, duplicateCL, chunked, oversize, nonJSON. Actual busy/inference/timeouts не форсировались |
| Login limiter | PASS |Отдельный containerIP,31 bounded requests к synthetic nonexistent emails: email11→429, IP31→429;29 responses401. Host127 bucket и spoofedXFF bucket unchanged.21 exact owned limiter rows и client удалены; production limits не сбрасывались |
| Stored SVG student→admin review | PASS |Новая отдельная practice, сохранённый harmless javascript-link/notes canary прочитан student и admin в реальном Chrome, sanitizer убрал active URL, script/event content не выполнился;2 role views,0 dialogs. Дополнительный actual served cleanSvg canary PASS; внешние запросы не выполнялись |
| Actual Loki/Tempo privacy sample | PASS с ограничением |208 records: frontend50/nginx50/API50/PG50/worker8,3 recent traces;61 known secret values + forbidden field keys + canary marker:0 matches. Это sample, не исчерпывающий аудит истории |
| Own fixture cleanup | PASS |Удалены3 own media rows,2 jobs,1 own practice,1 history и оставшаяся1 own S3 version (остальное ранее удалил штатный worker); все24 unaffected table fingerprints и другие S3 versions exact. UI/load shared fixtures оставлены их владельцам |

Отдельные отчёты: [auth](../.sites-runtime/stage-tests/security/active-auth.json), [media ACL](../.sites-runtime/stage-tests/security/active-media-acl.json), [AV](../.sites-runtime/stage-tests/security/active-media-av-normal.json), [scanner outage](../.sites-runtime/stage-tests/security/active-media-scanner-outage.json), [other outages](../.sites-runtime/stage-tests/security/active-outages.json), [fixed relay](../.sites-runtime/stage-tests/security/active-model-protocol.json), [freshness](../.sites-runtime/stage-tests/security/active-av-freshness-guard.json), [limiter](../.sites-runtime/stage-tests/security/active-bruteforce.json), [SVG browser](../.sites-runtime/stage-tests/security/active-svg-browser.json), [privacy](../.sites-runtime/stage-tests/security/active-observability-privacy.json), [exact own cleanup](../.sites-runtime/stage-tests/security/active-owned-cleanup.json). Counts отдельных harness включают свои controls и refresh; их нельзя складывать как число независимых security properties.

## Изменившийся backend frame и reuse inventory

До нагрузки исправление PostgreSQL connection budgets добавило code-only backend layer. Текущий API/worker/namespace relay используют **`sha256:b13320c013fd29eeada998fd284c7d1372b9ae08696f496b43238ae6e7470b37`**, source session.py `8c29a5b9047661c4ab2ebe706501b633afc2d65814a10dde60c5614d338e3cc9`. Current stage Dockerfile SHA **`2500033926a91eb1ce61ca894ab4e497ead3e34ca0f67ea67b9a50f5b38bee2d`**; ранее932d… относится к security frontend patch до backend layer. Frontend block/pins и live ingress00d2… не менялись; Compose SHA66d615… прежний.

Новый backend сравнен с аудированным base4ec9…:42 Python distributions name/version exact и `/var/lib/dpkg/status` SHA `1dfea3d2c41f43befbd18220ed336c64a1fb0fe339694dbc69a033b9de555295` exact. Code-only build/frame доказывает неизменность dependency base; CVE/SBOM inventory переиспользован. **Новый полный scan b133 не заявляется.** [Invariant proof](../.sites-runtime/stage-tests/security/backend-code-only-inventory-reuse.json), [current SBOM mapping](../.sites-runtime/stage-tests/security/current-sbom-index.json), [deployment frame](../.sites-runtime/stage-tests/backend-deployment/backend-frame.json). Public advisory DB сохранена в проверенном gzip archive; она не распаковывалась/не скачивалась заново ради active tests.

Текущий package inventory сохраняет25 critical occurrences с conditional/UNKNOWN/distro non-applicability, не25 подтверждённых exploit paths. Library support/remediation gates остаются открыты: archived community MinIO, inherited OS/parser packages, bundled Expat/Wasm, official CVD delivery/age alerting. Customer UI inference после нагрузки остановлен RAM guard отдельного UI harness; валидный новый reply/save/readback **не подтверждены**, security model-tags recovery не заменяет этот результат. Полный backend regression668/668 имеет отдельный QA report и не суммируется с этими checks.

## Отклонение диагностического harness и устранение

Один вызов Playwright APIRequestContext использовал отдельный TLS transport, который не наследует Chrome leaf-SPKI exception. Его автоматическая exception diagnostic вывела cookie одной собственной QA admin parent session в tool output. Значение не включено в source или публичные отчёты. Эта точная test parent session немедленно отозвана через logout: её Bearer и refresh после этого401. Остальные parents, account password/role/progress сохранены, нового password login не добавлялось. Private session reference помечен revoked. Browser test переведён на same-origin browser fetch после strict CA preflight; direct sanitizer probe завершён PASS анонимно. [Containment proof](../.sites-runtime/stage-tests/security/active-browser-diagnostic-remediation.json). Финальное сравнение57 известных secret values с67 опубликованными security files дало0 matches; это не стирает сам диагностический инцидент.

## Что не заявляется

NOT RUN: crash/RCE CVE payloads, исчерпывающий DAST всех маршрутов и всех исторических traces, actual busy/slow-model concurrency после UI RAM stop, новое обновление CVD вопреки cooldown, новый full image scan code-only backend. Staff-created guest-positive contract переиспользует backend668 и ранее принятый сценарий; новые guest fixtures ради этого не создавались. Подтверждённого application authorization bypass или stored XSS по выполненным bounded checks не обнаружено; generic scanner findings, UNKNOWN reachability и browser/XML risks остаются явно открыты.

SECURITY_DONE освобождает окно для exact shared teardown владельцами UI/load и coordinator gate. До этого нельзя говорить, что текущий dataset уже содержит только3 исходных аккаунта. Финальный source ZIP требуется пересобрать после всех разрешённых source/report изменений; прежний stage2 ZIP не описывает текущий Dockerfile/backend frame.

## Последующее закрытие локальных работ — 9 декабря

После SECURITY_DONE выполнены fresh PG+S3 restore и точный shared cleanup; итоговая read-only сверка подтверждает исходные три аккаунта, пустые остальные business-таблицы/S3 versions и включённые immutable triggers. Security checks и scans не повторялись. Customer retest отложен пользователем по ресурсному ограничению. [Итог](stage-closeout.md) · [Открытые dependency release gates](dependency-release-gates.md).

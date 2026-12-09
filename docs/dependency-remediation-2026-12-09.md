# Исправление OS/parser и XML/Wasm — 9 декабря 2026 года

Изменены исходники и сборочные рецепты в ветке `codex/dependency-hardening`. Работающий stage не обновлялся; новые образы проверяются отдельно. Хостинг, домен, замена MinIO и внешние резервные копии в этот выпуск не входят. Модель не вызывалась: ранее согласованный ресурсный блокер сохраняется.

## Системный XML-парсер

Backend/API, media worker, model gateway/relay, PostgreSQL и ClamAV обязаны устанавливать native Debian backport CVE-2026-6653. Это официальный vendor patch, применённый к закреплённым исходникам Debian с проверкой подписанного DSC, SHA-256 и нулевым fuzz. Честные версии пакетов сохраняют суффикс `+analyst1`; обновившийся native baseline останавливает сборку вместо downgrade.

[CI 48309599492](https://github.com/ilushka-off/Analyst-Lab/actions/runs/48309599492) прошёл для Debian bookworm/trixie на amd64/arm64. Сохранены provenance, лицензия, package/library SHA и build inventory. В отдельном локальном smoke поверх четырёх точных cached ARM64 images проверены фактически загруженные библиотеки, legacy XML consumer, PostgreSQL XMLTABLE/roundtrip, обычный DOCX в ClamAV (clean/custom signature), H.264 MP4 → HLS через прежний FFmpeg и отдельный gateway. Все проверки прошли. [Публичный результат с точными image IDs](evidence/native-parser-candidates-arm64.json).

Это проверка конкретных ARM64-кандидатов, а не холодная сборка всего Compose, новый rollout или общая ABI-сертификация. Официальный backport увеличивает размеры двух public structs; прежние offsets/символы и SONAME проверены. amd64-пакеты собраны и проверены CI, но локальный application runtime на x64 не запускался. Первая trixie-сборка остановилась из-за отсутствующего gpgv; после явной установки verifier все четыре CI jobs прошли. Подробнее: [рецепт и ограничения](libxml2-backport.md).

## Встроенный XML/Wasm

Поставляется custom layout Viz 3.31 / Graphviz 16.1 / Expat 2.11, собранный [CI 48307648688](https://github.com/ilushka-off/Analyst-Lab/actions/runs/48307648688) из закреплённых архивов и toolchain digest. Реальные версии проверены через compiled C API; обычные HTML-table labels и кириллица рендерятся в SVG. SHA-256 `viz-global.js`: `f95a01b62fa92df724c84a5daa0a9507c164e2bd165e3b0dbc5debd190449160`.

Installer сначала проверяет recipe/source lock, версии и все replacement bytes; normal sync сохраняет custom layout/proof побайтно и отказывает неизвестному профилю. Реальная синхронизация сохранила оба файла и пересобрала xmldom 0.9.12 фактическим esbuild 0.28.1. Лицензии и provenance включены в репозиторий. [Детали и upstream review](xml-wasm-upgrade.md).

## Результаты приёмки

| Проверка | Результат | Границы |
| --- | --- | --- |
| Полный frontend Node suite после real sync | 521 passed, 0 failed/skipped | Точные финальные assets |
| Chrome renderer/UI | 10/10 passed | Sequence/Architecture/C4/State × 2 темы, русский SVG, source/answer/SVG export, draft reload, sanitizer, network denial, cancel/recovery |
| Source syntax / catalog consistency / layout integrity | PASS | 98 application modules; 16 labs, 328 exercises, 5 domains, 4 grades |
| Native source CI | 4/4 jobs passed | Debian 12/13 × amd64/arm64 |
| Native consumer smoke | 4 candidate images passed | Exact ARM64 image/library hashes; ordinary fixtures |
| Полный backend + real AV/HLS | 767/767 passed, 0 failed/errors/skipped | Новая PostgreSQL/ClamAV, собственные UUID fixtures, named Redis ACL; 134,535 с |

Финальный backend-прогон выполнен на source commit `3c38e74` с SHA-256 проверенных backend/configs/scripts `35b5e7d23ac2d4301dab656e5dfdebc5dc48d5699e9d977eacdf5f12707dd3d6`; source до/после совпал. SHA-256 JUnit: `8b6cdb08aa87e4e0b41b096279a77cb092380c7780cc849d3d6d09f3bce718d0`. Runner/pytest exit 0, OOM false, resource guard не срабатывал, HLS fixture закрыта. Минимум доступной памяти host — 2,81 ГиБ; свободного диска — 13,60 ГиБ. Runner ограничен 1280 МиБ / 1 CPU, новая Redis — 64 МиБ; host ports не открывались.

Использованы точные кандидатные image IDs из публичного native evidence: backend `97e365bc…`, PostgreSQL `593e156c…`, ClamAV `7195ffb0…`. В работающем ClamD проверен загруженный patched libxml2 SHA, три подписанные main/daily/bytecode archives проверены sigtool и скопированы read-only с сохранением времени; новый updater/CDN не использовался. QA Redis отключает default user, выдаёт named user production command allowlist и два тестовых namespace; SCAN добавлен только для fixture cleanup в целиком отдельном Redis. Реальная проверка outside-namespace GET и CONFIG GET прошла.

PostgreSQL отдельно прошёл обычный XML custom dump/restore и Docker restart на новом owned volume: один и тот же XML SHA `47d15415591b4bd3ee32e121c8f75c464dbe8687b5a7d711a75b091d855eefd7`, loaded libxml2 SHA после restart `f01eb5bd5e2a0e4ebf79715072bb4ace37e55643525fc3072e32448d9565b1e6`. Оба временных marker DB удалены. Это проверка конкретного XML consumer, а не off-host coordinated PostgreSQL/S3 recovery.

В финальном JUnit все 54 реальные media cases прошли: AV/HLS 23/23, HLS worker 6/6, media QA 25/25. Независимая очистка подтвердила 0 собственных DB/role, 0 QA containers/networks, отсутствие версий S3 по 49 зарегистрированным UUID и 0 удалений незарегистрированных объектов. Пустые owned mountpoints удалены. SHA-256 публично безопасной локальной acceptance summary: `170dd00f91a618627f3e0284b85ad576083c4f928ab47a92ba1035fb0f9613e4`.

Ранние QA-попытки не приняты: исправлены параметры изолированной тестовой среды (HBA, production FFmpeg wrapper, объём PGDATA и Redis ACL), после чего весь набор повторён с новым UUID. Итоговый PASS относится к последнему запуску. PGDATA использует новый owned disk volume с WAL 64/32 МиБ и checkpoint 60 с; отдельный watcher ограничивает наблюдаемый объём 512 МиБ. Docker local volume не предоставляет аппаратную quota.

Chrome использовал изолированный профиль, текущие frontend-файлы, публичные brief и синтетического пользователя. Это не доказательство backend persistence или полного student → teacher flow. Page errors и внешних запросов не было. Экранные материалы демонстрации содержат только синтетические данные. Приватные логи, credentials, CVD и runtime state в Git не включаются.

## Что остаётся перед внешним production

Все три release gates остаются `open`, приоритет P0. Частичная remediation записана отдельно от closure evidence в [машинном контракте](../configs/production/dependency-gates.json).

- `inherited-os-parser`: конкретный исходный дефект libxml2 исправлен и обычные consumers проверены. Нужны финальный exact-image SBOM/advisory inventory и triage остальных OS findings; нулевые findings или полная ABI-совместимость не заявлены.
- `embedded-layout`: Expat обновлён, но upstream [CVE-2025-66382 / #1076](https://github.com/libexpat/libexpat/issues/1076) и [#1160](https://github.com/libexpat/libexpat/issues/1160) остаются открытыми. Применимость к Graphviz не установлена как отсутствующая. Ограничения worker, сети, размера/времени и 256 MiB Wasm heap сохраняются, но не закрывают gate автоматически. Нужны проверенное upstream исправление либо отдельное решение по остаточному риску/замене engine.
- `storage-support`: сопровождаемый S3 target и version-preserving миграция MinIO ещё не выбраны; внешние backup/restore, HTTPS/identity и hosting/domain остаются отдельными production-задачами.

Независимая byte-identical пересборка библиотек не измерялась. Эти результаты подтверждают конкретную доработку и регрессию, а не разрешение внешнего развёртывания.

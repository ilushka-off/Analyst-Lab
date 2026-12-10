# Приёмка публичного профиля — 10 декабря 2026

## Область

Проверен локальный кандидат `public` на ARM64 с синтетическими аккаунтами и собственной PostgreSQL/Redis. VPS пользователя и действующий полный stage не обновлялись. Сертификат на реальном домене в этой приёмке не выпускался. `v1` не изменяется. Публичный запуск через операторский CLI остаётся защищён отдельным release admission; локальная кандидатная проверка не заменяет принятие зависимостей для amd64.

## Проверки

| Проверка | Результат |
|---|---|
| Полный frontend suite, включая настоящий nginx и доверенные/поддельные forwarded headers | 656 PASS, 0 failed/skipped |
| Backend и операторские проверки с отдельной PostgreSQL и Redis ACL | 1002 PASS + 32 subtests; 11 deselected |
| Source syntax | 112 modules PASS |
| Каталог | PASS: metadata 17 labs / 388 exercises / 5 domains / 4 grades; Customer выключен в доступных новых тренировках |
| Приватный контейнерный профиль перед переходом | 4 healthy |
| Синтетический админ/студент, импорт JSON, SQL/ER/Broker практики | 2 пользователя, 1 пакет, 3 практики |
| Backup/restore | exact rows/sequences/DDL/relation+schema ACL совпали; QA restore DB удалена |
| Переключение конфигурации | installationId/project/compose.env и точный снимок БД сохранены |
| Публичные кандидаты API/nginx/PostgreSQL/Redis | 4 healthy, host binding только loopback |
| Вход после перехода | прежние пароли/ID, Secure+HttpOnly cookie, роли админ/студент PASS |
| Сохранённые данные | импортированный пакет и все 3 practice ID доступны |
| Публичные ограничения | JSON/CSV доступны, XLSX 503, файлы PlantUML 404 |
| Повторный запуск | точный снимок БД до/после совпал |
| Отказ публичного CLI при открытом native gate | PASS, отказ до изменения сервисов |
| Итоговые операторские/inventory/offline-review проверки после добавления source revision guard | 204 PASS |

Реальные S3/AV/HLS suites не запускались: медиа отключены в этом профиле. Помимо четырёх специализированных media test files, исключены 11 реальных media cases в смешанных наборах. Существующие unit/guard-проверки отключённых функций проходили. Ранние прогоны с неверной сетью QA PostgreSQL/отсутствующим Redis не приняты; итоговый прогон выполнен после исправления изоляции. Найденный прямой SQL в сервисе каталога перенесён в существующий репозиторий; тесты поведения каталога сохранены.

## Кандидатные артефакты

API локального прогона ARM64: `sha256:f8dcc6734136bc33c8db88a1b2d0e4a25645215f8598185ee9aec682f3c00d65`. nginx локального прогона ARM64: `sha256:9852447a436d645f5af3e44766e58e1c5977561abf9ab948ffe9810c8b62923f`. PostgreSQL ARM64: `sha256:c036cddc65be9be724fda196fab521ccb7885e6be05602b01dba58418a1a18fb`. Redis использует закреплённый multiarch digest из Compose.

Actual public frontend build: `717cc3da9d8e4587d757f333`, manifest SHA-256 `6edefd0add93fe9a64d24ba508e22ead474e799f135b89f6dceab7333c9361a3`. Проверены отсутствующие worker/vendor engine, включая retained graphs; JSON logger запускается без native Expat/SQLite, API — без FFmpeg/libxml2/Expat/SQLite/UV/pip. Это подтверждает конкретные кандидатные bytes, а не идентичность будущей VPS-сборки.

## Итоговая native CI

[GitHub Actions — обе архитектуры PASS](https://github.com/ilushka-off/Analyst-Lab/actions/runs/48562992864). Проверенный runtime commit: [`ebcd0f8fd283efbc8703a5696a14a2398a6afce5`](https://github.com/ilushka-off/Analyst-Lab/commit/ebcd0f8fd283efbc8703a5696a14a2398a6afce5). Фиксация результатов этой приёмки меняет только Markdown; runtime-код соответствует указанному коммиту.

| Платформа | Frontend | Backend/operator | Пропуски/ошибки | Python |
|---|---:|---:|---:|---|
| native amd64 | 656 PASS | 354 PASS | 0 / 0 | CPython 3.14.11 |
| native arm64 | 656 PASS | 354 PASS | 0 / 0 | CPython 3.14.11 |

На обеих платформах проверены unprivileged nginx, обычный PostgreSQL XML, права PGDATA 0700, вход админа/студента и Secure/HttpOnly cookie, публикация JSON/CSV, запрет студенческого импорта, отказ XLSX до парсинга XML, выключенные Customer/регистрация и сохранение тренировки после настоящего перезапуска API. Все три собственных образа имеют точную ревизию проверенного коммита. Временные сервисы удалены с проверкой владельца. Redis сохраняет собственную upstream provenance.

Скачанные артефакты дополнительно проверены локально: hashes CI manifest/SPDX/package inventory/license, архитектура ELF, точный commit и успешная очистка. govulncheck выполнен без запуска gosu и без внешней отправки SBOM, на локальной официальной Go DB (снимок 4 декабря 2026): **0 symbol findings** на каждом точном ELF; Отдельно учтены 67 записей уровня модулей/пакетов; обзор gosu опирается на наличие затронутых функций в точном ELF. Analyzer SHA-256 `90801452089d3b2032fa3b30856e7244007f21c4c00cb0958df3093812191205`.

- **amd64**: `public-ci.json` SHA-256 `b4f8a33a287925fc2153aa9e446fb5a02790d34c77dd6944253c93ef4a575b5c`; локальная сверка артефактов SHA-256 `d00c0d80126a1a91c97ef1a12773d105a9403eed097bdb81cf0ef060dca5a760`; gosu ELF SHA-256 `b1892636c281590f34bc63c1118f058cd9de66c4ea463772e3909672d8b302ac`.
- **arm64**: `public-ci.json` SHA-256 `13ee674e023579ac2fca93a437dad674efa0124716b439a1acd394a198843cfa`; локальная сверка артефактов SHA-256 `6844559f4c391ee249d1c0d53764706d8fd59547fb88e3c01f8392e1e29cf76a`; gosu ELF SHA-256 `c216cb762520edb5ab0acb21cb9bc4bcc5f1544d365e8952a21514f04ea233ee`.

| Платформа | Роль | Точный image ID | Package inventory SHA-256 |
|---|---|---|---|
| linux/amd64 | api | `sha256:f935d252a11e96dfb009aff6309fd9989c931154e81688e542a1740357667b8b` | `713700b84b8353fb410091a6e330ee23f0381baf27f5839c40bc28747df0c7de` |
| linux/amd64 | postgres | `sha256:578d8df0a72f9f37c19d74becfbacfb8f0aca437b8e536308ffd48d38ca7681b` | `1bcc198dfac2ee32d193e98bddd923fed37c329bcd4da33c6434e614af07e2a2` |
| linux/amd64 | nginx | `sha256:e473c2f7abc6ce67a6b7fc2d6d200fe0182a23594860baee46b9751d7b630abf` | `2759ab70f5436ff6499acf07e040db55beef6545e26e571f2c5bdc88f339ccbe` |
| linux/amd64 | redis | `sha256:d58692085df2aa2578185151a82c0890cf7f5831d9c0e1f0b285959f792388ff` | `e62e6b7699ea22409ccf747ed6376e6f95f562836f03f653a1835635077edae8` |
| linux/arm64 | api | `sha256:d62c02c6bd91f41a7cc45031e720ddf202cd03a12fce3f1bd059928776ed5290` | `acf6689966e1bdac2845b077391e06643b5ab6724ae336bf49f3db263c79f53e` |
| linux/arm64 | postgres | `sha256:fc2e6cd53fa29ad6e31a502af91761149b39885c20bc9449245bf7e55cbad1af` | `eb4392224da3e6cb07fb3719102f325730312e978026cfcaf261f09cf064bdb6` |
| linux/arm64 | nginx | `sha256:b2b22d4b3750ec096fc9ee043ce9db58cc88d619d2c6a58e01e21cdce25a3075` | `2759ab70f5436ff6499acf07e040db55beef6545e26e571f2c5bdc88f339ccbe` |
| linux/arm64 | redis | `sha256:1ec95c66cf7e4fcd04020e7e27a85cba983c9bce09310319978327a957ece827` | `da7f2df8faa6a1a578c577f5c65fac220ac99de18db71c926330b17f55cd4bd4` |

Package inventory здесь **наблюдённая, не допущенная**. Отличия amd64 от локального ARM inventory: Debian grep `3.11-4` вместо `3.11-4+b1` и метка времени служебного `.redis-rundeps`; остальные сопоставленные версии совпали. Равенство версий не переносит архитектурные доказательства и не закрывает оставшиеся `UNKNOWN`. Во всех новых отчётах `releaseAccepted:false`; native gate остаётся открытым, будущая VPS-сборка не допущена.

## Условия допуска

Защита от устаревших образов: публичная приёмка требует чистый Git HEAD и соответствующие project revision labels API/nginx/PostgreSQL до offline image probes. Локальные image IDs выше относятся к функциональному прогону до добавления финальных labels; они не являются допущенными production-образами. Redis проверяется как отдельно закреплённый upstream.

Expat upstream не объявляется исправленным: согласованно исключены две точки потребления — PlantUML и XLSX в публичном профиле. Full/pilot функциональность сохранена. Отдельные публичные exclusion gates не закрывают общий storage/embedded-layout gate полной версии.

Условием будущего принятия native dependencies остаётся ограниченный контракт публичных HTTP-интерфейсов: фиксированные SQL-запросы, UTF-8, GSS negotiation disabled у API, отсутствие raw DB ports/серверного выполнения студенческого SQL и пользовательских URL, закрытые media/Customer. Уязвимые системные компоненты могут оставаться в образе; их неприменимость для этого контракта не равна исправлению библиотеки. Новый SQL runner, encoding selector, сервис, включение media или изменение исходников требуют нового review.

См. отдельные точные inventory/advisory/disposition JSON в `docs/evidence/public-*`. После проверки полного vendor feed остаются 14 совпадений `UNKNOWN` в API/PostgreSQL — восемь уникальных CVE-кандидатов. Они не объявляются доказанными уязвимостями публичного API, но завершённого обоснования неприменимости пока нет. Даже успешный native CI не закрывает этот блокер. Публичный запуск VPS заблокирован до принятия зависимостей и точного package fingerprint. Подробный порядок перехода и отката: [vps-public.md](vps-public.md). Внешний автоматический backup остаётся отдельной эксплуатационной задачей.

## DNS и внешний адрес

10 декабря 2026, 16:40 MSK: авторитетный сервер зоны `.ru` возвращает делегирование на `ns1.firstvds.ru` и `ns2.firstvds.ru`; FirstVDS, системный resolver и Google DNS возвращают A `80.74.28.238`. Обычный HTTP-запрос к `http://analyst-lab.ru/` получает ожидаемый `503` от предварительного nginx vhost. Это проверка DNS/маршрута до заглушки; HTTPS-сертификат и публикация приложения этой проверкой не подтверждаются.

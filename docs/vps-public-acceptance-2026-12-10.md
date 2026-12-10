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

Реальные S3/AV/HLS suites не запускались: медиа отключены в этом профиле. Помимо четырёх специализированных media test files, исключены 11 реальных media cases в смешанных наборах. Существующие unit/guard-проверки отключённых функций проходили. Ранние прогоны с неверной сетью QA PostgreSQL/отсутствующим Redis не приняты; итоговый прогон выполнен после исправления изоляции. Найденный прямой SQL в сервисе каталога перенесён в существующий репозиторий; тесты поведения каталога сохранены.

## Кандидатные артефакты

Финальный API ARM64: `sha256:f8dcc6734136bc33c8db88a1b2d0e4a25645215f8598185ee9aec682f3c00d65`. Финальный nginx ARM64: `sha256:9852447a436d645f5af3e44766e58e1c5977561abf9ab948ffe9810c8b62923f`. PostgreSQL ARM64: `sha256:c036cddc65be9be724fda196fab521ccb7885e6be05602b01dba58418a1a18fb`. Redis использует закреплённый multiarch digest из Compose.

Actual public frontend build: `717cc3da9d8e4587d757f333`, manifest SHA-256 `6edefd0add93fe9a64d24ba508e22ead474e799f135b89f6dceab7333c9361a3`. Проверены отсутствующие worker/vendor engine, включая retained graphs; JSON logger запускается без native Expat/SQLite, API — без FFmpeg/libxml2/Expat/SQLite/UV/pip. Это подтверждает конкретные кандидатные bytes, а не идентичность будущей VPS-сборки.

## Условия допуска

Expat upstream не объявляется исправленным: согласованно исключены две точки потребления — PlantUML и XLSX в публичном профиле. Full/pilot функциональность сохранена. Отдельные публичные exclusion gates не закрывают общий storage/embedded-layout gate полной версии.

Native dependencies принимаются только в ограниченном контракте публичных HTTP-интерфейсов: фиксированные SQL-запросы, UTF-8, GSS negotiation disabled у API, отсутствие raw DB ports/серверного выполнения студенческого SQL и пользовательских URL, закрытые media/Customer. Уязвимые системные компоненты могут оставаться в образе; их неприменимость для этого контракта не равна исправлению библиотеки. Новый SQL runner, encoding selector, сервис, включение media или изменение исходников требуют нового review.

См. отдельные точные inventory/advisory/disposition JSON в `docs/evidence/public-*`. До фактической amd64-приёмки и принятого package fingerprint публичный запуск VPS блокируется. Подробный порядок перехода и отката: [vps-public.md](vps-public.md). Внешний автоматический backup остаётся отдельной эксплуатационной задачей.

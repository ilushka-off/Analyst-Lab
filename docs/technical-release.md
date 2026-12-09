# Три технические доработки — итог 08.12.2026

Все три согласованные задачи завершены на localhost, без ngrok. Аккаунты и прогресс основного профиля сохранены. [Независимый QA](technical-qa.md) · [Docker: запуск и доступ](compose-local.md).

| Задача | Результат |
| --- | --- |
| Bearer challenge для 401 | Один безопасный `WWW-Authenticate` с фиксированным realm на JSON/ASGI 401; прежний явный logout challenge сохранён, 403/404 не меняются. [Контракт](api-bearer-auth.md) |
| Диагностика локального запуска | Capture v2 сохраняет стадию, класс, exit/status и ограниченный безопасный stderr; проверены crash, timeout, порт, параллельный CLI, поздняя готовность и неверная схема. [Инструкция](native-startup-diagnostics.md) |
| Полный core Compose runtime | Реальные build/up восьми сервисов, свежая установка, отдельная восстановленная копия, роли/Bearer, документы/AV/HLS, restart/persistence и optional existing-model Customer. [Управление](compose-local.md) |

## Проверки и сохранность

Окончательный Python-набор: **576 passed, 0 failed/errors/skipped**, 95,31 секунды, одно предупреждение зависимости. Это `backend/tests` и `backend/tools/tests`; targeted HTTP/startup и независимые cases являются частью набора, их числа не суммируются. Frontend c2 и его код не менялись: прежние **502 JS passed** приводятся как предшествующая приёмка, не новый прогон.

Реальная Docker-проверка включила вход трёх ролей, cookie-only/неверный Bearer/Origin/ACL, fresh UI и восстановленный сохранённый ответ. Настоящие PDF и MP4 прошли отдельный Docker MinIO/ClamAV/worker, безопасный EICAR отклонён. Три media browser-сценария прошли: PDF bytes hash, HLS metadata/Bearer и cookie-native 200/206 с фактическим воспроизведением. Linux decoder/arena fix сохраняет прежние AS/RSS/CPU/time/disk ограничения.

После полного stop/start core сохранились **тот же Bearer и parent cookie**, SHA PDF/master/variant/segment и все 18 свежих бизнес-rowset, включая тогда ещё существовавшие QA fixtures. Восстановленная копия проверена UI/HTTP и повторным SQL-сравнением 18 таблиц с оригиналом. Optional Customer прошёл настоящее student practice→Customer inference→сохранение; новая модель не скачивалась.

Финальная независимая сверка после согласованной очистки: **18 исходных native-таблиц и 18 таблиц Docker-копии совпадают с baseline**, ledger 001–008 совпадает; 20 критичных native private hashes/modes сохранены. Старый 8080 остался offline, его 15 private hashes/modes совпадают; постзагрузочная SQL-проверка старой базы не выполнялась. Native PostgreSQL/Redis/MinIO и Alloy сохранили свои идентичности; app/API/Grafana/Loki/Tempo/Alloy/MinIO отвечают успешно.

Собственные QA-данные удалены только после отдельного явного согласия пользователя на точный snapshot: 4 assets, 1 lesson, 4 jobs, 5 renditions, 1 practice с историей и 7 существующих object versions. Повторно проверены UUID/revisions/markers/owners/project и VersionID; **19 нецелевых rowset до/после очистки совпадают по count/SHA**. Все 7 версий удалены, остаточных versions/markers на точных ключах нет. Аккаунты, роли, quota, native и копия не входили в очистку. [Безопасный отчёт](../.sites-runtime/technical-qa/core-cleanup.json). Приватный полный operation report: `.local/technical-qa/core-cleanup-operation.json`.

Полный fresh pre-QA исторический SHA не снимался: не заявляем выдуманное «восстановление начального fresh baseline». Вместо этого доказаны неизменность нецелевых rowset на границе очистки, сохранность seed-аккаунтов и отсутствие утверждённых QA UUID. Fresh осталось 3 demo-аккаунта, курс/тема/группа, учебный урок и два ДЗ; media и QA practice отсутствуют.

## Доступ и ограничения

Основной native: http://127.0.0.1:8088/learning; свежий Docker: http://localhost:8180/learning; копия: http://localhost:8181/learning; Grafana: http://127.0.0.1:3300. Контуры оставлены работающими. Native/копия используют прежний `.local/demo-credentials.md`; fresh — отдельный `.local/core-compose/uat/demo-credentials.md`; Grafana — `.local/observability/grafana-credentials.md`. Файлы приватные 0600, пароли в публичные документы/образы не включены.

Историческая причина одного старого nonzero start неизвестна: прежний stderr не сохранился. Она не называется TIME_WAIT и не остаётся активной задачей диагностики — новый capture проверен воспроизводимыми отказами. Существование challenge также не означает реализацию полного OAuth/OIDC.

Это локальная приёмка на Mac ARM64, не production certification. Остались отдельные production-задачи: HTTPS и внешний IdP, email verification, off-host backups с восстановлением, метрики/алерты, нагрузка/отказоустойчивость и обслуживание закреплённых образов. Optional model использует общий уже установленный inference-сервис; контейнеры с весами не поставляются. Native File Provider ограничивает bind-mount логов, поэтому existing Alloy остаётся нативным. AL-005/006 завершены в согласованном первом объёме; мобильная адаптация исключена, новая программа курсов не является обязательным остатком.

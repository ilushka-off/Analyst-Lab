# Закрытие локальных работ Analyst Lab — 9 декабря 2026

Запрос выполнен в уточнённом объёме: сохранить исходники в Git, завершить доступную локальную приёмку и подготовить production-настройки. Повторный живой Customer inference отложен пользователем из-за памяти. Полная приёмка Stage 3 с этим сценарием остаётся незавершённой; работающий stage не объявляется внешним production.

## Выполнено

- Создан локальный Git-репозиторий `main`; исходный коммит `2754f6a` сохраняет 1521 файл. Прежних Git-метаданных не было, исторические коммиты не восстановлены. `.local`, секреты, БД/S3, окружения, сборки и release ZIP исключены из Git; обязательный `customer-scenarios.json` сохранён и разрешён в `.gitignore`.
- PostgreSQL и MinIO восстановлены в отдельные QA-ресурсы. Последний свежий снимок после load cleanup: все 18 business-таблиц и ledger совпали, восстановлены точные восемь S3 versions и 741254 байта. Приватные dump/archive и restore-ресурсы сохранены; live данные ими не заменялись. Это локальный restore, без off-host encryption.
- Удалены только зарегистрированные load/UI fixtures по проверенному плану и точным Key+VersionId. Финальная read-only сверка: исходные три account rows побайтно совпадают со Stage 1; остальные 17 business-таблиц, media jobs и S3 versions/delete markers пусты. Обе защиты неизменяемых сдач включены. Все 14 долгоживущих stage-сервисов работают, настроенные healthchecks healthy; строгий TLS четырёх origins и публичный `/api/account/config` подтверждены.
- Подготовлены [production-шаблоны и офлайн preflight](production-setup.md), включая HTTPS/proxies, закрытую регистрацию, PG/Redis TLS, private versioned S3, encrypted off-host backup policy, RPO/RTO и Grafana/AV параметры. Префлайт не развёртывает сервисы, не делает сетевых запросов и не подтверждает доставки/backup. Незаполненный шаблон и три открытых dependency gates корректно блокируются.
- [Dependency gates](dependency-release-gates.md) содержат обязательные решения и доказательства по storage, OS/parser и embedded XML/Wasm. Vendor sync проверяет provenance/версии/хеши до копирования и отказывается затереть будущий custom layout. Vendor assets, runtime-код, миграции и образы этим выпуском не менялись.

Первая cleanup-попытка успешно выполнила точные DB/S3 операции, но ошибочно проверяла несуществующий readiness URL `/api/account/policy`. Исходный журнал сохранён с отказом. Путь исправлен, добавлена проверка контракта; повторных удалений не было. Отдельная финальная read-only сверка выше прошла.

## Проверки и доказательства

| Проверка | Результат |
|---|---|
| Production preflight + package guards | 112 pytest PASS (90 + 22), без сети и runtime mutations |
| Vendor sync | 4 новых Node tests PASS; `--check-layout` PASS; все 14 vendored файлов сохранили SHA |
| Operator cleanup | Cross-process hashing, Unicode/newline, отказ unsafe UUID и `-O` до connect, соответствие readiness-контракта; exact plan/fresh backup проверены до исполнения |
| Принятый runtime regression | Прежний полный 668/668 Python PASS; runtime source не менялся. Targeted/operator проверки к этому числу не прибавляются |
| JavaScript приложения | 502 базовых проверки подтверждены аудитом; новые четыре sync cases проверены отдельно |
| Новый deployment ZIP | 680 members; CRC, allowlist, hashes и known-credential scan PASS; все 676 исходных members совпали с текущими файлами |

Машинная сводка: [stage-closeout-20261209.json](evidence/stage-closeout-20261209.json).
Рабочие доказательства, исключённые из Git/ZIP: [fresh restore](../.sites-runtime/stage-qa/stage-backup-restore.json), [load cleanup](../.sites-runtime/stage-tests/load/teardown.json), [UI cleanup journal](../.sites-runtime/stage-tests/finalization/ui-cleanup-execution.json), [окончательная read-only сверка](../.sites-runtime/stage-tests/finalization/ui-final-state.json), [ресурсное окно Customer](../.sites-runtime/stage-tests/ui/customer-maintenance.json).

Новый [архив](../releases/analyst-lab-stage-source-20261209.zip): 14673263 байта, SHA-256 `588c6c90f11be6a4e963bd1760799ad0e1375eb9c29208f50f8c760781a92009`. Прежний ZIP не заменялся. Это source/deployment пакет без пользовательских данных, секретов, моделей, Docker images и frontend/dist, с отдельными production-шаблонами.

## Зафиксированный остаток

**P1 — ресурсный блокер AL-004.** Для холодной Qwen3 с прежним 2 GiB guard требовался расчётный стартовый запас 5.25 GiB. После паузы только шести своих stage-сервисов максимум составил около 3.13 GiB: новый Chrome/inference не запускался. Те же контейнеры возвращены в running/healthy, loaded models — 0. Пользователь выбрал зафиксировать блокер и завершить остальное. Valid reply → PostgreSQL save → new-context readback в текущем stage не объявляются PASS. Для следующей попытки нужны свободная память, новое зарегистрированное тестовое задание и новый контролируемый QA-сеанс: прежние QA actors/works очищены.

**До внешнего production:** выбрать поддерживаемый storage и закрыть parser/Wasm release gates; задать реальные origins/secret store, независимое backup-размещение и фактически проверить restore, monitoring/доставку уведомлений. Внешний IdP/email workflow требует отдельной конфигурации. Полная программа курсов, автоматическое оценивание и мобильная поставка не добавлялись в согласованный объём.

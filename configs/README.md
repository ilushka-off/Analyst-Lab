# Конфигурация локального запуска

Актуальная проверенная инструкция полного core Docker: [docs/compose-local.md](../docs/compose-local.md). Итог трёх технических задач и сохранности данных: [technical-release.md](../docs/technical-release.md), независимый [QA](../docs/technical-qa.md). На 08.12.2026 core действительно собран и запущен, это не только config-check. Native 8088 и Grafana остаются отдельными работающими контурами.

| Каталог/файл | Назначение |
| --- | --- |
| `compose.yml` | Восемь core-сервисов: PostgreSQL, Redis, API, MinIO, storage-init, ClamAV, worker, nginx |
| `compose.local-model.yml` | Только opt-in API frontplane для fixed local-model bridge; default internal policy не меняется |
| `docker/` | Образы API/worker/nginx, безопасный runtime render relay, nginx stderr sanitizer, FFmpeg budget wrapper |
| `postgres/01-init.sh` | Миграции 001–008 и ограниченные runtime grants для нового пустого тома |
| `nginx/` | HTML gates, reverse proxy, guest shells и внутренняя выдача материалов |
| `storage/` | Закреплённая сборка MinIO/mc и приватные bucket/policy/versioning/lifecycle |
| `clamav/` | Ограничения демона; официальный Docker image также запускает FreshClam |
| `observability/` | Отдельный Grafana/Loki/Tempo; native Alloy читает безопасные native логи |

Текущий изолированный проект `analyst-core-uat-e90abe06`: localhost8180, отдельный MinIO9100/9101; копия accounts/progress — localhost8181. Приватный конфиг `.local/core-compose/uat/compose.env` и manifest не публикуются. Новые секреты создаёт `npm run compose:setup`, обычный start не создаёт demo users. Пароли свежего тестового контура — `.local/core-compose/uat/demo-credentials.md`, mode 0600. Init не обновляет уже существующий том автоматически; используйте явный maintenance upgrade, не удаляйте volumes.

Docker logs ограничены 10 MiB × 3, nginx санитизирует stderr до записи; PG не пишет raw SQL/error values. API/worker используют scoped MinIO credentials и ограниченную PG-роль. Worker сохраняет Linux AS/RSS/CPU/time/disk guards; decoder threads и Docker glibc arenas ограничены без снятия sandbox. Реальная проверка включает ClamAV/EICAR и upload→HLS→браузер.

Default API backplane не имеет внешнего доступа. Optional model явно включает override, использует существующую host Ollama через allowlisted sidecar в API netns, без скачивания весов/публикации порта. Это локальная поддержка Customer, не production model hosting. Команды lifecycle, bootstrap admin, demo seed, ограничения и сохранение данных — в [полной инструкции](../docs/compose-local.md).

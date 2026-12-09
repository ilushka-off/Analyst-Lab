# Условия выпуска зависимостей в production

Проверено 9 декабря 2026 года. Этот документ готовит внешний выпуск; он не разрешает внешнее развёртывание и не объявляет локальный stage production-сертификацией. Рецепты системного парсера и vendored XML/Wasm обновлены в отдельной ветке; работающие контейнеры не обновлялись. Результаты текущей приёмки описаны в [отчёте доработки](dependency-remediation-2026-12-09.md). Машинный контракт: [`configs/production/dependency-gates.json`](../configs/production/dependency-gates.json).

## Текущее решение

Три обязательных условия остаются открытыми: `storage-support`, `inherited-os-parser`, `embedded-layout`. Их приоритет **P0 перед внешней эксплуатацией**. Они не означают обнаруженные три успешные атаки на localhost. Severity из package feed, наличие пакета в образе и достижимость уязвимой функции — разные факты; UNKNOWN нельзя заменять ни подтверждённым exploit, ни отсутствием риска.

В manifest записаны проверенные source pins, SHA-256 исходных файлов и immutable IDs принятого stage. Это снимок от указанной даты. Mutable Docker `FROM` tag не является immutable pin, а исторический image ID не подтверждает текущий запущенный контейнер или следующую сборку. Публичный архив может не включать приватные рабочие артефакты QA; исторический контекст описан в [отчёте безопасности stage](stage-security-test-report.md).

| Условие | Фактическое состояние | Что требуется для закрытия |
|---|---|---|
| `storage-support` | MinIO и mc собраны из закреплённых архивированных community sources. OIDC/LDAP выключены: это ограничивает конкретные feature paths, но не обеспечивает сопровождение storage. | Поддерживаемый сервис/дистрибутив и принятые условия лицензии; карта версий объектов и PostgreSQL references; приёмка миграции, media/ACL, restart и восстановления на изолированной копии. |
| `inherited-os-parser` | В Docker-рецепты backend/PG/AV включён native Debian source backport CVE-2026-6653; сохраняется честный суффикс +analyst1. Нужна приёмка точных candidate images и остаточных OS findings; сборка пакета не закрывает весь gate. | Поддерживаемый fixed base/backport или проверенная сборка; точные installed versions и image digests; новый inventory/triage и parser/media regression с прежними ограничениями. |
| `embedded-layout` | Vendored custom profile содержит фактически проверенные Graphviz 16.1.0 и Expat 2.11.0. Upstream #1076/CVE-2025-66382 и #1160 остаются открытыми; применимость к ограниченному runtime не признана отсутствующей. | Принять результаты actual engine/browser и sync preservation, затем отдельно оценить оставшиеся upstream XML DoS issues. Новая версия и bounded worker не являются blanket security closure. |

## Поддерживаемое хранилище

Исходные версии и build context находятся в [`configs/storage/Dockerfile`](../configs/storage/Dockerfile). Upstream [MinIO repository](https://github.com/minio/minio) помечен archived/no longer maintained и направляет к AIStor. Это не основание молча принимать новую коммерческую лицензию, менять поставщика или конвертировать рабочий data volume.

Сначала выбрать поддерживаемый target и ответственность за обновления. Затем восстановить PostgreSQL и объекты в изолированном контуре. Приложение обращается к **конкретному VersionId** и проверяет его при чтении: [`backend/app/storages/s3.py`](../backend/app/storages/s3.py). Для каждого используемого bucket/key/version должны быть подтверждены bytes и либо сохранённый ID, либо точная согласованная карта новых IDs с обновлением DB references. Учитываются прежние версии и delete markers. Обычный mirror текущих объектов не является доказательством такого восстановления; [vendor recovery guidance](https://docs.min.io/aistor/operations/failure-and-recovery/recover-after-site-failure/) отдельно ограничивает этот способ.

Exit proof должен включать signed upload, настоящий AV, PDF и HLS master/variant/segment, Range, права трёх ролей и отзыв публикации; затем restart и согласованное восстановление PostgreSQL вместе с объектами. Данные и credentials основной установки не являются тестовыми fixtures.

## OS и XML parser

[Debian tracker](https://security-tracker.debian.org/tracker/CVE-2026-6653) на дату проверки указывает vulnerable для bookworm/trixie и fixed для более нового source package в unstable. Подмена stable runtime на unstable ради номера версии не является принятым решением.

Для выбранного vendor base/backport нужны точные версии установленных пакетов, primary fix evidence и immutable digest. Полный final inventory следует сопоставить с runtime features. Distro-specific non-applicability, feature-disabled и UNKNOWN оформляются отдельно; глобальное подавление всех findings одной библиотеки недопустимо. Проверка обычных PDF/MP4 и настоящего AV/HLS должна сохранить AS/RSS/CPU/time/disk guards, uid/caps и fail-closed. Exploit/crash payloads не требуются для этих критериев выпуска.

## Browser Wasm и воспроизводимость

Текущая цепочка записана в [`provenance.json`](../frontend/src/vendor/plantuml/provenance.json). Официальный [Viz 3.31.0](https://github.com/mdaines/viz-js/releases/tag/release-viz-3.31.0) включает Graphviz 16.1.0/Expat 2.8.5; последующий [Expat 2.11.0](https://github.com/libexpat/libexpat/releases/tag/R_2_11_0) содержит дополнительные исправления. Обновить только Viz до 3.31.0 и объявить все XML risks закрытыми нельзя. Выбор новой цепочки должен включать обзор применимых upstream fixes, а не только сравнение номеров; новые advisory после приёмки требуют нового review.

Для намеренной замены layout в provenance задаётся отдельный `layout.profile` (например, `reviewed-custom-layout`), точные версии и hash. [`sync-plantuml.mjs`](../scripts/sync-plantuml.mjs) до копирования проверяет профиль, версии и SHA-256 npm source и vendored target. Исторический manifest без поля profile распознаётся только как текущая цепочка `plantuml-core-distribution`; изменённый hash/tuple отклоняется. Новый custom profile требует явного обновления источника синхронизации: штатный sync не должен перезаписать его старым `viz-global.js` из `@plantuml/core`.

Без записи в файлы текущий профиль проверяется командой:

```sh
node scripts/sync-plantuml.mjs --check-layout
```

Это проверка согласованности текущей цепочки, **не закрытие `embedded-layout`**. После настоящего обновления нужны actual-engine Sequence/C4/State/Architecture, русские подписи и темы, worker cancel/timeout/network denial, cleaned SVG/export и просмотр сохранённой работы преподавателем в браузере.

## Доказательства закрытия

Для открытого gate `evidence` пуст. Поле `remediation` описывает частичное исправление и не является доказательством закрытия. Изменение `status` на `closed` само по себе ничего не подтверждает. Production preflight должен потребовать непустой массив `{path, sha256}`: project-relative публичный JSON proof без symlink/private credentials, совпадающий SHA-256 и поля `accepted: true`, `gateId`, равный ID условия. Затем ответственный проверяет каждый `exitCriteria` и указывает результаты в proof. Hash и tag доказывают происхождение принятого результата, а не независимую оценку его содержания. `productionReady` в manifest не является источником истины: допуск вычисляется по обязательным условиям и проверенным доказательствам.

Статусы не следует автоматически закрывать по отсутствию CVE в одном scanner feed или по одному healthcheck. Внешние advisory не запрашиваются при каждом локальном preflight; обновление inventory выполняется отдельной контролируемой процедурой с датой и exact image identity.

## Уже принятая доработка ingress

Stage nginx/admin-proxy закреплены в `00d2a86c…`, nginx `1.28.3-r12`, OpenSSL `3.5.10-r0`, Brotli `1.2.1-r0`; четыре неиспользуемых module packages удалены. Повторный scan сообщил 0 CRITICAL **для этого ingress image**. Прочие severity и другие images сохранили findings. Историческое исправление записано отдельно в `completedRemediations`; оно не закрывает три условия выше и не является новым scan или новым production deploy.

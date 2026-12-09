# Независимый review очистки stage — этап 2

8 декабря 2026 года. Результат: **PASS для указанного артефакта**. Проверка относится к очистке исходников и переносимому source/deployment ZIP; нагрузка и аудит уязвимостей относятся к этапу 3.

## Согласованный scope

Независимо проверены размер, SHA-256 и отсутствие активных ссылок для четырёх удаляемых файлов: `configs/nginx/Dockerfile`, корневых `release-manifest.json`, `.DS_Store` и `.srl`. Всего 492 276 байт. Точный scope и исходные hashes сохранены в [proposal](../.sites-runtime/stage-cleanup/proposal.json), фактически применённая очистка — в [cleanup](../.sites-runtime/stage-cleanup/cleanup.json). Приватная резервная копия исходников проверяется отдельным QA.

Прямые npm-зависимости сокращены с 29 до 10. Уменьшенный lock сформирован offline: 178 dependency paths, без новых путей и изменений версий оставшихся пакетов. Installers проверяют сохранённые библиотеки и esbuild. Все прямые Python-зависимости, legacy source для контрактных тестов и catalog export, исходные tests/docs, vendor/WASM/assets/licenses, активные dist/node_modules/venv и приватные данные сохраняются.

## Проверенный артефакт

[analyst-lab-stage-source.zip](../releases/analyst-lab-stage-source.zip) — 14 650 298 байта, 674 обычных файла.

SHA-256: `9164355e02deda8b99d4e8f122d4d69fa8fc272b77907f1734d4885d5255ed76`.

- Набор members точно совпадает с allowlist, generated файлами и manifest; лишних и отсутствующих members нет.
- Все 670 исходных members побайтно совпадают с текущими исходниками; generated README/package/lock совпадают с генератором.
- Все entries имеют обычный тип файла и mode 0644/0755; symlinks и неканонические пути отсутствуют.
- Присутствуют все 33 Docker COPY source paths, пять repo-relative Compose bind sources и 33 обязательных source entrypoints/migrations/assets.
- Сохранены 13 license members. `.local`, `.sites-runtime`, env, базы, node_modules, venv, QA recordings и generated dist в ZIP не входят.
- Проверка 42 известных значений секретов пройдена. Значения читались только в память и не выводились.
- Пять синтетических ZIP отклонены: отсутствие source trees, запрещённый `.pem`, ELF-файл, путь с двойным slash и FIFO mode.

Подробные безопасные результаты: [reviewer.json](../.sites-runtime/stage-cleanup/reviewer.json). Проверки source tests/build/runtime и обратимой резервной копии выполняет отдельный QA; этот отчёт не подменяет его gate.

## Пределы проверки

ZIP содержит stage-only package/README и исходники для сборки base images; существующие UAT image IDs ему не нужны. Проверка подтверждает состав и внутреннюю целостность, а не криптографическую подпись поставщика. Новая extracted установка и cold network bootstrap на другом Mac не запускались. Рабочие профили, PostgreSQL/S3, их backups и restore resources этим reviewer не изменялись. Любое изменение ZIP требует повторной проверки его SHA и source/member consistency.

## Исправление ownership guard и повторная проверка

После изменения stage lifecycle и будущего QA restore helper проверен новый указанный выше ZIP: все 670 исходных members и generated файлы совпадают, allowlist/COPY/bind проверки пройдены, все пять прежних отрицательных случаев отклонены. Read-only проверка подтверждает 16 Compose-managed контейнеров против 17 контейнеров с унаследованным project label; единственный отдельный QA restore исключён, ownership guard проходит. Выбранные контейнеры дополнительно проверяются по project/service/config-hash/container-number и точным config/working paths. Контейнеры и restore ресурсы не изменялись.

Cached Docker build удерживается из-за свободного места ниже бюджета 13 GiB; этот отчёт подтверждает содержимое архива и read-only guard, а не завершение общего Gate2. Отдельный [cache inventory](../.sites-runtime/stage-cleanup/cache-inventory.json) содержит только кандидатов к отдельному решению. Кэш этим reviewer не удалялся.

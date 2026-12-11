# Публичный Analyst Lab на FirstVDS

Профиль `public` предназначен для `https://analyst-lab.ru` за существующим nginx VPS. Он сохраняет установку `.local/pilot`, проект Docker, PostgreSQL volume, аккаунты и пароли. Ветки приложения: `v1` — менторство; `v2` — тренировки и собеседования.

## Состав и ограничения

Четыре сервиса: nginx, API, PostgreSQL 18.7 и Redis. Наружу публикуется только host nginx на 80/443; контейнерный nginx остаётся на `127.0.0.1:18180`, API/БД/Redis без host ports. Лимиты контейнеров суммарно 1792 MiB / 2 CPU сохраняются. Нейросеть, медиа, S3/MinIO и мониторинг в этот профиль не входят.

По согласованию для публичного профиля временно отключены графический предпросмотр PlantUML и импорт XLSX. Редактирование, сохранение и экспорт кода диаграмм, Mermaid, SQL, ER и симуляторы брокеров остаются. Импорт заданий доступен через JSON и CSV. Приватный `pilot` сохраняет PlantUML/XLSX. Уязвимый отрисовщик исключён из актуальных и сохраняемых старых asset graphs; нативные Expat/XML-расширения удалены из публичных API/nginx. Это исключение компонентов, а не исправление upstream Expat.

## Условия выпуска

Отдельный контракт: `configs/public/dependency-gates.json`. Он требует принятые публичные JSON-доказательства с SHA-256, актуальные hashes обязательных исходников и точные отпечатки пакетов для каждой целевой архитектуры. Перед `start` выполняются ограниченные offline probes точных image IDs; неизвестная архитектура, изменившиеся пакеты или открытый gate блокируют запуск до изменения сервисов. Дополнительно требуется чистый Git checkout и точная ревизия текущего коммита на образах API/nginx/PostgreSQL; после обновления кода старые образы запуск не пройдут. Redis остаётся закреплённым upstream-образом. Приватный отчёт: `.local/pilot/public-release-images.json`. Файл сам по себе не подтверждает наличие сертификата или внешнюю доступность.

Общие `configs/production/dependency-gates.json` относятся к полной версии с медиа/MinIO и остаются независимыми. Отказ от MinIO в сокращённом профиле не закрывает миграцию и сопровождение полного хранилища. Три dependency gate публичного профиля закрыты для проверенных исходников и native amd64/arm64 inventory. Изменившиеся исходники, пакеты или PostgreSQL ELF требуют новой приёмки. Полные/private gates остаются открытыми отдельно; допуск зависимостей не заменяет проверку восстановления и VPS-развёртывание.

## Обновление существующего VPS

Все команды выполняются в исходном checkout `/root/Analyst-Lab` тем же пользователем. Не переносите `.local/pilot` между каталогами и не повторяйте подготовку установки. Перед обновлением исходников сделайте копию текущей базы старым работающим CLI. Выполняйте блоки в одной SSH-сессии; переменная `analyst_backup` понадобится для миграции.

```bash
set -eu
cd /root/Analyst-Lab
umask 022
python3 backend/tools/pilot.py status
analyst_backup_result=$(python3 backend/tools/pilot.py backup)
printf '%s\n' "$analyst_backup_result"
analyst_backup=$(python3 -c 'import json,pathlib,sys; print(pathlib.Path(json.load(sys.stdin)["backup"]).name)' <<<"$analyst_backup_result")
python3 backend/tools/pilot.py verify-backup --backup "$analyst_backup"
analyst_private_bundle="/root/analyst-lab-before-public-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
(umask 077; tar -C /root/Analyst-Lab -czf "$analyst_private_bundle" .local/pilot)
chmod 0600 "$analyst_private_bundle"
printf 'Verified backup: %s\nPrivate recovery archive: %s\n' "$analyst_backup" "$analyst_private_bundle"
```

Проверка восстанавливает копию в отдельную новую QA database, сравнивает данные, sequences, структуру и права, затем удаляет только её. Архив содержит и dump, и приватные данные установки для восстановления исходных паролей БД; не загружайте его в Git и не публикуйте. Перед продолжением скачайте напечатанный архив с VPS на свой компьютер по SCP. Например, в отдельном терминале Mac: `scp root@80.74.28.238:/root/ИМЯ_НАПЕЧАТАННОГО_АРХИВА.tar.gz ~/Downloads/`. Копия на VPS не является внешним автоматическим или зашифрованным резервным хранилищем.

Продолжите в той же SSH-сессии. Не входите в приложение между backup и миграцией: изменение аккаунтов, сессий или тренировок делает копию устаревшей для этого допуска.

```bash
umask 022
test -z "$(git status --porcelain)"
git fetch origin v2
git switch v2
git merge --ff-only origin/v2
python3 backend/tools/repair_source_permissions.py
python3 backend/tools/pilot.py migrate --backup "$analyst_backup"
python3 backend/tools/pilot.py configure-public --origin https://analyst-lab.ru
python3 backend/tools/pilot.py build
python3 backend/tools/pilot.py start
python3 backend/tools/pilot.py status
```

`migrate` проверяет известный префикс migration ledger и SHA-256 исходных SQL, требует копию этой установки с успешным восстановлением, останавливает только API/nginx своей установки и сверяет текущие данные с backup. Недостающие миграции применяются одной транзакцией с тем же advisory lock, что у `upgrade_db.py`, и повторной проверкой ledger внутри неё. PostgreSQL container/image, volume и пароли не меняются. Если API/nginx уже остановлены для миграции, они остаются остановленными при успехе и ошибке до запуска проверенного релиза; при несовпадении снимка создайте и проверьте новую копию, не обходите допуск. Уже актуальная схема — безопасный повторный запуск без DDL. Не применяйте повторную инициализацию на существующую БД.

Миграция `010_interviewer_role` добавляет роль `interviewer` и привязку создаваемых собеседований к автору. `configure-public` меняет только приватный manifest и создаёт `.local/pilot/analyst-lab-https.conf` (0600). Исходный manifest сохраняется один раз. Девять значений `compose.env`, пароли и данные сохраняются. Точный доверенный IP шлюза берётся из собственной сети `frontplane`; доверие целой подсети не допускается. Сборка использует отдельные теги `public-postgres`, `public-api`, `public-nginx`, поэтому приватные образы остаются. Полная исходная сборка требует 8 GiB свободного места.

## PermissionError при запуске API после сборки от root

Если API перезапускается с `PermissionError: [Errno 13] Permission denied: '/app/backend/app/core/config.py'`, проверьте права исходников. Предыдущий вариант инструкции оставлял `umask 077` перед Git checkout: новые файлы получали0600, каталоги0700, а Docker COPY сохранял эти права. Пользователь10001 внутри API не мог их прочитать. Исправленная инструкция использует022 для исходников, а077 применяется только внутри создания приватного архива.

Для уже затронутой установки восстановите права по Git index и пересоберите образы:

```bash
cd /root/Analyst-Lab
umask 022
git pull --ff-only origin v2
python3 backend/tools/repair_source_permissions.py
python3 backend/tools/pilot.py build
python3 backend/tools/pilot.py start
python3 backend/tools/pilot.py status
```

Утилита сохраняет содержимое файлов, восстанавливает0644/0755 для обычных отслеживаемых исходников и0755 для их родительских каталогов. Приватные файлы установки, `.local/pilot`, `.git` и SSH-ключи не нормализуются. Подменённые ссылки, неподдерживаемые типы и неразрешённые состояния Git вызывают отказ. Простая смена shell umask не исправляет уже созданные файлы; перезапуск старого образа также сохраняет его прежние права.

Дождитесь `healthy` у nginx/API/PostgreSQL/Redis, затем повторите `python3 backend/tools/pilot.py interviewer`. Восстановление прав и сборка не требуют повторной миграции или инициализации базы. Существующий HTTPS-vhost остаётся прежним; если он ещё отдаёт заглушку, подключите proxy по разделу ниже после успешного старта.

## Роль «Собеседующий»

После успешного запуска создайте отдельную учётную запись:

```bash
python3 backend/tools/pilot.py interviewer
```

CLI запросит email, имя и дважды пароль скрытым вводом; пароль должен содержать 12–128 символов. Существующую учётную запись CLI не заменяет. Администратор также может назначить роль в управлении пользователями.

Собеседующий получает каталог и свои тренировки, создание и проведение собственных собеседований, настройка времени и фидбэк. Привязка проверяется API по аккаунту автора. Управление пользователями и ролями, глобальная видимость заданий, импорт/архивация пакетов, настройки и менторские функции остаются недоступны. Роль не открывает чужие приватные тренировки или глобальную статистику учащихся. Старые гостевые сессии без сохранённого автора остаются доступны прежним преподавателям/администратору со ссылкой наблюдателя; новая роль не может присвоить их себе.

## Вход собеседующего: AUTH_INVALID_RESPONSE

Сообщение «Не удалось подтвердить вход. Повторите действие.» для созданного собеседующего возникало из-за старого списка ролей в браузерном auth transport: сервер возвращал корректный ответ, но клиент не принимал `interviewer`. Та же проверка мешала восстановлению входа через refresh cookie. Исправленная версия проверяет роль по общему реестру, сохраняя отказ для неизвестных ролей и защиту от отправки старого черновика после смены аккаунта/роли.

Для обновления существующей публичной установки:

```bash
cd /root/Analyst-Lab
umask 022
git pull --ff-only origin v2
python3 backend/tools/repair_source_permissions.py
python3 backend/tools/pilot.py build
python3 backend/tools/pilot.py start
python3 backend/tools/pilot.py status
```

После `healthy` всех четырёх сервисов заново загрузите `/learning` через Cmd+Shift+R (Ctrl+Shift+R на Windows/Linux). Новый HTML подключит новый asset graph. Существующая учётная запись, пароль, сессии и данные сохраняются; повторное создание пользователя или миграция схемы для этого исправления не требуются. Публичный HTTPS proxy остаётся подключённым.

## Сертификат и публикация

Для новой установки, в которой сертификата ещё нет: проверьте, что публичный DNS уже возвращает IP VPS, а порт 80 доступен извне. Предварительный vhost `/etc/nginx/conf.d/analyst-lab-acme.conf` должен отдавать `/.well-known/acme-challenge/` из `/var/www/letsencrypt`; временный ответ 503 на `/` ожидаем.

```bash
apt-get update
apt-get install -y certbot
certbot certonly --webroot -w /var/www/letsencrypt -d analyst-lab.ru
```

Certbot интерактивно запросит контактную почту и согласие с условиями. `certonly --webroot` сохраняет сертификат, не переписывая vhosts ISPmanager.

В этой установке сертификат уже выпущен, HTTP перенаправляет на HTTPS, а тестовое продление успешно. Повторно выпускать сертификат не требуется. После успешного `start` и статуса `healthy` всех четырёх контейнеров замените существующий HTTPS-vhost. Сначала сохраняется **текущий** рабочий файл с HTTPS и maintenance 503, затем проверяется новая конфигурация. При ошибке проверки или reload прежний файл возвращается автоматически.

```bash
bash <<'SH'
set -eu
cd /root/Analyst-Lab
analyst_conf=/etc/nginx/conf.d/analyst-lab-acme.conf
test -s "$analyst_conf"
test -s .local/pilot/analyst-lab-https.conf
test -s /etc/letsencrypt/live/analyst-lab.ru/fullchain.pem
test -s /etc/letsencrypt/live/analyst-lab.ru/privkey.pem
nginx -t
analyst_previous=$(mktemp /root/analyst-lab-before-app.XXXXXX)
cp -p "$analyst_conf" "$analyst_previous"
install -m 0644 .local/pilot/analyst-lab-https.conf "$analyst_conf"
if nginx -t && systemctl reload nginx; then
  printf 'Application proxy installed. Previous HTTPS vhost: %s\n' "$analyst_previous"
else
  cp -p "$analyst_previous" "$analyst_conf"
  nginx -t && systemctl reload nginx
  printf 'Proxy update failed; previous HTTPS vhost restored.\n' >&2
  exit 1
fi
SH
```

Заменяется наш предварительный файл, а не добавляется второй vhost с тем же `server_name`. Панель ISPmanager на 1501 и стандартный сайт остаются отдельными. Сгенерированный proxy задаёт canonical Host/HTTPS и один реальный IP, очищает входные forwarded aliases; внутренний nginx доверяет только проверенному шлюзу и передаёт API один адрес.

## Продление и проверка

В этой установке hook продления уже создан и `certbot renew --dry-run` прошёл успешно. Для новой установки файл `/etc/letsencrypt/renewal-hooks/deploy/analyst-lab-nginx.sh` должен содержать:

```sh
#!/bin/sh
set -eu
/usr/sbin/nginx -t
/bin/systemctl reload nginx
```

```bash
chmod 0750 /etc/letsencrypt/renewal-hooks/deploy/analyst-lab-nginx.sh
systemctl enable --now certbot.timer
certbot renew --dry-run
curl -I http://analyst-lab.ru/learning
curl -I https://analyst-lab.ru/learning
```

HTTP должен перенаправлять на HTTPS, сертификат проходить обычную проверку без `-k`. Затем проверьте вход под существующими админом и студентом и новой ролью собеседующего, отказ управления пользователями/импортом для собеседующего, доступ только к своим собеседованиям, импорт JSON/CSV, сохранённые тренировки, SQL/ER/Broker и повторное открытие после перезапуска. На новом домене потребуется снова войти; пароли остаются прежними. Регистрация закрыта, Customer/media/XLSX отвечают отказом, исключённые PlantUML assets возвращают 404.

## Откат

Сначала восстановите **точный файл**, напечатанный как `Previous HTTPS vhost` при публикации (`/root/analyst-lab-before-app.…`), в `/etc/nginx/conf.d/analyst-lab-acme.conf`, проверьте `nginx -t` и перезагрузите nginx. Это вернёт рабочий HTTPS с maintenance-страницей. Старый backup до первоначальной настройки HTTPS для этого не подходит. Затем:

```bash
python3 backend/tools/pilot.py configure-private
python3 backend/tools/pilot.py build
python3 backend/tools/pilot.py start
```

Возвращаются приватные теги и HTTP localhost origin. База и аккаунты не сбрасываются. После миграции 010 старый API со схемой 001–009 не подходит: приватные образы нужно пересобрать из актуальной v2, чтобы они поддерживали текущую схему и роль. Эта команда не откатывает SQL-миграции; возврат к старому коду потребует отдельного плана восстановления и оценки потери новых данных. Команды `down -v`, очистка volumes и повторная инициализация БД в этом процессе не используются.

## Приёмка на двух архитектурах

Workflow `.github/workflows/public-profile.yml` собирает и проверяет кандидаты на native amd64 и arm64. Он создаёт собственные временные сервисы, синтетические данные и публикует только перечисленные безопасные отчёты. Успех workflow — доказательство проверок конкретных image IDs, а не автоматическое принятие оставшихся advisory или VPS-развёртывание. Точная зависимость следующей VPS-сборки должна совпасть с принятой package inventory; изменившийся fingerprint требует нового review.

## Проверка существующей БД перед минимальным публичным образом

Публичный PostgreSQL18.7 собирается отдельно из закреплённого upstream source,
сохраняет bookworm/glibc, UID999, PGDATA и существующую en_US.utf8. Внутренние
SQL/XML, ICU/JIT/GSS/LDAP и интерактивное редактирование psql исключены; SQL Lab
в браузере продолжает работать через PGLite. Полный/private образ остаётся прежним.

Перед переключением CLI читает фактические каталоги существующей БД: версии,
локали, расширения, используемые ICU/XML, preload/authentication настройки и hashes
миграций. Несовместимое состояние блокирует переключение. Если существующий
PostgreSQL остановлен, CLI сначала останавливает работающих API/nginx, возобновляет
только прежний контейнер PostgreSQL и проверяет его до смены образа. При отказе
совместимости приложение остаётся остановленным; данные и прежние образы сохраняются.
Инвентаризация хранится приватно в .local/pilot/public-database-compatibility.json.
Резервная копия и проверка восстановления перед первым переходом обязательны.

# Публичный Analyst Lab на FirstVDS

Профиль `public` предназначен для `https://analyst-lab.ru` за существующим nginx VPS. Он сохраняет установку `.local/pilot`, проект Docker, PostgreSQL volume, аккаунты и пароли. Ветки приложения: `v1` — менторство; `v2` — тренировки и собеседования.

## Состав и ограничения

Четыре сервиса: nginx, API, PostgreSQL 18.7 и Redis. Наружу публикуется только host nginx на 80/443; контейнерный nginx остаётся на `127.0.0.1:18180`, API/БД/Redis без host ports. Лимиты контейнеров суммарно 1792 MiB / 2 CPU сохраняются. Нейросеть, медиа, S3/MinIO и мониторинг в этот профиль не входят.

По согласованию для публичного профиля временно отключены графический предпросмотр PlantUML и импорт XLSX. Редактирование, сохранение и экспорт кода диаграмм, Mermaid, SQL, ER и симуляторы брокеров остаются. Импорт заданий доступен через JSON и CSV. Приватный `pilot` сохраняет PlantUML/XLSX. Уязвимый отрисовщик исключён из актуальных и сохраняемых старых asset graphs; нативные Expat/XML-расширения удалены из публичных API/nginx. Это исключение компонентов, а не исправление upstream Expat.

## Условия выпуска

Отдельный контракт: `configs/public/dependency-gates.json`. Он требует принятые публичные JSON-доказательства с SHA-256, актуальные hashes обязательных исходников и точные отпечатки пакетов для каждой целевой архитектуры. Перед `start` выполняются ограниченные offline probes точных image IDs; неизвестная архитектура, изменившиеся пакеты или открытый gate блокируют запуск до изменения сервисов. Дополнительно требуется чистый Git checkout и точная ревизия текущего коммита на образах API/nginx/PostgreSQL; после обновления кода старые образы запуск не пройдут. Redis остаётся закреплённым upstream-образом. Приватный отчёт: `.local/pilot/public-release-images.json`. Файл сам по себе не подтверждает наличие сертификата или внешнюю доступность.

Общие `configs/production/dependency-gates.json` относятся к полной версии с медиа/MinIO и остаются независимыми. Отказ от MinIO в сокращённом профиле не закрывает миграцию и сопровождение полного хранилища. Три dependency gate публичного профиля закрыты для проверенных исходников и native amd64/arm64 inventory. Изменившиеся исходники, пакеты или PostgreSQL ELF требуют новой приёмки. Полные/private gates остаются открытыми отдельно; допуск зависимостей не заменяет проверку восстановления и VPS-развёртывание.

## Обновление существующего VPS

Все команды ниже выполняются в исходном checkout `/root/Analyst-Lab` тем же пользователем. Не переносите `.local/pilot` между каталогами и не повторяйте подготовку новой установки поверх существующей.

```bash
cd ~/Analyst-Lab
git switch v2
git pull --ff-only origin v2
python3 backend/tools/pilot.py status
python3 backend/tools/pilot.py backup
```

Скопируйте точное имя созданной копии из результата, затем выполните `python3 backend/tools/pilot.py verify-backup --backup ИМЯ.pgdump`. Проверка восстанавливает копию в отдельную новую QA database, сравнивает данные, sequences, структуру и права, затем удаляет только её. Скопируйте backup и приватные metadata на отдельное устройство по SSH; текущий backup не является внешним автоматическим или зашифрованным хранилищем.

```bash
python3 backend/tools/pilot.py configure-public --origin https://analyst-lab.ru
python3 backend/tools/pilot.py build
```

`configure-public` меняет только приватный manifest и создаёт `.local/pilot/analyst-lab-https.conf` (0600). Исходный manifest сохраняется один раз. Девять значений `compose.env`, пароли, данные и работающие контейнеры не меняются. Точный доверенный IP шлюза берётся из собственной сети `frontplane`; доверие целой подсети не допускается. Сборка использует отдельные теги `public-postgres`, `public-api`, `public-nginx`, поэтому приватные образы остаются для отката. Полная исходная сборка требует 8 GiB свободного места.

## Сертификат и публикация

Проверьте, что публичный DNS уже возвращает IP VPS, а порт 80 доступен извне. Предварительный vhost `/etc/nginx/conf.d/analyst-lab-acme.conf` должен отдавать `/.well-known/acme-challenge/` из `/var/www/letsencrypt`; временный ответ 503 на `/` ожидаем.

```bash
apt-get update
apt-get install -y certbot
certbot certonly --webroot -w /var/www/letsencrypt -d analyst-lab.ru
```

Certbot интерактивно запросит контактную почту и согласие с условиями. `certonly --webroot` сохраняет сертификат, не переписывая vhosts ISPmanager.

После принятой приёмки зависимостей запустите публичные контейнеры на loopback. Сначала должен заработать публичный профиль, затем внешний proxy: так прежние приватные assets не окажутся доступны через домен.

```bash
python3 backend/tools/pilot.py start
if [ ! -e /root/analyst-lab-acme.before-https.conf ]; then
  cp -p /etc/nginx/conf.d/analyst-lab-acme.conf /root/analyst-lab-acme.before-https.conf
fi
install -m 0644 .local/pilot/analyst-lab-https.conf /etc/nginx/conf.d/analyst-lab-acme.conf
nginx -t && systemctl reload nginx
```

Заменяется наш предварительный файл, а не добавляется второй vhost с тем же `server_name`. Панель ISPmanager на 1501 и стандартный сайт остаются отдельными. Сгенерированный proxy задаёт canonical Host/HTTPS и один реальный IP, очищает входные forwarded aliases; внутренний nginx доверяет только проверенному шлюзу и передаёт API один адрес.

## Продление и проверка

Создайте `/etc/letsencrypt/renewal-hooks/deploy/analyst-lab-nginx.sh`:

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

HTTP должен перенаправлять на HTTPS, сертификат проходить обычную проверку без `-k`. Затем проверьте вход под существующими админом и студентом, права, импорт JSON/CSV, сохранённые тренировки, SQL/ER/Broker и повторное открытие после перезапуска. На новом домене потребуется снова войти; пароли остаются прежними. Регистрация закрыта, Customer/media/XLSX отвечают отказом, исключённые PlantUML assets возвращают 404.

## Откат

Сначала восстановите предварительный vhost из `/root/analyst-lab-acme.before-https.conf`, проверьте `nginx -t` и перезагрузите nginx, чтобы вернуть временную внешнюю страницу. Затем:

```bash
python3 backend/tools/pilot.py configure-private
python3 backend/tools/pilot.py start
```

Возвращаются приватные теги и HTTP localhost origin. База и аккаунты не сбрасываются. Если приватные теги удалялись, соберите их перед стартом. Команды `down -v`, очистка volumes и повторная инициализация БД в этом процессе не используются.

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

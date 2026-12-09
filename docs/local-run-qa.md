# QA локального запуска и логов

Дата: 8 декабря 2026 года. Проверена папка `/Users/ilyagorbunov/Documents/analyst-lab`, интерфейс `e9b6f64875c151202e8cf60b`. Проверки выполнялись на localhost, без ngrok.

## Рабочий адрес и команды

Новая установка доступна по адресу **http://127.0.0.1:8088/learning**. Это отдельный профиль `uat`, созданный из чистого архива. Три случайных demo-аккаунта находятся в приватных файлах `.local/demo-credentials.md` и `.local/demo-credentials.json` с правами 0600. Подключения — в `.local/connection-credentials.md` (0600). Пароли в этот отчёт и публичные логи не включаются.

Из папки проекта:

```sh
npm run local:start
npm run local:status
npm run local:restart
npm run local:stop
npm run logs -- all
npm run logs -- nginx
npm run logs -- api
npm run logs -- worker
npm run logs -- all --once --lines 20
```

Сервер запускается отдельным процессом и продолжает работать после закрытия терминала. Ctrl+C в просмотре логов завершает просмотр. `local:stop` останавливает launcher/API/nginx/media-worker; PostgreSQL, Redis, MinIO, ClamAV и общий Ollama сохраняют свои отдельно управляемые процессы.

## Проверка запуска компонентов

Независимо подтверждены:

- FastAPI и nginx отвечают на healthz; runtime использует свою uv-среду `backend/.venv`, рабочую папку нового проекта и detached launcher;
- `doctor --configured` и повторный `local:start` работают при вызове из другой папки; повторный start сохраняет PID действующего launcher;
- PostgreSQL18+ и Redis работоспособны; все семь миграций 001–007 совпадают по checksum;
- отдельный MinIO отвечает на health, собственные S3 application credentials успешно проверяют оба bucket;
- собственный ClamAV socket отвечает PONG и VERSION: ClamAV 1.5.5, база 28203; собственный media-worker работает;
- существующий локальный Ollama на 11434 действительно ответил через Customer Lab API: provider `ollama`, модель `qwen3:4b-instruct`, HTTP200, ответ 137 символов. Весов не скачивали; использован общий установленный inference-сервис. Standalone-запрос не изменил business-таблицы работ.

На macOS физический процесс Python отображается как системный Python.framework. Принадлежность проверена через VIRTUAL_ENV/UV_PROJECT_ENVIRONMENT новой `backend/.venv`, cwd, metadata и идентичность процесса.

## Интерфейс и реальный ответ

Через скрытый Chrome/Playwright выполнены вход новым demo-курсантом, открытие домашнего задания, явное начало, ввод ответа в iframe и подтверждённое сервером сохранение. Ошибок JavaScript и неожиданных 5xx нет.

Дополнительно **9/9** проверок статистики для admin/преподавателя/курсанта: totals, detail, период по Москве, неоткрытые назначения, фильтры, поиск, обе темы, 1440/1024 px и эквивалент 200% zoom. Для smoke сохранена одна учебная demo-работа; в основной прежней базе тестовых работ не создавали.

## Логи и безопасность вывода

Проверены **12 команд**: `all` и все 11 имён сервисов — launcher, api, worker, nginx, postgres, redis, minio, clamav, freshclam, updater, model. Все завершают однократное чтение с кодом 0. В 13 реальных исходных файлах и CLI-выводе не обнаружены актуальные credentials, полные DSN и синтетические маркеры тела запроса/query/cookie/Authorization.

Настоящий live nginx stream получил строку нового уникального HTTP-запроса. SIGINT завершил viewer; PID launcher сохранился, новый8088 и прежний8080 остались healthy. API access log выключен; обычные HTTP method/path/status видны в nginx без raw query/body/auth headers.

Для api/worker/nginx проверена фактическая default rotation: **10 MiB на файл, текущий + 3 копии**, права 0600 и удаление synthetic secret. Ротационная проверка выполнена в изолированной временной папке; реальные логи приложения не подменялись.

Независимая QA нашла edge начального хвоста длинной строки: обрезка могла показать суффикс известного пароля. Исправление проверено: неполная начальная строка пропускается, oversized continuation отбрасывается до перевода строки, UTF-8 границы сохраняются. Фактические nginx master/workers не получают DB/Redis/S3/media/model environment; API сохраняет нужный DB environment, список redaction отделён от child env.

После двух узких исправлений независимо пройдены **7 Python** и **4 Node** targeted tests. Повторять весь прежний функциональный набор для изменения launcher/log viewer не требовалось.

## Сохранность при restart и изоляция

Создан новый snapshot непосредственно перед этой операцией, а не использован старый release-baseline. Прежняя установка на8080 сохранила **все18 business-таблиц**, 11 приватных конфигов/LaunchAgent/bundle SHA и 8 устойчивых daemon identities: 5 аккаунтов, 13 работ, 22 записи истории, 9 материалов, 10 renditions. Исходный raw snapshot сохранён приватно; временные QA и PostgreSQL connection-процессы исключены из сравнения daemon identities.

Новый8088 использует свои data-directory, PG55542, Redis56489, MinIO9028/9029, AV socket/updater и случайные credentials. После реального restart все18 его business-таблиц, сохранённый ответ, credentials/config SHA и 5 support-process identities совпали. Повторный start пароли и данные не переинициализирует. Старые закрытые настройки и аккаунты не копировались в чистую поставку; прежние аккаунты и прогресс остаются в прежней установке8080.

## Docker и ограничения

Docker CLI установлен, локальный daemon/socket недоступен. Docker Desktop не запускали; контейнерный запуск в этой операции не проверялся. Проверенный native-запуск не требует Docker. Для него используются уже установленные системные PostgreSQL/Redis/nginx/MinIO/ClamAV/ffmpeg/uv/Node и подписанные AV-базы. Модель Ollama остаётся общим локальным сервисом с отдельным жизненным циклом.

Новые URL и данные действуют в отдельном профиле; это не автоматический перенос бизнес-данных старой установки. Публичный архив не содержит runtime-секретов и пользовательских БД. Непройденных обязательных проверок или блокирующих отказов разрешений не осталось.

## Доказательства

Папка `.sites-runtime/local-run-qa` содержит `accepted.json`, свежий `final.json` прежней установки, `new-profile-final.json`, `logs-smoke.json`, `live-log-proof.json`, `components-proof.json`, `docker-availability.json`, результаты targeted tests и маскированные UI-снимки. Логи работы — `.local/runtime` и отдельные каталоги данных, перечисленные `npm run logs -- all --list`.

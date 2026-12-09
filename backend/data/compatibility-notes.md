# Контракты совместимости для переноса бэкенда

Состояние: **6 декабря 2026 года**. Этот документ фиксирует поведение существующих JavaScript Fetch-обработчиков до выбора Go/Python. Реализация runtime и работающий SQLite-стенд данным изменением не менялись.

Основные источники: `server/account-service.js`, `account-api.js`, `learning-api.js`, `interview-api.js`, `live-room-api.js`, `share-permissions.js`, `public/stage-time.js`, а также соответствующие тесты `tests/`.

## Сохранение аккаунтов и сессий

- Существующий формат пароля: `scrypt$16384$8$5$<salt>$<derived>`; соль — 16 байт в 32 строчных hex-символах, результат — 32 байта в 64 строчных hex-символах. Параметры **N=16384, r=8, p=5, dkLen=32, maxmem=32 MiB**. Входной пароль — точные UTF-8 bytes, сравнение результата — за постоянное время. При переносе сохранять исходную строку хеша без перехеширования и нормализации пароля.
- Исходная проверка пароля допускает 12–128 JS UTF-16 code units при регистрации, 1–128 при входе и максимум 512 UTF-8 bytes; lone surrogates отвергаются. Email обрезается по краям и приводится к нижнему регистру; имя обрезается по краям, длина 1–100 без управляющих символов.
- Cookie `analyst_session`: 32 случайных байта, base64url без padding, **43 символа**. В таблице хранится SHA-256 исходного токена в строчном hex, а не сырой токен. Cookie: `Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`, Secure при HTTPS.
- Аккаунт определяется свежим JOIN сессии и пользователя: `account_users.auth_version = account_sessions.user_version`, `expires_at > now`. Все отметки времени — миллисекунды Unix epoch, в PostgreSQL требуют BIGINT.
- Повторяющаяся cookie того же имени считается неоднозначной и не даёт входа. Cookie-токен другого формата также не даёт входа.
- Смена роли увеличивает `auth_version` и отзывает сессии изменённого пользователя. Инвариант последнего администратора и актуальные полномочия actor проверяются при записи. При переносе на PostgreSQL нужно сохранить эти гарантии при конкурирующих транзакциях, включая одновременное снятие нескольких администраторов.
- Лимиты входа существуют в постоянной таблице: login-IP 30/15 минут, login-email 10/15 минут, register-IP 10/час, role-change actor 30/минуту. Отсутствующий аккаунт выполняет настоящий dummy scrypt, уменьшая различие времени проверки.

## HTTP, общий вход и Origin

- `GET /api/account/me` без входа возвращает **200 `{ "user": null }`**, а не 401. Если присутствует невалидная cookie, сервер может очистить её.
- `GET /api/account/lab-access` возвращает **204** при действующей сессии либо **401** с заголовком `X-Lab-Login`. nginx использует его для перенаправления на `/learning?returnTo=...`.
- Разрешённые returnTo пути: `/`, `/index.html`, `/interview[.html]`, `/sql[.html]`, `/api[.html]`, `/lab[.html]`. Original URI не длиннее 4096 UTF-8 bytes, без hash, обратной косой черты, управляющих символов или невалидного percent encoding; значение кодируется как URLSearchParams. Неподдерживаемый путь заменяется `/interview`. Не превращать это в open redirect.
- Cookie-authorized изменения требуют точного Origin, равного настроенному публичному origin; `Sec-Fetch-Site: cross-site` отвергается. Внешний доверенный адрес строится из конфигурации, не из пользовательских Host/forwarding headers.
- Legacy candidate bearer API сохраняет прежнюю совместимость: отсутствие Origin само по себе не запрещает bearer-запрос, но присутствующий чужой Origin или cross-site отвергается. Создание ссылок и все cookie-authorized записи требуют Origin.
- API-ответы имеют `Cache-Control: private, no-store`; shared proxy cache не должен хранить состояние, роль или решение пользователя.

## Роли и закрытые данные

- Создание интервью и live-комнаты: только teacher/admin с действующей cookie и проверенным Origin. Anonymous →401, student →403.
- Для старой ссылки кандидата сохраняется bearer-доступ к чтению/сохранению. Для старой observer-ссылки одного bearer недостаточно: дополнительно требуется действующая staff-cookie. Проверки действуют на GET, history, presence и изменения наблюдателя; отзыв прав не должен раскрывать закрытый DTO после промежуточного ожидания.
- В работе аккаунта её owner получает роль `candidate`, назначенный teacher либо admin — `observer`; другой пользователь не получает доступа. `accountUserId` в DTO означает текущего actor, включая observer, а не обязательно владельца работы.
- Candidate DTO **вообще не содержит** `assessment`, `rubrics`, `materials`. Возвращать их пустыми или null вместо отсутствия — другое поведение; клиент дополнительно защищается от оставшихся в памяти закрытых объектов.
- Claim старой кандидатской работы привязывает `owner_user_id` к студенту; после этого обе прежние bearer-ссылки теряют полномочия, даже если исходные хеши физически сохранены. Доступ определяется cookie и владельцем.

## Критично: личные работы не имеют invitation TTL

При создании account-bound работы старый код записывает **`expires_at = report_expires_at = created_at`**, то есть эти значения уже могут быть в прошлом. Это не означает, что работа просрочена.

Для строки с `owner_user_id IS NOT NULL`:

- Invitation/report TTL не применяется; DTO возвращает `expiresAt: null`, `reportExpiresAt: null`, `accountBound: true`.
- Cleanup интервью и истории должен исключать такие работы: условия очистки по expires всегда ограничиваются **`owner_user_id IS NULL`**, включая JOIN истории с её сессией.
- Срок отдельного назначенного этапа продолжает действовать независимо от invitation TTL.
- Самостоятельная практика аккаунта помечена `stage.untimed = true`; её deadline отсутствует.

Глобальная очистка по одному `expires_at <= now` немедленно удалит уже перенесённый личный прогресс. Перед миграцией и после неё проверять наличие владельцев, их работы, JSON состояния и историю, а не только число активных invitation-сессий.

## Домашние задания и уроки

- При первом старте домашней работы её условие и настройки копируются в `interview_sessions.config_json`. Дальнейшее редактирование урока или домашки **не переписывает уже созданные работы**: они сохраняют прежнее условие, лимит времени и history snapshots.
- Удаление домашнего задания, которое уже имеет работы курсантов, возвращает **409**. Его ID сохраняется в уроке. Нельзя заменить это удалением с каскадом прогресса.
- Homework ID принадлежит одному уроку; использование ID другого урока отвергается. ID работ, уроков, homework и ссылок должны сохраниться при переносе.
- Обновление урока защищено CAS `expectedUpdatedAt`; новая отметка — `max(now, old.updated_at + 1)` для строгой монотонности даже в одну миллисекунду.
- Повторный запуск одной homework для одного owner возвращает существующую работу. Аналогично личная практика имеет стабильный `practice_key = JSON.stringify([lab, domainId, exerciseId])`, с компактной JSON-сериализацией; повторный запуск возвращает прежний прогресс.

## DTO и синхронизация интервью

- Полный DTO интервью включает `id`, `role`, `revision`, `config`, timestamps, `serverNow`, `presence`, `state`, `history`; для observer также assessment/rubrics/materials. Account-bound DTO имеет дополнительные поля выше.
- `GET ?since=<current revision>` возвращает частичный DTO **без state/history/private materials**, сохраняя config, роль, timestamps и presence. Клиент сливает его с предыдущим состоянием.
- Presence обновляет `candidate_seen_at`/`observer_seen_at`, но **не увеличивает revision**. Presence тела ограничены 1024 bytes.
- Существующий интерфейс ожидает конфликты как HTTP **409** с актуальным DTO на верхнем уровне ответа рядом с `error`, а не внутри нового поля `data`.
- Интервью имеет до 10 этапов, до 100 вопросов/подсказок/условий каждого вида; история и журнал идемпотентности ограничены последними 100 элементами.

## CAS, повторная доставка и PostgreSQL

- Изменение интервью содержит UUID `mutationId`, `revision` либо `baseRevision`, action и поля действия. Canonical signature — SHA-256 компактного JSON операции с рекурсивно сортированными ключами, **исключая revision/baseRevision**, но сохраняя mutationId и остальные поля.
- Журнал последних 100 mutations хранит `{id, role, signature}`. Повтор той же операции тем же actor-role возвращает свежий DTO с `duplicate: true`. Использование UUID с иным payload/ролью →409. Потерянное сетевое подтверждение не должно дублировать историю или эффект.
- `expectedAttempt` и `expectedStageVersion`, когда переданы, проверяются вместе с revision. Неприменённая конфликтующая запись не должна добавлять history или сообщать «сохранено».
- Актуальная сессия/роль/владелец повторно проверяются непосредственно при записи; простой SELECT пользователя в начале запроса не заменяет эту гарантию при PostgreSQL-конкуренции.
- Для live-комнаты протокол отдельно использует `baseRevision`, `last_mutation_id`; успешный PUT возвращает `{revision, serverNow}`, конфликт — полный room DTO. Observer live-комнаты остаётся read-only.
- SQLite `owner_user_id IS ?parameter` нужно перенести как null-safe сравнение PostgreSQL `IS NOT DISTINCT FROM`, а не `= NULL`.
- История сортируется **`created_at DESC, rowid DESC`**, в том же порядке выбираются последние snapshots и удаляются записи сверх 100. PostgreSQL не имеет rowid. При миграции нужно сохранить исходный порядок строк с одинаковым timestamp, например отдельной ordinal/identity колонкой, заполненной по SQLite rowid. Сортировка UUID вместо rowid меняет историю.

## Сроки и действия этапов

Candidate actions: `start`, `finish`, `reset`, `resume`, `save`, `current-stage`, `choose`, `question`, `checkpoint`. Observer actions: `assessment`, `answer`, `hint`, `condition`, `checkpoint`, `set-time`, `extend-time`.

- Deadline: null для untimed или неначатого этапа; иначе `deadlineAt`, если он задан, либо `startedAt + minutes * 60000`. На границе `now >= deadline` время уже вышло.
- Save/reset/resume кандидата после deadline →**423** и `code: "STAGE_TIME_EXPIRED"` вместе с актуальным DTO. Локальный черновик остаётся на устройстве.
- Finish после срока разрешает завершить этап, но **игнорирует поздний artifact**: сохраняется последняя своевременно принятая версия. До срока finish может принять artifact.
- Start повышает version, фиксирует `everStarted`, current stage и deadline. Одновременно активен только один этап. Reset создаёт новую attempt, сохраняя artifact, очищает timestamps/deadline/grants и сохраняет старую snapshot в истории.
- `set-time`: observer, только до первого старта, целые 1–180 минут. `extend-time`: observer, начатый и незавершённый timed-этап, 1–180 минут, максимум 100 grants; новая граница — `max(now, old deadline) + minutes`, ограниченная invitation expiry у старых ссылок.
- Choose разрешён только до любого старта/повторной попытки, согласно allowDomainChoice/allowTaskChoice. Изменение задания очищает прежний artifact/version и оценку затронутого этапа атомарно.
- Save пишет history не чаще 30 секунд при обычном автосохранении; explicit checkpoint/manual/run сохраняет snapshot независимо от этого интервала.

## Размеры и форматы

Все лимиты ниже измеряются UTF-8 bytes, если не указано иное:

| Запрос / объект | Предел |
| --- | ---: |
| Account JSON body | 8192 |
| Learning JSON body | 180000 |
| Создание интервью | 200000 |
| Изменение интервью | 650000 |
| Presence body | 1024 |
| Создание legacy live room | 110000 |
| Изменение legacy room | 1050000 |
| Конфигурация интервью | 180000 |
| Artifact этапа | 250000 |
| Полное state интервью | 1500000 |
| Snapshot истории | 310000 |
| State legacy room | 1000000 |
| SQL extra/lastRun | 400000 |

JSON body требует Content-Type application/json, валидный UTF-8 и объект нужной формы. Числа не допускают NaN/Infinity; bool не должен приниматься как integer при переносе на Python. Interview JSON дополнительно ограничивает глубину и число узлов и отвергает `__proto__`, `constructor`, `prototype`. Идентификаторы и роли проверяются allowlist, динамические SQL identifiers выбираются только из фиксированных вариантов.

Legacy room сохраняет прежние task/answer DTO: ER `task`/`answer` и duration; SQL `sql-task`/`sql-answer`, dataset/dialect и minutes; API `api-task`/`api-answer`, YAML/JSON и minutes. Нельзя менять задание/домен/диалект внутри существующей комнаты. SQL lastRun сохраняет ограниченные результаты, типы scalar, modified/error/duration; большой допустимый Unicode answer свыше 650 KB должен проходить через отдельный legacy body limit.

## Приватный каталог и Redis

Рядом расположен детерминированный `catalog.json`: 13 лабораторий, 5 областей, 4 грейда, 268 упражнений и 1072 assessment-комбинации. Его контракт и совместимые alias-правила описаны в `README.md`.

Redis может кэшировать эти детерминированные упражнения/рубрики с namespace по fingerprint каталога. Это не разрешает кэшировать пользовательскую авторизацию или выдавать private assessment без свежей проверки PostgreSQL. Отказ или очистка кэша не должны терять аккаунты/прогресс; PostgreSQL остаётся источником истины. Проверить fallback и доступ после Redis flush/недоступности отдельно после реализации выбранного runtime.

## Проверки при будущем переносе

1. Сравнить все строки/IDs/JSON/hash/timestamps из согласованного SQLite backup, включая WAL, с PostgreSQL; отдельно проверить account-bound работы с «прошедшим» expires_at и history ordinal.
2. Войти существующим паролем, проверить существующую cookie, переход обучение → работа и продолжение из другой сессии браузера.
3. Проверить owner/teacher/admin/чужой студент и anonymous; observer-private DTO и отзыв сессии во время чтения/записи.
4. Проверить конфликт CAS, потерянное подтверждение и duplicate, конфликт lesson timestamp, неизменность старой homework-конфигурации.
5. Проверить deadline, поздний save/finish, extension и untimed practice.
6. Проверить старые candidate/observer links, legacy SQL Unicode payload, nginx auth_request и safe returnTo.
7. Проверить Redis cache-hit/cache-miss/flush/unavailable без смешивания пользователей или потери постоянных данных.

Этот документ является handoff до выбора стека; он не заявляет, что PostgreSQL/Redis runtime или перечисленные будущие проверки уже выполнены.

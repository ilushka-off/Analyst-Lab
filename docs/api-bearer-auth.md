# Bearer API и браузерная сессия

Текущий FastAPI API использует непрозрачный короткоживущий access token. Это отдельный контур от Grafana, гостевых room capabilities и подписанных S3 uploads. Существующие аккаунты, scrypt-хеши, роли, родительские сессии и учебные работы сохраняются.

## Контракт

`POST /api/account/login` и `POST /api/account/register` выдают HttpOnly cookie родительской сессии и JSON:

```json
{"user":{"id":"…","email":"…","name":"…","role":"student"},"accessToken":"al_access_<43 URL-safe символа>","tokenType":"Bearer","expiresIn":900,"expiresAt":1796468100000}
```

`expiresAt` — абсолютное время access token в миллисекундах Unix. Максимальный срок access token — 15 минут; истечение или отзыв родительской сессии прекращает доступ сразу, даже если собственный срок access token ещё не истёк.

Защищённые JSON API, включая `GET /api/account/me`, требуют ровно один `Authorization: Bearer al_access_…`. Отсутствующий, неизвестный, просроченный, повторный или некорректный заголовок возвращает JSON 401. Cookie сама по себе не авторизует JSON API. Недостаточная роль возвращает 403; недоступный учебный объект может возвращать 404.

`POST /api/account/refresh` — явная точка обмена родительской cookie на новый access token с тем же JSON-контрактом. Требует действительную cookie `analyst_session` и единственный `Origin`, точно совпадающий с `PUBLIC_ORIGIN`. Access token для refresh не требуется: это позволяет загрузить существующую браузерную сессию без нового ввода пароля. Refresh не меняет родительскую cookie и не продлевает её срок. Истёкшая или отозванная cookie возвращает JSON 401. Refresh не выдаёт `Set-Cookie`.

`POST /api/account/logout` отзывает родительскую cookie и все связанные access tokens, затем удаляет cookie. Новый login/register отзывает предыдущую cookie этого браузера вместе с её access tokens. Смена роли увеличивает `auth_version` и отзывает все родительские сессии пользователя; каждое последующее обращение проверяет актуальные роль, версию и сроки по PostgreSQL. Login, register, refresh, logout и остальные существующие небезопасные account-запросы требуют точный `Origin`; повторный или отсутствующий Origin и cross-site запросы отклоняются.

Браузер держит access token в памяти страницы. Токен не записывается в localStorage/sessionStorage, IndexedDB, URL или журналы. После reload браузер вызывает refresh. Срок cookie — абсолютные 7 дней, `HttpOnly; SameSite=Lax; Path=/`, `Secure` на HTTPS; navigation и refresh срок не продлевают. Несколько вкладок используют одного родителя и независимые access tokens. В PostgreSQL остаётся максимум 32 действующих access tokens на родителя: refresh сериализован блокировкой родителя, удаляет истёкшие и при необходимости вытесняет самые старые. Вытесненная вкладка может выполнить refresh снова.

Все приватные ответы имеют `Cache-Control: private, no-store` и `Vary: Authorization, Cookie`.

## Явные браузерные исключения

Следующие GET/HEAD ресурсы могут проверять HttpOnly cookie через `get_navigation_account` / `require_navigation_user`:

- HTML gate `GET /api/account/lab-access`, вызываемый внутренним nginx `/_lab_auth`.
- `GET/HEAD /api/media/:id/content` для видео, документа, download и Range.
- `GET/HEAD /api/media/:id/hls/*` для native HLS playlist и сегментов.

Каждый media-запрос заново проверяет родительскую сессию, роль, `auth_version`, текущий доступ к уроку/группе и закрытый nginx relay. Изменение доступа действует и на последующие сегменты или диапазоны файла. Если на таком запросе присутствует `Authorization`, он обязан содержать действительный account Bearer: некорректный или истёкший Bearer не переключается на cookie. Список материалов, uploads, complete и delete используют только Bearer. Токены в media URLs не добавляются.

Публичные control-plane маршруты login/register/refresh/logout, `/healthz` и ограниченный telemetry ingest/config не требуют account Bearer. S3 signed POST/PUT сохраняет свой отдельный контракт.

## Гостевые ссылки

Гостевой кандидат сохраняет прежний `Authorization: Bearer <43-символьная room capability>`. Такая capability не является account access token и не открывает account/learning API.

Браузер с account Bearer передаёт room capability отдельно: `X-Interview-Access: <capability>` для interview/catalog с room и `X-Live-Access: <capability>` для legacy live. В этом режиме обязательны оба действительных credentials. Наблюдателю дополнительно нужна актуальная роль teacher/admin через account Bearer. Cookie не заменяет этот staff Bearer. Повторные capability headers отклоняются.

## Хранение и обновление

Миграция `008_account_access_tokens.sql` только добавляет таблицу `account_access_tokens` с SHA-256-хешем токена, ссылкой на `account_sessions(token_hash) ON DELETE CASCADE`, временем создания и истечения, индексами и ограничением максимального TTL. Plaintext access и cookie tokens в БД не хранятся. Проверка API выполняет свежий JOIN access → parent → user; авторизация не кэшируется в Redis. Перед изменениями данных shared row locks образуют барьер для отзыва. Миграция не изменяет существующие строки и пароли.

Миграция применяется штатным incremental upgrade после резервной копии и проверки изолированных тестов. Runtime grants включают новую таблицу. Сброс БД, повторный seed или ротация существующих паролей не нужны.


## Выход API-клиента без cookie

`POST /api/account/logout` с действительным Bearer отзывает найденную через него родительскую сессию и все её access-токены, даже если cookie нет. Явно переданная текущая refresh cookie также очищается. Origin обязателен на этом control-plane endpoint. Если Bearer передан, но некорректен, истёк или отозван, ответ — 401 с `WWW-Authenticate: Bearer`; явная cookie очистка всё равно выполняется, но недействительный Bearer не становится авторизацией. Без Authorization выход через cookie либо повторный пустой выход идемпотентен с 200. Браузерный logout не делает refresh/retry и очищает memory после подтверждённого 200/401, сохраняя состояние при сетевом отказе.

## HTML для гостевой лаборатории

`/interview(.html)` и `/live(.html)` — публичные bootstrap shells, без выдачи приватного JSON. После проверки существующей room capability клиент вызывает `POST /api/interviews/{room}/shell-access` либо `POST /api/live/rooms/{room}/shell-access` с `{lab}` и точным Origin. Ответ `{url,expiresAt,role}` открывает только назначенный room/lab HTML под `/guest-lab/{room}/{lab}` или `/guest-live/{room}/{lab}`. HttpOnly SameSite=Strict cookie с TTL не более 300 секунд ограничена Path конкретной комнаты; несколько комнат не заменяют cookie друг друга. Каждый HTML gate заново проверяет room, hash capability, срок и назначенную лабораторию. Candidate может оставаться анонимным; observer требует свежую staff navigation cookie, а его JSON — account Bearer плюс явную capability. Account-bound работы используют обычный вход. Гостевая cookie никогда не авторизует account/learning/media JSON. Capability не добавляется в URL query или логи; прежний fragment live-ссылки сохраняется через public bootstrap. Обычные SQL/API/ER/lab страницы остаются закрыты входом.

В браузере обновление identity между вкладками передаёт только уведомление, без токенов. Сохранение изменений в account work закрепляет автора при постановке операции в очередь; смена аккаунта до отправки или retry останавливает старую операцию, не переносит её на нового преподавателя. Logout не выполняет скрытый refresh/retry; сеть и отказ collector не должны очищать несохранённый ответ.


## HTTP401 challenge

Все ответы401 получают ровно один `WWW-Authenticate: Bearer realm="analyst-lab"`. Явный совместимый `Bearer` у отказа logout сохраняется. Boundary нормализует также native/directResponse: произвольный Basic или свободные Bearer-параметры не проходят. В заголовок не попадают токены, exception/error text, URL или данные клиента. Ответы403/404 не переименовываются и не получают нового challenge; private/no-store остаётся.

Это фиксированное объявление API-family auth scheme, а не новый способ входа или OAuth token endpoint. Login/register продолжают принимать прежний JSON; login с неверным паролем сохраняет401, register — прежние201/400/409; refresh остаётся явным обменом действительной HttpOnly cookie с точным Origin, logout — прежним control-plane с cookie cleanup. Заголовок не разрешает заменить пароль или refresh-cookie произвольным Bearer. Невалидный Origin остаётся403. Ни Basic, ни браузерный парольный popup не используются.

RFC9110 требует challenge на401. RFC6750 определяет Bearer и допускает realm; при отсутствии credentials не следует добавлять error code. Мы сохраняем одно общее, не отражающее детали значение для существующих account/capability/cookie/control-plane ошибок и не приписываем всем случаям `invalid_token`/`insufficient_scope`. Это не изменение исторических статусов или заявление полной реализации OAuth2. [RFC9110 §15.5.2](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.2), [RFC6750 §3](https://www.rfc-editor.org/rfc/rfc6750#section-3).

Проверено36 целевыми тестами Bearer/HTTP,10 независимыми ASGI/realPG-проверками и реальными запросами через nginx8088; duplicate Authorization на nginx отвергается400, на API —401с единственным challenge без cookie fallback. Итоговый независимый полный Python-прогон: 576 PASS,0 FAIL/ERROR/SKIP. Оригинальные аккаунты и прогресс сохранены; подробная итоговая приёмка объединена в technical-hardening.md.

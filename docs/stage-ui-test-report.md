# Этап 3 — фактическая проверка интерфейса stage

9 декабря 2026 года. **Основной UI цикл завершён; Customer остаётся зафиксированным ресурсным ограничением.** Chrome, context и драйвер закрыты. После LOAD_DONE завершены четыре loaded-catalog geometry сочетания и чистый capture. Единственный реальный Customer request прежнего прогона остановлен RAM guard до валидного ответа; conversation save/readback не объявлены PASS. По решению пользователя новый запрос не выполнялся. Зарегистрированные UI fixtures точно удалены после backup/restore и review плана; независимая финальная сверка подтверждает исходные три аккаунта и отсутствие прочего business-содержимого/S3 versions. Нагрузочный и общий итог Stage 3 описаны отдельными отчётами.

Результаты: [JSON](../.sites-runtime/stage-tests/ui/report.json), [TLS preflight](../.sites-runtime/stage-tests/ui/tls-preflight.json), [история TLS](../.sites-runtime/stage-tests/ui/tls-preflight-history.json), [снимки](../.sites-runtime/stage-tests/ui/screens/). В JSON 104 записей проверок и действий, включая переиспользование сессий; это не 95 независимых тест-кейсов. Подтверждённых дефектов продукта в выполненной UI области нет. Исключения страницы, ошибочные `/assets/`, переполнение документа и неожиданные console diagnostics — 0.

## Среда, TLS и сохранность

Цель — только `https://stage.localhost:8443` и upload origin из manifest. Использованы Playwright и установленный headless Google Chrome `158.0.8127.108`, отдельный приватный профиль, один context и последовательные страницы. PDF popup открывался кратко в том же context и закрывался сразу после проверки. Личный Chrome не использовался.

До каждого запуска Python TLS context с CA только файлом строго проверил цепочку, hostname/SNI, срок и точный DER leaf на всех четырёх stage origins. Браузеру передан только SHA-256 SPKI точного leaf. `ignoreHTTPSErrors=false`; общего отключения TLS, изменения Keychain или системного trust нет. Это выбранный локальный режим; обычное публичное WebPKI доверие не заявляется.

Frontend оставался `2619a7f430ddeb4573c44b4b`, patched ingress — `00d2…`. После точечного backend обновления полный учебный цикл и media выполнены на новом runtime; [deployment proof](../.sites-runtime/stage-tests/backend-deployment/deployment.json) подтверждает сохранность прежних данных и cookies. Frontend/product source UI агент не менял.

Использованы четыре отдельные QA роли: преподаватель, студент, администратор и посторонний студент. Выданные пользователю три аккаунта не использовались для учебных изменений. Выполнено 6 password login при бюджете 8; переключения далее использовали сохранённые parent cookies и штатный refresh. Пароли, cookies, storage state и registry остаются в приватном `.local/stage-tests/ui/` (`0700`, секретные файлы `0600`) и в публичный отчёт не включены.

Все новые IDs и связи учтены в `.local/stage-tests/ui/fixtures.json`: один курс, тема, урок, homework и группа; две работы (homework и Customer personal practice), две сдачи; три media assets; одна visibility row, возвращённая в исходное видимое состояние. Записаны actor refs, composite relation keys, SHA-256 файлов, first-snapshot SHA и HLS paths. Load fixtures не изменялись.

Guard: оценка доступной RAM не ниже 2 GiB, свободный диск не ниже 16 GiB. При нарушении disk guard UI остановлен и Chrome закрыт; возобновление выполнено после зелёного ресурса и API_READY. SVG/PGlite удерживались до разрешённого координатором окна; после HEAVY_DONE браузер закрыт для regression/load. Одновременные WASM лаборатории не запускались.

## Вход, роли и учебный цикл

| Сценарий | Результат и доказательство |
|---|---|
| Login/refresh/logout трёх ролей | PASS: настоящие формы и повторная загрузка; реальные logout POST и удаление session cookie. Teacher дополнительно вышел кнопкой самой лаборатории |
| Закрытая регистрация | PASS: `registrationEnabled=false`, регистрационные tab/form скрыты |
| Student UI | PASS: управление уроками, группами, пользователями и sharing недоступно |
| Teacher/admin UI | PASS: корректные staff controls; admin users control присутствует только у admin; действуют share dialogs |
| Навигация интервью | PASS: ссылка из меню ER открывает доступный teacher builder |
| Учебная структура | PASS: teacher через UI создал опубликованный курс → упорядоченную тему → урок → homework на 1 минуту |
| Выдача | PASS: UI созданы группа, членство, зачисление и assignment; student увидел назначенный урок и открыл собственную работу |
| Таймер | PASS: реальная минута истекла без подмены времени; при повторном входе редактор readonly. Teacher через UI продлил время на 5 минут, student продолжил работу |
| Draft/save/reload | PASS: дождались реального PUT save 200; после reload текст ответа совпал полностью |
| Проверка | PASS: submit → публичный comment → return с 3 минутами → start новой попытки → edit/save → resubmit → accept через реальные формы |
| Блокировка сдачи | PASS: после submit редактор стал readonly |
| История | PASS: сервер вернул две сдачи и события comment/return/accept. SHA-256 первой config/state snapshot до и после доработки совпал |
| Admin hide | PASS: скрытие упражнения не закрыло student выданный homework и прежнюю работу; admin через UI немедленно восстановил видимость |
| Статистика | PASS: собственный course filter: assigned/opened/started/everSubmitted/accepted=1; submissionAttempts=2; pendingReview/changesRequested=0; acceptancePercent=100 |

## Все 16 лабораторий

Каталог содержит 16 карточек. Smoke выполнен на Bookstore/Middle; другие предметные области, грейды и все упражнения отдельным UI проходом не сертифицировались. Это проверка редакторов и действий на малых примерах, а не экспертная оценка решений каждого задания.

| Лаборатория | Фактический результат |
|---|---|
| ER | PASS: DBML → реальный SVG; финальный capture содержит две таблицы и связь, save status завершён |
| SQL | PASS: PostgreSQL/PGlite до состояния «готова»; реальный `SELECT 1 AS verified` вернул строку |
| API | PASS: OpenAPI введён, structural validation завершена, preview показывает `/orders` |
| Sequence | PASS: PlantUML построен, SVG присутствует, `aria-busy=false` |
| Requirements | PASS: каталог, запуск, справка, ввод документа и preview/validation |
| Review | PASS: каталог, запуск, справка, ввод ревью и preview/validation |
| Integration | PASS: каталог, запуск, AsyncAPI пример и структурный preview/validation |
| State | PASS: две states и один transition; реальный SVG, `aria-busy=false` |
| BPMN | PASS: real visual canvas и импорт валидного BPMN XML; статус «BPMN 2.0 загружен» |
| Architecture | PASS: PlantUML построен, SVG присутствует, `aria-busy=false` |
| Debug | PASS: каталог, запуск, справка и документ расследования |
| Test Design | PASS: каталог, запуск, справка и документ тестирования |
| Change Impact | PASS: каталог, запуск, справка и документ изменений |
| Customer | PASS shallow scope. После LOAD_DONE один реальный UI request остановлен RAM guard до валидного ответа; inference/conversation readback не объявлены PASS |
| Observability | PASS: каталог, запуск, справка и preview/validation документа |
| Data Flow | PASS: PlantUML и JSON введены в отдельные поля; SVG присутствует, `aria-busy=false`, статус подтверждает согласованность схемы и связей |

Для четырёх async SVG выполнялся отдельный строгий ретест до фактического завершения renderer. Проверка не остановилась на загружающейся оболочке.

## Файлы, AV, HLS и ACL

Teacher через UI загрузил PDF (696 bytes) и MP4 (307976 bytes); admin через UI загрузил ещё один PDF в teacher-owned lesson. Все три получили фактические worker состояния `ready/clean`, видео — HLS. Scanner/AV не отключались и не заменялись mock.

Student открыл native browser PDF, отдельно получил его байты через cookie transport; SHA-256 совпал с исходником. Реальное HLS воспроизведение достигло `currentTime=0.174486`, `duration=1.024`, `readyState=4`, `640×360`; master/variant/segment requests подтверждены. Binary HLS запросы использовали cookie, metadata — штатный авторизованный JSON API.

| Запрос | Зачисленный student | Посторонний student | Anonymous |
|---|---:|---:|---:|
| PDF content | 200, exact bytes | 403/404 | 401 |
| HLS master | 200 | 404 | 401 |
| HLS variant | 200 | 404 | 401 |
| HLS segment | 206 на Range, ровно 32 bytes | 404 | 401 |

Student upload запрещён 403. Все source hashes/IDs/HLS paths учтены в приватном registry для точного последующего удаления. Видео — маленький синтетический test pattern; цветные полосы на снимке являются исходным видео, а не маской редактирования.

## Desktop, темы и доступность

Для 19 routes (16 labs + learning/catalog/builder) выполнены измерения при 1440 и 1024 CSS px в обеих темах: 76 route/width/theme сочетаний, document overflow failures — 0. **Все 76 сочетаний подтверждены**: после LOAD_DONE каталог повторно проверен в четырёх сочетаниях только после 16 authenticated cards и aria-busy=false. Авторизованные API reads всех 16 labs подтвердили 328 доступных упражнений. Преждевременный screenshot остался отклонённым историческим артефактом. Для шести тяжёлых routes измерения выполнялись после SQL ready, SVG complete или BPMN canvas. Внутренние прокрутки кода/таблиц не считаются переполнением документа.

Проверены keyboard focus и Enter в navigation учебного раздела. Представительный эквивалент масштаба 200% выполнен на learning, builder, API и собственной работе: CDP `720×500` CSS viewport, `deviceScaleFactor=2`, `mobile=false`; каждый document width=720. Это layout-equivalent, а не управление native toolbar zoom Chrome. Mobile исключён из объёма по решению пользователя.

## Диагностика, попытки и снимки

Подтверждённых product failures — 0. В JSON сохранены **6 исправленных harness attempts**: ожидания/селекторы и ввод справочного Data Flow примера в одно поле вместо двух. Отдельно записано первоначальное прерывание драйвера на ожидании start response; повтор через UI оставил ровно одну учтённую работу. Подтверждённое сохранение повторно проверено через реальный серверный save и reload. Неудачные попытки не удалены и не выданы за продуктовые дефекты или PASS.

Ожидаемые HTTP 401/403/404 при bootstrap, logout и отрицательных ACL probes отделены от неожиданных console errors. Исключения JavaScript страницы и ошибочные загрузки статических assets отсутствуют.

Снимки сделаны браузером из реального UI, без растровой ретуши, без URL bar, паролей, email, share-secret, signed upload URL и закрытых критериев. На них вымышленные QA имена. Основные снимки просмотрены; независимый QA дополнительно проверил исходные ER/SQL/student lesson на отсутствие секретов. Рекомендованы для следующего этапа:

- `catalog-desktop-ready.png` — после полностью загруженных authenticated cards;
- `er-editor-preview-ready.png` — код и реальная диаграмма;
- `teacher-course-outline.png` — структура курса;
- `teacher-accepted-review.png` — зачёт, две сдачи и обратная связь;
- `teacher-statistics.png` — точные totals;
- `learning-dark.png` — тёмная тема.

`sql-result-light.png` иллюстрирует engine smoke `SELECT 1`, а не решение показанного агрегатного упражнения. Три отклонённых снимка перенесены в приватный rejected-screens и исключены из публичного набора: `catalog-desktop-ready.png` застал placeholder до aria-busy=false; `er-diagram-light.png` переснят после settled save; `teacher-return-feedback.png` содержал случайный focus overlay. Итоговый review переснят после снятия фокуса обычным UI действием.

## Customer после LOAD_DONE и ресурсный stop

До вопроса: доступная оценка RAM4.057GiB (перед созданным work3.94GiB), disk16.98GiB, Ollama0.40.21, loaded models=0. Установлен только qwen3:4b-instruct, digest `0edcdef34593eac1aa2be9c7d06c432dcf81945adca5eca2f27662c18f168ba0`; веса не скачивались. Через UI создана и запущена собственная untimed Customer practice, ID записан в private registry до вопроса.

Отправлен ровно один синтетический вопрос через обычную кнопку iframe → stage API → настроенные relay/gateway → существующую Ollama. При cold load оценка доступной RAM упала до **1356414976 bytes (1.263GiB)**. Монитор сохранил установленный guard2GiB, отменил UI request переходом about:blank; валидный reply, latency успешного ответа, сохранённый разговор и readback не подтверждены. Это ресурсная остановка, а не подтверждённая ошибка продукта. Второго вопроса/автоматического retry не было; p95/capacity не заявляются.

После закрытия Chrome ps показывал только нашу модель с точным baseline digest, resident size3806582538bytes (~3.545GiB). Один документированный unload-запрос keep_alive0 вернул done_reason=unload; ps.models снова пуст. Других моделей не обнаружено, веса и сервис не удалялись/не останавливались. [Ресурсное доказательство](../.sites-runtime/stage-tests/ui/model-resource-stop.json).

## Оставшиеся согласованные действия

Customer valid reply → PostgreSQL conversation save → new-context readback сохраняет результат **STOPPED_RESOURCE_GUARD**. Пользователь выбрал зафиксировать ресурсный блокер и завершить остальную локальную приёмку. Граница 2 GiB не ослаблялась; новый inference не выдаётся за PASS. Каталог после LOAD_DONE завершён.

После SECURITY_DONE и проверки backup/restore выполнен exact teardown зарегистрированного UI графа и S3 versions. Снимки, исходные отчёты и приватные восстановимые копии сохранены. Факт удаления и текущая сохранность подтверждены отдельно ниже; прежний ресурсный stop в JSON UI report не переписан как успешная генерация.


## Закрытие локальной приёмки и точная очистка — 9 декабря

В дополнительном ресурсном окне собственные stage media-worker, ClamAV и четыре telemetry-сервиса временно остановлены без изменения их конфигурации. Docker VM не вернула ожидаемую память: максимум оценки доступной RAM составил **3,127 GiB**, меньше предмодельного порога **5,25 GiB** (наблюдавшаяся дельта холодной загрузки 2,794 GiB + неизменный guard 2 GiB + запас). Chrome и модель в этом окне не запускались, новый вопрос не отправлялся, загруженных моделей после окна — 0. Все шесть прежних container IDs восстановлены; сервисы работают, настроенные healthchecks прошли. Чужие UAT/observability-контуры не останавливались. [Ресурсное окно](../.sites-runtime/stage-tests/ui/customer-maintenance.json).

Выполнены два новых bounded backup/restore roundtrip. Последний, после удаления load fixtures, сохранил текущий UI граф: **18 business-таблиц и ledger восстановлены точно**, совпали **8 S3 versions / 741 254 bytes**, включая version IDs и hashes. Снимок PostgreSQL и offline MinIO archive остаются приватными; отдельные restore DB/volume/network сохранены, restore MinIO остановлен и не публикует host-порты. Это локальная восстановимая копия, не off-host backup. [Последний restore proof](../.sites-runtime/stage-qa/stage-backup-restore.json).

Перед удалением принят dry-run план с точными UUID/FK, fingerprints выбранных/нетронутых строк и S3 Key+VersionId; его SHA **e9d87d53f4ad347ee4f3239c90e48f11e1f588484c301e2e8c8e5f154b8eaace** проверен координатором. Удалены только четыре UI QA аккаунта, две работы с шестью history rows, две сдачи, пять review events, один workflow, собственная учебная структура, три media assets/три jobs/пять renditions и восемь точных S3 versions. Две parent-сессии и восемь access tokens относятся к удалённым QA actors; одна собственная email-quota удалена без сброса shared IP buckets. Исходные три аккаунта, прочие rowsets и backup/restore ресурсы не выбраны. Immutable submission/review triggers были восстановлены внутри той же транзакции; при ошибке транзакция откатывает и DML, и DDL.

Первый executor завершил точные DB/S3 удаления и восстановил оба paused сервиса, но вернул ненулевой exit из-за неверного **операторского readiness URL** `/api/account/policy`. Исходный журнал сохранён без изменения: `dbOutcome=committed-acknowledged`, `s3Outcome=deleted-acknowledged`. URL исправлен на существующий публичный `/api/account/config`; добавлена проверка соответствия frontend/backend контракту. Execute повторно **не запускался**. [Исходный журнал](../.sites-runtime/stage-tests/finalization/ui-cleanup-execution.json).

Отдельная read-only сверка **14:31 МСК** подтвердила:

- ровно три исходных аккаунта, полное содержимое строк совпало с принятой Stage 1 baseline;
- остальные 17 business-таблиц и media_jobs пусты;
- в обоих S3 buckets нет versions/delete markers;
- оба immutable triggers включены (`O`);
- 14 долгоживущих stage-сервисов работают, все настроенные healthchecks healthy; строгие CA/hostname/SNI/expiry/exact DER проверки четырёх origins прошли;
- настоящий HTTPS GET `/api/account/config` вернул 200.

[Финальное состояние](../.sites-runtime/stage-tests/finalization/ui-final-state.json). Эта сверка не создаёт новый Customer inference и не заменяет ограничение его покрытия.

Постоянные operator checks: `python3 backend/tools/stage_fixture_cleanup.py self-test` проверяет одинаковый SHA двух строк с Unicode/переносом строки между host и embedded DB-кодом, отказ небезопасного UUID, отказ Python `-O` до DB/S3 connect и соответствие readiness route публичному client/server контракту. Customer wrapper также явно отказывает при `-O/PYTHONOPTIMIZE`; `--help`/import не запускают maintenance. Полный Python regression 668/668 и JS 502/502 повторно этим локальным закрытием не объявляются.

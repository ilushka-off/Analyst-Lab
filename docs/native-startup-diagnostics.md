# Диагностика локального запуска

Команды управляют только текущей установкой Analyst Lab. Они не останавливают другой профиль, PostgreSQL/Redis/MinIO/ClamAV, общий Ollama или Grafana.

```sh
npm run local:start
npm run local:status
npm run local:stop
npm run local:restart
npm run logs -- launcher --once
npm run logs -- api --once
```

`start` проверяет API и nginx, а не только наличие PID. Повторный start здорового процесса возвращает тот же PID. Нездоровый, но принадлежащий профилю процесс не выдаётся за успешный запуск. Ошибка CLI возвращает exit 1 и закрытый JSON с code/phase/port/errno/exitCode, когда эти поля известны. Полные исключения, SQL, DSN и секреты в диагностический JSON не включаются.

| Code | Значение и следующий шаг |
| --- | --- |
| PORT_UNAVAILABLE | ОС отказала в bind указанного service/port. Сохранён errno; проверьте listener и другие установки. Наличие чужого PID или TIME_WAIT без наблюдения не утверждается. Никакой процесс не остановлен. |
| LAUNCHER_EXITED | Capture-процесс завершился до readiness. Посмотрите runner-exit.json, launcher.log и capture-failure.log. |
| READINESS_TIMEOUT | За срок ожидания API/nginx не стали готовы. Собственный launcher оставлен; используйте local:status и логи. Ошибка не маскируется под успешный запуск. |
| OWNED_NOT_READY | PID текущей установки существует, но API/nginx не готовы. Проверьте диагностику; повторный start не создаёт второго launcher. |
| CONTROL_BUSY | Другой start/stop/restart держит эксклюзивную блокировку этой установки. Дождитесь его завершения. |
| PID_IDENTITY_MISMATCH / PROFILE_IDENTITY_MISMATCH | Метаданные не совпали с UID/createTime/cwd/script или профилем. Сигнал не отправляется. |
| UNSAFE_CONTROL_LOCK / UNSAFE_LAUNCHER_METADATA | Небезопасный файл блокировки/метаданных; проверьте права и тип файла. |
| PROFILE_NOT_INITIALIZED | Сначала выполните штатную настройку установки. |
| RUNTIME_CONTROL_FAILED | Безопасно сохранён тип непредвиденной ошибки; строка исключения скрыта. Проверьте status/doctor и файлы диагностики. |

Приватные файлы в `.local/runtime`:

- `launcher.json`: registry v2 содержит PID capture-процесса и его точные createTime/root/script/installation_id. Stop проверяет UID, cwd и script, а не PID отдельно. Старый registry v1 для run_local.py поддержан с теми же проверками.
- `last-start.json`: результат последнего start, в том числе отказ до запуска дочернего процесса.
- `runner.json` и `runner-exit.json`: PID и итог run_local.py. Отдельный capture-процесс сохраняет stderr/exit даже после смерти runner; SIGTERM передаёт своему runner, который штатно закрывает собственные API/worker/nginx.
- `launcher.log`: закрытые phase/code/type/exit события. Новые файлы ограничены 256 KiB с двумя ротациями; полные stderr/tracebacks не сохраняются. Успешный nginx -t распознаётся как info, а не ложная ошибка. Старые диагностические строки не переписываются.
- `capture-failure.log`: отдельный приватный bootstrap-error capture, перезаписываемый при старте.

Все эти файлы создаются с правами 0600, каталог — 0700. Capture и приложение отсоединены от терминала. Это не HA-supervisor: автоматический перезапуск с backoff не добавлен; после SIGKILL самого capture невозможно гарантировать последнюю недоставленную строку stderr.

## Проверка и границы результата

Контролируемые отдельные каталоги/порты проверили crash с exit17, timeout с сохранением собственного PID, занятый порт без сигналов внешнему процессу, start → повторный start → stop/start, SIGTERM, CLI exit1, lock и отсутствие SQL/DSN/секретов в capture. Целевой набор — 16 PASS. Его factory находится в `backend/tools/tests/test_runtime_diagnostics.py`; он не использует рабочие БД или profile-data.

Один согласованный restart действующего 127.0.0.1:8088 успешно перевёл registry v1 на v2. API/nginx/worker/model доступны; повторный start сохранил PID25554. Независимый QA подтвердил прежний Bearer /me200 и ту же parent cookie refresh200 без её ротации. Прежний единичный неуспешный start после stop не воспроизвёлся; исторических stderr недостаточно для установления причины. TIME_WAIT остаётся гипотезой, не установленной причиной.

Локальные доказательства: `.sites-runtime/technical-qa/native-runtime-proof.json`, `native-startup-targeted.log`, `session-continuity.json`, `native-http-probe.json`. Продуктовый frontend c2 не менялся.


Финальная приёмка:16 целевых startup-тестов и4 независимых failure-path проверки прошли; итоговый native Python-набор — 576 PASS,0 FAIL/ERROR/SKIP. HTTP/challenge проверен и через действующий nginx. Frontend c2 не менялся. Исторический единичный nonzero не является оставшейся задачей: причина не доказана, воспроизводимые failure paths закрыты структурированной диагностикой. Общий итог — в technical-hardening.md.

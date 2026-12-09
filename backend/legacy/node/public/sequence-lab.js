/** Syntax reference only: a new candidate answer always starts empty. */
export const SEQUENCE_HELP = Object.freeze([
  'PlantUML: заключите диаграмму между @startuml и @enduml. actor и participant задают участников; -> обозначает вызов, --> — ответ. alt / else / end — альтернативы, loop / end — повтор, par / else / end — параллельные ветви. activate / deactivate показывают выполнение операции. Пример остаётся в справке и не заполняет ответ.',
  '@startuml\nactor "Пользователь" as User\nparticipant "Приложение" as App\ndatabase "Хранилище" as Store\nUser -> App : Получить заметку\nactivate App\nloop До двух попыток при таймауте\n  App -> Store : Найти заметку\n  Store --> App : Результат\nend\nalt Заметка найдена\n  par Ответ пользователю\n    App --> User : 200 OK\n  else Запись в журнал\n    App -> App : Зафиксировать чтение\n  end\nelse Заметка не найдена\n  App --> User : 404 Not Found\nend\ndeactivate App\n@enduml',
]);

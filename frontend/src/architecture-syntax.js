/** Syntax examples for a separate teaching scenario, never an editor starter. */
export const ARCHITECTURE_PLANTUML_EXAMPLE = `@startuml
left to right direction
actor "Пользователь" as user
package "Сервис заметок" {
  component "API заметок" as api
  database "База заметок" as db
}
user --> api : HTTPS / JSON
api --> db : Чтение и запись
@enduml
`;

export const ARCHITECTURE_C4_EXAMPLE = `@startuml
!include <C4/C4_Container>
Person(user, "Пользователь")
System_Boundary(system, "Сервис заметок") {
  Container(web, "Веб-приложение", "JavaScript")
  ContainerDb(db, "База заметок", "PostgreSQL")
}
Rel(user, web, "Читает заметки")
Rel(web, db, "Чтение и запись")
@enduml
`;

export const ARCHITECTURE_HELP = Object.freeze([
  'PlantUML: заключите диаграмму между @startuml и @enduml. actor — участник, component — компонент, database — хранилище, package — граница системы. Подпишите назначение связей. Для C4 подключите встроенную библиотеку !include <C4/C4_Container> и используйте Person, System_Boundary, Container, ContainerDb и Rel. Внешние библиотеки по URL не загружаются. Пример остаётся в справке: редактор задания открывается пустым.',
  ARCHITECTURE_PLANTUML_EXAMPLE,
]);

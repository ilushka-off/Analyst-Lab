import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPlantUml, inspectPlantUmlEnvelope, resolveDiagramFormat } from '../frontend/src/diagram-formats.js';
import { SEQUENCE_HELP } from '../frontend/src/sequence-lab.js';
import { formatMermaid, legacyDiagramStarter } from '../frontend/src/legacy-diagram-source.js';

test('all new and cleared text-diagram answers default to PlantUML', () => {
  assert.equal(resolveDiagramFormat('architecture', ''), 'plantuml');
  assert.equal(resolveDiagramFormat('sequence', ''), 'plantuml');
  for (const lab of ['sequence', 'architecture']) {
    assert.equal(resolveDiagramFormat(lab, ' \n', { diagramFormat: 'mermaid' }), 'plantuml');
  }
  assert.equal(formatPlantUml('   \n'), '', 'formatting an empty editor must not insert a template');
});

test('legacy headers override metadata and imported PlantUML overrides legacy metadata', () => {
  for (const header of ['flowchart TB', 'graph LR']) {
    assert.equal(resolveDiagramFormat('architecture', `%% A saved answer\n${header}\nA-->B`, { diagramFormat: 'plantuml' }), 'mermaid');
  }
  assert.equal(resolveDiagramFormat('architecture', "' Header comment\n@startuml\nA-->B\n@enduml", { diagramFormat: 'mermaid' }), 'plantuml');
  assert.equal(resolveDiagramFormat('architecture', "\uFEFF/' comment\n   @startuml\n'/\n graph TD\nA-->B"), 'mermaid');
  assert.equal(resolveDiagramFormat('architecture', 'unfinished answer', { diagramFormat: 'mermaid' }), 'mermaid');
  assert.equal(resolveDiagramFormat('sequence', 'sequenceDiagram\n  A->>B: Привет', { diagramFormat: 'plantuml' }), 'mermaid');
  assert.equal(resolveDiagramFormat('sequence', 'unfinished saved answer', { diagramFormat: 'mermaid' }), 'mermaid');
  assert.equal(resolveDiagramFormat('architecture', '', { diagramFormat: 'unknown' }), 'plantuml');
});

test('Sequence reference and formatter preserve nested alternatives, parallel branches and activation', () => {
  const source = SEQUENCE_HELP[1];
  assert.deepEqual(inspectPlantUmlEnvelope(source).errors, []);
  assert.doesNotMatch(source, /sequenceDiagram/);
  const formatted = formatPlantUml(source);
  assert.match(formatted, /  loop До двух попыток при таймауте\n    App -> Store/);
  assert.match(formatted, /  alt Заметка найдена\n    par Ответ пользователю\n      App --> User : 200 OK\n    else Запись в журнал/);
  assert.match(formatted, /  else Заметка не найдена\n    App --> User : 404 Not Found\n  end\n  deactivate App/);
  assert.equal(formatPlantUml(formatted), formatted);
  // Formatting does not change participants, messages or control statements.
  const content = value => value.split('\n').map(line => line.trim()).filter(Boolean);
  assert.deepEqual(content(formatted), content(source));
});

test('legacy compatibility preserves exact starter bytes and Mermaid branch formatting', () => {
  const context = { actor: 'Покупатель', service: 'Сервис заказов' };
  assert.equal(legacyDiagramStarter('sequence', context, 'Задание'), 'sequenceDiagram\n    actor User as Покупатель\n    participant Service as Сервис заказов\n    %% Добавьте участников, сообщения и альтернативные сценарии.\n    Note over User,Service: Задание\n');
  assert.equal(legacyDiagramStarter('architecture', context, 'Задание'), 'flowchart TB\n    User["Покупатель"]\n    System["Сервис заказов"]\n    %% Добавьте внешние системы, владельцев данных и связи.\n');
  assert.match(formatMermaid('sequenceDiagram\nA->>B: x\nalt yes\nB-->>A: ok\nelse no\nB-->>A: fail\nend'), /  alt yes\n    B-->>A: ok\n  else no/);
});

test('envelope rejects incomplete/multiple diagrams without repairing a student draft', () => {
  assert.deepEqual(inspectPlantUmlEnvelope('').errors, []);
  assert.deepEqual(inspectPlantUmlEnvelope("'before\n@startuml diagram\nA-->B\n@enduml 'after").errors, []);
  for (const source of ['@startuml\nA-->B', 'A-->B\n@enduml', '@startuml\nA-->B\n@enduml\nA-->C', '@startuml\nA-->B\n@enduml\n@startuml\nB-->C\n@enduml']) {
    assert.ok(inspectPlantUmlEnvelope(source).errors.length);
    assert.throws(() => formatPlantUml(source));
  }
  assert.ok(inspectPlantUmlEnvelope('@startuml\n' + 'x'.repeat(50000) + '\n@enduml').errors.length);
  assert.ok(inspectPlantUmlEnvelope('@startuml\n' + '\n'.repeat(1200) + '\n@enduml').errors.length);
});

test('PlantUML formatter indents component boundaries without editing labels or arrows', () => {
  const source = '@startuml\npackage "Заказы {prod}" {\ncomponent "API" as API\ndatabase "База" as DB\nAPI --> DB : сохранить\n}\n@enduml';
  const result = formatPlantUml(source);
  assert.equal(result, '@startuml\n  package "Заказы {prod}" {\n    component "API" as API\n    database "База" as DB\n    API --> DB : сохранить\n  }\n@enduml\n');
  assert.equal(formatPlantUml(result), result);
});

test('PlantUML formatter preserves multiline notes, text, comments and quoted values', () => {
  const literals = [
    'note right of API\n   leading spaces   \n}\nend note',
    'note right of "API: v2"\n   quoted participant   \nend note',
    'legend left\n  |=a |=b |  \nendlegend',
    'title\n  A  title  \nend title',
    "/' comment\n@startuml\n  braces } {  \n'/",
    'participant API [\n  =Title\n  ----\n    Body   \n]',
    'component API [\n   API component   \n     Description   \n]',
    '<style>\n   root {\nFontColor #123456\n   }\n</style>',
    'component "a\n   multiline label   \nb" as Other',
  ];
  for (const literal of literals) {
    const source = `@startuml\ncomponent API\n${literal}\nAPI --> Other : text\n@enduml`;
    const output = formatPlantUml(source);
    const body = literal.split('\n').slice(1).join('\n');
    assert.ok(output.includes(body), `content modified in ${literal}`);
    assert.equal(formatPlantUml(output), output);
  }
});

test('PlantUML formatter leaves continued directives and literal arrow text intact', () => {
  const source = '@startuml\n!define LABEL first\\\n   second  \\\n     third  \npackage "x" {\nA --> B : literal { brace }\n}\n@enduml';
  const output = formatPlantUml(source);
  assert.ok(output.includes('!define LABEL first\\\n   second  \\\n     third  '));
  assert.ok(output.includes('    A --> B : literal { brace }\n  }'));
});

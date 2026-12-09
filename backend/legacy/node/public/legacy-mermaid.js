/** Compatibility only: existing Mermaid answers remain lossless and editable. */
let mermaidPromise;

import { formatMermaid } from './legacy-diagram-source.js';

async function getLegacyMermaid() {
  if (!mermaidPromise) mermaidPromise = import('./vendor/mermaid/mermaid.js').then(module => {
    const mermaid = module.default;
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false, theme: 'base', maxTextSize: 50000, maxEdges: 400, suppressErrorRendering: true, fontFamily: 'Inter, Arial, sans-serif', themeVariables: { primaryColor: '#f0ebff', primaryTextColor: '#3e3b59', primaryBorderColor: '#8f80d2', lineColor: '#817c9c', secondaryColor: '#f7f8fc' }, flowchart: { htmlLabels: false, useMaxWidth: false }, sequence: { useMaxWidth: false, wrap: true, diagramMarginX: 16, diagramMarginY: 16 } });
    return mermaid;
  }).catch(error => { mermaidPromise = null; throw error; });
  return mermaidPromise;
}

function validateLegacySource(lab, source) {
  if (/%%\s*\{|^\s*---/m.test(source)) throw new Error('Настройки Mermaid в старом документе отключены.');
  if (lab === 'sequence' && !/^\s*(?:%%[^\n]*\n\s*)*sequenceDiagram\b/.test(source)) throw new Error('Сохранённая диаграмма Mermaid должна начинаться с sequenceDiagram. Для PlantUML используйте @startuml … @enduml.');
  if (lab === 'architecture' && !/^\s*(?:%%[^\n]*\n\s*)*(?:flowchart|graph)\b/.test(source)) throw new Error('Сохранённая диаграмма Mermaid должна начинаться с flowchart или graph. Для PlantUML используйте @startuml … @enduml.');
}

export async function renderLegacyDiagram(lab, source, id, { dark = false } = {}) {
  validateLegacySource(lab, source);
  const mermaid = await getLegacyMermaid();
  // Only the renderer configuration changes. Existing Mermaid source is kept
  // verbatim, including answers opened before PlantUML became the default.
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false, theme: dark ? 'dark' : 'base', maxTextSize: 50000, maxEdges: 400, suppressErrorRendering: true, fontFamily: 'Inter, Arial, sans-serif', themeVariables: dark ? { primaryColor: '#28344f', primaryTextColor: '#e5eaf5', primaryBorderColor: '#9b91e5', lineColor: '#b3bdd1', secondaryColor: '#202b40', mainBkg: '#28344f', textColor: '#e5eaf5', actorBkg: '#28344f', actorTextColor: '#e5eaf5', signalColor: '#d8e0ef', signalTextColor: '#e5eaf5' } : { primaryColor: '#f0ebff', primaryTextColor: '#3e3b59', primaryBorderColor: '#8f80d2', lineColor: '#817c9c', secondaryColor: '#f7f8fc' }, flowchart: { htmlLabels: false, useMaxWidth: false }, sequence: { useMaxWidth: false, wrap: true, diagramMarginX: 16, diagramMarginY: 16 } });
  return mermaid.render(id, source);
}

export async function formatLegacyDiagram(lab, source) {
  validateLegacySource(lab, source);
  await (await getLegacyMermaid()).parse(source);
  return formatMermaid(source);
}

const LEGACY_HELP = {
  sequence: ['Это сохранённое решение Mermaid. Его текст, форматирование и просмотр доступны. Новые задания используют PlantUML: @startuml … @enduml. Чтобы начать новое решение на PlantUML, замените код или откройте файл .puml; прежний ответ автоматически не переписывается.', 'sequenceDiagram\n  actor User as Пользователь\n  participant App as Приложение\n  User->>App: Получить заметку\n  alt Найдена\n    App-->>User: 200 OK\n  else Не найдена\n    App-->>User: 404 Not Found\n  end'],
  architecture: ['Это сохранённое решение Mermaid. Его текст, форматирование и просмотр доступны. Новые задания используют PlantUML: @startuml … @enduml. Чтобы начать новое решение на PlantUML, замените код или откройте файл .puml; прежний ответ автоматически не переписывается.', 'flowchart TD\n  user["Пользователь"]\n  subgraph platform["Сервис заметок"]\n    api["API заметок"]\n    db[("База заметок")]\n  end\n  user -->|"HTTPS / JSON"| api\n  api -->|"Чтение и запись"| db'],
};

export function legacyDiagramHelp(lab) { return LEGACY_HELP[lab]; }

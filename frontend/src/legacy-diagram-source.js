/** Pure compatibility data/helpers: safe for browser and server catalogue imports. */
export const isLegacyDiagramHeader = line => /^(?:flowchart|graph|sequenceDiagram)\b/i.test(line);

/** Exact historical starters are used only to recognize untouched old drafts. */
export function legacyDiagramStarter(lab, context, title) {
  if (lab === 'sequence') return `sequenceDiagram\n    actor User as ${context.actor}\n    participant Service as ${context.service}\n    %% Добавьте участников, сообщения и альтернативные сценарии.\n    Note over User,Service: ${title}\n`;
  if (lab === 'architecture') return `flowchart TB\n    User["${context.actor}"]\n    System["${context.service}"]\n    %% Добавьте внешние системы, владельцев данных и связи.\n`;
  return '';
}

export function formatMermaid(source) {
  let depth = 0;
  return `${source.replace(/\r\n?/g, '\n').split('\n').map(raw => {
    const line = raw.trim();
    if (!line) return '';
    if (/^(end|else|and)\b/.test(line)) depth = Math.max(0, depth - 1);
    const result = '  '.repeat(Math.min(depth, 12)) + line;
    if (/^(sequenceDiagram|flowchart\b|graph\b|stateDiagram-v2|subgraph\b|loop\b|alt\b|opt\b|par\b|critical\b|break\b|rect\b|else\b|and\b)/.test(line)) depth++;
    return result;
  }).join('\n').trim()}\n`;
}


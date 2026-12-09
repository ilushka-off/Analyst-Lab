/** Diagram notation is part of the answer, including older untagged answers. */
import { isLegacyDiagramHeader } from './legacy-diagram-source.js';
export const MAX_DIAGRAM_SOURCE = 50000;
export const MAX_DIAGRAM_LINES = 1200;

function logicalLines(source) {
  let inComment = false;
  return String(source ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n').map(raw => {
    let text = '', quoted = false;
    for (let i = 0; i < raw.length; i++) {
      if (inComment) {
        if (raw[i] === "'" && raw[i + 1] === '/') { inComment = false; i++; }
        continue;
      }
      if (!quoted && raw[i] === '/' && raw[i + 1] === "'") { inComment = true; i++; continue; }
      if (!quoted && raw[i] === "'") break;
      if (raw[i] === '"' && raw[i - 1] !== '\\') quoted = !quoted;
      text += raw[i];
    }
    return text.trim();
  }).filter(line => line && !line.startsWith('%%'));
}

/** An explicit source header wins over metadata so imported legacy files work. */
export function resolveDiagramFormat(lab, source = '', data = {}) {
  // An old empty draft has no notation to preserve. All fresh/cleared editors
  // use the current PlantUML format, even after an earlier Mermaid session.
  if (!String(source ?? '').trim()) return 'plantuml';
  const first = logicalLines(source)[0] || '';
  if (/^@startuml\b/i.test(first)) return 'plantuml';
  if (isLegacyDiagramHeader(first)) return 'mermaid';
  if (data?.diagramFormat === 'plantuml' || data?.diagramFormat === 'mermaid') return data.diagramFormat;
  return 'plantuml';
}

/** Only an envelope check; the rendering engine remains the syntax authority. */
export function inspectPlantUmlEnvelope(source) {
  const errors = [];
  if (typeof source !== 'string') return { errors: ['Диаграмма должна быть текстом.'], warnings: [] };
  if (source.length > MAX_DIAGRAM_SOURCE) errors.push('Диаграмма ограничена 50 000 символами.');
  if (source.split(/\r\n?|\n/).length > MAX_DIAGRAM_LINES) errors.push('Диаграмма ограничена 1 200 строками.');
  if (!source.trim()) return { errors, warnings: [] };
  const lines = logicalLines(source);
  const starts = lines.filter(line => /^@startuml\b/i.test(line));
  const ends = lines.filter(line => /^@enduml\b/i.test(line));
  if (starts.length !== 1 || ends.length !== 1) errors.push('Нужен один блок PlantUML: @startuml в начале и @enduml в конце.');
  else if (!/^@startuml(?:\s+[^\r\n]+)?$/i.test(lines[0]) || !/^@enduml\s*$/i.test(lines.at(-1))) errors.push('Поместите весь код диаграммы между @startuml и @enduml.');
  return { errors, warnings: [] };
}

// Text-bearing blocks keep their original content, including whitespace.
function literalBlock(line) {
  if (/^<style>\s*$/i.test(line)) return /^<\/style>\s*$/i;
  if (/^(?:floating\s+)?(?:note|rnote|hnote)\s+(?:left|right|over|top|bottom|as)\b/i.test(line) && !withoutQuotedText(line).text.includes(':')) return /^end\s*(?:note|rnote|hnote)\s*$/i;
  const text = line.match(/^(title|caption|header|footer|legend)(?:\s+(?:left|right|center|top|bottom))?\s*$/i);
  if (text) return new RegExp(`^end\\s*${text[1]}\\s*$`, 'i');
  if (/^sprite\b.*\{\s*$/i.test(line)) return /^}\s*$/;
  if (/^(?:participant|actor|boundary|control|entity|database|collections|queue|component|node|cloud|rectangle|artifact|storage|card|agent)\b.*\[\s*$/i.test(line)) return /^]\s*(?:as\s+\S+)?\s*$/i;
  if (/^:\s*\S/.test(line) && !line.includes(';')) return /;\s*$/;
  return null;
}

function withoutQuotedText(line) {
  let quote = false, result = '';
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') { i++; continue; }
    if (line[i] === '"') { quote = !quote; continue; }
    if (!quote && line[i] === "'") break;
    if (!quote) result += line[i];
  }
  return { text: result, openQuote: quote };
}

/**
 * Conservative indentation, not a PlantUML code generator. Validate the original
 * and formatted source with the engine before replacing a student's answer.
 */
export function formatPlantUml(source) {
  const inspected = inspectPlantUmlEnvelope(source);
  if (inspected.errors.length) throw new Error(inspected.errors[0]);
  if (!source.trim()) return '';
  const input = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  let depth = 0, literal = null, blockComment = false, continued = false, multilineQuote = false;
  const output = input.map(raw => {
    const line = raw.trim();
    if (literal) {
      if (literal.test(line)) literal = null;
      return raw;
    }
    if (blockComment) {
      if (line.includes("'/")) blockComment = false;
      return raw;
    }
    if (continued || multilineQuote) {
      continued = /\\\s*$/.test(raw);
      if (multilineQuote && withoutQuotedText(raw).openQuote) multilineQuote = false;
      return raw;
    }
    if (!line) return '';
    if (line.startsWith("'")) return raw;
    // Comment bodies may contain braces, quotes or apparent PlantUML commands.
    if (line.includes("/'")) {
      blockComment = !line.slice(line.indexOf("/'") + 2).includes("'/");
      return raw;
    }
    if (/\\\s*$/.test(raw)) { continued = true; return raw; }
    const masked = withoutQuotedText(line);
    if (masked.openQuote) { multilineQuote = true; return raw; }
    if (/^@startuml\b/i.test(line)) { depth = 1; return line; }
    if (/^@enduml\b/i.test(line)) { depth = 0; return line; }
    if (line.startsWith('!')) return raw;
    const closes = /^(?:}|end\s*$|endif\b|endwhile\b|endswitch\b|end\s+fork\b|repeat\s+while\b)/i.test(masked.text);
    const branch = /^(?:else\b|elseif\b|and\b|fork\s+again\b|case\b)/i.test(masked.text);
    if (closes || branch) depth = Math.max(1, depth - 1);
    const result = '  '.repeat(Math.min(depth, 24)) + line;
    literal = literalBlock(line);
    if (literal) return result;
    const braces = /^(?:(?:package|namespace|component|node|cloud|database|rectangle|frame|folder|artifact|storage|queue|stack|card|agent|state|class|interface|enum|object|partition|together|skinparam|struct|map|json)\b|\w+_Boundary\s*\()/i.test(masked.text) && /{\s*$/.test(masked.text) && !masked.text.includes('}');
    const block = /^(?:alt\b|opt\b|loop\b|par\b|break\b|critical\b|group\b|while\b|switch\b|fork\s*$|repeat\s*$)/i.test(masked.text) || /^if\b.*\bthen\b/i.test(masked.text);
    if (braces || block || branch) depth++;
    return result;
  });
  while (output.length && !output[0].trim()) output.shift();
  while (output.length && !output.at(-1).trim()) output.pop();
  return `${output.join('\n')}\n`;
}

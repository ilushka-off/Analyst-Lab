import { formatSpec, parseOpenApi } from './api-spec.js';
import { parseDocument, isMap, isSeq, Lexer, CST } from './vendor/yaml/index.js';

export const MAX_API_SOURCE = 100000;

function bounded(source) {
  if (typeof source !== 'string') throw new Error('Контракт API должен быть текстом.');
  if (source.length > MAX_API_SOURCE) {
    throw new Error('Изменение превысит 100 000 символов. Сократите контракт; исходный текст сохранён.');
  }
  return source;
}

/** Prepare a full replacement before changing the editor or its selected format. */
export function formatEditorSource(source, format = 'yaml') {
  return bounded(formatSpec(source, format));
}

function blockCollections(root) {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (isMap(node)) {
      node.flow = false;
      for (const pair of node.items) pending.push(pair.value);
    } else if (isSeq(node)) {
      node.flow = false;
      pending.push(...node.items);
    }
  }
}

/** Add a generic method to the original AST, retaining comments and other paths. */
export function insertMethodTemplate(source, format = 'yaml') {
  if (format !== 'yaml' && format !== 'json') throw new Error('Формат должен быть yaml или json.');
  bounded(source);

  // This uses the shared depth/node/alias preflight. Structural OpenAPI errors
  // are intentionally allowed: an unfinished draft must remain editable.
  const checked = parseOpenApi(source);
  if (!checked.spec) throw new Error(checked.errors[0]?.message || 'Сначала исправьте синтаксис YAML или JSON.');
  const value = checked.spec;
  const doc = parseDocument(source, { uniqueKeys: true, stringKeys: true });
  if (doc.errors.length) throw new Error('Сначала исправьте синтаксис YAML или JSON.');
  if (value.paths === undefined) doc.set('paths', doc.createNode({}));
  else if (!value.paths || typeof value.paths !== 'object' || Array.isArray(value.paths)) {
    throw new Error('Поле paths должно быть объектом.');
  }

  let path = '/resource', suffix = 2;
  while (Object.hasOwn(value.paths || {}, path)) path = `/resource-${suffix++}`;
  doc.setIn(['paths', path], doc.createNode({
    get: {
      summary: 'Описание операции',
      responses: { '200': { description: 'Успешный ответ' } },
    },
  }));

  if (format === 'yaml') {
    // An initially empty `paths: {}` keeps flow style in YAML's AST. Remove
    // that style on the ancestors and new subtree so the method is multiline.
    if (isMap(doc.contents)) doc.contents.flow = false;
    const paths = doc.get('paths', true);
    if (isMap(paths)) paths.flow = false;
    blockCollections(doc.getIn(['paths', path], true));
  }
  const output = format === 'json'
    ? `${JSON.stringify(doc.toJS({ maxAliasCount: 0 }), null, 2)}\n`
    : doc.toString({ lineWidth: 0 });
  return { source: bounded(output), path };
}

/** Read actual YAML tokens so punctuation inside scalar text never opens a level. */
function enterStructure(source, position, format) {
  const lineStart = source.lastIndexOf('\n', position - 1) + 1;
  let offset = 0, scalar = false, lastType = '', colons = 0;
  for (const token of new Lexer().lex(source)) {
    // Lexer control tokens are not part of the original source or its offsets.
    if (token === CST.DOCUMENT || token === CST.FLOW_END) continue;
    if (token === CST.SCALAR) { scalar = true; continue; }
    const type = scalar ? 'scalar' : CST.tokenType(token);
    scalar = false;
    const start = offset;
    offset += token.length;
    if (start >= position) break;
    if (offset <= lineStart) continue;
    // A caret inside a scalar/comment, including multiline and block scalars,
    // gets the existing indentation only. Spaces may be partially consumed.
    if ((offset > position && type !== 'space')
      || (start < lineStart && type !== 'space' && type !== 'newline')) return null;
    if (type === 'space' || type === 'comment') continue;
    if (type === 'newline') { lastType = ''; colons = 0; continue; }
    if (type === 'map-value-ind') colons++;
    else if (['flow-map-start', 'flow-seq-start', 'flow-map-end', 'flow-seq-end', 'comma'].includes(type)) colons = 0;
    lastType = type;
  }
  if (lastType === 'flow-map-start') return '{';
  if (lastType === 'flow-seq-start') return '[';
  // Two block mapping separators on one line are ambiguous (e.g. "title: text:").
  // A JSON property colon alone does not open an object or array.
  if (format === 'yaml' && lastType === 'map-value-ind' && colons === 1) return ':';
  return null;
}

/** Plan a Tab/Enter mutation; an optional caret is an absolute post-edit offset. */
export function prepareKeyboardEdit(source, selectionStart, selectionEnd, key, shift = false, format = 'yaml') {
  if (typeof source !== 'string' || !Number.isInteger(selectionStart) || !Number.isInteger(selectionEnd)
    || selectionStart < 0 || selectionEnd < selectionStart || selectionEnd > source.length) {
    throw new Error('Не удалось определить выделение в редакторе.');
  }
  if (format !== 'yaml' && format !== 'json') throw new Error('Формат должен быть yaml или json.');
  let start = selectionStart, end = selectionEnd, text, caret, selectionMode = 'end';
  if (key === 'Tab') {
    if (start !== end) {
      start = source.lastIndexOf('\n', start - 1) + 1;
      const selectedLines = source.slice(start, end);
      text = shift ? selectedLines.replace(/^ {1,2}/gm, '') : selectedLines.replace(/^/gm, '  ');
      selectionMode = 'select';
    } else text = '  ';
  } else if (key === 'Enter') {
    const before = source.slice(0, start);
    const line = before.slice(before.lastIndexOf('\n') + 1);
    const indent = line.match(/^[ \t]*/)[0];
    const structure = enterStructure(source, start, format);
    // In "- schema:", the key belongs to the sequence item two columns in.
    const itemPrefix = format === 'yaml' && structure ? line.match(/^[ \t]*(?:-[ \t]+)+/)?.[0] : null;
    const parentIndent = itemPrefix ? itemPrefix.replaceAll('-', ' ') : indent;
    const nestedIndent = parentIndent + (structure ? '  ' : '');
    text = `\n${nestedIndent}`;
    const closing = structure === '{' ? '}' : structure === '[' ? ']' : null;
    if (closing && start === end && source[start - 1] === structure && source[start] === closing) {
      // Keep the closing delimiter aligned and leave the caret on the empty body.
      text += `\n${parentIndent}`;
      caret = start + 1 + nestedIndent.length;
    }
  } else throw new Error('Неподдерживаемая клавиша редактора.');

  if (source.length - (end - start) + text.length > MAX_API_SOURCE) {
    throw new Error('Изменение превысит 100 000 символов. Сократите контракт; исходный текст сохранён.');
  }
  return { text, start, end, selectionMode, ...(caret === undefined ? {} : { caret }) };
}

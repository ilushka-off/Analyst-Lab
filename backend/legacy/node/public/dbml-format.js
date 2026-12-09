import { parseSchema } from './schema.js';

const MAX_SOURCE = 100000;
const MAX_DEPTH = 64;
const isComment = token => token?.kind === 'lineComment' || token?.kind === 'blockComment';
const meaningful = tokens => tokens.filter(token => token.kind !== 'newline' && !isComment(token));

function invalid(message, line) {
  const error = new Error(`${line ? `Строка ${line}: ` : ''}${message}`);
  if (line) error.line = line;
  return error;
}

/** Literal/comment tokens retain their exact source spelling. Only whitespace is discarded. */
function tokenize(source) {
  const tokens = [], brackets = [];
  let index = 0, line = 1;
  const push = (kind, start, startLine) => tokens.push({ kind, text: source.slice(start, index), line: startLine });
  while (index < source.length) {
    const start = index, startLine = line;
    const c = String.fromCodePoint(source.codePointAt(index)), next = source[index + c.length];
    if (c === '\n' || (c === '\r' && next === '\n')) {
      index += c === '\r' ? 2 : 1;
      line++;
      push('newline', start, startLine);
    } else if (/\s/u.test(c)) index++;
    else if (c === '/' && next === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n') index++;
      // CRLF belongs to the line ending, not to the comment's contents.
      if (source[index - 1] === '\r') index--;
      push('lineComment', start, startLine);
    } else if (c === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] === '\n') line++;
        index++;
      }
      if (index >= source.length) throw invalid('Не закрыт комментарий /* … */.', startLine);
      index += 2;
      push('blockComment', start, startLine);
    } else if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      let closed = false;
      index++;
      while (index < source.length) {
        const char = source[index++];
        if (char === '\n') line++;
        if (char === '\\') {
          if (index < source.length) { if (source[index] === '\n') line++; index++; }
        } else if (char === quote) {
          if (source[index] === quote) index++;
          else { closed = true; break; }
        }
      }
      if (!closed) throw invalid(`Не закрыта строка или идентификатор: ожидается ${quote}.`, startLine);
      push('literal', start, startLine);
    } else if (/[\p{L}_]/u.test(c)) {
      index += c.length;
      while (index < source.length) {
        const char = String.fromCodePoint(source.codePointAt(index));
        if (!/[\p{L}\p{N}_]/u.test(char)) break;
        index += char.length;
      }
      push('word', start, startLine);
    } else if (/\d/.test(c) || (c === '-' && /\d/.test(next || ''))) {
      const number = source.slice(index).match(/^-?\d+(?:\.\d+)?/)[0];
      index += number.length;
      push('number', start, startLine);
    } else if ('{}[](),.:<>-'.includes(c)) {
      index += c === '<' && next === '>' ? 2 : 1;
      push('symbol', start, startLine);
      if ('{[('.includes(c)) {
        brackets.push({ char: c, line: startLine });
        if (brackets.length > MAX_DEPTH) throw invalid('Слишком большая глубина вложенности для форматирования.', startLine);
      } else if ('}])'.includes(c)) {
        const expected = { '}': '{', ']': '[', ')': '(' }[c];
        if (brackets.at(-1)?.char !== expected) throw invalid(`Неожиданная или несогласованная скобка «${c}».`, startLine);
        brackets.pop();
      }
    } else throw invalid(`Символ «${c}» не поддерживается форматированием этого подмножества DBML.`, startLine);
  }
  if (brackets.length) throw invalid(`Не закрыта скобка «${brackets.at(-1).char}».`, brackets.at(-1).line);
  return tokens;
}

function signature(tokens) {
  return JSON.stringify(tokens.filter(token => token.kind !== 'newline').map(token => [token.kind, token.text]));
}

function modelSignature(model) {
  return JSON.stringify({ tables: model.tables, refs: model.refs }, (key, value) => {
    if (key === 'line') return undefined;
    // Whitespace around type punctuation is insignificant, e.g. decimal(12, 2).
    if (key === 'type' && typeof value === 'string') return value.replace(/\s*([(),])\s*/g, '$1');
    return value;
  });
}

function gap(left, right) {
  if (!left) return '';
  if (right.kind === 'symbol' && [',', ')', ']', '.', ':'].includes(right.text)) return '';
  if (left.kind === 'symbol' && ['(', '[', '.'].includes(left.text)) return '';
  if (right.kind === 'symbol' && right.text === '(' && left.kind === 'word') return '';
  return ' ';
}

function render(tokens) {
  let output = '';
  for (let i = 0; i < tokens.length; i++) output += gap(tokens[i - 1], tokens[i]) + tokens[i].text;
  return output;
}

function recordsFor(tokens) {
  const records = [];
  let current = [], currentIndent = 0, blockDepth = 0, groupDepth = 0;
  const begin = token => {
    if (current.length) return;
    const closesGroup = token.kind === 'symbol' && [']', ')'].includes(token.text);
    currentIndent = blockDepth + (groupDepth > 0 && !closesGroup ? 1 : 0);
  };
  const flush = kind => {
    if (!current.length) return;
    records.push({ tokens: current, indent: currentIndent, kind: kind || 'statement' });
    current = [];
  };
  const canJoinHeader = index => {
    const code = meaningful(current);
    const isHeader = (code.length === 2 && code[0].kind === 'word' && /^Table$/i.test(code[0].text))
      || (code.length === 1 && code[0].kind === 'word' && /^indexes$/i.test(code[0].text));
    if (!isHeader) return false;
    let next = index + 1;
    while (tokens[next]?.kind === 'newline') next++;
    return tokens[next]?.kind === 'symbol' && tokens[next].text === '{';
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.kind === 'newline') {
      if (!groupDepth && !canJoinHeader(i)) flush();
      continue;
    }
    if (token.kind === 'symbol' && token.text === '{') {
      begin(token); current.push(token); flush('open'); blockDepth++;
    } else if (token.kind === 'symbol' && token.text === '}') {
      flush(); blockDepth--;
      currentIndent = blockDepth; current = [token]; flush('close');
    } else {
      begin(token);
      current.push(token);
      if (token.kind === 'symbol' && ['[', '('].includes(token.text)) groupDepth++;
      else if (token.kind === 'symbol' && [']', ')'].includes(token.text)) groupDepth--;
      if (token.kind === 'lineComment') flush();
    }
  }
  flush();
  return records;
}

/**
 * Format ER Lab's DBML subset by rewriting whitespace only. Strings, defaults,
 * comments, identifier spelling and token order remain unchanged. The existing
 * parser validates both documents; it is never used to reconstruct source code.
 */
export function formatDbml(source) {
  if (typeof source !== 'string') throw invalid('Схема должна быть текстом.');
  if (source.length > MAX_SOURCE) throw invalid('Схема слишком большая: максимум 100 000 символов.');
  const tokens = tokenize(source);
  const before = parseSchema(source);
  if (before.errors.length) throw invalid(`Сначала исправьте код: ${before.errors[0].message}`, before.errors[0].line);
  const records = recordsFor(tokens), lines = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i], previous = records[i - 1];
    const first = meaningful(record.tokens)[0];
    const beginsTable = first?.kind === 'word' && /^Table$/i.test(first.text);
    if (previous && record.indent === 0 && ((previous.kind === 'close' && previous.indent === 0)
      || (beginsTable && meaningful(previous.tokens).length && previous.kind !== 'open'))) lines.push('');
    lines.push('  '.repeat(record.indent) + render(record.tokens));
  }
  const output = lines.length ? `${lines.join('\n')}\n` : '';
  if (output.length > MAX_SOURCE) throw invalid('После форматирования схема превысит 100 000 символов. Исходный код сохранён.');
  const afterTokens = tokenize(output);
  if (signature(tokens) !== signature(afterTokens)) throw invalid('Не удалось безопасно сохранить все строки и комментарии. Исходный код не изменён.');
  const after = parseSchema(output);
  if (after.errors.length || modelSignature(before) !== modelSignature(after)) {
    throw invalid('Эту конструкцию нельзя безопасно переформатировать. Сохраните текущий код и проверьте границы строк.');
  }
  return output;
}

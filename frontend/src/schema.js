/** A deliberately bounded, dependency-free DBML subset for ER Lab. */
const IDENT = '(?:[\\p{L}_][\\p{L}\\p{N}_]*|"(?:[^"\\\\]|\\\\.|"")+")';
const idRE = new RegExp(`^${IDENT}$`, 'u');
const fieldRE = new RegExp(`^(${IDENT})\\s+(.+)$`, 'u');
const tableRE = new RegExp(`^Table\\s+(${IDENT})$`, 'iu');
const refHeaderRE = new RegExp(`^Ref(?:\\s+${IDENT})?\\s*:\\s*(.+)$`, 'iu');
const endpointRE = new RegExp(`^(${IDENT})\\s*\\.\\s*(${IDENT})$`, 'u');
const refRE = new RegExp(`^(${IDENT}\\s*\\.\\s*${IDENT})\\s*(<>|>|<|-)\\s*(${IDENT}\\s*\\.\\s*${IDENT})$`, 'u');
const typeRE = /^[\p{L}_][\p{L}\p{N}_]*(?:\s*\(\s*(?:\d+|max)(?:\s*,\s*\d+)*\s*\))?$/iu;

const identifier = (text) => text[0] === '"'
  ? text.slice(1, -1).replace(/""/g, '"').replace(/\\(.)/g, '$1')
  : text;

function quoted(text) {
  return /^'(?:[^'\\]|\\.|'')*'$/.test(text)
    || /^"(?:[^"\\]|\\.|"")*"$/.test(text)
    || /^`(?:[^`\\]|\\.)*`$/.test(text);
}

function splitComma(text) {
  const result = [];
  let start = 0, quote = '', depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) {
        if (text[i + 1] === quote) i++;
        else quote = '';
      }
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) {
      result.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  result.push(text.slice(start).trim());
  return result;
}

/** Split lines and braces while preserving source locations and quoted comments. */
function scan(source, errors) {
  const parts = [];
  let text = '', line = 1, start = 1, quote = '', quoteLine = 1;
  const nesting = [];
  const flush = () => {
    const value = text.trim();
    if (value) parts.push({text: value, line: start});
    text = '';
  };
  const append = (c) => {
    if (!text.trim() && !/\s/.test(c)) start = line;
    text += c;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i], next = source[i + 1];
    if (quote) {
      append(c);
      if (c === '\\' && i + 1 < source.length) {
        append(source[++i]);
        if (source[i] === '\n') line++;
      } else if (c === quote) {
        if (next === quote) append(source[++i]);
        else quote = '';
      }
      if (c === '\n') line++;
      continue;
    }
    if (c === '/' && next === '/') {
      while (i + 1 < source.length && source[i + 1] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      const commentLine = line;
      append(' ');
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') {
          if (!nesting.length) flush();
          else append('\n');
          line++;
        }
        i++;
      }
      if (i >= source.length) errors.push({line: commentLine, message: 'Не закрыт комментарий /* … */.'});
      else i++;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      quoteLine = line;
      append(c);
    } else if (c === '[' || c === '(') {
      nesting.push({char: c, line});
      append(c);
    } else if (c === ']' || c === ')') {
      const expected = c === ']' ? '[' : '(';
      if (nesting.at(-1)?.char !== expected) errors.push({line, message: `Лишняя или несогласованная скобка «${c}».`});
      else nesting.pop();
      append(c);
    } else if ((c === '{' || c === '}') && !nesting.length) {
      flush();
      parts.push({text: c, line});
    } else if (c === '\n') {
      if (!nesting.length) flush();
      else append(c);
      line++;
    } else append(c);
  }
  flush();
  if (quote) errors.push({line: quoteLine, message: `Не закрыта строка: ожидается ${quote}.`});
  for (const opened of nesting) errors.push({line: opened.line, message: `Не закрыта скобка «${opened.char}».`});
  return parts;
}

function separateSettings(text, line, errors) {
  let quote = '', depth = 0, first = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) {
        if (text[i + 1] === quote) i++;
        else quote = '';
      }
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === '[' && depth === 0) { first = i; break; }
  }
  if (first < 0) return {head: text.trim(), flags: []};
  if (!text.endsWith(']')) {
    errors.push({line, message: 'После настроек […] не должно быть другого текста.'});
    return null;
  }
  const settings = text.slice(first + 1, -1).trim();
  return {head: text.slice(0, first).trim(), flags: settings ? splitComma(settings) : []};
}

function endpoint(text) {
  const match = text.match(endpointRE);
  return match && {table: identifier(match[1]), field: identifier(match[2])};
}

function normalizeRef(left, op, right, line, inline = false) {
  const flip = op === '<' || (op === '-' && !inline);
  return {
    from: flip ? right : left,
    to: flip ? left : right,
    kind: op === '-' ? 'one-to-one' : op === '<>' ? 'many-to-many' : 'many-to-one',
    line
  };
}

function canonicalType(type) {
  const norm = type.toLowerCase().replace(/\s+/g, '').replace(/^"|"$/g, '');
  const aliases = {integer: 'int', int4: 'int', int8: 'bigint', int2: 'smallint', serial: 'int', bigserial: 'bigint', bool: 'boolean'};
  return aliases[norm] || norm.replace(/^numeric(?=\(|$)/, 'decimal');
}

/**
 * Returns a partial model alongside errors. Render only when errors is empty.
 * All diagnostics are plain text; consumers must not insert them as raw HTML.
 */
export function parseSchema(source) {
  const result = {tables: [], refs: [], errors: [], warnings: []};
  const {tables, refs, errors, warnings} = result;
  if (typeof source !== 'string') {
    errors.push({line: 1, message: 'Схема должна быть текстом.'});
    return result;
  }
  if (source.length > 100000) {
    errors.push({line: 1, message: 'Схема слишком большая: максимум 100 000 символов.'});
    return result;
  }
  const parts = scan(source, errors);
  const tableMap = new Map();
  let table = null, inIndexes = false, indexOpenLine = 1, fieldCount = 0, skipDepth = 0;
  const fail = (line, message) => errors.push({line, message});

  for (let i = 0; i < parts.length; i++) {
    const {text, line} = parts[i];
    if (skipDepth) {
      if (text === '{') skipDepth++;
      else if (text === '}') skipDepth--;
      continue;
    }
    if (!table) {
      const match = text.match(tableRE);
      if (match) {
        if (parts[i + 1]?.text !== '{') {
          fail(line, 'После имени таблицы нужна открывающая скобка «{».');
          continue;
        }
        i++;
        const name = identifier(match[1]);
        if (tableMap.has(name)) {
          fail(line, `Таблица «${name}» уже определена.`);
          skipDepth = 1;
          continue;
        }
        if (tables.length >= 100) {
          fail(line, 'Поддерживается не более 100 таблиц.');
          break;
        }
        table = {name, fields: [], indexes: [], line};
        tableMap.set(name, table);
        tables.push(table);
      } else if (/^Ref(?:\s|:)/i.test(text)) {
        const header = text.match(refHeaderRE);
        if (!header) { fail(line, 'Связь задаётся строкой Ref: table.field > other.id.'); continue; }
        const body = header[1];
        const settings = separateSettings(body, line, errors);
        if (!settings) continue;
        const matchRef = settings.head.match(refRE);
        if (!matchRef) { fail(line, 'Некорректная связь. Пример: Ref: order_item.book_id > book.id'); continue; }
        for (const flag of settings.flags) {
          if (!/^(delete|update)\s*:\s*(cascade|restrict|set null|set default|no action)$/i.test(flag)
            && !(/^note\s*:/i.test(flag) && quoted(flag.replace(/^note\s*:\s*/i, '')))) {
            fail(line, `Настройка связи «${flag}» не поддерживается.`);
          }
        }
        refs.push(normalizeRef(endpoint(matchRef[1]), matchRef[2], endpoint(matchRef[3]), line));
      } else {
        fail(line, text === '}' ? 'Лишняя закрывающая скобка «}».'
          : 'Ожидается Table имя { … } или Ref: таблица.поле > таблица.поле.');
        if (parts[i + 1]?.text === '{') { skipDepth = 1; i++; }
      }
      continue;
    }

    if (text === '}') {
      if (inIndexes) inIndexes = false;
      else table = null;
      continue;
    }
    if (text === '{') { fail(line, 'Неожиданная открывающая скобка «{».'); skipDepth = 1; continue; }
    if (/^indexes$/i.test(text) && !inIndexes) {
      if (parts[i + 1]?.text !== '{') { fail(line, 'После indexes нужна скобка «{».'); continue; }
      i++;
      inIndexes = true;
      indexOpenLine = line;
      continue;
    }
    if (/^Note\s*:/i.test(text) && !inIndexes) {
      if (!quoted(text.replace(/^Note\s*:\s*/i, ''))) fail(line, 'Текст Note должен быть в кавычках.');
      continue;
    }

    const settings = separateSettings(text, line, errors);
    if (!settings) continue;
    if (inIndexes) {
      let names = settings.head;
      if (names.startsWith('(') && names.endsWith(')')) names = names.slice(1, -1);
      const fields = splitComma(names);
      if (fields.some((name) => !idRE.test(name))) {
        fail(line, 'Индекс задаётся именем поля или списком (field_a, field_b).');
        continue;
      }
      const index = {fields: fields.map(identifier), pk: false, unique: false};
      for (const flag of settings.flags) {
        if (/^(pk|primary key)$/i.test(flag)) index.pk = true;
        else if (/^unique$/i.test(flag)) index.unique = true;
        else if (/^(name|note)\s*:/i.test(flag) && quoted(flag.replace(/^[^:]+:\s*/, ''))) { /* metadata */ }
        else if (/^type\s*:\s*(btree|hash)$/i.test(flag)) { /* visual schema does not use index access methods */ }
        else fail(line, `Настройка индекса «${flag}» не поддерживается.`);
      }
      if (new Set(index.fields).size !== index.fields.length) fail(line, 'Одно поле указано в индексе несколько раз.');
      // Keep diagnostic source locations internal; returned shape stays compact.
      Object.defineProperty(index, '_line', {value: line, enumerable: false});
      table.indexes.push(index);
      continue;
    }

    const matchField = settings.head.match(fieldRE);
    if (!matchField) { fail(line, 'Поле задаётся строкой: имя тип [настройки].'); continue; }
    const name = identifier(matchField[1]);
    const rawType = matchField[2].trim();
    const type = rawType[0] === '"' && quoted(rawType) ? identifier(rawType) : rawType;
    if (!(typeRE.test(rawType) || (rawType[0] === '"' && quoted(rawType)))) {
      fail(line, `Некорректный тип у «${name}». Примеры: uuid, varchar(255), decimal(12,2). Тип с пробелами заключите в двойные кавычки.`);
      continue;
    }
    if (table.fields.some((f) => f.name === name)) { fail(line, `Поле «${table.name}.${name}» уже существует.`); continue; }
    if (++fieldCount > 1500) { fail(line, 'Поддерживается не более 1 500 полей.'); break; }
    const field = {name, type, pk: false, unique: false, nullable: true, line};
    let explicitlyNull = false, explicitlyNotNull = false;
    for (const flag of settings.flags) {
      if (/^(pk|primary key)$/i.test(flag)) field.pk = true;
      else if (/^not null$/i.test(flag)) { field.nullable = false; explicitlyNotNull = true; }
      else if (/^null$/i.test(flag)) { field.nullable = true; explicitlyNull = true; }
      else if (/^unique$/i.test(flag)) field.unique = true;
      else if (/^increment$/i.test(flag)) { /* sequence information is outside this visual model */ }
      else if (/^ref\s*:/i.test(flag)) {
        const relation = flag.match(/^ref\s*:\s*(<>|>|<|-)\s*(.+)$/i);
        const target = relation && endpoint(relation[2]);
        if (!target) fail(line, 'Некорректная ссылка в поле. Пример: [ref: > book.id].');
        else refs.push(normalizeRef({table: table.name, field: name}, relation[1], target, line, true));
      } else if (/^note\s*:/i.test(flag)) {
        if (!quoted(flag.replace(/^note\s*:\s*/i, ''))) fail(line, 'Значение note должно быть в кавычках.');
      } else if (/^default\s*:/i.test(flag)) {
        const value = flag.replace(/^default\s*:\s*/i, '');
        if (!(quoted(value) || /^(?:-?\d+(?:\.\d+)?|true|false|null)$/i.test(value))) {
          fail(line, 'default: ожидается число, boolean, null, строка или выражение в обратных кавычках.');
        }
      } else fail(line, `Настройка поля «${flag}» не поддерживается.`);
    }
    if (explicitlyNull && (explicitlyNotNull || field.pk)) fail(line, `У поля «${name}» конфликтуют null и обязательность значения.`);
    if (field.pk) field.nullable = false;
    Object.defineProperty(field, '_explicitlyNull', {value: explicitlyNull, enumerable: false});
    table.fields.push(field);
  }

  if (inIndexes) fail(indexOpenLine, 'Не закрыт блок indexes: добавьте «}».');
  if (table) fail(table.line, `Не закрыта таблица «${table.name}»: добавьте «}».`);

  for (const t of tables) {
    if (!t.fields.length) warnings.push({line: t.line, message: `В таблице «${t.name}» пока нет полей.`});
    const fieldPK = t.fields.filter((f) => f.pk);
    const indexPK = t.indexes.filter((index) => index.pk);
    if (indexPK.length > 1 || (indexPK.length && fieldPK.length)) fail(t.line, `У таблицы «${t.name}» несколько определений первичного ключа. Оставьте одно.`);
    for (const index of t.indexes) {
      for (const name of index.fields) {
        const field = t.fields.find((f) => f.name === name);
        if (!field) { fail(index._line, `В индексе указано отсутствующее поле «${t.name}.${name}».`); continue; }
        if (index.pk) {
          if (field._explicitlyNull) fail(field.line, `Поле «${t.name}.${name}» входит в PK и не может быть null.`);
          field.pk = true;
          field.nullable = false;
        }
        if (index.unique && index.fields.length === 1) field.unique = true;
      }
    }
    if (!t.fields.some((f) => f.pk)) warnings.push({line: t.line, message: `У таблицы «${t.name}» нет первичного ключа.`});
  }

  const uniqueField = (t, field) => field.unique || (field.pk && t.fields.filter((f) => f.pk).length === 1);
  const seenRefs = new Set();
  for (const ref of refs) {
    const fromTable = tableMap.get(ref.from.table), toTable = tableMap.get(ref.to.table);
    if (!fromTable) fail(ref.line, `В связи не найдена таблица «${ref.from.table}».`);
    if (!toTable) fail(ref.line, `В связи не найдена таблица «${ref.to.table}».`);
    const fromField = fromTable?.fields.find((f) => f.name === ref.from.field);
    const toField = toTable?.fields.find((f) => f.name === ref.to.field);
    if (fromTable && !fromField) fail(ref.line, `В связи не найдено поле «${ref.from.table}.${ref.from.field}».`);
    if (toTable && !toField) fail(ref.line, `В связи не найдено поле «${ref.to.table}.${ref.to.field}».`);
    if (!fromField || !toField) continue;
    const key = `${ref.from.table}\0${ref.from.field}\0${ref.to.table}\0${ref.to.field}\0${ref.kind}`;
    if (seenRefs.has(key)) warnings.push({line: ref.line, message: 'Эта связь уже задана. Оставьте одно определение.'});
    seenRefs.add(key);
    if (canonicalType(fromField.type) !== canonicalType(toField.type)) warnings.push({line: ref.line, message: `У связанных полей разные типы: ${fromField.type} и ${toField.type}.`});
    if (ref.kind === 'many-to-many') {
      warnings.push({line: ref.line, message: 'Связь M:N: для реляционной модели рассмотрите промежуточную таблицу.'});
    } else {
      if (!uniqueField(toTable, toField)) warnings.push({line: ref.line, message: `Цель ссылки «${ref.to.table}.${ref.to.field}» должна быть уникальна. Часть составного PK сама по себе не уникальна.`});
      if (ref.kind === 'one-to-one' && !uniqueField(fromTable, fromField)) warnings.push({line: ref.line, message: `Для связи 1:1 поле «${ref.from.table}.${ref.from.field}» должно иметь UNIQUE или одиночный PK.`});
    }
  }
  return result;
}

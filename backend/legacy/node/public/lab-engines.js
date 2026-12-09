import { parseDocument, stringify } from './vendor/yaml/index.js';

export const MAX_LAB_SOURCE = 150000;
export const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => value != null && Object.prototype.hasOwnProperty.call(value, key);

/** Local, bounded YAML/JSON parsing: aliases and custom tags are not executed. */
export function parseData(source) {
  if (typeof source !== 'string' || source.length > MAX_LAB_SOURCE) throw new Error('Документ ограничен 150 000 символами.');
  // Bound nesting before the YAML composer sees a pathological document.
  let quote = '', flow = 0, blockIndent = null;
  const indents = [0];
  for (const line of source.split('\n')) {
    const indent = line.match(/^ */)[0].length;
    if (blockIndent !== null) { if (!line.trim() || indent > blockIndent) continue; blockIndent = null; }
    if (!quote && !flow && line.trim() && !line.trimStart().startsWith('#')) {
      while (indents.length > 1 && indent < indents.at(-1)) indents.pop();
      if (indent > indents.at(-1)) indents.push(indent);
      if (indents.length > 40) throw new Error('Слишком глубокая вложенность YAML.');
    }
    for (let i = 0; i < line.length; i++) {
      const character = line[i];
      if (quote) { if (quote === '"' && character === '\\') i++; else if (character === quote) { if (quote === "'" && line[i + 1] === "'") i++; else quote = ''; } continue; }
      if (character === '#' && (i === 0 || /\s/.test(line[i - 1]))) break;
      if ((character === '"' || character === "'") && (i === 0 || /[\s:[,{]/.test(line[i - 1]))) { quote = character; continue; }
      if (character === '{' || character === '[') { if (++flow > 40) throw new Error('Слишком глубокая вложенность YAML/JSON.'); }
      else if (character === '}' || character === ']') flow = Math.max(0, flow - 1);
    }
    if (!quote && !flow && /:\s*[|>][+-]?\s*(?:#.*)?$/.test(line)) blockIndent = indent;
  }
  const doc = parseDocument(source, { uniqueKeys: true, customTags: [], strict: true });
  if (doc.errors.length) throw new Error(doc.errors[0].message);
  const value = doc.toJS({ maxAliasCount: 20 });
  const queue = [{ value, depth: 0 }]; let count = 0;
  while (queue.length) {
    const item = queue.pop();
    if (++count > 16000 || item.depth > 32) throw new Error('Слишком сложная структура: максимум 32 уровня и 16 000 значений.');
    if (item.value && typeof item.value === 'object') for (const nested of Object.values(item.value)) queue.push({ value: nested, depth: item.depth + 1 });
  }
  return value;
}

export function formatData(source, format = 'yaml') {
  const value = parseData(source);
  if (format === 'json') return `${JSON.stringify(value, null, 2)}\n`;
  return stringify(value, { indent: 2, lineWidth: 100, sortMapEntries: false });
}

export function formatMarkdown(source) {
  let inCode = false;
  return `${source.replace(/\r\n?/g, '\n').split('\n').map(line => {
    if (/^\s*```/.test(line)) { inCode = !inCode; return line.trim(); }
    if (inCode) return line;
    return line.replace(/\t/g, '  ').replace(/\s+$/, '').replace(/^(#{1,6})\s*/, '$1 ').replace(/^\s*[-*]\s+/, '- ');
  }).join('\n').replace(/\n{4,}/g, '\n\n\n').trim()}\n`;
}

export function localRef(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  try {
    const keys = decodeURIComponent(ref.slice(2)).split('/').map(k => k.replace(/~1/g, '/').replace(/~0/g, '~'));
    if (keys.length > 32) return undefined;
    let node = root;
    for (const key of keys) { if (!own(node, key)) return undefined; node = node[key]; }
    return node;
  } catch { return undefined; }
}
const deref = (root, value) => plain(value) && typeof value.$ref === 'string' ? localRef(root, value.$ref) : value;

/** Structural AsyncAPI 3 validation, not a claim of full specification conformance. */
export function inspectIntegration(source) {
  const spec = parseData(source), errors = [], warnings = [], operations = [], messages = [];
  if (!plain(spec)) return { spec, errors: ['Корень AsyncAPI должен быть объектом.'], warnings, operations, messages };
  if (!/^3\.\d+\.\d+$/.test(String(spec.asyncapi ?? ''))) errors.push('Укажите asyncapi: 3.0.0 (поддерживается семейство 3.x).');
  if (!plain(spec.info) || !String(spec.info.title ?? '').trim() || !String(spec.info.version ?? '').trim()) errors.push('Нужны info.title и info.version.');
  if (!plain(spec.channels)) errors.push('channels должен быть объектом с каналами.');
  if (!plain(spec.operations)) errors.push('operations должен быть объектом с операциями send/receive.');
  for (const [id, channelSource] of Object.entries(plain(spec.channels) ? spec.channels : {})) {
    const channel = deref(spec, channelSource);
    if (!plain(channel)) { errors.push(`Канал ${id}: неверное описание или ссылка.`); continue; }
    if (typeof channel.address !== 'string' && channel.address !== null) errors.push(`Канал ${id}: задайте address.`);
    if (!plain(channel.messages) || !Object.keys(channel.messages).length) warnings.push(`Канал ${id}: не описаны сообщения.`);
    for (const [messageId, sourceMessage] of Object.entries(plain(channel.messages) ? channel.messages : {})) {
      const message = deref(spec, sourceMessage);
      if (!plain(message)) { errors.push(`Сообщение ${id}/${messageId}: неверная ссылка.`); continue; }
      if (!own(message, 'payload')) warnings.push(`Сообщение ${id}/${messageId}: нет схемы payload.`);
      messages.push({ id: `${id}/${messageId}`, title: message.title || message.name || messageId, channelId: id, channelAddress: channel.address, payload: deref(spec, message.payload), message });
    }
  }
  for (const [id, op] of Object.entries(plain(spec.operations) ? spec.operations : {})) {
    if (!plain(op)) { errors.push(`Операция ${id}: ожидается объект.`); continue; }
    if (!['send', 'receive'].includes(op.action)) errors.push(`Операция ${id}: action должен быть send или receive.`);
    const channel = deref(spec, op.channel);
    if (!plain(op.channel) || typeof op.channel.$ref !== 'string' || !op.channel.$ref.startsWith('#/channels/') || !plain(channel)) errors.push(`Операция ${id}: channel должен ссылаться на существующий канал.`);
    operations.push({ id, action: op.action, address: channel?.address ?? '—', summary: op.summary || op.title || '' });
  }
  const pending = [{ node: spec, path: '$' }];
  while (pending.length) {
    const { node, path } = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (typeof node.$ref === 'string') {
      if (node.$ref.startsWith('#/')) { if (localRef(spec, node.$ref) === undefined) errors.push(`${path}: ссылка ${node.$ref} не найдена.`); }
      else warnings.push(`${path}: внешняя ссылка не загружается в учебной лаборатории.`);
    }
    for (const [key, val] of Object.entries(node)) if (val && typeof val === 'object') pending.push({ node: val, path: `${path}.${key}` });
  }
  if (!operations.length) warnings.push('Добавьте хотя бы одну операцию взаимодействия.');
  return { spec, errors: [...new Set(errors)].slice(0, 60), warnings: [...new Set(warnings)].slice(0, 60), operations, messages };
}

/** Deliberately bounded JSON Schema subset for exercise messages. */
export function validateMessage(value, schema, root = schema) {
  const errors = [], warnings = new Set(); let checks = 0;
  const supported = new Set(['$ref', '$id', '$schema', 'title', 'description', 'examples', 'example', 'default', 'deprecated', 'readOnly', 'writeOnly', 'type', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems', 'uniqueItems', 'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'enum', 'const', 'format', 'pattern', 'allOf', 'oneOf', 'anyOf']);
  const visit = (item, rule, path, depth) => {
    if (++checks > 4000 || depth > 16) { errors.push(`${path}: превышена глубина проверки схемы.`); return; }
    if (rule === true || rule == null) return;
    if (rule === false) { errors.push(`${path}: значение запрещено схемой.`); return; }
    if (!plain(rule)) { warnings.add('Схема payload должна быть объектом или boolean.'); return; }
    if (rule.$ref) { const target = localRef(root, rule.$ref); if (target === undefined) errors.push(`${path}: не удалось разрешить ${rule.$ref}.`); else visit(item, target, path, depth + 1); return; }
    for (const key of Object.keys(rule)) if (!supported.has(key) && !key.startsWith('x-')) warnings.add(`Ключ ${key} не входит в локальную проверку примера.`);
    for (const union of ['oneOf', 'anyOf']) if (Array.isArray(rule[union])) {
      let successes = 0;
      for (const branch of rule[union]) {
        const before = errors.length;
        visit(item, branch, path, depth + 1);
        if (errors.length === before) successes++;
        errors.splice(before);
        if (checks > 4000) { errors.push(`${path}: превышен лимит проверки схемы.`); break; }
      }
      if ((union === 'oneOf' && successes !== 1) || (union === 'anyOf' && successes < 1)) errors.push(`${path}: не выполнено ограничение ${union}.`);
    }
    if (Array.isArray(rule.allOf)) rule.allOf.forEach(branch => visit(item, branch, path, depth + 1));
    const types = Array.isArray(rule.type) ? rule.type : rule.type ? [rule.type] : [];
    const matches = t => t === 'null' ? item === null : t === 'object' ? plain(item) : t === 'array' ? Array.isArray(item) : t === 'integer' ? Number.isInteger(item) : t === 'number' ? typeof item === 'number' && Number.isFinite(item) : typeof item === t;
    if (types.length && !types.some(matches)) { errors.push(`${path}: ожидается ${types.join(' | ')}.`); return; }
    if (Array.isArray(rule.enum) && !rule.enum.some(v => JSON.stringify(v) === JSON.stringify(item))) errors.push(`${path}: значение отсутствует в enum.`);
    if (own(rule, 'const') && JSON.stringify(rule.const) !== JSON.stringify(item)) errors.push(`${path}: значение не соответствует const.`);
    if (plain(item)) {
      for (const key of Array.isArray(rule.required) ? rule.required : []) if (!own(item, key)) errors.push(`${path}.${key}: обязательное поле отсутствует.`);
      for (const [key, child] of Object.entries(item)) {
        if (own(rule.properties, key)) visit(child, rule.properties[key], `${path}.${key}`, depth + 1);
        else if (rule.additionalProperties === false) errors.push(`${path}.${key}: дополнительное поле запрещено.`);
        else if (plain(rule.additionalProperties)) visit(child, rule.additionalProperties, `${path}.${key}`, depth + 1);
      }
    }
    if (Array.isArray(item)) {
      if (Number.isInteger(rule.minItems) && item.length < rule.minItems) errors.push(`${path}: нужно минимум ${rule.minItems} элементов.`);
      if (Number.isInteger(rule.maxItems) && item.length > rule.maxItems) errors.push(`${path}: максимум ${rule.maxItems} элементов.`);
      if (rule.uniqueItems && new Set(item.map(v => JSON.stringify(v))).size !== item.length) errors.push(`${path}: элементы должны быть уникальны.`);
      if (rule.items !== undefined) item.forEach((v, i) => visit(v, rule.items, `${path}[${i}]`, depth + 1));
    }
    if (typeof item === 'string') {
      const length = [...item].length;
      if (Number.isInteger(rule.minLength) && length < rule.minLength) errors.push(`${path}: минимум ${rule.minLength} символов.`);
      if (Number.isInteger(rule.maxLength) && length > rule.maxLength) errors.push(`${path}: максимум ${rule.maxLength} символов.`);
      if (rule.pattern) warnings.add('Регулярные выражения pattern отображаются в схеме, но не исполняются в браузерной проверке.');
      if (rule.format === 'uuid' && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(item)) errors.push(`${path}: ожидается UUID.`);
      else if (rule.format === 'date-time' && (!/^\d{4}-\d{2}-\d{2}T/.test(item) || !Number.isFinite(Date.parse(item)))) errors.push(`${path}: ожидается дата и время ISO 8601.`);
      else if (rule.format && !['uuid', 'date-time'].includes(rule.format)) warnings.add(`Формат ${rule.format} локально не проверяется.`);
    }
    if (typeof item === 'number') {
      if (typeof rule.minimum === 'number' && item < rule.minimum) errors.push(`${path}: меньше minimum ${rule.minimum}.`);
      if (typeof rule.maximum === 'number' && item > rule.maximum) errors.push(`${path}: больше maximum ${rule.maximum}.`);
      if (typeof rule.exclusiveMinimum === 'number' && item <= rule.exclusiveMinimum) errors.push(`${path}: должно быть больше ${rule.exclusiveMinimum}.`);
      if (typeof rule.exclusiveMaximum === 'number' && item >= rule.exclusiveMaximum) errors.push(`${path}: должно быть меньше ${rule.exclusiveMaximum}.`);
    }
  };
  visit(value, schema, '$', 0);
  return { errors: errors.slice(0, 60), warnings: [...warnings].slice(0, 20) };
}

export function inspectState(source) {
  const model = parseData(source), errors = [], warnings = [];
  if (!plain(model) || !Array.isArray(model.states) || !Array.isArray(model.transitions)) throw new Error('Модель: объект с initial, массивом states и массивом transitions.');
  if (model.states.length > 80 || model.transitions.length > 160) throw new Error('Для упражнения допускается до 80 состояний и 160 переходов.');
  const ids = new Set();
  const states = model.states.map((state, index) => {
    if (!plain(state) || typeof state.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,60}$/.test(state.id)) { errors.push(`Состояние ${index + 1}: id — латинские буквы, цифры, дефис или _.`); return null; }
    if (ids.has(state.id)) errors.push(`Повтор состояния ${state.id}.`);
    if (state.label !== undefined && typeof state.label !== 'string') errors.push(`Состояние ${state.id}: label должен быть текстом.`);
    if (state.final !== undefined && typeof state.final !== 'boolean') errors.push(`Состояние ${state.id}: final должен быть true или false.`);
    ids.add(state.id); return { id: state.id, label: String(state.label || state.id).slice(0, 160), final: !!state.final };
  }).filter(Boolean);
  if (!ids.has(model.initial)) errors.push('initial должен указывать на существующее состояние.');
  const transitions = model.transitions.map((transition, index) => {
    if (!plain(transition)) { errors.push(`Переход ${index + 1}: ожидается объект.`); return null; }
    if (!ids.has(transition.from) || !ids.has(transition.to)) errors.push(`Переход ${index + 1}: from и to должны существовать в states.`);
    if (typeof transition.event !== 'string' || !transition.event.trim()) errors.push(`Переход ${index + 1}: укажите event.`);
    for (const field of ['guard', 'action']) if (transition[field] != null && typeof transition[field] !== 'string') errors.push(`Переход ${index + 1}: ${field} должен быть текстом.`);
    return { from: String(transition.from ?? ''), to: String(transition.to ?? ''), event: String(transition.event ?? '').slice(0, 120), guard: String(transition.guard ?? '').slice(0, 200), action: String(transition.action ?? '').slice(0, 300) };
  }).filter(Boolean);
  const reached = new Set(ids.has(model.initial) ? [model.initial] : []);
  for (let i = 0; i < states.length; i++) for (const transition of transitions) if (reached.has(transition.from)) reached.add(transition.to);
  for (const state of states) if (!reached.has(state.id)) warnings.push(`${state.label}: состояние недостижимо из initial.`);
  for (const state of states) if (state.final && transitions.some(t => t.from === state.id)) warnings.push(`${state.label}: у конечного состояния есть исходящие переходы.`);
  const groups = new Map();
  for (const t of transitions) { const key = `${t.from}\0${t.event}`; const group = groups.get(key) || []; group.push(t); groups.set(key, group); }
  for (const group of groups.values()) if (group.length > 1) warnings.push(`${group[0].from} / ${group[0].event}: несколько переходов, проверьте взаимоисключение условий.`);
  return { model: { initial: model.initial, states, transitions }, errors, warnings };
}

export function transitionState(model, current, event, enabledGuards = []) {
  const choices = model.transitions.filter(t => t.from === current && t.event === event && (!t.guard || enabledGuards.includes(t.guard)));
  if (!choices.length) return { state: current, error: 'Разрешённого перехода нет: событие запрещено или условие не выполнено.' };
  if (choices.length > 1) return { state: current, error: 'Неоднозначный переход: выполнены условия нескольких переходов.' };
  return { state: choices[0].to, action: choices[0].action, transition: choices[0] };
}

// Encode label punctuation at the text-rendering layer. User-controlled labels
// never become PlantUML directives, links, Creole tags or additional statements.
const plantUmlLabel = value => String(value ?? '').replace(/\r\n?|\n/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/["'<>\[\]{}%$!@\\&/*_~#=]/g, character => `<U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);

/** PlantUML is only the view; JSON remains the simulator's source of truth. */
export function statePlantUml(model, current) {
  const names = new Map(model.states.map((state, index) => [state.id, `s${index}`]));
  const lines = ['@startuml', 'hide empty description', 'skinparam backgroundColor transparent', 'skinparam shadowing false', 'skinparam defaultFontName Arial', 'skinparam state {', '  BackgroundColor #f0ebff', '  BorderColor #8f80d2', '  FontColor #3e3b59', '}'];
  for (const state of model.states) {
    const active = state.id === current;
    lines.push(`state "${plantUmlLabel(state.label)}${active ? ' · сейчас' : ''}" as ${names.get(state.id)}${active ? ' #e8e2ff' : ''}`);
  }
  if (names.has(model.initial)) lines.push(`[*] --> ${names.get(model.initial)}`);
  for (const transition of model.transitions) if (names.has(transition.from) && names.has(transition.to)) {
    const text = plantUmlLabel(transition.event) + (transition.guard ? ` [${plantUmlLabel(transition.guard)}]` : '') + (transition.action ? ` / ${plantUmlLabel(transition.action)}` : '');
    lines.push(`${names.get(transition.from)} --> ${names.get(transition.to)} : ${text}`);
  }
  for (const state of model.states) if (state.final) lines.push(`${names.get(state.id)} --> [*]`);
  lines.push('@enduml');
  return `${lines.join('\n')}\n`;
}

export function inspectMarkdown(source, kind = 'requirements') {
  const headings = [...source.matchAll(/^#{1,4}\s+(.+)$/gm)].map(match => match[1]);
  const check = kind === 'review' ? [/проблем|ошиб|замечан/i, /последств|влияни|риск/i, /исправ|решени|рекоменд/i] : [/вопрос|уточнен/i, /правил|требован/i, /сценари/i, /при[её]мк|acceptance/i];
  const names = kind === 'review' ? ['Проблемы', 'Последствия', 'Исправления'] : ['Уточняющие вопросы', 'Правила / требования', 'Сценарии', 'Критерии приёмки'];
  const warnings = check.flatMap((pattern, i) => pattern.test(source) ? [] : [`Добавьте раздел «${names[i]}», если он нужен вашему решению.`]);
  return { headings, warnings, characters: source.length, words: source.trim() ? source.trim().split(/\s+/).length : 0 };
}

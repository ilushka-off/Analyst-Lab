import { resolveLocalRef } from './api-spec.js';

const own = (value, key) => value != null && Object.prototype.hasOwnProperty.call(value, key);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const list = value => Array.isArray(value) ? value : [];
const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace']);
const MAX_DEPTH = 4;

function node(tag, className = '', text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = String(text);
  return element;
}

function shortValue(value, limit = 260) {
  let text;
  try { text = typeof value === 'string' ? value : JSON.stringify(value); }
  catch { text = '[Рекурсивное значение]'; }
  text = String(text ?? value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function refName(ref) {
  try { return decodeURIComponent(String(ref).split('/').at(-1)).replace(/~1/g, '/').replace(/~0/g, '~'); }
  catch { return String(ref); }
}

export function schemaType(schema, depth = 0) {
  if (schema === true) return 'любой тип';
  if (schema === false) return 'запрещено';
  if (!record(schema)) return 'тип не задан';
  if (typeof schema.$ref === 'string') return refName(schema.$ref);
  if (depth > 2) return typeof schema.type === 'string' ? schema.type : 'object';
  if (Array.isArray(schema.type)) return schema.type.join(' | ');
  if (schema.type === 'array' || own(schema, 'items')) return `array<${schemaType(schema.items, depth + 1)}>`;
  for (const kind of ['allOf', 'oneOf', 'anyOf']) {
    if (!Array.isArray(schema[kind])) continue;
    const count = schema[kind].length;
    const ending = count % 100 >= 11 && count % 100 <= 14 ? 'вариантов' : count % 10 === 1 ? 'вариант' : [2, 3, 4].includes(count % 10) ? 'варианта' : 'вариантов';
    return `${kind} · ${count} ${ending}`;
  }
  if (typeof schema.type === 'string') return `${schema.type}${typeof schema.format === 'string' ? ` · ${schema.format}` : ''}`;
  if (record(schema.properties) || own(schema, 'additionalProperties')) return 'object';
  if (Array.isArray(schema.enum) && schema.enum.length) {
    const kinds = [...new Set(schema.enum.map(value => value === null ? 'null' : typeof value))];
    return kinds.join(' | ');
  }
  return 'тип не задан';
}

/** Safe, local-only documentation and schema preview for an OpenAPI document. */
export class ApiPreview {
  constructor({ mount, onSelectLine } = {}) {
    if (!mount) throw new Error('Для API Preview нужен контейнер mount.');
    this.mount = mount;
    this.onSelectLine = onSelectLine;
    this.parsed = null;
    this.spec = null;
    this.activeTab = 'methods';
    this.openOperations = new Set();
    this.openModels = new Set();
    this.openNested = new Set();
    this.seenNested = new Set();
    this.initializedOperations = false;
    this.initializedModels = false;
    this.modelCards = new Map();
    this.root = node('div', 'apiv');
    this.nav = node('div', 'apiv-tabs');
    this.nav.setAttribute('role', 'tablist');
    this.nav.setAttribute('aria-label', 'Представление API');
    this.buttons = {};
    for (const [tab, title] of [['methods', 'Методы'], ['models', 'Модели']]) {
      const button = node('button', 'apiv-tab');
      button.type = 'button'; button.setAttribute('role', 'tab');
      const label = node('span', '', title), count = node('span', 'apiv-tab-count', '0');
      button.append(label, count);
      button.addEventListener('click', () => this._selectTab(tab));
      button.addEventListener('keydown', event => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          const next = tab === 'methods' ? 'models' : 'methods';
          this._selectTab(next); this.buttons[next].button.focus();
        }
      });
      this.buttons[tab] = { button, count };
      this.nav.append(button);
    }
    this.view = node('div', 'apiv-view');
    this.view.setAttribute('role', 'tabpanel');
    this.root.append(this.nav, this.view); mount.append(this.root);
    this._selectTab('methods');
  }

  render(parsed) {
    this.parsed = parsed || null;
    this.spec = record(parsed?.spec) ? parsed.spec : null;
    const operations = list(parsed?.operations);
    const models = record(this.spec?.components?.schemas) ? Object.keys(this.spec.components.schemas) : [];
    if (operations.length && !this.initializedOperations) {
      this.openOperations.add(operations[0].id); this.initializedOperations = true;
    }
    if (models.length && !this.initializedModels) {
      this.openModels.add(models[0]); this.initializedModels = true;
    }
    this.buttons.methods.count.textContent = String(operations.length);
    this.buttons.models.count.textContent = String(models.length);
    this._renderView();
  }

  _selectTab(tab) {
    this.activeTab = tab;
    for (const [name, { button }] of Object.entries(this.buttons)) {
      const active = name === tab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active)); button.tabIndex = active ? 0 : -1;
    }
    this._renderView();
  }

  _renderView() {
    const scroll = this.view.scrollTop;
    this.view.replaceChildren(); this.modelCards.clear();
    if (!this.spec) {
      this.view.append(this._empty('Описание API появится здесь', 'Добавьте OpenAPI-документ в редактор. Методы, параметры, ответы и модели обновляются по мере ввода.'));
      return;
    }
    if (this.activeTab === 'methods') this._methods(); else this._models();
    this.view.scrollTop = scroll;
  }

  _empty(title, description) {
    const empty = node('div', 'apiv-empty');
    empty.append(node('span', 'apiv-empty-symbol', '{ }'), node('h3', '', title), node('p', '', description));
    return empty;
  }

  _resolve(value, seen = new Set()) {
    let current = value, extras = {}, lastRef = null;
    const visited = new Set(seen);
    for (let depth = 0; depth < 12 && record(current) && typeof current.$ref === 'string'; depth++) {
      const ref = current.$ref; lastRef = ref;
      if (!ref.startsWith('#/')) return { value: null, ref, external: true };
      if (visited.has(ref)) return { value: null, ref, recursive: true };
      visited.add(ref);
      const siblings = { ...current }; delete siblings.$ref;
      extras = { ...siblings, ...extras };
      const target = resolveLocalRef(this.spec, ref);
      if (target === undefined) return { value: null, ref, missing: true };
      current = target;
    }
    if (record(current) && typeof current.$ref === 'string') return { value: null, ref: lastRef, recursive: true };
    return { value: record(current) ? { ...current, ...extras } : current, ref: lastRef, visited };
  }

  _reference(ref) {
    const modelName = /^#\/components\/schemas\/[^/]+$/.test(ref) ? refName(ref) : null;
    if (modelName && own(this.spec?.components?.schemas, modelName)) {
      const button = node('button', 'apiv-ref-button', modelName);
      button.type = 'button'; button.title = ref;
      button.addEventListener('click', event => {
        event.stopPropagation();
        this.openModels.add(modelName); this._selectTab('models');
        const card = this.modelCards.get(modelName);
        card?.scrollIntoView({ block: 'nearest' }); card?.querySelector('summary')?.focus();
      });
      return button;
    }
    const label = node('code', 'apiv-ref-text', refName(ref)); label.title = ref;
    return label;
  }

  _type(schema) {
    if (record(schema) && typeof schema.$ref === 'string') return this._reference(schema.$ref);
    return node('code', 'apiv-type', schemaType(schema));
  }

  _refProblem(result, kind = 'Ссылка') {
    const message = result.external ? 'Внешняя ссылка — содержимое не загружается' : result.recursive ? 'Рекурсивная ссылка' : 'Ссылка не найдена в документе';
    const block = node('div', 'apiv-ref-note');
    block.append(node('span', '', `${kind}: ${message}. `));
    if (result.ref) block.append(this._reference(result.ref));
    return block;
  }

  _details(className, key, open, summary) {
    const details = node('details', className);
    if (className !== 'apiv-operation' && className !== 'apiv-model') {
      if (this.seenNested.has(key)) open = this.openNested.has(key);
      else { this.seenNested.add(key); if (open) this.openNested.add(key); }
    }
    details.open = open;
    details.append(summary);
    details.addEventListener('toggle', () => {
      if (!details.isConnected) return;
      const set = className === 'apiv-operation' ? this.openOperations : className === 'apiv-model' ? this.openModels : this.openNested;
      if (details.open) set.add(key); else set.delete(key);
    });
    return details;
  }

  _section(title, count) {
    const section = node('section', 'apiv-section'), heading = node('h4', 'apiv-section-title', title);
    if (count !== undefined) heading.append(node('span', 'apiv-mini-count', String(count)));
    section.append(heading); return section;
  }

  _description(text, parent, className = 'apiv-description') {
    if (typeof text === 'string' && text.trim()) parent.append(node('p', className, text));
  }

  _methods() {
    const info = record(this.spec.info) ? this.spec.info : {};
    const intro = node('div', 'apiv-intro');
    const title = node('div', 'apiv-api-heading');
    title.append(node('h3', '', info.title || 'API'));
    if (typeof info.version === 'string') title.append(node('span', 'apiv-version', `v${info.version}`));
    intro.append(title);
    this._description(info.description, intro);
    const servers = list(this.spec.servers).filter(server => record(server) && typeof server.url === 'string');
    if (servers.length) {
      const urls = node('div', 'apiv-servers');
      for (const server of servers) {
        const value = node('code', 'apiv-server', server.url); value.title = typeof server.description === 'string' ? server.description : 'Базовый URL'; urls.append(value);
      }
      intro.append(urls);
    }
    this.view.append(intro);
    const operations = list(this.parsed?.operations);
    if (!operations.length) {
      this.view.append(this._empty('В paths пока нет методов', 'Добавьте путь и HTTP-метод. Здесь появятся параметры запроса, тело и ответы.'));
      return;
    }
    const cards = node('div', 'apiv-operation-list');
    for (const item of operations) cards.append(this._operation(item));
    this.view.append(cards);
  }

  _operation(item) {
    const operation = record(item.operation) ? item.operation : {}, pathItem = record(item.pathItem) ? item.pathItem : {};
    const method = METHODS.has(item.method) ? item.method : 'other';
    const summary = node('summary', 'apiv-operation-summary');
    const route = node('div', 'apiv-route');
    route.append(node('span', `apiv-method apiv-method-${method}`, String(item.method).toUpperCase()), node('code', 'apiv-path', item.path));
    if (operation.deprecated) route.append(node('span', 'apiv-deprecated', 'deprecated'));
    summary.append(route);
    if (typeof operation.summary === 'string' && operation.summary) summary.append(node('span', 'apiv-summary-text', operation.summary));
    const statuses = record(operation.responses) ? Object.keys(operation.responses) : [];
    if (statuses.length) {
      const chips = node('div', 'apiv-status-overview');
      for (const status of statuses.slice(0, 7)) chips.append(this._status(status));
      if (statuses.length > 7) chips.append(node('span', 'apiv-status apiv-status-neutral', `+${statuses.length - 7}`));
      summary.append(chips);
    }
    const card = this._details('apiv-operation', item.id, this.openOperations.has(item.id), summary);
    const body = node('div', 'apiv-operation-body');
    const meta = node('div', 'apiv-operation-meta');
    if (typeof operation.operationId === 'string') meta.append(node('code', 'apiv-operation-id', operation.operationId));
    if (Number.isFinite(item.line)) {
      const codeLink = node('button', 'apiv-code-link', 'В коде'); codeLink.type = 'button'; codeLink.title = `Строка ${item.line}`;
      codeLink.addEventListener('click', () => this.onSelectLine?.(item.line)); meta.append(codeLink);
    }
    if (meta.childNodes.length) body.append(meta);
    this._description(operation.description, body);
    const tags = list(operation.tags).filter(tag => typeof tag === 'string');
    if (tags.length) { const wrap = node('div', 'apiv-tags'); for (const tag of tags) wrap.append(node('span', 'apiv-tag', tag)); body.append(wrap); }
    const security = own(operation, 'security') ? operation.security : this.spec.security;
    if (Array.isArray(security)) body.append(this._security(security));
    const parameters = this._parameters(pathItem.parameters, operation.parameters);
    if (parameters.length) {
      const section = this._section('Параметры', parameters.length);
      for (const [index, resolved] of parameters.entries()) {
        if (!record(resolved.value)) { section.append(this._refProblem(resolved, 'Параметр')); continue; }
        const parameter = resolved.value, row = node('div', 'apiv-parameter');
        const head = node('div', 'apiv-field-heading');
        head.append(node('code', 'apiv-field-name', parameter.name || 'без имени'), node('span', 'apiv-location', parameter.in || 'не задано'));
        if (parameter.required || parameter.in === 'path') head.append(node('span', 'apiv-required', 'обяз.'));
        if (parameter.deprecated) head.append(node('span', 'apiv-deprecated', 'deprecated'));
        row.append(head); this._description(parameter.description, row);
        if (record(parameter.content)) this._content(parameter.content, row, `${item.id}:param:${index}`);
        else row.append(this._schema(parameter.schema, { key: `${item.id}:param:${index}`, compact: true }));
        section.append(row);
      }
      body.append(section);
    }
    if (own(operation, 'requestBody')) {
      const request = this._resolve(operation.requestBody);
      const section = this._section('Тело запроса');
      if (!record(request.value)) section.append(this._refProblem(request, 'Тело запроса'));
      else {
        if (request.value.required) section.firstChild.append(node('span', 'apiv-required', 'обяз.'));
        this._description(request.value.description, section);
        this._content(request.value.content, section, `${item.id}:request`);
      }
      body.append(section);
    }
    const responseSection = this._section('Ответы', statuses.length);
    if (!statuses.length) responseSection.append(node('p', 'apiv-muted', 'Ответы пока не описаны.'));
    for (const status of statuses) {
      const response = this._resolve(operation.responses[status]), block = node('div', 'apiv-response');
      const head = node('div', 'apiv-response-heading'); head.append(this._status(status));
      if (record(response.value)) {
        head.append(node('span', '', response.value.description || 'Описание ответа не задано')); block.append(head);
        if (record(response.value.content) && Object.keys(response.value.content).length) this._content(response.value.content, block, `${item.id}:response:${status}`);
        else block.append(node('p', 'apiv-muted apiv-no-body', 'Тело ответа не описано.'));
        if (record(response.value.headers) && Object.keys(response.value.headers).length) {
          const summary = node('summary', '', `Заголовки ответа · ${Object.keys(response.value.headers).length}`);
          const headers = this._details('apiv-nested', `${item.id}:response:${status}:headers`, this.openNested.has(`${item.id}:response:${status}:headers`), summary);
          for (const [name, raw] of Object.entries(response.value.headers)) {
            const resolved = this._resolve(raw);
            if (record(resolved.value)) headers.append(this._property(name, { ...resolved.value.schema, description: resolved.value.description }, false, { key: `${item.id}:header:${name}`, depth: 0, visited: new Set() }));
            else headers.append(this._refProblem(resolved, name));
          }
          block.append(headers);
        }
      } else { block.append(head, this._refProblem(response, 'Ответ')); }
      responseSection.append(block);
    }
    body.append(responseSection); card.append(body); return card;
  }

  _parameters(pathParameters, operationParameters) {
    const merged = new Map();
    for (const raw of [...list(pathParameters), ...list(operationParameters)]) {
      const resolved = this._resolve(raw), parameter = resolved.value;
      const key = record(parameter) ? `${parameter.in}\0${parameter.name}` : `ref:${resolved.ref || merged.size}`;
      merged.set(key, resolved);
    }
    return [...merged.values()];
  }

  _security(requirements) {
    const wrap = node('div', 'apiv-security'); wrap.append(node('span', 'apiv-security-label', 'Доступ'));
    if (!requirements.length) { wrap.append(node('span', '', 'Без авторизации')); return wrap; }
    requirements.forEach((requirement, index) => {
      if (index) wrap.append(node('span', 'apiv-security-or', 'или'));
      const names = record(requirement) ? Object.entries(requirement) : [];
      const text = names.length ? names.map(([name, scopes]) => `${name}${list(scopes).length ? ` (${scopes.join(', ')})` : ''}`).join(' + ') : 'Без авторизации';
      wrap.append(node('span', 'apiv-security-option', text));
    });
    return wrap;
  }

  _status(code) {
    const str = String(code), family = str.startsWith('2') ? 'success' : /^[45]/.test(str) ? 'error' : str.startsWith('3') ? 'redirect' : 'neutral';
    return node('span', `apiv-status apiv-status-${family}`, str);
  }

  _content(content, parent, key) {
    if (!record(content) || !Object.keys(content).length) { parent.append(node('p', 'apiv-muted', 'Формат тела пока не описан.')); return; }
    for (const [index, [mediaType, media]] of Object.entries(content).entries()) {
      const summary = node('summary', 'apiv-content-summary'); summary.append(node('code', '', mediaType));
      const contentKey = `${key}:content:${mediaType}`;
      const block = this._details('apiv-content', contentKey, index === 0 || this.openNested.has(contentKey), summary);
      const body = node('div', 'apiv-content-body');
      body.append(this._schema(record(media) ? media.schema : undefined, { key: contentKey }));
      if (record(media) && own(media, 'example')) body.append(this._example(media.example, `${contentKey}:example`));
      if (record(media?.examples)) {
        for (const [name, raw] of Object.entries(media.examples).slice(0, 5)) {
          const resolved = this._resolve(raw);
          if (record(resolved.value) && own(resolved.value, 'value')) body.append(this._example(resolved.value.value, `${contentKey}:example:${name}`, `Пример · ${name}`));
        }
      }
      block.append(body); parent.append(block);
    }
  }

  _example(value, key, title = 'Пример') {
    const details = this._details('apiv-nested apiv-example', key, this.openNested.has(key), node('summary', '', title));
    let text;
    try { text = typeof value === 'string' ? value : JSON.stringify(value, null, 2); } catch { text = '[Рекурсивное значение]'; }
    details.append(node('pre', '', String(text).slice(0, 6000) + (String(text).length > 6000 ? '\n…' : '')));
    return details;
  }

  _schema(raw, { key = 'schema', depth = 0, visited = new Set(), compact = false } = {}) {
    const wrap = node('div', `apiv-schema${compact ? ' apiv-schema-compact' : ''}`);
    if (raw === undefined || raw === null) { wrap.append(node('p', 'apiv-muted', 'Схема не задана.')); return wrap; }
    if (raw === true || raw === false) { wrap.append(this._type(raw)); return wrap; }
    if (!record(raw)) { wrap.append(node('p', 'apiv-muted', 'Некорректное описание схемы.')); return wrap; }
    let schema = raw, nextVisited = new Set(visited);
    if (typeof raw.$ref === 'string') {
      const reference = node('div', 'apiv-reference'); reference.append(node('span', '', '$ref'), this._reference(raw.$ref)); wrap.append(reference);
      const resolved = this._resolve(raw, visited);
      if (resolved.value === null || resolved.value === undefined) { wrap.append(this._refProblem(resolved, 'Схема')); return wrap; }
      schema = resolved.value; nextVisited = resolved.visited || nextVisited;
    }
    if (schema === true || schema === false) { wrap.append(this._type(schema)); return wrap; }
    if (!record(schema)) return wrap;
    const typeRow = node('div', 'apiv-schema-type'); typeRow.append(this._type(schema));
    if (schema.nullable === true || list(schema.type).includes('null')) typeRow.append(node('span', 'apiv-flag', 'nullable'));
    wrap.append(typeRow); this._description(schema.description, wrap);
    this._constraints(schema, wrap);
    if (depth >= MAX_DEPTH) { wrap.append(node('p', 'apiv-muted', 'Вложенная структура. Полное описание доступно в коде схемы.')); return wrap; }
    const context = { key, depth: depth + 1, visited: nextVisited };
    if (record(schema.properties)) {
      const fields = node('div', 'apiv-properties');
      const required = new Set(list(schema.required));
      for (const [name, property] of Object.entries(schema.properties)) fields.append(this._property(name, property, required.has(name), context));
      wrap.append(fields);
    }
    if (own(schema, 'items')) {
      const section = node('div', 'apiv-array-items'); section.append(node('div', 'apiv-subtitle', 'Элементы массива'), this._schema(schema.items, { ...context, key: `${key}:items` })); wrap.append(section);
    }
    for (const [kind, label] of [['allOf', 'Все условия'], ['oneOf', 'Ровно один вариант'], ['anyOf', 'Один или несколько вариантов']]) {
      if (!Array.isArray(schema[kind])) continue;
      const group = node('div', 'apiv-composition'); group.append(node('div', 'apiv-subtitle', `${kind} · ${label}`));
      schema[kind].forEach((variant, index) => {
        const variantKey = `${key}:${kind}:${index}`, summary = node('summary', ''); summary.append(node('span', '', `Вариант ${index + 1}`), this._type(variant));
        const details = this._details('apiv-nested', variantKey, this.openNested.has(variantKey), summary);
        details.append(this._schema(variant, { ...context, key: variantKey })); group.append(details);
      });
      wrap.append(group);
    }
    if (own(schema, 'additionalProperties')) {
      if (typeof schema.additionalProperties === 'boolean') wrap.append(node('p', 'apiv-muted', schema.additionalProperties ? 'Дополнительные поля разрешены.' : 'Дополнительные поля запрещены.'));
      else { const section = node('div', 'apiv-array-items'); section.append(node('div', 'apiv-subtitle', 'Дополнительные поля'), this._schema(schema.additionalProperties, { ...context, key: `${key}:additional` })); wrap.append(section); }
    }
    if (own(schema, 'example')) wrap.append(this._example(schema.example, `${key}:example`));
    return wrap;
  }

  _property(name, raw, required, context) {
    const row = node('div', 'apiv-property'), header = node('div', 'apiv-field-heading');
    header.append(node('code', 'apiv-field-name', name), this._type(raw));
    if (required) header.append(node('span', 'apiv-required', 'обяз.'));
    const resolved = this._resolve(raw, context.visited), schema = record(resolved.value) ? resolved.value : {};
    if (schema.nullable === true || list(schema.type).includes('null')) header.append(node('span', 'apiv-flag', 'nullable'));
    if (schema.readOnly) header.append(node('span', 'apiv-flag', 'readOnly'));
    if (schema.writeOnly) header.append(node('span', 'apiv-flag', 'writeOnly'));
    row.append(header); this._description(schema.description, row); this._constraints(schema, row);
    const nested = record(raw) && (own(raw, '$ref') || own(schema, 'properties') || own(schema, 'items') || ['allOf', 'oneOf', 'anyOf'].some(kind => Array.isArray(schema[kind])) || record(schema.additionalProperties));
    if (nested) {
      const key = `${context.key}:field:${name}`, summary = node('summary', '', 'Структура поля');
      const details = this._details('apiv-nested', key, this.openNested.has(key), summary);
      details.append(this._schema(raw, { ...context, key })); row.append(details);
    }
    return row;
  }

  _constraints(schema, parent) {
    const constraints = node('div', 'apiv-constraints');
    if (Array.isArray(schema.enum)) {
      const line = node('div', 'apiv-enum'); line.append(node('span', 'apiv-constraint-label', 'enum'));
      for (const value of schema.enum.slice(0, 16)) line.append(node('code', '', shortValue(value, 120)));
      if (schema.enum.length > 16) line.append(node('span', 'apiv-muted', `ещё ${schema.enum.length - 16}`));
      constraints.append(line);
    }
    for (const key of ['default', 'const', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern']) {
      if (!own(schema, key)) continue;
      const pair = node('span', 'apiv-constraint'); pair.append(node('span', 'apiv-constraint-label', `${key}: `), node('code', '', shortValue(schema[key]))); constraints.append(pair);
    }
    if (constraints.childNodes.length) parent.append(constraints);
  }

  _models() {
    const schemas = this.spec?.components?.schemas;
    if (!record(schemas) || !Object.keys(schemas).length) {
      this.view.append(this._empty('Общих моделей пока нет', 'Добавьте components.schemas. Модели можно использовать в параметрах, запросах и ответах через $ref.')); return;
    }
    const heading = node('div', 'apiv-models-heading'); heading.append(node('h3', '', 'Модели данных'), node('p', 'apiv-muted', 'components.schemas')); this.view.append(heading);
    for (const [name, schema] of Object.entries(schemas)) {
      const summary = node('summary', 'apiv-model-summary'); summary.append(node('code', 'apiv-model-name', name), this._type(schema));
      const card = this._details('apiv-model', name, this.openModels.has(name), summary);
      const escapedName = name.replace(/~/g, '~0').replace(/\//g, '~1');
      const body = node('div', 'apiv-model-body'); body.append(this._schema(schema, { key: `model:${name}`, visited: new Set([`#/components/schemas/${escapedName}`]) }));
      card.append(body); this.modelCards.set(name, card); this.view.append(card);
    }
  }

  destroy() { this.root.remove(); this.modelCards.clear(); }
}

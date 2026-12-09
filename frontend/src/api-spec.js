import { parseDocument, LineCounter, isMap, isSeq, isAlias } from './vendor/yaml/index.js';

const MAX_SOURCE = 100000;
const MAX_DEPTH = 64;
const MAX_NODES = 20000;
const MAX_DIAGNOSTICS = 120;
const METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const pointerToken = value => String(value).replaceAll('~', '~0').replaceAll('/', '~1');
const child = (path, key) => `${path}/${pointerToken(key)}`;
const emptyResult = () => ({ spec: null, errors: [], warnings: [], operations: [], stats: { paths: 0, operations: 0, schemas: 0 } });

/** Resolve one local JSON Pointer only. No fetching, inheritance or recursive dereferencing. */
export function resolveLocalRef(spec, refString) {
  if (typeof refString !== 'string' || refString.length > MAX_SOURCE || !refString.startsWith('#')) return undefined;
  let fragment;
  try { fragment = decodeURIComponent(refString.slice(1)); } catch { return undefined; }
  if (!fragment) return spec;
  if (!fragment.startsWith('/')) return undefined;
  const tokens = fragment.slice(1).split('/');
  if (tokens.length > MAX_DEPTH) return undefined;
  let value = spec;
  for (const raw of tokens) {
    if (/~(?:[^01]|$)/.test(raw)) return undefined;
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === null || typeof value !== 'object' || !own(value, key)) return undefined;
    if (Array.isArray(value) && !/^(?:0|[1-9]\d*)$/.test(key)) return undefined;
    value = value[key];
  }
  return value;
}

function depthPreflight(source) {
  // Reject pathological flow nesting before YAML's composer sees it. Block scalars
  // are excluded so code samples and descriptions do not count as YAML structure.
  const indents = [0];
  let flow = 0, quote = '', blockIndent = null, lineNo = 0;
  for (const line of source.split('\n')) {
    lineNo++;
    const indent = line.match(/^ */)[0].length;
    if (blockIndent !== null) {
      if (!line.trim() || indent > blockIndent) continue;
      blockIndent = null;
    }
    if (!quote && !flow && line.trim() && !line.trimStart().startsWith('#')) {
      while (indents.length > 1 && indent < indents.at(-1)) indents.pop();
      if (indent > indents.at(-1)) indents.push(indent);
      if (indents.length > MAX_DEPTH) return { line: lineNo, message: `Документ слишком глубоко вложен: максимум ${MAX_DEPTH} уровней.` };
    }
    let plain = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote) {
        if (quote === '"' && c === '\\') i++;
        else if (c === quote) {
          if (quote === "'" && line[i + 1] === "'") i++;
          else quote = '';
        }
        continue;
      }
      if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) break;
      if ((c === '"' || c === "'") && !plain) { quote = c; continue; }
      if ((c === '{' || c === '[') && (!plain || flow)) {
        flow++;
        if (flow > MAX_DEPTH) return { line: lineNo, message: `Документ слишком глубоко вложен: максимум ${MAX_DEPTH} уровней.` };
      } else if ((c === '}' || c === ']') && flow) flow--;
      if (c === ':' && (i + 1 === line.length || /\s|[\[{]/.test(line[i + 1]))) plain = false;
      else if (!/\s/.test(c) && !'[]{},-?'.includes(c)) plain = true;
      if (c === ',' && flow) plain = false;
    }
    if (!quote && /(?:^|:\s*|-\s+)[|>](?:[+-]?\d?|\d[+-]?)(?:\s+#.*)?\s*$/.test(line)) blockIndent = indent;
  }
  return null;
}

function syntax(source) {
  const parsed = { spec: null, doc: null, errors: [], warnings: [], locations: new Map() };
  if (typeof source !== 'string') { parsed.errors.push({ message: 'Описание API должно быть текстом.' }); return parsed; }
  if (source.length > MAX_SOURCE) { parsed.errors.push({ message: 'Описание слишком большое: максимум 100 000 символов.' }); return parsed; }
  if (!source.trim()) { parsed.errors.push({ line: 1, message: 'Добавьте описание API в YAML или JSON.' }); return parsed; }
  const depthError = depthPreflight(source);
  if (depthError) { parsed.errors.push(depthError); return parsed; }
  const lineCounter = new LineCounter();
  try {
    const doc = parseDocument(source, {
      lineCounter, prettyErrors: false, uniqueKeys: true, stringKeys: true,
      strict: true, merge: false, schema: 'core', version: '1.2'
    });
    parsed.doc = doc;
    const yamlMessage = error => {
      const messages = {
        DUPLICATE_KEY: 'Ключ указан повторно. В YAML/JSON каждое имя внутри объекта должно быть уникальным.',
        MULTIPLE_DOCS: 'Используйте один документ OpenAPI, без разделения на несколько документов «---».',
        TAG_RESOLVE_FAILED: 'Пользовательские YAML-теги не поддерживаются. Используйте обычные значения YAML/JSON.'
      };
      return { message: messages[error.code] || `Ошибка YAML/JSON: ${error.message}`, ...(error.pos ? { line: lineCounter.linePos(error.pos[0]).line } : {}) };
    };
    parsed.errors.push(...doc.errors.slice(0, MAX_DIAGNOSTICS).map(yamlMessage));
    for (const warning of doc.warnings.slice(0, MAX_DIAGNOSTICS)) {
      (warning.code === 'TAG_RESOLVE_FAILED' ? parsed.errors : parsed.warnings).push(yamlMessage(warning));
    }
    if (parsed.errors.length) return parsed;
    const queue = [{ node: doc.contents, path: '#', depth: 0 }];
    let visited = 0;
    while (queue.length) {
      const { node, path, depth } = queue.pop();
      if (++visited > MAX_NODES || depth > MAX_DEPTH) {
        parsed.errors.push({ path, message: 'Описание слишком сложное: уменьшите число полей или глубину вложенности.' });
        return parsed;
      }
      if (node?.range && !parsed.locations.has(path)) parsed.locations.set(path, lineCounter.linePos(node.range[0]).line);
      if (isAlias(node)) {
        parsed.errors.push({ path, line: parsed.locations.get(path), message: 'YAML-ссылки через *alias отключены. Для схем используйте локальный $ref.' });
        if (parsed.errors.length >= MAX_DIAGNOSTICS) return parsed;
        continue;
      }
      if (isMap(node)) {
        for (const pair of node.items) {
          const next = child(path, pair.key?.value);
          if (pair.key?.range) parsed.locations.set(next, lineCounter.linePos(pair.key.range[0]).line);
          queue.push({ node: pair.value, path: next, depth: depth + 1 });
        }
      } else if (isSeq(node)) {
        node.items.forEach((value, i) => queue.push({ node: value, path: child(path, i), depth: depth + 1 }));
      }
    }
    if (parsed.errors.length) return parsed;
    const spec = doc.toJS({ maxAliasCount: 0, mapAsMap: false });
    const values = [{ value: spec, path: '#' }];
    while (values.length) {
      const { value, path } = values.pop();
      if (value === null || typeof value === 'string' || typeof value === 'boolean') continue;
      if (typeof value === 'number' && Number.isFinite(value)) continue;
      if (Array.isArray(value) || object(value)) {
        for (const [key, nested] of Object.entries(value)) values.push({ value: nested, path: child(path, key) });
      } else {
        parsed.errors.push({ path, line: parsed.locations.get(path), message: 'Значение не совместимо с JSON. Не используйте NaN, Infinity и специальные YAML-типы.' });
        if (parsed.errors.length >= MAX_DIAGNOSTICS) return parsed;
      }
    }
    if (parsed.errors.length) return parsed;
    if (!object(spec)) { parsed.errors.push({ line: 1, message: 'В корне описания OpenAPI должен быть объект с полями openapi, info и paths.' }); return parsed; }
    parsed.spec = spec;
  } catch (error) {
    parsed.errors.push({ message: error instanceof RangeError
      ? 'Описание слишком глубоко вложено или слишком сложное.'
      : `Не удалось прочитать YAML/JSON: ${error.message || String(error)}` });
  }
  return parsed;
}

/** Parse and run focused structural checks; this is not complete OpenAPI certification. */
export function parseOpenApi(source) {
  const result = emptyResult();
  const parsed = syntax(source);
  result.errors = parsed.errors;
  result.warnings = parsed.warnings;
  if (!parsed.spec) return result;
  const spec = parsed.spec;
  result.spec = spec;
  const { errors, warnings, operations, stats } = result;
  const diagnosticKeys = new Set();
  const locate = path => {
    let current = path;
    while (current && !parsed.locations.has(current)) current = current.slice(0, current.lastIndexOf('/'));
    return parsed.locations.get(current || '#');
  };
  const report = (list, message, path = '#') => {
    if (list.length >= MAX_DIAGNOSTICS) return;
    const key = `${list === errors ? 'e' : 'w'}:${path}:${message}`;
    if (diagnosticKeys.has(key)) return;
    diagnosticKeys.add(key);
    const line = locate(path);
    list.push({ message, path, ...(line ? { line } : {}) });
  };
  const error = (message, path) => report(errors, message, path);
  const warn = (message, path) => report(warnings, message, path);
  const is31 = typeof spec.openapi === 'string' && /^3\.1\.\d+$/.test(spec.openapi);
  if (typeof spec.openapi !== 'string' || !/^3\.[01]\.\d+$/.test(spec.openapi)) error('Укажите openapi: 3.0.x или 3.1.x. Другие версии этот редактор не проверяет.', '#/openapi');
  if (!object(spec.info)) error('Обязательное поле info должно быть объектом с title и version.', '#/info');
  else for (const name of ['title', 'version']) {
    if (typeof spec.info[name] !== 'string') error(`info.${name} — обязательная строка. Числовую версию заключите в кавычки.`, `#/info/${name}`);
    else if (!spec.info[name].trim()) warn(`Заполните info.${name}: сейчас строка пустая.`, `#/info/${name}`);
  }

  const schemas = [];
  const seenSchemas = new WeakSet();
  const schema = (value, path, allowBoolean = is31) => schemas.push({ value, path, allowBoolean });
  const reference = (value, path, schemaContext = false, pathItemContext = false) => {
    if (!object(value) || !own(value, '$ref')) return { value, path };
    const ref = value.$ref;
    const refPath = child(path, '$ref');
    if (typeof ref !== 'string' || !ref.trim()) { error('$ref должен быть непустой строкой.', refPath); return null; }
    if (!pathItemContext && (!schemaContext || !is31)) {
      const permitted = new Set(is31 ? ['$ref', 'summary', 'description'] : ['$ref']);
      const extra = Object.keys(value).filter(key => !permitted.has(key));
      if (extra.length) warn(`Соседние поля $ref (${extra.join(', ')}) не применяются у Reference Object ${is31 ? '3.1' : '3.0'}.`, path);
    }
    if (!ref.startsWith('#')) { warn('Внешний $ref не загружается. Используйте локальную ссылку #/… для полного превью.', refPath); return null; }
    let fragment;
    try { fragment = decodeURIComponent(ref.slice(1)); } catch { error('Некорректное percent-кодирование в $ref.', refPath); return null; }
    if (fragment && !fragment.startsWith('/')) {
      warn('Ссылки на именованные anchors здесь не раскрываются. Поддерживаются JSON Pointer #/….', refPath);
      return null;
    }
    const target = resolveLocalRef(spec, ref);
    if (target === undefined) { error(`Локальная ссылка ${ref} не найдена или содержит некорректный JSON Pointer.`, refPath); return null; }
    return { value: target, path: `#${fragment}` };
  };
  const dereference = (value, path, pathItemContext = false) => {
    const seen = new Set();
    const layers = [];
    let current = { value, path };
    while (object(current.value) && own(current.value, '$ref')) {
      if (seen.has(current.value)) { warn('Циклическая цепочка Reference Object не раскрывается в превью.', current.path); return null; }
      seen.add(current.value);
      if (seen.size > MAX_DEPTH) { warn('Цепочка $ref слишком длинная для превью.', current.path); return null; }
      if (pathItemContext) layers.push(current);
      current = reference(current.value, current.path, false, pathItemContext);
      if (!current) return null;
    }
    // Path Item is not a Reference Object: non-conflicting sibling fields are valid.
    // The specification leaves conflicts undefined; show that warning and use the
    // nearest local field for a deterministic partial preview.
    if (pathItemContext && layers.length && object(current.value)) {
      const merged = Object.create(null), fieldPaths = new Map();
      for (const layer of [current, ...layers.reverse()]) {
        for (const [key, nested] of Object.entries(layer.value)) {
          if (key === '$ref') continue;
          if (own(merged, key)) warn(`Поле Path Item «${key}» есть и рядом с $ref, и в его цели: OpenAPI не определяет объединение. Превью показывает локальное поле.`, child(layer.path, key));
          merged[key] = nested;
          fieldPaths.set(key, child(layer.path, key));
        }
      }
      return { value: merged, path, fieldPaths };
    }
    return current;
  };
  const exampleRefs = (value, path) => {
    if (!object(value)) { error('examples должен быть объектом с именованными примерами.', path); return; }
    for (const [name, example] of Object.entries(value)) if (object(example) && own(example, '$ref')) reference(example, child(path, name));
  };
  const content = (value, path, exactlyOne = false) => {
    if (!object(value)) { error('content должен быть объектом медиатипов, например application/json.', path); return; }
    const entries = Object.entries(value).filter(([key]) => !key.startsWith('x-'));
    if (exactlyOne && entries.length !== 1) error('content параметра должен содержать ровно один медиатип.', path);
    for (const [media, item] of entries) {
      const at = child(path, media);
      if (!object(item)) { error('Описание медиатипа должно быть объектом.', at); continue; }
      if (!media.includes('/')) warn('Проверьте имя медиатипа, например application/json.', at);
      if (own(item, 'schema')) schema(item.schema, child(at, 'schema'));
      if (own(item, 'example') && own(item, 'examples')) error('У медиатипа нельзя одновременно задавать example и examples.', at);
      if (own(item, 'examples')) exampleRefs(item.examples, child(at, 'examples'));
    }
  };
  const checkParameter = (raw, path, header = false) => {
    const resolved = dereference(raw, path);
    if (!resolved) return null;
    const value = resolved.value; path = resolved.path;
    if (!object(value)) { error(`${header ? 'Заголовок' : 'Параметр'} должен быть объектом или локальным $ref.`, path); return null; }
    if (!header) {
      if (typeof value.name !== 'string' || !value.name) error('У параметра обязательное непустое строковое поле name.', child(path, 'name'));
      if (!['query', 'header', 'path', 'cookie'].includes(value.in)) error('in параметра: query, header, path или cookie.', child(path, 'in'));
      if (value.in === 'path' && value.required !== true) error('Параметр пути должен иметь required: true.', child(path, 'required'));
      if (value.in === 'header' && /^(accept|content-type|authorization)$/i.test(value.name || '')) warn('Этот служебный header-параметр игнорируется OpenAPI; используйте content или securitySchemes.', path);
    }
    if (own(value, 'required') && typeof value.required !== 'boolean') error('required должен быть boolean: true или false.', child(path, 'required'));
    if (own(value, 'schema') === own(value, 'content')) error('У параметра должно быть ровно одно из schema или content.', path);
    if (own(value, 'schema')) schema(value.schema, child(path, 'schema'));
    if (own(value, 'content')) content(value.content, child(path, 'content'), true);
    if (own(value, 'example') && own(value, 'examples')) error('У параметра нельзя одновременно задавать example и examples.', path);
    if (own(value, 'examples')) exampleRefs(value.examples, child(path, 'examples'));
    return { value, path };
  };
  const parameters = (value, path) => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) { error('parameters должен быть массивом параметров.', path); return []; }
    const seen = new Set(), found = [];
    value.forEach((raw, index) => {
      const parameter = checkParameter(raw, child(path, index));
      if (!parameter) return;
      const key = `${parameter.value.in}\0${parameter.value.name}`;
      if (seen.has(key)) error('Параметр с такой парой name/in указан в этом списке повторно.', child(path, index));
      seen.add(key); found.push(parameter);
    });
    return found;
  };
  const requestBody = (raw, path) => {
    const resolved = dereference(raw, path);
    if (!resolved) return;
    const value = resolved.value; path = resolved.path;
    if (!object(value)) { error('requestBody должен быть объектом или $ref.', path); return; }
    if (!own(value, 'content')) error('У requestBody обязательно поле content.', child(path, 'content'));
    else { content(value.content, child(path, 'content')); if (object(value.content) && !Object.keys(value.content).length) warn('requestBody.content пуст: опишите медиатип тела запроса.', child(path, 'content')); }
    if (own(value, 'required') && typeof value.required !== 'boolean') error('requestBody.required должен быть boolean.', child(path, 'required'));
  };
  const response = (raw, path, code, method) => {
    const resolved = dereference(raw, path);
    if (!resolved) return;
    const value = resolved.value; path = resolved.path;
    if (!object(value)) { error('Ответ должен быть объектом или $ref.', path); return; }
    if (typeof value.description !== 'string') error('У каждого Response Object обязательно строковое поле description.', child(path, 'description'));
    if (own(value, 'content')) {
      content(value.content, child(path, 'content'));
      if (object(value.content) && Object.keys(value.content).length && (code === '204' || code === '304' || /^1\d\d$/.test(code || '') || method === 'head')) {
        warn(`HTTP ${method === 'head' ? 'HEAD' : code} не должен возвращать тело. Уберите непустой content.`, child(path, 'content'));
      }
    }
    if (own(value, 'headers')) {
      if (!object(value.headers)) error('headers ответа должен быть объектом.', child(path, 'headers'));
      else for (const [name, header] of Object.entries(value.headers)) checkParameter(header, child(child(path, 'headers'), name), true);
    }
  };

  if (own(spec, 'components')) {
    if (!object(spec.components)) error('components должен быть объектом.', '#/components');
    else {
      for (const [section, entries] of Object.entries(spec.components)) {
        if (section.startsWith('x-')) continue;
        const path = child('#/components', section);
        if (!object(entries)) { error(`components.${section} должен быть объектом именованных определений.`, path); continue; }
        if (section === 'schemas') stats.schemas = Object.keys(entries).length;
        for (const [name, value] of Object.entries(entries)) {
          const at = child(path, name);
          if (section === 'schemas') schema(value, at);
          else if (section === 'parameters') checkParameter(value, at);
          else if (section === 'headers') checkParameter(value, at, true);
          else if (section === 'requestBodies') requestBody(value, at);
          else if (section === 'responses') response(value, at);
          else if (object(value) && own(value, '$ref')) reference(value, at, false, section === 'pathItems');
        }
      }
    }
  }
  if (own(spec, 'webhooks') && !object(spec.webhooks)) error('webhooks должен быть объектом Path Item.', '#/webhooks');

  if (!own(spec, 'paths')) {
    if (!is31) error('В OpenAPI 3.0 обязательно поле paths.', '#/paths');
    else if (!own(spec, 'components') && !own(spec, 'webhooks')) error('OpenAPI 3.1 должен содержать paths, components или webhooks.', '#/paths');
    else warn('Для задания на REST API добавьте paths с HTTP-операциями.', '#/paths');
  } else if (!object(spec.paths)) error('paths должен быть объектом, где ключи — URL-пути.', '#/paths');
  else {
    const ids = new Map(), templates = new Map();
    const pathEntries = Object.entries(spec.paths);
    for (const [url, rawItem] of pathEntries) {
      if (url.startsWith('x-')) continue;
      const path = child('#/paths', url);
      if (!url.startsWith('/')) {
        error(METHODS.has(url.toLowerCase())
          ? `В paths сначала укажите путь /…, затем внутри него метод ${url.toLowerCase()}.`
          : 'Ключ внутри paths должен начинаться с «/».', path);
        continue;
      }
      stats.paths++;
      if (/[?#]/.test(url)) warn('В paths указывайте только путь; query-параметры описывайте через parameters.', path);
      const normalized = url.replace(/\{[^{}]+\}/g, '{}');
      if (templates.has(normalized)) error(`Путь эквивалентен уже объявленному ${templates.get(normalized)}: различие только в именах параметров.`, path);
      templates.set(normalized, url);
      const resolved = dereference(rawItem, path, true);
      if (!resolved) continue;
      const item = resolved.value;
      if (!object(item)) { error('Path Item должен быть объектом с HTTP-методами.', path); continue; }
      const itemPath = resolved.path;
      const names = new Set([...url.matchAll(/\{([^{}]+)\}/g)].map(match => match[1]));
      if (/[{}]/.test(url.replace(/\{[^{}]+\}/g, ''))) error('Некорректный шаблон пути: используйте /books/{bookId}.', path);
      const inherited = parameters(item.parameters, resolved.fieldPaths?.get('parameters') || child(itemPath, 'parameters'));
      for (const [method, operation] of Object.entries(item)) {
        if (!METHODS.has(method)) {
          if (METHODS.has(method.toLowerCase())) error('HTTP-методы внутри paths пишутся строчными буквами: get, post, put…', child(itemPath, method));
          else if (!['$ref', 'summary', 'description', 'servers', 'parameters'].includes(method) && !method.startsWith('x-')) warn(`Неизвестное поле Path Item «${method}».`, child(itemPath, method));
          continue;
        }
        const at = resolved.fieldPaths?.get(method) || child(itemPath, method);
        if (!object(operation)) { error('Описание HTTP-операции должно быть объектом.', at); continue; }
        operations.push({ id: `${method}:${url}`, method, path: url, operation, pathItem: item, line: locate(at) });
        if (own(operation, 'operationId')) {
          if (typeof operation.operationId !== 'string' || !operation.operationId) error('operationId должен быть непустой строкой.', child(at, 'operationId'));
          else if (ids.has(operation.operationId)) error(`operationId «${operation.operationId}» уже используется другой операцией.`, child(at, 'operationId'));
          else ids.set(operation.operationId, at);
        } else warn('Добавьте operationId: уникальное имя операции поможет клиентам и документации.', at);
        if (own(operation, 'summary') && typeof operation.summary !== 'string') error('summary операции должен быть строкой.', child(at, 'summary'));
        const ownParameters = parameters(operation.parameters, child(at, 'parameters'));
        const effective = new Map([...inherited, ...ownParameters].map(param => [`${param.value.in}\0${param.value.name}`, param]));
        for (const name of names) if (!effective.has(`path\0${name}`)) error(`Для {${name}} объявите параметр in: path с required: true.`, at);
        for (const param of effective.values()) if (param.value.in === 'path' && !names.has(param.value.name)) error(`Параметр пути «${param.value.name}» отсутствует в шаблоне ${url}.`, param.path);
        if (own(operation, 'requestBody')) {
          requestBody(operation.requestBody, child(at, 'requestBody'));
          if (method === 'get' || method === 'head') warn('Тело GET/HEAD имеет ограниченную поддержку. Для фильтров рассмотрите query-параметры.', child(at, 'requestBody'));
        }
        if (!own(operation, 'responses')) {
          if (is31) warn('Добавьте responses: для задания важно описать успешный ответ и ошибки.', child(at, 'responses'));
          else error('В OpenAPI 3.0 у операции обязательно поле responses.', child(at, 'responses'));
        } else if (!object(operation.responses)) error('responses должен быть объектом HTTP-ответов.', child(at, 'responses'));
        else {
          const entries = Object.entries(operation.responses).filter(([code]) => !code.startsWith('x-'));
          if (!entries.length) error('responses должен содержать хотя бы один ответ.', child(at, 'responses'));
          for (const [code, value] of entries) {
            const responsePath = child(child(at, 'responses'), code);
            if (!/^(?:default|[1-5]\d\d|[1-5]XX)$/.test(code)) error('Ключ ответа: HTTP-код 100–599, диапазон 1XX–5XX или default.', responsePath);
            response(value, responsePath, code, method);
          }
          if (entries.length && !entries.some(([code]) => /^2(?:\d\d|XX)$/.test(code) || code === 'default')) warn('У операции не описан успешный ответ 2xx.', child(at, 'responses'));
        }
      }
    }
    if (!pathEntries.length) warn('paths пуст: добавьте хотя бы один путь для задания.', '#/paths');
    else if (!operations.length) warn('В paths пока нет HTTP-операций для превью.', '#/paths');
  }

  for (let index = 0; index < schemas.length && index < MAX_NODES; index++) {
    const { value, path, allowBoolean } = schemas[index];
    if (typeof value === 'boolean' && allowBoolean) continue;
    if (!object(value)) { error(`Schema должна быть объектом${is31 ? ' или boolean в OpenAPI 3.1' : ' в OpenAPI 3.0'}.`, path); continue; }
    if (seenSchemas.has(value)) continue;
    seenSchemas.add(value);
    if (own(value, '$ref')) {
      const resolved = reference(value, path, true);
      if (resolved) schema(resolved.value, resolved.path);
      if (!is31) continue;
    }
    if (own(value, 'type')) {
      const types = Array.isArray(value.type) ? value.type : [value.type];
      if ((!is31 && Array.isArray(value.type)) || !types.length || types.some(type => typeof type !== 'string' || !SCHEMA_TYPES.has(type) || (!is31 && type === 'null')) || new Set(types).size !== types.length) {
        error(is31 ? 'type: имя JSON-типа или массив уникальных имён типов, включая "null".' : 'В OpenAPI 3.0 type — одна строка без null. Для null используйте nullable: true.', child(path, 'type'));
      }
      if (!is31 && value.type === 'array' && !own(value, 'items')) error('В OpenAPI 3.0 у массива обязательно поле items.', child(path, 'items'));
    }
    if (own(value, 'nullable')) {
      if (is31) warn('В OpenAPI 3.1 nullable не задаёт допустимость null. Используйте type: [string, "null"] или другую JSON Schema.', child(path, 'nullable'));
      else if (typeof value.nullable !== 'boolean') error('nullable должен быть boolean.', child(path, 'nullable'));
    }
    if (own(value, 'required') && (!Array.isArray(value.required) || value.required.some(name => typeof name !== 'string') || new Set(value.required).size !== value.required.length)) error('required в Schema — массив уникальных имён обязательных свойств.', child(path, 'required'));
    for (const group of ['properties', ...(is31 ? ['patternProperties', '$defs', 'dependentSchemas'] : [])]) if (own(value, group)) {
      if (!object(value[group])) error(`${group} должен быть объектом схем.`, child(path, group));
      else for (const [name, nested] of Object.entries(value[group])) schema(nested, child(child(path, group), name));
    }
    for (const key of ['items', 'not', ...(is31 ? ['if', 'then', 'else', 'contains', 'propertyNames', 'unevaluatedProperties', 'unevaluatedItems'] : [])]) if (own(value, key)) schema(value[key], child(path, key));
    if (own(value, 'additionalProperties')) schema(value.additionalProperties, child(path, 'additionalProperties'), true);
    for (const group of ['allOf', 'oneOf', 'anyOf', ...(is31 ? ['prefixItems'] : [])]) if (own(value, group)) {
      if (!Array.isArray(value[group]) || !value[group].length) error(`${group} должен быть непустым массивом схем.`, child(path, group));
      else value[group].forEach((nested, i) => schema(nested, child(child(path, group), i)));
    }
    for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties']) if (own(value, key) && (!Number.isInteger(value[key]) || value[key] < 0)) error(`${key} должен быть целым неотрицательным числом.`, child(path, key));
    for (const key of ['minimum', 'maximum', 'multipleOf', ...(is31 ? ['exclusiveMinimum', 'exclusiveMaximum'] : [])]) if (own(value, key) && (typeof value[key] !== 'number' || !Number.isFinite(value[key]) || (key === 'multipleOf' && value[key] <= 0))) error(`${key} должен быть ${key === 'multipleOf' ? 'положительным ' : ''}числом.`, child(path, key));
    if (!is31) for (const key of ['exclusiveMinimum', 'exclusiveMaximum']) if (own(value, key) && typeof value[key] !== 'boolean') error(`В OpenAPI 3.0 ${key} должен быть boolean.`, child(path, key));
  }
  if (schemas.length > MAX_NODES) error('Слишком много схем для базовой проверки. Упростите описание.', '#/components/schemas');
  stats.operations = operations.length;
  return result;
}

/** Format syntactically valid input, including a structurally incomplete draft. */
export function formatSpec(source, format = 'yaml') {
  if (format !== 'yaml' && format !== 'json') throw new Error('Формат должен быть yaml или json.');
  const parsed = syntax(source);
  if (!parsed.spec || parsed.errors.length) {
    const error = new Error(parsed.errors[0]?.message || 'Не удалось прочитать описание API.');
    error.errors = parsed.errors;
    throw error;
  }
  const output = format === 'json' ? `${JSON.stringify(parsed.spec, null, 2)}\n` : parsed.doc.toString({ indent: 2, lineWidth: 100, collectionStyle: 'block' });
  if (output.length > MAX_SOURCE) throw new Error('Форматированное описание превышает 100 000 символов.');
  return output;
}

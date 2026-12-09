import { getCustomerScenario } from './p2-labs.js';
import { isNeuralTranscript, normalizeNeuralTranscript } from './customer-transcript.js';
import { inspectPlantUmlEnvelope } from './diagram-formats.js';

const MAX_TURNS = 40;
const text = value => typeof value === 'string' ? value : '';
const clean = value => text(value).normalize('NFKC').toLowerCase().replace(/ё/g, 'е');
const TOPIC_MATCHERS = [
  ['goal', /цел|проблем|зачем|почему|сейчас|боль|мотив/],
  ['users', /пользовател|кто |кто\?|доступ|прав[ао] |авторизац|роль|рол[еиь]/],
  ['scope', /границ|перв[аоу]ю? верси|входит|рамк|не делаем|объем|mvp/],
  ['rules', /правил|услов|разреш|запрет|когда |когда\?|огранич|статус|срок/],
  ['conflict', /одноврем|конкур|гонк|повтор|потерян|таймаут|конфликт|retry/],
  ['legacy', /стар[а-я]* клиент|существующ|совместим|стар[а-я]* данн|миграц|версии|наслед/],
  ['success', /успех|измер|метрик|показател|kpi|результат|эффект/],
  ['release', /владел|соглас|выпуск|запуск|откат|останов|релиз|rollout/],
];
const UNKNOWN_ANSWER = 'В учебном сценарии нет подтверждённых данных по этому вопросу. Зафиксируйте его как открытый или уточните одну из доступных тем. Ответы здесь заранее заданы; свободная генерация не используется.';

/** Resolve a topic, never invent a customer fact or execute model/network code. */
export function resolveCustomerTopic(question, explicitTopic, scenario) {
  if (!scenario) return null;
  if (explicitTopic) return scenario.topics.find(topic => topic.id === explicitTopic) || null;
  const normalized = clean(question);
  // Ownership/release is more specific than the generic words «кто» and
  // «правила» in a question such as «Кто согласует правила выпуска?».
  const releaseMatcher = TOPIC_MATCHERS.find(([id]) => id === 'release')[1];
  if (releaseMatcher.test(normalized)) return scenario.topics.find(topic => topic.id === 'release') || null;
  return scenario.topics.find(topic => TOPIC_MATCHERS.some(([id, matcher]) => id === topic.id && matcher.test(normalized))) || null;
}

/** Imported transcripts are reconstructed from the current scenario's facts. */
export function normalizeCustomerData(data, domainId, grade) {
  if (isNeuralTranscript(data)) return normalizeNeuralTranscript(data, domainId, grade);
  const scenario = getCustomerScenario(domainId, grade);
  if (!scenario) return { schemaVersion: 1, scenarioId: '', turns: [], confirmedFactIds: [] };
  const turns = data?.scenarioId === scenario.id && Array.isArray(data.turns) ? data.turns.slice(0, MAX_TURNS).filter(turn => turn && text(turn.question).trim()).map((turn, index) => {
    const topic = scenario.topics.find(topic => topic.id === turn.topicId);
    return { id: index + 1, question: text(turn.question).trim().slice(0, 400), topicId: topic?.id || null, answer: topic?.answer || UNKNOWN_ANSWER };
  }) : [];
  const confirmedFactIds = [...new Set(turns.flatMap(turn => scenario.topics.find(topic => topic.id === turn.topicId)?.factIds || []))];
  return { schemaVersion: 1, scenarioId: scenario.id, turns, confirmedFactIds };
}

export function askCustomer(data, { domainId, grade, question = '', topicId, editable = false } = {}) {
  const current = normalizeCustomerData(data, domainId, grade);
  if (!editable) return { data: current, error: 'Вопросы доступны только во время активного задания.' };
  if (current.turns.length >= MAX_TURNS) return { data: current, error: 'Достигнут лимит 40 вопросов. Используйте ответы в решении и зафиксируйте оставшиеся вопросы.' };
  const scenario = getCustomerScenario(domainId, grade), topic = resolveCustomerTopic(question, topicId, scenario);
  const actualQuestion = text(question).trim() || (topicId && topic?.question) || '';
  if (!actualQuestion) return { data: current, error: 'Введите вопрос или выберите тему.' };
  if (actualQuestion.length > 400) return { data: current, error: 'Вопрос ограничен 400 символами.' };
  if (topicId && !topic) return { data: current, error: 'Эта тема отсутствует в учебном сценарии.' };
  const next = { ...current, turns: [...current.turns, { id: current.turns.length + 1, question: actualQuestion, topicId: topic?.id || null }] };
  return { data: normalizeCustomerData(next, domainId, grade), error: null };
}

export function inspectP2Document(source, lab, exercise, customerData) {
  const value = text(source), headings = value.split('\n').filter(line => /^#{1,6}\s+\S/.test(line));
  const warnings = [], citations = [];
  if (lab === 'customer') {
    if (!customerData?.turns?.length) warnings.push('В журнале ещё нет вопросов заказчику. Получите подтверждённые факты.');
    const references = [...value.matchAll(/\bQ([1-9]\d*)\b/gi)].map(match => Number(match[1]));
    for (const id of new Set(references)) if (!customerData?.turns?.some(turn => turn.id === id && (turn.topicId || (isNeuralTranscript(customerData) && turn.provider === 'ollama' && turn.answer)))) warnings.push(`Q${id}: нет подтверждённого ответа в текущем журнале.`); else citations.push(`Q${id}`);
    if (!references.length && value.trim()) warnings.push('Свяжите подтверждённые правила с номерами ответов Q1, Q2…');
    for (const [pattern, label] of [[/подтвержден|подтверждён|факт/i, 'подтверждённые факты'], [/открыт|допущен/i, 'открытые вопросы и допущения'], [/критери|приемк|приёмк/i, 'критерии приёмки']]) if (!pattern.test(value)) warnings.push(`Добавьте тему «${label}».`);
  } else {
    for (const id of ['M1', 'L1', 'T1']) if (!new RegExp(`\\b${id}\\b`).test(value)) warnings.push(`Нет ссылки на ${id}; свяжите вывод с исходным свидетельством.`); else citations.push(id);
    for (const [pattern, label] of [[/факт|наблюден|наблюдён/i, 'факты'], [/гипотез/i, 'гипотезы'], [/проверк/i, 'различающие проверки'], [/порог|сигнал|sli|slo/i, 'сигнал и порог'], [/восстанов|критери.*заверш/i, 'проверка восстановления']]) if (!pattern.test(value)) warnings.push(`Добавьте тему «${label}».`);
    if (value.trim() && !/tr-104|req-104|ev-104/.test(value)) warnings.push('Назовите корреляционный идентификатор анализируемой операции.');
  }
  return { warnings, headings, citations, words: value.trim() ? value.trim().split(/\s+/).length : 0 };
}

const ID = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const KINDS = new Set(['source', 'transform', 'store', 'consumer']);
const VALID_DELIVERY = new Set(['at-least-once', 'at-most-once', 'exactly-once', 'batch', 'sync']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const aliasPairs = source => {
  // Ignore comments and labels when checking the declared aliases and edges.
  const lines = text(source).replace(/\/\'[\s\S]*?\'\//g, '').split('\n').map(line => line.replace(/'[^"\n]*$/, '').trim());
  const aliases = new Set(), edges = new Set();
  for (const line of lines) {
    const declaration = line.match(/^(?:component|database|queue|rectangle|storage|artifact|node|cloud|card|object)\s+(?:"[^"]*"|\[[^\]]*\]|\w+)\s+as\s+(\w+)\b/i) || line.match(/^(?:component|database|queue|rectangle|storage|artifact|node|cloud|card|object)\s+(\w+)\s*(?:\{|$)/i);
    if (declaration) aliases.add(declaration[1]);
    const edge = line.match(/^(\w+)\s+([-\.]+(?:(?:up|down|left|right|[udlr])|\[[^\]]*\])?[-\.]*>|<[-\.]+(?:(?:up|down|left|right|[udlr])|\[[^\]]*\])?[-\.]*)\s+(\w+)\b/);
    if (edge) edges.add(edge[2].startsWith('<') ? `${edge[3]}:${edge[1]}` : `${edge[1]}:${edge[3]}`);
  }
  return { aliases, edges };
};

/** Structural contract checks, deliberately separate from business correctness. */
export function inspectDataFlow(schemaSource, diagramSource = '') {
  const errors = [], warnings = [];
  let model;
  if (typeof schemaSource !== 'string' || schemaSource.length > 60000) return { errors: ['JSON-схема должна быть текстом не длиннее 60 000 символов.'], warnings, model: null };
  try { model = JSON.parse(schemaSource); } catch { return { errors: ['Введите корректный JSON в поле «Схема потока данных».'], warnings, model: null }; }
  if (!object(model)) return { errors: ['Корень JSON должен быть объектом.'], warnings, model: null };
  if (!Array.isArray(model.nodes) || model.nodes.length < 3 || model.nodes.length > 80) errors.push('nodes: укажите от 3 до 80 узлов.');
  if (!Array.isArray(model.edges) || model.edges.length < 2 || model.edges.length > 160) errors.push('edges: укажите от 2 до 160 направленных потоков.');
  const nodes = Array.isArray(model.nodes) ? model.nodes.slice(0, 80).filter(object) : [];
  const edges = Array.isArray(model.edges) ? model.edges.slice(0, 160).filter(object) : [];
  if (nodes.length !== model.nodes?.length || edges.length !== model.edges?.length) errors.push('Каждый узел и поток должен быть объектом.');
  const byId = new Map(), edgeIds = new Set(), pairs = new Set();
  for (const n of nodes) {
    if (typeof n.id !== 'string' || !ID.test(n.id)) errors.push(`Узел ${text(n.id) || '?'}: id должен быть alias из латинских букв, цифр и _.`);
    if (byId.has(n.id)) errors.push(`Узел ${n.id}: повторный id.`); else byId.set(n.id, n);
    if (!KINDS.has(n.kind)) errors.push(`Узел ${n.id}: kind должен быть source, transform, store или consumer.`);
    if (!text(n.owner).trim()) errors.push(`Узел ${n.id}: укажите владельца owner.`);
    if (!Array.isArray(n.fields) || !n.fields.length || n.fields.length > 100) errors.push(`Узел ${n.id}: укажите от 1 до 100 полей fields.`);
    const fieldNames = new Set();
    for (const field of Array.isArray(n.fields) ? n.fields.slice(0, 100) : []) {
      if (!object(field) || typeof field.name !== 'string' || !ID.test(field.name) || !text(field.type).trim()) { errors.push(`Узел ${n.id}: каждому полю нужны name и type.`); continue; }
      if (fieldNames.has(field.name)) errors.push(`Узел ${n.id}: поле ${field.name} повторяется.`);
      fieldNames.add(field.name);
      if (n.kind !== 'source' && !text(field.source).trim()) warnings.push(`Поле ${n.id}.${field.name}: укажите lineage source или объясните вычисление в комментарии.`);
    }
    if (!Array.isArray(n.key) || !n.key.length || n.key.some(key => !fieldNames.has(key))) errors.push(`Узел ${n.id}: key должен содержать существующие имена полей.`);
  }
  for (const e of edges) {
    if (typeof e.id !== 'string' || !ID.test(e.id) || edgeIds.has(e.id)) errors.push(`Поток ${text(e.id) || '?'}: нужен уникальный id.`); edgeIds.add(e.id);
    if (!byId.has(e.from) || !byId.has(e.to)) errors.push(`Поток ${e.id}: from/to должны ссылаться на существующие узлы.`);
    if (e.from === e.to) errors.push(`Поток ${e.id}: узел не должен ссылаться сам на себя.`);
    if (!text(e.contract).trim()) errors.push(`Поток ${e.id}: укажите контракт contract.`);
    if (!VALID_DELIVERY.has(e.delivery)) errors.push(`Поток ${e.id}: delivery — at-least-once, at-most-once, exactly-once, batch или sync.`);
    if (e.delivery === 'exactly-once') warnings.push(`Поток ${e.id}: объясните границу гарантии exactly-once и бизнес-дедупликацию.`);
    pairs.add(`${e.from}:${e.to}`);
  }
  const sources = nodes.filter(n => n.kind === 'source'), consumers = nodes.filter(n => n.kind === 'consumer');
  if (!sources.length) errors.push('Нужен минимум один source.');
  if (!nodes.some(n => n.kind === 'transform')) errors.push('Нужно явно показать минимум одно преобразование transform.');
  if (!consumers.length) errors.push('Нужен минимум один consumer.');
  // Track transform visitation separately so a direct source→consumer path is
  // not accepted as a substitute for an unconnected transformation.
  const traversed = new Set(), transformed = new Set();
  const queue = sources.map(n => [n.id, false]);
  while (queue.length) {
    const [id, seenTransform] = queue.shift(), mark = `${id}:${seenTransform}`;
    if (traversed.has(mark)) continue; traversed.add(mark);
    if (seenTransform) transformed.add(id);
    for (const edge of edges.filter(e => e.from === id && byId.has(e.to))) queue.push([edge.to, seenTransform || byId.get(edge.to).kind === 'transform']);
  }
  for (const n of consumers) if (!transformed.has(n.id)) errors.push(`Потребитель ${n.id}: нет пути source → transform → consumer.`);
  for (const n of nodes) if (!traversed.has(`${n.id}:false`) && !traversed.has(`${n.id}:true`)) errors.push(`Узел ${n.id}: недостижим из источника.`);
  for (const n of nodes) for (const field of Array.isArray(n.fields) ? n.fields.slice(0, 100) : []) {
    if (!object(field) || !text(field.source)) continue;
    const match = field.source.match(/^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/);
    if (!match) { errors.push(`Поле ${n.id}.${field.name}: source имеет формат nodeId.fieldName.`); continue; }
    const upstream = byId.get(match[1]);
    if (!Array.isArray(upstream?.fields) || !upstream.fields.some(f => f?.name === match[2])) errors.push(`Поле ${n.id}.${field.name}: source ссылается на отсутствующее поле.`);
    if (!pairs.has(`${match[1]}:${n.id}`)) errors.push(`Поле ${n.id}.${field.name}: нет входящего потока от ${match[1]}.`);
  }
  if (!Number.isFinite(model.freshnessSeconds) || model.freshnessSeconds <= 0 || model.freshnessSeconds > 86400) errors.push('freshnessSeconds: задайте положительное число не больше 86400.');
  if (!Array.isArray(model.quality) || !model.quality.length || model.quality.length > 80) errors.push('quality: задайте от 1 до 80 правил контроля.');
  for (const q of Array.isArray(model.quality) ? model.quality.slice(0, 80) : []) if (!object(q) || !byId.has(q.nodeId) || !text(q.rule).trim()) errors.push('Каждому правилу quality нужны существующий nodeId и непустой rule.');
  const envelope = inspectPlantUmlEnvelope(diagramSource); errors.push(...envelope.errors);
  if (!text(diagramSource).trim()) warnings.push('Добавьте диаграмму PlantUML с aliases из JSON-схемы.');
  else {
    const parsed = aliasPairs(diagramSource);
    for (const n of nodes) if (!parsed.aliases.has(n.id)) errors.push(`PlantUML: не объявлен alias ${n.id} из JSON-схемы.`);
    for (const e of edges) if (!parsed.edges.has(`${e.from}:${e.to}`)) errors.push(`PlantUML: нет направленной связи ${e.from} → ${e.to} из JSON-схемы.`);
    for (const alias of parsed.aliases) if (!byId.has(alias)) warnings.push(`PlantUML: alias ${alias} отсутствует в JSON-схеме.`);
  }
  return { errors: [...new Set(errors)].slice(0, 80), warnings: [...new Set(warnings)].slice(0, 80), model, nodes, edges };
}

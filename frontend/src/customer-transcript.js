import { getCustomerScenario } from './p2-labs.js';

export const MAX_CUSTOMER_TURNS = 40;
export const MAX_CUSTOMER_BYTES = 100000;
const text = value => typeof value === 'string' ? value : '';
const bytes = value => new TextEncoder().encode(JSON.stringify(value)).length;
export const isNeuralTranscript = value => value?.schemaVersion === 2 && value?.mode === 'llm';

/** Preserve generated text verbatim; legacy scenario reconstruction is separate. */
export function normalizeNeuralTranscript(value, domainId, grade) {
  const scenarioId = getCustomerScenario(domainId, grade)?.id || '';
  const rows = value?.scenarioId === scenarioId && Array.isArray(value.turns) ? value.turns : [];
  if (rows.length > MAX_CUSTOMER_TURNS) throw new Error('В диалоге допускается не более 40 вопросов.');
  const turns = rows.filter(turn => turn && text(turn.question).trim() && text(turn.answer).trim()).map((turn, index) => {
    if (turn.question.length > 1200 || turn.answer.length > 3000) throw new Error('Фрагмент диалога превышает допустимую длину.');
    return { id: index + 1, question: turn.question, answer: turn.answer,
      topicId: typeof turn.topicId === 'string' ? turn.topicId.slice(0, 60) : null,
      provider: turn.provider === 'scenario' ? 'scenario' : 'ollama',
      model: text(turn.model).slice(0, 120) };
  });
  const result = { schemaVersion: 2, mode: 'llm', provider: 'ollama', model: text(value?.model).slice(0, 120), scenarioId, turns,
    confirmedFactIds: Array.isArray(value?.confirmedFactIds) ? value.confirmedFactIds.filter(id => typeof id === 'string').slice(0, 100) : [] };
  if (bytes(result) > MAX_CUSTOMER_BYTES) throw new Error('Диалог слишком большой. Скачайте ответ и начните новую попытку.');
  return result;
}

export function appendNeuralTurn(current, reply, { domainId, grade, question, topicId } = {}) {
  const scenarioId = getCustomerScenario(domainId, grade)?.id;
  if (reply?.provider !== 'ollama' || reply.scenarioId !== scenarioId || !text(reply.answer).trim() || !text(reply.model).trim()) throw new Error('Ответ модели не соответствует текущему заданию.');
  const turns = current?.scenarioId === scenarioId && Array.isArray(current.turns) ? current.turns : [];
  if (turns.length >= MAX_CUSTOMER_TURNS) throw new Error('Достигнут лимит 40 вопросов. Скачайте ответ или начните новую попытку.');
  const previous = turns.map(turn => ({ ...turn, provider: isNeuralTranscript(current) ? turn.provider : 'scenario' }));
  return normalizeNeuralTranscript({ schemaVersion: 2, mode: 'llm', model: reply.model, scenarioId,
    confirmedFactIds: current?.confirmedFactIds || [], turns: [...previous, { question, answer: reply.answer, topicId: topicId || null, provider: 'ollama', model: reply.model }] }, domainId, grade);
}

/** A bounded model window; the saved transcript remains complete. */
export function customerModelHistory(current) {
  const history = (current?.turns || []).filter(turn => text(turn.question).trim() && text(turn.answer).trim()).slice(-12).map(turn => ({ question: turn.question, answer: turn.answer }));
  while (history.length && bytes(history) > 22000) history.shift();
  return history;
}

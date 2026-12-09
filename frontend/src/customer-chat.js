import { apiRequest } from './interview-client.js';

export async function requestCustomerReply(body, { stageId, attempt, signal } = {}) {
  if (window.parent === window) return apiRequest('/api/labs/customer/conversation', { method: 'POST', body, signal, timeoutMs: 28000 });
  if (!stageId || !Number.isInteger(attempt)) throw new Error('Дождитесь подключения к этапу интервью.');
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const finish = (error, value) => { clearTimeout(timer); removeEventListener('message', receive); signal?.removeEventListener('abort', aborted); error ? reject(error) : resolve(value); };
    const aborted = () => finish(new Error('Запрос к заказчику отменён.'));
    const receive = event => {
      const data = event.data;
      if (event.origin !== location.origin || event.source !== parent || data?.type !== 'interview:customer-response' || data.requestId !== requestId || data.stageId !== stageId || data.attempt !== attempt) return;
      if (data.error) { const error = new Error(data.error.message); error.status = data.error.status; finish(error); }
      else finish(null, data.reply);
    };
    const timer = setTimeout(() => finish(new Error('Заказчик не ответил вовремя. Повторите вопрос.')), 29000);
    addEventListener('message', receive); signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) { aborted(); return; }
    parent.postMessage({ type: 'lab:customer-request', requestId, stageId, attempt, body }, location.origin);
  });
}

/** Bearer access stays in the outer interview; the editor gets only the reply. */
export function installCustomerChatBridge(frame, getContext, request = apiRequest) {
  addEventListener('message', async event => {
    const data = event.data;
    if (event.origin !== location.origin || event.source !== frame.contentWindow || data?.type !== 'lab:customer-request' || typeof data.requestId !== 'string' || data.requestId.length > 80) return;
    const source = event.source, context = getContext();
    const send = payload => {
      const latest = getContext();
      if (frame.contentWindow === source && latest.stageId === context.stageId && latest.attempt === context.attempt) source.postMessage({ type: 'interview:customer-response', requestId: data.requestId, stageId: data.stageId, attempt: data.attempt, ...payload }, location.origin);
    };
    try {
      if (context.lab !== 'customer' || context.role !== 'candidate' || !context.writable || data.stageId !== context.stageId || data.attempt !== context.attempt) { const error = new Error('Вопросы доступны только во время активного этапа.'); error.status = 423; throw error; }
      const reply = await request('/api/labs/customer/conversation', { method: 'POST', token: context.token, timeoutMs: 28000,
        body: { domainId: context.domainId, exerciseId: context.exerciseId, message: data.body?.message, history: data.body?.history,
          room: context.room, stageId: context.stageId, attempt: context.attempt } });
      const latest = getContext();
      if (!latest.writable) { const error = new Error('Время этапа вышло. Попросите интервьюера добавить время.'); error.status = 423; throw error; }
      send({ reply });
    } catch (error) { send({ error: { status: error.status || 503, message: error.message || 'Не удалось подключиться к локальной модели.' } }); }
  });
}

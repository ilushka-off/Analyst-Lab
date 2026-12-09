import { apiRequest } from './interview-client.js';
import { reviewStatusTitle, snapshotUrl, ReviewMutation, ReviewDraftContext } from './work-review-state.js';

const date = value => value ? new Date(value).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Moscow' }) : '—';
function node(tag, attrs = {}, ...children) {
  const item = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'text') item.textContent = value ?? '';
    else if (key === 'class') item.className = value;
    else if (key.startsWith('on')) item.addEventListener(key.slice(2), value);
    else if (key in item) item[key] = value;
    else item.setAttribute(key, value);
  }
  for (const child of children.flat()) if (child != null) item.append(child);
  return item;
}
const badge = review => node('span', { class: 'work-review-badge', 'data-state': review?.status || 'draft', text: reviewStatusTitle(review) });

export function mountWorkReview(host, { getIdentity, verifyIdentity, onSubmit, onChanged } = {}) {
  let context = null, data = null, epoch = 0, serial = 0, controller, busy = false, loadedVersion = null, pendingLoadKey = null;
  const mutation = new ReviewMutation(apiRequest);
  const draftContext = new ReviewDraftContext();
  const title = node('h2', { text: 'Сдача и проверка' });
  const statusHost = node('div');
  const refresh = node('button', { type: 'button', class: 'button outline', text: 'Обновить проверку', onclick: () => void load({ confirmContext: true }) });
  const info = node('p', { class: 'work-review-info' });
  const message = node('p', { class: 'work-review-info', role: 'status', 'aria-live': 'polite' });
  const error = node('p', { class: 'work-review-error', role: 'alert', hidden: true });
  const contextWarning = node('p', { class: 'work-review-error', role: 'alert', hidden: true });
  const latest = node('div', { class: 'work-review-last-feedback', hidden: true });
  const submitNote = node('textarea', { rows: 3, maxLength: 6000, 'data-submit-comment': '', placeholder: 'Необязательно: что проверить, какие вопросы остались…' });
  const submitButton = node('button', { type: 'submit', class: 'button primary', 'data-submit-work': '', text: 'Сдать на проверку' });
  const submitForm = node('form', { class: 'work-review-form', hidden: true }, node('label', {}, node('span', { text: 'Комментарий к сдаче' }), submitNote, node('small', { text: 'Комментарий и сданное решение увидит преподаватель. После сдачи редактирование будет заблокировано до возврата на доработку.' })), node('div', { class: 'work-review-actions' }, submitButton));
  const reviewText = node('textarea', { rows: 4, maxLength: 6000, 'data-review-comment': '', placeholder: 'Обратная связь по сданной версии…' });
  const minutes = node('input', { type: 'number', min: 1, max: 180, step: 1, value: '20', 'data-correction-minutes': '' });
  const commentButton = node('button', { type: 'button', class: 'button outline', 'data-review-decision': 'comment', text: 'Добавить комментарий', onclick: () => void decide('comment') });
  const returnButton = node('button', { type: 'button', class: 'button outline', 'data-review-decision': 'changes_requested', text: 'Вернуть на доработку', onclick: () => void decide('changes_requested') });
  const acceptButton = node('button', { type: 'button', class: 'button primary', 'data-review-decision': 'accepted', text: 'Зачесть', onclick: () => void decide('accepted') });
  const correctionLabel = node('label', {}, node('span', { text: 'Время на доработку каждого этапа, минут' }), minutes, node('small', { text: 'Для возврата: от 1 до 180 минут. Прежнее решение сохранится, отсчёт новой попытки начнётся по кнопке курсанта.' }));
  const reviewForm = node('div', { class: 'work-review-form', hidden: true }, node('label', {}, node('span', { text: 'Комментарий к проверке' }), reviewText, node('small', { text: 'Этот комментарий виден курсанту и преподавателю. Приватные заметки и оценка интервьюера остаются в отдельной панели.' })), correctionLabel, node('div', { class: 'work-review-actions' }, commentButton, returnButton, acceptButton));
  const historyList = node('div', { class: 'work-review-timeline' });
  const history = node('details', { class: 'work-review-history', open: true }, node('summary', { text: 'Сданные версии и обратная связь' }), historyList);
  host.classList.add('work-review');
  host.replaceChildren(node('div', { class: 'work-review-heading' }, node('div', {}, title, statusHost), refresh), info, message, error, contextWarning, latest, submitForm, reviewForm, history);
  const identity = () => String(getIdentity?.() || '');
  const identityKey = () => `${identity()}:${context?.runId || ''}`;
  const showError = value => { error.textContent = value?.message || String(value || ''); error.hidden = !error.textContent; };
  function controls() {
    const review = data?.review;
    refresh.disabled = busy;
    submitButton.disabled = busy || draftContext.stale || !review?.canSubmit || context?.submissionReady === false;
    commentButton.disabled = busy || draftContext.stale || !(review?.canComment || review?.canReview) || !review?.latestSubmissionId;
    returnButton.disabled = acceptButton.disabled = busy || draftContext.stale || !review?.canReview || review?.status !== 'submitted';
    minutes.disabled = busy; reviewText.disabled = busy; submitNote.disabled = busy;
    host.setAttribute('aria-busy', String(busy));
    contextWarning.hidden = !draftContext.stale;
    contextWarning.textContent = draftContext.stale ? 'Состояние проверки или сданная версия изменились. Ваш текст оставлен в форме. Откройте актуальную сданную версию, затем нажмите «Обновить проверку», чтобы явно подтвердить контекст дальнейшего действия.' : '';
  }
  function render() {
    if (!data) { controls(); return; }
    const review = data.review;
    statusHost.replaceChildren(badge(review));
    host.dataset.reviewState = review.status;
    info.textContent = !review.eligible ? 'Это личная практика. Она сохраняется в аккаунте, но не отправляется произвольному преподавателю на зачёт. Для проверки выполните назначенное домашнее задание.' : review.status === 'submitted' ? 'Решение отправлено преподавателю. Сданная версия зафиксирована; текущая работа доступна только для чтения.' : review.status === 'accepted' ? 'Преподаватель зачёл работу. Сданные версии и обратная связь сохранены.' : review.status === 'changes_requested' ? 'Преподаватель вернул работу на доработку. Прежнее решение сохранено. Откройте текущую работу и начните новую попытку, когда будете готовы.' : 'Завершение отдельного этапа ещё не означает сдачу или зачёт. На проверку отправляется сохранённое решение всех этапов этой работы.';
    if (review.canSubmit && context?.submissionReady === false) info.textContent = 'Сначала начните задание и подготовьте решение. Перед сдачей последние изменения будут сохранены на сервере.';
    submitForm.hidden = !review.canSubmit || typeof onSubmit !== 'function';
    submitButton.textContent = review.status === 'changes_requested' ? 'Сдать повторно' : 'Сдать на проверку';
    reviewForm.hidden = !(review.canComment || review.canReview);
    correctionLabel.hidden = !review.canReview; returnButton.hidden = acceptButton.hidden = !review.canReview;
    const feedback = [...(data.comments || [])].reverse().find(item => item.kind === 'changes_requested' || item.kind === 'accepted');
    latest.hidden = !feedback;
    if (feedback) latest.replaceChildren(node('strong', { text: feedback.kind === 'accepted' ? 'Работа зачтена' : 'Что нужно доработать' }), node('p', { text: feedback.text }), node('small', { text: `${feedback.authorName || 'Преподаватель'} · ${date(feedback.createdAt)}` }));
    const submissions = [...(data.submissions || [])].sort((a, b) => b.number - a.number);
    historyList.replaceChildren(...submissions.map(submission => {
      const events = (data.comments || []).filter(item => item.submissionId === submission.id && item.kind !== 'submitted');
      return node('article', { class: 'work-review-event', 'data-submission-id': submission.id }, node('h3', { text: `Сдача №${submission.number} · ${date(submission.submittedAt)}` }), node('a', { href: snapshotUrl(context.runId, submission.id), target: '_blank', rel: 'noopener noreferrer', text: 'Открыть сданную версию ↗', 'data-submission-snapshot': '' }), ...(submission.comment ? [node('p', { text: submission.comment })] : []), ...events.map(item => node('div', {}, node('small', { text: `${item.kind === 'changes_requested' ? 'Возврат на доработку' : item.kind === 'accepted' ? 'Зачёт' : 'Комментарий'} · ${item.authorName || 'Преподаватель'} · ${date(item.createdAt)}` }), node('p', { text: item.text }))));
    }));
    if (!submissions.length) historyList.append(node('p', { class: 'work-review-info', text: review.eligible ? 'Работа ещё не сдавалась.' : 'Для личной практики история сдач не создаётся.' }));
    controls();
  }
  function apply(result) { draftContext.observe(result.review); data = result; loadedVersion = result.review.version; render(); }
  async function load({ quiet = false, confirmContext = false } = {}) {
    if (!context?.runId || context.snapshot) return;
    const request = ++serial, key = identityKey(), generation = epoch;
    controller?.abort(); controller = new AbortController(); pendingLoadKey = `${key}:${context.review?.version}`;
    if (!quiet) message.textContent = 'Обновляем сдачи и обратную связь…';
    try {
      const result = await apiRequest(`/api/learning/works/${encodeURIComponent(context.runId)}/review`, { signal: controller.signal });
      if (request !== serial || generation !== epoch || key !== identityKey()) return;
      if (!data || result.review.version >= data.review.version) { if (confirmContext) draftContext.confirm(result.review); apply(result); }
      if (!quiet) message.textContent = '';
      showError('');
    } catch (reason) {
      if (request !== serial || generation !== epoch || key !== identityKey()) return;
      showError(reason); if (!quiet) message.textContent = '';
    } finally { if (request === serial) pendingLoadKey = null; }
  }
  async function perform(handler) {
    if (busy) return;
    busy = true; controls(); showError('');
    const key = identityKey(), generation = epoch;
    try {
      if (verifyIdentity) await verifyIdentity();
      if (generation !== epoch || key !== identityKey()) return;
      const result = await handler();
      if (generation !== epoch || key !== identityKey()) return;
      if (result?.review) { draftContext.acknowledge(result.review); apply(result); }
      message.textContent = 'Изменение сохранено.';
      await onChanged?.(result);
      return generation === epoch && key === identityKey();
    } catch (reason) {
      if (generation !== epoch || key !== identityKey()) return;
      showError(reason);
      if (reason.status === 409) draftContext.invalidate();
      if (reason.status === 409) message.textContent = 'Состояние изменилось. Обновите проверку и перечитайте сданную версию. Ваш текст оставлен в форме.';
      else message.textContent = 'Ваш текст оставлен в форме. Если ответ сервера не получен, обновите проверку перед повторным действием.';
    } finally { if (generation === epoch && key === identityKey()) { busy = false; controls(); } }
  }
  submitForm.addEventListener('submit', event => {
    event.preventDefault(); if (!data?.review.canSubmit || busy || draftContext.stale) return;
    const comment = submitNote.value;
    const { expectedVersion } = draftContext.intent();
    void (async () => { if (await perform(() => onSubmit({ expectedVersion, comment }))) submitNote.value = ''; })();
  });
  async function decide(decision) {
    if (!data || busy || draftContext.stale || (decision === 'comment' ? !data.review.canComment : !data.review.canReview)) return;
    const text = reviewText.value.trim();
    if (!text && decision !== 'accepted') { showError('Добавьте комментарий для курсанта.'); reviewText.focus(); return; }
    const correctionMinutes = Number(minutes.value);
    if (decision === 'changes_requested' && (!Number.isInteger(correctionMinutes) || correctionMinutes < 1 || correctionMinutes > 180)) { showError('Укажите целое число от 1 до 180 минут на доработку.'); minutes.focus(); return; }
    const runId = context.runId, expectedActorId = context.actorId;
    const { submissionId, expectedVersion } = draftContext.intent();
    void (async () => { if (await perform(() => mutation.send(`/api/learning/works/${encodeURIComponent(runId)}/reviews`, { submissionId, decision, text, expectedVersion, expectedActorId, ...(decision === 'changes_requested' ? { correctionMinutes } : {}) }))) reviewText.value = ''; })();
  }
  for (const input of [submitNote, reviewText, minutes]) input.addEventListener('input', () => draftContext.markDirty());
  return {
    reset() { epoch++; serial++; controller?.abort(); context = null; data = null; loadedVersion = null; pendingLoadKey = null; busy = false; mutation.reset(); draftContext.reset(); submitNote.value = ''; reviewText.value = ''; historyList.replaceChildren(); statusHost.replaceChildren(); latest.hidden = true; submitForm.hidden = reviewForm.hidden = true; showError(''); message.textContent = ''; info.textContent = ''; delete host.dataset.reviewState; controls(); },
    update(next) {
      const previousReady = context?.submissionReady;
      const changed = context?.runId !== next?.runId || context?.actorKey !== next?.actorKey;
      if (changed) this.reset();
      context = next; host.hidden = !next?.runId || !!next.snapshot;
      if (host.hidden) return;
      if (data && previousReady !== next.submissionReady) render();
      const version = next.review?.version;
      if (changed || (Number.isSafeInteger(version) && version !== loadedVersion && pendingLoadKey !== `${identityKey()}:${version}`)) void load({ quiet: !changed });
    },
    refresh: load,
    getData: () => data,
  };
}

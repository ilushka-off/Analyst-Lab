import { apiRequest } from './interview-client.js';
import { mountWorkReview } from './work-review.js';
import { REVIEW_STATES, reviewStatusTitle } from './work-review-state.js';

export function mountLearningReviews({ getUser, getModel, reload, verifyIdentity }) {
  const $ = id => document.getElementById(id);
  let selectedId = '', rows = [], identity = '', offset = 0, hasMore = false, serial = 0, controller, loading = false;
  const panel = mountWorkReview($('reviewDetail'), { getIdentity: () => getUser()?.id + ':' + getUser()?.role, verifyIdentity,
    onChanged: async () => { await reload(); if (getUser()?.role !== 'student') await load(); } });
  $('reviewStateFilter').replaceChildren(new Option('Все работы', ''), ...REVIEW_STATES.map(state => new Option(state.title, state.id)));
  const status = document.createElement('p'); status.className = 'learning-muted'; status.setAttribute('role', 'status');
  const queueError = document.createElement('p'); queueError.className = 'learning-error'; queueError.setAttribute('role', 'alert'); queueError.hidden = true;
  const pages = document.createElement('div'); pages.className = 'work-review-actions';
  const previous = document.createElement('button'); previous.type = 'button'; previous.className = 'button outline'; previous.textContent = 'Предыдущие работы'; previous.dataset.reviewPage = 'previous';
  const next = document.createElement('button'); next.type = 'button'; next.className = 'button outline'; next.textContent = 'Следующие работы'; next.dataset.reviewPage = 'next';
  pages.append(previous, next); $('reviewQueue').after(status, queueError, pages);
  async function load() {
    const user = getUser();
    if (!user || user.role === 'student') { render(); return; }
    const request = ++serial, key = `${user.id}:${user.role}`;
    controller?.abort(); controller = new AbortController(); loading = true; queueError.hidden = true; status.textContent = 'Обновляем список работ…'; controls();
    const params = new URLSearchParams({ status: $('reviewStateFilter').value || 'all', limit: '50', offset: String(offset) });
    try {
      if (verifyIdentity) await verifyIdentity();
      if (request !== serial || key !== `${getUser()?.id}:${getUser()?.role}`) return;
      const result = await apiRequest('/api/learning/review-queue?' + params, { signal: controller.signal });
      if (request !== serial || key !== `${getUser()?.id}:${getUser()?.role}`) return;
      rows = result.items; hasMore = result.hasMore; status.textContent = rows.length ? `Показаны работы ${offset + 1}–${offset + rows.length}.` : '';
      render();
    } catch (reason) { if (request === serial && key === `${getUser()?.id}:${getUser()?.role}`) { queueError.textContent = reason.message; queueError.hidden = false; status.textContent = ''; } }
    finally { if (request === serial) { loading = false; controls(); } }
  }
  function controls() { previous.disabled = loading || !offset; next.disabled = loading || !hasMore; pages.hidden = getUser()?.role === 'student' || (!offset && !hasMore); $('reviewQueue').setAttribute('aria-busy', String(loading)); }
  function render() {
    const user = getUser();
    const key = `${user?.id}:${user?.role}`;
    if (identity !== key) { identity = key; selectedId = ''; rows = []; offset = 0; hasMore = false; panel.reset(); }
    if (user?.role === 'student') rows = getModel().homeworkRuns.filter(run => run.review?.eligible);
    const state = $('reviewStateFilter').value;
    const filtered = rows.filter(run => !state || run.review.status === state).sort((a, b) => Number(b.review.status === 'submitted') - Number(a.review.status === 'submitted') || Number(b.review.updatedAt || b.updatedAt) - Number(a.review.updatedAt || a.updatedAt));
    if (!filtered.some(run => run.id === selectedId)) selectedId = filtered[0]?.id || '';
    $('reviewQueue').replaceChildren(...filtered.map(run => {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'work-review-queue-item'; button.dataset.reviewRun = run.id; button.setAttribute('aria-current', String(run.id === selectedId));
      const title = document.createElement('strong'); title.textContent = run.homeworkTitle || 'Домашнее задание';
      const badge = document.createElement('span'); badge.className = 'work-review-badge'; badge.dataset.state = run.review.status; badge.textContent = reviewStatusTitle(run.review);
      const meta = document.createElement('small'); meta.textContent = user.role === 'student' ? run.lessonTitle || '' : `${run.studentName || 'Студент'} · ${run.lessonTitle || ''}`;
      button.append(badge, title, meta); button.addEventListener('click', () => { selectedId = run.id; render(); }); return button;
    }));
    if (!filtered.length) { const empty = document.createElement('p'); empty.className = 'learning-empty'; empty.textContent = rows.length || state ? 'В выбранном состоянии работ нет.' : user?.role === 'student' ? 'Здесь появятся ваши назначенные домашние работы. Откройте задание из урока и подготовьте решение.' : 'Назначенные домашние работы студентов появятся после первого открытия задания.'; $('reviewQueue').append(empty); }
    const run = rows.find(item => item.id === selectedId);
    $('reviewDetailHost').hidden = !run;
    $('reviewCurrentLink').href = run ? '/interview?' + new URLSearchParams({ room: run.id, account: '1' }) : '/learning#reviews';
    $('reviewCurrentLink').textContent = user?.role === 'student' ? 'Открыть текущую работу →' : 'Открыть рабочую панель и приватную оценку →';
    panel.update(run ? { runId: run.id, actorKey: identity, actorId: user.id, review: run.review } : null); controls();
  }
  $('reviewStateFilter').addEventListener('change', () => { offset = 0; if (getUser()?.role === 'student') render(); else void load(); });
  previous.addEventListener('click', () => { offset = Math.max(0, offset - 50); void load(); });
  next.addEventListener('click', () => { offset += 50; void load(); });
  return { render, reset() { serial++; controller?.abort(); selectedId = ''; rows = []; identity = ''; offset = 0; hasMore = false; loading = false; panel.reset(); $('reviewQueue').replaceChildren(); $('reviewDetailHost').hidden = true; status.textContent = ''; queueError.hidden = true; controls(); }, refresh() { render(); if (getUser()?.role === 'student') void panel.refresh({ quiet: true }); else void load(); } };
}

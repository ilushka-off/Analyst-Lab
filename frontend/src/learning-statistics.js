import { safeLearningReturnTo } from "./learning-utils.js";
import { apiRequest } from "./interview-client.js";
const metrics = [
  ["assigned", "Назначено"],
  ["opened", "Открыто"],
  ["started", "Начато"],
  ["everSubmitted", "Сдавали"],
  ["pendingReview", "На проверке"],
  ["changesRequested", "На доработке"],
  ["accepted", "Зачтено"],
  ["submissionAttempts", "Сдач всего"]
];
const states = { assigned: "Не начато", in_progress: "В работе", completed: "Этапы завершены без сдачи", submitted: "На проверке", changes_requested: "На доработке", accepted: "Зачтено" };
const groups = [{ id: "student", title: "По курсантам" }, { id: "group", title: "По текущим группам" }, { id: "course", title: "По курсам" }, { id: "topic", title: "По темам" }, { id: "lab", title: "По лабораториям" }, { id: "grade", title: "По грейдам" }, { id: "domain", title: "По предметным областям" }, { id: "status", title: "По состоянию" }];
const date = (value) => value ? new Date(value).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Moscow" }) : "Не открывалась";
function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "text") n.textContent = v ?? "";
    else if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (k in n) n[k] = v;
    else n.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) n.append(c);
  return n;
}
function retainStatisticsChoice(values, selected, title) {
  return selected && !values.some((v) => v.id === selected) && title
    ? [{ id: selected, title }, ...values]
    : values;
}
function options(select, values, title, selected = select.value) {
  // Search narrows available choices, not the already selected, authorized filter.
  const choices = retainStatisticsChoice(values, selected, select.selectedOptions?.[0]?.textContent);
  select.replaceChildren(new Option(title, ""), ...choices.map((v) => new Option(v.title || v.name || v.id, v.id)));
  if (choices.some((v) => v.id === selected)) select.value = selected;
}
function statisticsQuery(values, offset = 0) {
  const p = new URLSearchParams();
  for (const key of ["groupBy", "studentId", "groupId", "courseId", "topicId", "lab", "grade", "domainId", "status", "from", "to"]) if (values[key]) p.set(key, String(values[key]));
  p.set("limit", "50");
  p.set("offset", String(offset));
  return p;
}
async function requestStatistics(path, { actorId, verifyIdentity, signal, request = apiRequest }) {
  if (!actorId) throw new Error("Войдите в учётную запись заново.");
  // Pin intent before the asynchronous identity check; a cookie can change in another tab.
  await verifyIdentity?.();
  const url = new URL(path, "http://statistics.invalid");
  url.searchParams.set("expectedActorId", actorId);
  return request(url.pathname + url.search, { signal });
}
function mountLearningStatistics({ getUser, verifyIdentity }) {
  const $ = (id) => document.getElementById(id);
  let serial = 0, optionSerial = 0, controller, optionsController, actor = "", applied = {}, offset = 0, detailOffset = 0, detailStudent = null, lastData = null, lastDetail = null, busy = false;
  const form = $("statisticsFilters"), groupBy = $("statisticsGroupBy");
  options(groupBy, groups, "Группировка");
  groupBy.value = "student";
  const key = () => `${getUser()?.id}:${getUser()?.role}`;
  function error(text = "") {
    $("statisticsError").textContent = text;
    $("statisticsError").hidden = !text;
  }
  function controls() {
    for (const id of ["statisticsApply", "statisticsReset", "statisticsPrevious", "statisticsNext", "statisticsDetailPrevious", "statisticsDetailNext"]) $(id).disabled = busy;
    form.setAttribute("aria-busy", String(busy));
  }
  function values() {
    return Object.fromEntries(new FormData(form));
  }
  function pageControls(data, detail = false) {
    const prev = $(detail ? "statisticsDetailPrevious" : "statisticsPrevious"), next = $(detail ? "statisticsDetailNext" : "statisticsNext"), p = data.pagination;
    prev.disabled = busy || !p.offset;
    next.disabled = busy || !p.hasMore;
    $(detail ? "statisticsDetailPage" : "statisticsPage").textContent = p.totalRows ? `${p.offset + 1}–${Math.min(p.offset + p.limit, p.totalRows)} из ${p.totalRows}` : "Нет строк";
  }
  async function identityFailure(reason, identity) {
    if (![401, 403].includes(reason.status)) return false;
    if (identity !== key()) return true;
    reset(); // Only this module; a temporary network failure must never reset other drafts.
    error("Вход или права изменились. Прежняя статистика убрана; проверьте текущий аккаунт.");
    try { await verifyIdentity?.(); } catch { /* Retain the cleared state until explicit retry. */ }
    return true;
  }
  async function loadOptions() {
    const request = ++optionSerial, identity = key(), actorId = getUser()?.id;
    optionsController?.abort();
    optionsController = new AbortController();
    const p = new URLSearchParams();
    if ($("statisticsCourse").value) p.set("courseId", $("statisticsCourse").value);
    if ($("statisticsStudentSearch").value.trim()) p.set("search", $("statisticsStudentSearch").value.trim());
    try {
      const data = await requestStatistics("/api/learning/statistics/options?" + p, { actorId, verifyIdentity, signal: optionsController.signal });
      if (request !== optionSerial || identity !== key()) return;
      for (const [id, items, title] of [["statisticsCourse", data.courses, "Все курсы"], ["statisticsTopic", data.topics, "Все темы"], ["statisticsGroup", data.groups, "Все группы"], ["statisticsStudent", data.students, "Все доступные курсанты"], ["statisticsLab", data.labs, "Все лаборатории"], ["statisticsGrade", data.grades, "Все грейды"], ["statisticsDomain", data.domains, "Все области"], ["statisticsStatus", data.statuses, "Все состояния"]]) options($(id), items || [], title);
      $("statisticsTopic").disabled = !$("statisticsCourse").value;
      $("statisticsStudent").disabled = getUser()?.role === "student";
      $("statisticsStudentSearchRow").hidden = false;
      $("statisticsStudentHint").textContent = `В каждом списке до ${data.choiceLimit || 200} вариантов. Поиск найдёт курс, тему, группу или доступного курсанта.`;
    } catch (reason) {
      if (await identityFailure(reason, identity)) return;
      if (request === optionSerial && identity === key()) error(reason.message);
    }
  }
  function renderSummary(data) {
    $("statisticsCards").replaceChildren(...metrics.map(([id, title]) => el("div", { class: "statistics-card" }, el("span", { text: title }), el("strong", { text: String(data.totals[id] ?? 0) }))));
    $("statisticsDefinitions").textContent = "Единица учёта — курсант и домашнее задание; повторная сдача увеличивает число сдач, а не число зачтённых заданий. Завершение таймера или этапа не означает зачёт. Все показатели отражают текущее состояние выбранных работ.";
    $("statisticsPeriodHint").textContent = data.period?.fromInclusive != null || data.period?.toExclusive != null ? "Период включает работы, впервые открытые в выбранные дни по московскому времени. Это не число событий сдачи или зачёта за период." : "Без периода учтены текущие назначения и сохранённые домашние работы, включая неоткрытые задания.";
    $("statisticsUndated").hidden = !data.undatedAssignedCount;
    $("statisticsUndated").textContent = `Ещё не открыто назначений: ${data.undatedAssignedCount || 0}. Сбросьте период, чтобы включить их в отчёт.`;
    $("statisticsAdditional").textContent = `Курсантов: ${data.totals.students ?? 0} · Завершено без сдачи: ${data.totals.completedWithoutSubmission ?? 0} · Зачтено от всех учтённых назначений: ${data.totals.acceptancePercent ?? 0}%`;
    $("statisticsGroupHint").hidden = applied.groupBy !== "group";
  }
  function renderRows(data) {
    const body = $("statisticsRows");
    body.replaceChildren(...data.rows.map((row) => {
      const label = el("td", {}, el("strong", { text: applied.groupBy === "status" ? states[row.key] || row.label : row.label }));
      if (row.studentId) label.append(el("button", { type: "button", class: "button ghost", text: "Работы курсанта", "data-statistics-student": row.studentId, onclick: () => void openStudent(row.studentId) }));
      return el("tr", {}, label, ...metrics.map(([id]) => el("td", { text: String(row[id] ?? 0) })));
    }));
    $("statisticsEmpty").hidden = !!data.rows.length;
    $("statisticsTable").hidden = !data.rows.length;
    pageControls(data);
  }
  async function load({ reset = false } = {}) {
    if (!getUser()) return;
    if (reset) {
      applied = values();
      offset = 0;
      detailStudent = null;
      $("statisticsDetail").hidden = true;
    }
    const request = ++serial, identity = key(), actorId = getUser()?.id;
    controller?.abort();
    controller = new AbortController();
    busy = true;
    controls();
    error();
    $("statisticsStatusMessage").textContent = "Собираем статистику…";
    try {
      const data = await requestStatistics("/api/learning/statistics?" + statisticsQuery(applied, offset), { actorId, verifyIdentity, signal: controller.signal });
      if (request !== serial || identity !== key()) return;
      lastData = data;
      renderSummary(data);
      renderRows(data);
      $("statisticsStatusMessage").textContent = "Обновлено " + date(data.generatedAt);
    } catch (reason) {
      if (await identityFailure(reason, identity)) return;
      if (request === serial && identity === key()) {
        error(reason.message);
        $("statisticsStatusMessage").textContent = "Прежние данные оставлены на экране. Повторите запрос.";
      }
    } finally {
      if (request === serial && identity === key()) {
        busy = false;
        controls();
        if (lastData) pageControls(lastData);
        if (lastDetail && !$('statisticsDetail').hidden) pageControls(lastDetail, true);
      }
    }
  }
  async function openStudent(id) {
    detailStudent = id;
    detailOffset = 0;
    await loadStudent();
    $("statisticsDetail").scrollIntoView({ block: "start", behavior: "smooth" });
  }
  async function loadStudent() {
    const request = ++serial, identity = key(), id = detailStudent, actorId = getUser()?.id;
    if (!id) return;
    controller?.abort();
    controller = new AbortController();
    busy = true;
    controls();
    error();
    try {
      const p = statisticsQuery(applied, detailOffset);
      p.delete("groupBy");
      p.delete("studentId");
      const data = await requestStatistics("/api/learning/statistics/students/" + encodeURIComponent(id) + "?" + p, { actorId, verifyIdentity, signal: controller.signal });
      if (request !== serial || identity !== key() || detailStudent !== id) return;
      lastDetail = data;
      $("statisticsDetail").hidden = false;
      $("statisticsDetailTitle").textContent = "Работы: " + data.student.name;
      $("statisticsWorks").replaceChildren(...data.works.map((work) => {
        const item = el("article", { class: "statistics-work" }, el("div", {}, el("h3", { text: work.title }), el("p", { text: [work.courseTitle, work.topicTitle, work.lessonTitle].filter(Boolean).join(" · ") }), el("p", { text: `${states[work.status] || work.status} · Открыта: ${date(work.workOpenedAt)} · Сдач: ${work.submissionAttempts || 0}` }), el("p", { text: work.currentGroups?.length ? "Текущие группы: " + work.currentGroups.map((g) => g.name || g.title).join(", ") : "Нет текущей группы" }), ...!work.currentlyAssigned ? [el("p", { class: "statistics-retained", text: "Назначение отозвано; сохранённая работа остаётся в истории." })] : []));
        const workLink = work.workUrl && safeLearningReturnTo(work.workUrl, location.origin);
        if (workLink) item.append(el("a", { class: "button outline", href: workLink, text: "Открыть работу" }));
        else if (work.currentlyAssigned && work.lessonId) item.append(el("a", { class: "button outline", href: "/learning#lesson-" + encodeURIComponent(work.lessonId), text: "Открыть урок" }));
        return item;
      }));
      $("statisticsWorksEmpty").hidden = !!data.works.length;
      pageControls(data, true);
    } catch (reason) {
      if (await identityFailure(reason, identity)) return;
      if (request === serial && identity === key()) error(reason.message);
    } finally {
      if (request === serial && identity === key()) {
        busy = false;
        controls();
        if (lastData) pageControls(lastData);
        if (lastDetail) pageControls(lastDetail, true);
      }
    }
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const v = values();
    if (v.from && v.to && v.from > v.to) {
      error("Начало периода не может быть позже окончания.");
      return;
    }
    void load({ reset: true });
  });
  $("statisticsReset").addEventListener("click", () => {
    form.reset();
    groupBy.value = "student";
    void loadOptions();
    void load({ reset: true });
  });
  $("statisticsCourse").addEventListener("change", () => {
    $("statisticsTopic").value = "";
    void loadOptions();
  });
  $("statisticsFindStudent").addEventListener("click", () => void loadOptions());
  $("statisticsPrevious").addEventListener("click", () => {
    offset = Math.max(0, offset - 50);
    void load();
  });
  $("statisticsNext").addEventListener("click", () => {
    offset += 50;
    void load();
  });
  $("statisticsDetailPrevious").addEventListener("click", () => {
    detailOffset = Math.max(0, detailOffset - 50);
    void loadStudent();
  });
  $("statisticsDetailNext").addEventListener("click", () => {
    detailOffset += 50;
    void loadStudent();
  });
  function reset() {
    serial++;
    optionSerial++;
    controller?.abort();
    optionsController?.abort();
    actor = "";
    applied = {};
    offset = 0;
    detailOffset = 0;
    detailStudent = null;
    lastData = null;
    lastDetail = null;
    busy = false;
    form.reset();
    groupBy.value = "student";
    for (const id of ["statisticsCourse", "statisticsTopic", "statisticsGroup", "statisticsStudent", "statisticsLab", "statisticsGrade", "statisticsDomain", "statisticsStatus"]) $(id).replaceChildren(new Option("Все доступные", ""));
    for (const id of ["statisticsCards", "statisticsRows", "statisticsWorks"]) $(id).replaceChildren();
    $("statisticsDetail").hidden = true;
    $("statisticsTable").hidden = true;
    $("statisticsEmpty").hidden = true;
    error();
    $("statisticsStatusMessage").textContent = "";
    for (const id of ["statisticsDetailTitle","statisticsDefinitions","statisticsPeriodHint","statisticsAdditional","statisticsUndated","statisticsPage","statisticsDetailPage"]) $(id).textContent = "";
    $("statisticsUndated").hidden = true; $("statisticsGroupHint").hidden = true;
    controls();
  }
  return { reset, async open() {
    if (!getUser()) return;
    actor = key();
    await loadOptions();
    if (actor !== key()) return;
    await load({ reset: true });
  } };
}
export {
  mountLearningStatistics,
  statisticsQuery,
  retainStatisticsChoice,
  requestStatistics
};

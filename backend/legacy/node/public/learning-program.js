import { courseOutline, courseProgress, groupCourseChoices, groupHomeworkChoices, learningDraftStore } from './learning-program-utils.js';

/** Course/group management is isolated from lesson media and the lab editors. */
export function mountLearningProgram({ getUser, getModel, api, reload, openLessons, openLesson, newLesson }) {
  const $ = id => document.getElementById(id);
  let actor = null, selectedCourse = '', selectedGroup = '', store = null, drafts = {}, editors = {}, relationPending = false, relationRevision = 0;
  const staff = () => ['teacher', 'admin'].includes(getUser()?.role);
  const n = (tag, attrs = {}, ...children) => {
    const element = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'text') element.textContent = String(value ?? '');
      else if (key === 'class') element.className = value;
      else if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
      else if (key in element) element[key] = value;
      else element.setAttribute(key, value);
    }
    for (const child of children.flat()) if (child != null) element.append(typeof child === 'string' ? document.createTextNode(child) : child);
    return element;
  };
  const button = (text, handler, primary = false) => n('button', { type: 'button', class: 'button ' + (primary ? 'primary' : 'outline'), text, onclick: handler });
  const empty = text => n('p', { class: 'learning-empty', text });
  const muted = text => n('p', { class: 'learning-muted', text });
  const status = (target, text, error = false) => { target.className = error ? 'learning-error' : 'learning-success'; target.textContent = text; target.hidden = !text; };
  const problem = error => error?.status === 409 ? 'Данные уже изменены в другой вкладке. Ваш черновик сохранён. Обновите список и откройте свежую версию через «Редактировать», чтобы сверить изменения.' : error instanceof TypeError ? 'Не удалось связаться с сервером. Проверьте соединение и повторите действие; введённые данные сохранены.' : String(error.message || error);
  function persist() {
    if (!store) return;
    try { store.save(drafts); }
    catch { for (const editor of Object.values(editors)) if (editor.dirty) editor.note.textContent = 'Не удалось сохранить черновик на устройстве. Сохраните изменения перед уходом.'; }
  }
  function field(type, label, attrs = {}) {
    const control = n(type === 'textarea' || type === 'select' ? type : 'input', { ...(type === 'textarea' || type === 'select' ? {} : { type }), ...attrs });
    return { control, label: n('label', { class: type === 'checkbox' ? 'learning-check' : '' }, ...(type === 'checkbox' ? [control, label] : [label, control])) };
  }
  function selectOptions(control, items, selected, placeholder = 'Выберите…') {
    const values = [{ id: '', title: placeholder }, ...items];
    if (selected && !values.some(item => item.id === selected)) values.push({ id: selected, title: 'Выбранный объект недоступен — выберите другой' });
    control.replaceChildren(...values.map(item => new Option(item.title, item.id)));
    control.value = selected || '';
  }
  function makeEditor(kind, title, definitions) {
    const host = $(kind + 'EditorHost'), heading = n('h3', { text: 'Новый ' + title }), form = n('form', { class: 'learning-card program-editor', hidden: true });
    const controls = {};
    const feedback = n('p', { role: 'status', hidden: true }), note = muted('Изменения появятся на сервере после сохранения.');
    for (const [name, definition] of Object.entries(definitions)) controls[name] = field(definition.type, definition.label, definition.attrs);
    const submit = n('button', { type: 'submit', class: 'button primary', text: 'Сохранить' });
    const editor = { id: '', expectedUpdatedAt: null, dirty: false, pending: false, form, controls, note, feedback, ownerId: '', kind };
    function capture() {
      return { id: editor.id, expectedUpdatedAt: editor.expectedUpdatedAt, ownerId: editor.ownerId, ...Object.fromEntries(Object.entries(definitions).map(([name, definition]) => [name, definition.type === 'checkbox' ? controls[name].control.checked : definition.type === 'number' ? Number(controls[name].control.value) : controls[name].control.value])) };
    }
    function fill(value = {}) {
      editor.id = value.id || ''; editor.expectedUpdatedAt = value.expectedUpdatedAt ?? value.updatedAt ?? null; editor.ownerId = value.ownerId || (kind === 'topic' ? getModel().courses.find(course => course.id === value.courseId)?.ownerId : null) || getUser().id;
      for (const [name, definition] of Object.entries(definitions)) {
        if (definition.type === 'checkbox') controls[name].control.checked = value[name] === true;
        else controls[name].control.value = value[name] ?? definition.default ?? '';
      }
      if (kind === 'topic') { controls.courseId.control.disabled = !!editor.id; selectOptions(controls.courseId.control, getModel().courses.filter(course => editor.id ? course.ownerId === editor.ownerId : getUser().role === 'admin' || course.ownerId === getUser().id).map(course => ({ id: course.id, title: course.title })), value.courseId); }
      heading.textContent = (editor.id ? 'Редактировать: ' : 'Создать: ') + title;
      editor.dirty = false; status(feedback, '');
      note.textContent = 'Изменения появятся на сервере после сохранения.';
      form.hidden = false;
    }
    editor.open = (value, focus = true) => {
      if (editor.pending) { status(feedback, 'Дождитесь окончания сохранения.', true); return; }
      if (editor.dirty && !window.confirm('В этом редакторе есть несохранённый черновик. Заменить его выбранной версией?')) return;
      delete drafts[kind]; persist(); fill(value);
      if (focus) { form.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); Object.values(controls)[0].control.focus(); }
    };
    function changed() {
      editor.dirty = true; drafts[kind] = capture(); persist();
      note.textContent = 'Несохранённый черновик хранится на этом устройстве.'; status(feedback, '');
    }
    editor.capture = capture;
    form.addEventListener('input', changed); form.addEventListener('change', changed);
    const close = button('Закрыть редактор', () => {
      if (editor.pending) return;
      if (editor.dirty) { drafts[kind] = capture(); persist(); }
      form.hidden = true;
    });
    form.append(n('div', { class: 'learning-section-heading' }, heading, close), ...Object.values(controls).map(item => item.label), note, feedback, submit);
    form.addEventListener('submit', event => {
      event.preventDefault(); if (editor.pending) return;
      const value = capture(), accountId = actor;
      const body = Object.fromEntries(Object.keys(definitions).map(name => [name, typeof value[name] === 'string' ? value[name].trim() : value[name]]));
      if (value.id) body.expectedUpdatedAt = value.expectedUpdatedAt;
      if (Object.entries(definitions).some(([name, definition]) => definition.attrs?.required && !body[name] && body[name] !== 0)) { status(feedback, 'Заполните обязательные поля.', true); return; }
      editor.pending = true; if (kind === 'topic') controls.courseId.control.disabled = true; submit.disabled = true; submit.textContent = 'Сохраняем…';
      status(feedback, ''); drafts[kind] = value; persist();
      void (async () => {
        try {
          const result = await api('/api/learning/' + ({ course: 'courses', topic: 'topics', group: 'groups' }[kind]) + (value.id ? '/' + encodeURIComponent(value.id) : ''), { method: value.id ? 'PUT' : 'POST', body });
          if (accountId !== actor) return;
          const saved = result[kind];
          if (!saved?.id) throw new Error('Сохранение подтверждено без версии объекта. Обновите список перед следующим изменением.');
          const unchanged = JSON.stringify(capture()) === JSON.stringify(value);
          if (unchanged) { fill(saved); delete drafts[kind]; }
          else { editor.id = saved.id; editor.expectedUpdatedAt = saved.updatedAt; editor.dirty = true; drafts[kind] = capture(); }
          persist();
          if (kind === 'course') selectedCourse = saved.id;
          if (kind === 'group') selectedGroup = saved.id;
          note.textContent = unchanged ? '' : 'Новые изменения остаются в черновике.';
          status(feedback, unchanged ? 'Сохранено.' : 'Отправленная версия сохранена. Новые изменения ещё не отправлены.');
          await reload();
        } catch (error) { if (accountId === actor) status(feedback, problem(error), true); }
        finally { editor.pending = false; if (kind === 'topic') controls.courseId.control.disabled = !!editor.id; submit.disabled = false; submit.textContent = 'Сохранить'; }
      })();
    });
    host.replaceChildren(form);
    if (drafts[kind] && typeof drafts[kind] === 'object') { fill(drafts[kind]); editor.dirty = true; note.textContent = 'Восстановлен несохранённый черновик. Проверьте данные перед сохранением.'; }
    return editor;
  }
  function reset(nextUser) {
    persist(); actor = nextUser ? nextUser.id + ':' + nextUser.role : null;
    selectedCourse = ''; selectedGroup = ''; relationRevision++; relationPending = false;
    for (const id of ['courseList', 'courseDetail', 'groupList', 'groupDetail', 'courseEditorHost', 'topicEditorHost', 'groupEditorHost']) $(id).replaceChildren();
    status($('groupActionStatus'), ''); editors = {}; drafts = {}; store = null;
    if (!nextUser || !['teacher', 'admin'].includes(nextUser.role)) return;
    try { store = learningDraftStore(localStorage, nextUser.id); drafts = store.load(); } catch { /* Restricted storage does not prevent server editing. */ }
    editors.course = makeEditor('course', 'курс', {
      title: { type: 'text', label: 'Название курса', attrs: { required: true, maxLength: 160 } },
      description: { type: 'textarea', label: 'Описание курса', attrs: { rows: 4, maxLength: 10000 } },
      published: { type: 'checkbox', label: 'Опубликовать курс для зачисленных групп' },
      archived: { type: 'checkbox', label: 'В архиве — закрыть материалы курса для студентов' },
    });
    editors.topic = makeEditor('topic', 'тему', {
      courseId: { type: 'select', label: 'Курс', attrs: { required: true } },
      title: { type: 'text', label: 'Название темы', attrs: { required: true, maxLength: 160 } },
      position: { type: 'number', label: 'Порядок в курсе', default: 0, attrs: { required: true, min: 0, max: 10000, step: 1 } },
    });
    editors.group = makeEditor('group', 'группу', {
      name: { type: 'text', label: 'Название группы', attrs: { required: true, maxLength: 160 } },
      description: { type: 'textarea', label: 'Описание группы', attrs: { rows: 3, maxLength: 10000 } },
      archived: { type: 'checkbox', label: 'В архиве — закрыть доступ через эту группу' },
    });
  }
  function renderCourses() {
    const model = getModel();
    if (!model.courses.some(course => course.id === selectedCourse)) selectedCourse = model.courses[0]?.id || '';
    $('courseList').replaceChildren(...model.courses.map(course => {
      const progress = courseProgress(model, course.id);
      const card = n('button', { type: 'button', class: 'lesson-list-card' + (selectedCourse === course.id ? ' active' : ''), onclick: () => { selectedCourse = course.id; renderCourses(); } }, n('span', { class: 'learning-badge' + (course.published && !course.archived ? ' published' : ''), text: course.archived ? 'Архив' : course.published ? 'Опубликован' : 'Черновик' }), n('h3', { text: course.title }), n('p', { text: course.ownerName || 'Преподаватель' }), n('p', { text: `${model.topics.filter(topic => topic.courseId === course.id).length} тем · ${model.lessons.filter(lesson => lesson.courseId === course.id).length} уроков` }));
      if (!staff()) card.append(n('p', { text: `Заданий выдано: ${progress.assigned} · завершено: ${progress.finished}` }));
      if (selectedCourse === course.id) card.setAttribute('aria-current', 'true');
      return card;
    }));
    $('courseDetail').replaceChildren();
    if (!model.courses.length) {
      $('courseList').append(empty(staff() ? 'Курсов пока нет. Создайте курс, добавьте темы и уроки, затем зачислите учебную группу.' : 'Пока нет доступных курсов. Преподаватель добавит вас в группу и откроет курс. Отдельные опубликованные уроки доступны во вкладке «Уроки».'));
      return;
    }
    const course = model.courses.find(item => item.id === selectedCourse);
    const actions = n('div', { class: 'program-actions' }, button('Открыть все уроки курса', () => openLessons(course.id)));
    if (staff()) actions.append(button('Редактировать курс', () => editors.course.open(course)), button('Добавить тему', () => editors.topic.open({ courseId: course.id, position: courseOutline(model, course.id).length + 1 })));
    const detail = $('courseDetail');
    detail.append(n('h3', { class: 'program-title', text: course.title }), n('p', { class: 'learning-preline learning-muted', text: course.description || 'Описание курса ещё не добавлено.' }), actions);
    if (!staff()) {
      const groups = model.groups.filter(group => group.enrollments?.some(item => item.courseId === course.id && item.active));
      if (groups.length) detail.append(muted('Ваши группы: ' + groups.map(group => group.name).join(', ')));
      const progress = courseProgress(model, course.id);
      detail.append(muted(`Назначено заданий: ${progress.assigned}. Начато: ${progress.started}. Завершено: ${progress.finished}. Завершение работы не означает зачёт.`));
    }
    if (course.archived) detail.append(muted('Курс в архиве. Сохранённые работы студентов остаются в аккаунтах.'));
    const outline = courseOutline(model, course.id);
    if (!outline.length) detail.append(empty(staff() ? 'Добавьте первую тему. В редакторе урока выберите тему этого курса.' : 'Темы появятся после подготовки материалов преподавателем.'));
    for (const topic of outline) {
      const header = n('div', { class: 'learning-section-heading' }, n('h4', { text: topic.title }));
      const section = n('section', { class: 'program-topic' }, header);
      if (staff()) { const actions = n('div', { class: 'program-actions' }, button('Изменить тему', () => editors.topic.open(topic))); if (course.ownerId === getUser().id) actions.append(button('Создать урок', () => newLesson(topic.id))); header.append(actions); }
      if (!topic.lessons.length) section.append(muted('Уроки в этой теме ещё не опубликованы.'));
      for (const lesson of topic.lessons) section.append(button(lesson.title + (!lesson.published ? ' · Черновик' : ''), () => openLesson(lesson.id)));
      detail.append(section);
    }
  }
  function relationshipForm(title, body, submitLabel, handler) {
    const form = n('form', { class: 'program-relation-form' }), submit = n('button', { type: 'submit', class: 'button outline', text: submitLabel, disabled: relationPending });
    form.append(n('h4', { text: title }), ...body, submit);
    form.addEventListener('submit', event => { event.preventDefault(); if (!relationPending) handler(submit); });
    return form;
  }
  async function changeRelation(submit, path, body) {
    const accountId = actor, group = getModel().groups.find(item => item.id === selectedGroup), revision = ++relationRevision;
    if (!group || relationPending) return;
    relationPending = true; const previous = submit.textContent; submit.disabled = true; submit.textContent = 'Сохраняем…';
    status($('groupActionStatus'), '');
    try {
      await api(`/api/learning/groups/${encodeURIComponent(group.id)}/${path}`, { method: 'PUT', body: { ...body, expectedUpdatedAt: group.updatedAt } });
      if (accountId !== actor || revision !== relationRevision) return;
      status($('groupActionStatus'), 'Изменение сохранено. Ранее начатые работы студентов остаются в аккаунтах.');
      await reload();
    } catch (error) { if (accountId === actor && revision === relationRevision) status($('groupActionStatus'), problem(error), true); }
    finally { if (revision === relationRevision) relationPending = false; if (submit.isConnected) { submit.disabled = false; submit.textContent = previous; } for (const control of $('groupDetail').querySelectorAll('button')) control.disabled = false; }
  }
  function renderGroups() {
    const model = getModel();
    if (!staff()) { $('groupList').replaceChildren(); $('groupDetail').replaceChildren(); return; }
    if (!model.groups.some(group => group.id === selectedGroup)) selectedGroup = model.groups[0]?.id || '';
    $('groupList').replaceChildren(...model.groups.map(group => {
      const card = n('button', { type: 'button', class: 'lesson-list-card' + (group.id === selectedGroup ? ' active' : ''), onclick: () => { selectedGroup = group.id; status($('groupActionStatus'), ''); renderGroups(); } }, n('span', { class: 'learning-badge', text: group.archived ? 'Архив' : 'Учебная группа' }), n('h3', { text: group.name }), n('p', { text: `${group.ownerName || 'Преподаватель'} · Участников: ${(group.members || []).filter(member => member.active).length}` }));
      if (group.id === selectedGroup) card.setAttribute('aria-current', 'true');
      return card;
    }));
    if (!model.groups.length) $('groupList').append(empty('Групп пока нет. Создайте группу, добавьте зарегистрированных студентов и зачислите её на курс.'));
    // Refreshing server data must preserve typed email and relationship selections.
    const previous = Object.fromEntries([...$('groupDetail').querySelectorAll('[data-relation-input]')].map(control => [control.dataset.relationInput, control.value]));
    const sameGroup = $('groupDetail').dataset.groupId === selectedGroup;
    if (!sameGroup && drafts.relations?.groupId === selectedGroup) Object.assign(previous, drafts.relations.values);
    $('groupDetail').replaceChildren(); $('groupDetail').dataset.groupId = selectedGroup;
    const group = model.groups.find(item => item.id === selectedGroup);
    if (!group) return;
    const detail = $('groupDetail');
    detail.append(n('div', { class: 'learning-section-heading' }, n('h3', { class: 'program-title', text: group.name }), button('Редактировать группу', () => editors.group.open(group))), n('p', { class: 'learning-preline learning-muted', text: group.description || 'Описание группы ещё не добавлено.' }));
    if (group.archived) detail.append(muted('Группа в архиве. Доступ через неё закрыт; сохранённые работы не удалены. Снимите отметку архива в редакторе, чтобы вернуть доступ.'));
    function row(title, active, change) {
      const control = button(active ? 'Отозвать' : 'Вернуть', event => void changeRelation(event.currentTarget, change.path, change.body));
      control.disabled = relationPending;
      return n('div', { class: 'program-relation-row' }, n('span', { text: title + (active ? '' : ' · отозвано') }), control);
    }
    detail.append(n('h4', { text: 'Участники' }));
    if (!group.members?.length) detail.append(muted('Добавьте студента по адресу его зарегистрированной учётной записи.'));
    for (const member of group.members || []) detail.append(row(`${member.name} · ${member.email}`, member.active, { path: 'members', body: { email: member.email, active: !member.active } }));
    const email = field('email', 'Почта зарегистрированного студента', { required: true, maxLength: 254, autocomplete: 'off', 'data-relation-input': 'email', value: previous.email && (sameGroup || drafts.relations?.groupId === selectedGroup) ? previous.email : '' });
    detail.append(relationshipForm('Добавить или вернуть участника', [email.label], 'Добавить участника', submit => void changeRelation(submit, 'members', { email: email.control.value.trim(), active: true })));
    const courses = groupCourseChoices(model, group), courseMap = new Map(courses.map(course => [course.id, course]));
    detail.append(n('h4', { text: 'Курсы группы' }));
    if (!group.enrollments?.some(item => item.active)) detail.append(muted('Группа пока не зачислена на курс.'));
    for (const enrollment of group.enrollments || []) detail.append(row(courseMap.get(enrollment.courseId)?.title || 'Недоступный курс', enrollment.active, { path: 'enrollments/' + encodeURIComponent(enrollment.courseId), body: { active: !enrollment.active } }));
    const enrollment = field('select', 'Курс преподавателя группы', { required: true, 'data-relation-input': 'course' });
    selectOptions(enrollment.control, courses.map(course => ({ id: course.id, title: course.title + (course.archived ? ' · архив' : !course.published ? ' · черновик' : '') })), sameGroup || drafts.relations?.groupId === selectedGroup ? previous.course : '');
    detail.append(relationshipForm('Зачислить на курс', [enrollment.label, muted('Группа и курс должны принадлежать одному преподавателю. Курс и уроки станут доступны после публикации.')], 'Зачислить группу', submit => void changeRelation(submit, 'enrollments/' + encodeURIComponent(enrollment.control.value), { active: true })));
    detail.append(n('h4', { text: 'Выданные домашние задания' }));
    const homework = groupHomeworkChoices(model, group), allHomework = new Map(model.lessons.flatMap(lesson => (lesson.homework || []).map(item => [item.id, lesson.title + ' → ' + item.title])));
    if (!group.assignments?.some(item => item.active)) detail.append(muted('Задания ещё не выданы. Зачислите группу на курс и выберите задание из его уроков.'));
    for (const assignment of group.assignments || []) detail.append(row(allHomework.get(assignment.homeworkId) || 'Недоступное задание', assignment.active, { path: 'assignments/' + encodeURIComponent(assignment.homeworkId), body: { active: !assignment.active } }));
    const assignment = field('select', 'Домашнее задание из курса группы', { required: true, 'data-relation-input': 'homework' });
    selectOptions(assignment.control, homework, sameGroup || drafts.relations?.groupId === selectedGroup ? previous.homework : '');
    detail.append(relationshipForm('Выдать домашнее задание', [assignment.label, muted('Назначение открывает запуск задания участникам группы. Отзыв назначения сохраняет их ранее начатые работы.')], 'Выдать группе', submit => void changeRelation(submit, 'assignments/' + encodeURIComponent(assignment.control.value), { active: true })));
  }
  function saveRelations() {
    if (!staff() || !selectedGroup) return;
    drafts.relations = { groupId: selectedGroup, values: Object.fromEntries([...$('groupDetail').querySelectorAll('[data-relation-input]')].map(control => [control.dataset.relationInput, control.value])) }; persist();
  }
  $('groupDetail').addEventListener('input', saveRelations); $('groupDetail').addEventListener('change', saveRelations);
  $('newCourse').addEventListener('click', () => editors.course?.open({}));
  $('newGroup').addEventListener('click', () => editors.group?.open({}));
  return {
    accountChanged(user) { if (actor !== (user ? user.id + ':' + user.role : null)) reset(user); },
    render() {
      if (!getUser()) return;
      renderCourses(); renderGroups();
      if (editors.topic) {
        const control = editors.topic.controls.courseId.control;
        selectOptions(control, getModel().courses.filter(course => editors.topic.id ? course.ownerId === editors.topic.ownerId : getUser().role === 'admin' || course.ownerId === getUser().id).map(course => ({ id: course.id, title: course.title })), control.value);
      }
    },
    hasDraft() { return Object.values(editors).some(editor => editor.dirty || editor.pending) || relationPending; },
    saveDrafts() { for (const [kind, editor] of Object.entries(editors)) if (editor.dirty) drafts[kind] = editor.capture(); persist(); },
  };
}

/** These values are used only to recognize old automatically generated drafts. */
export const LEGACY_SQL_FREE = Object.freeze({
  bookstore: 'SELECT id, title, current_price\nFROM book\nORDER BY current_price DESC;\n',
  booking: 'SELECT id, title, base_price\nFROM service\nORDER BY id;\n',
  delivery: 'SELECT id, title, current_price, availability\nFROM dish\nORDER BY id;\n',
  learning: 'SELECT id, title, price, status\nFROM course\nORDER BY id;\n',
  warehouse: 'SELECT id, sku, name\nFROM product\nORDER BY id;\n',
});

const OLD_BOOKSTORE_DESCRIPTION = 'Выбирайте данные, соединяйте таблицы и считайте показатели. Состав таблиц находится слева. Для практики с самопроверкой выберите одно из шести заданий.';

/** Adding a grade to an existing task must not hide that task's saved answer. */
export function matchesSqlDraftTask(saved, current) {
  const normalize = task => {
    const { level, ...rest } = task;
    if (rest.id === 'sql-free-bookstore-v1' && rest.description === OLD_BOOKSTORE_DESCRIPTION) {
      rest.description = OLD_BOOKSTORE_DESCRIPTION.replace('одно из шести заданий', 'задание из списка');
    }
    return rest;
  };
  const sameFreePractice = saved.id === current.id && saved.exerciseId === null && current.exerciseId === null
    && /^sql-free-(bookstore|booking|delivery|learning|warehouse)-v1$/.test(saved.id);
  if (!sameFreePractice && saved.level !== undefined && current.level !== undefined && saved.level !== current.level) return false;
  return JSON.stringify(normalize(saved)) === JSON.stringify(normalize(current));
}

export function migrateSqlDraftAnswer(answer, { dataset, task, editorVersion, history = [] }) {
  if (editorVersion === 1 || answer.startedAt !== null || answer.finishedAt !== null || answer.notes !== '') return answer;
  // An executed query is user work even if its timer has subsequently been reset.
  if (history.some(entry => entry.sql === answer.sql)) return answer;
  const exercise = dataset.exercises.find(item => item.id === task.exerciseId);
  const isFree = task.id === (dataset.domainId === 'bookstore' ? 'sql-free-bookstore-v1' : `sql-free-${dataset.id}`);
  const seed = exercise?.legacyStarterSql || (isFree ? LEGACY_SQL_FREE[dataset.domainId] : undefined);
  const oldCustomSeed = '-- Напишите SQL-запрос ниже.\n\n';
  if ((seed && answer.sql === seed) || (task.exerciseId === null && answer.sql === oldCustomSeed)) {
    return { ...answer, sql: '' };
  }
  return answer;
}

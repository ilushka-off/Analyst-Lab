const MAX_SQL_LENGTH = 100000;

/** Format with the locally bundled sql-formatter; the caller commits only successful output. */
export function formatSql(source, dialect = 'postgres', formatter = globalThis.sqlFormatter?.format) {
  if (typeof source !== 'string') throw new TypeError('SQL должен быть текстом.');
  if (source.length > MAX_SQL_LENGTH) throw new Error('В запросе больше 100 000 символов.');
  if (dialect !== 'postgres' && dialect !== 'sqlite') throw new Error('Неизвестный диалект SQL.');
  if (!source.trim()) return source;
  if (typeof formatter !== 'function') throw new Error('Форматирование ещё не загрузилось. Попробуйте снова.');

  const formatted = formatter(source, {
    language: dialect === 'postgres' ? 'postgresql' : 'sqlite',
    keywordCase: 'upper',
    tabWidth: 2
  });
  if (typeof formatted !== 'string') throw new Error('Форматтер не вернул SQL-текст.');
  if (formatted.length > MAX_SQL_LENGTH) throw new Error('После форматирования запрос превышает 100 000 символов.');
  return formatted;
}

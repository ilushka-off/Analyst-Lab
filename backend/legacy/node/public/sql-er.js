import { parseSchema } from './schema.js';

const identifier = value => /^[A-Za-z_][A-Za-z_0-9]*$/.test(value) ? value : JSON.stringify(String(value));
const typeName = value => /^[A-Za-z_][A-Za-z_0-9]*(?:\([^\r\n]*\))?(?:\[\])?$/.test(value) ? value : JSON.stringify(String(value));

/** Build the documented base ER model from the same metadata shown in SQL Lab. */
export function buildDatasetEr(dataset, dialect = 'sqlite') {
  if (!dataset || !Array.isArray(dataset.tables)) throw new Error('Для ER-модели нужны метаданные учебной базы.');
  const lines = [`// Исходная учебная схема: ${dataset.title}`, `// Диалект: ${dialect === 'postgres' ? 'PostgreSQL' : 'SQLite'}`, ''];
  const refs = [], compositeForeignKeys = [];
  for (const table of dataset.tables) {
    const primary = table.columns.filter(column => column.pk).map(column => column.name);
    lines.push(`Table ${identifier(table.name)} {`);
    for (const column of table.columns) {
      const flags = [];
      if (column.pk && primary.length === 1) flags.push('pk');
      else if (column.nullable === false || column.pk) flags.push('not null');
      if (column.unique) flags.push('unique');
      const type = dialect === 'postgres' ? column.postgresType || column.type : column.type;
      lines.push(`  ${identifier(column.name)} ${typeName(String(type))}${flags.length ? ` [${flags.join(', ')}]` : ''}`);
      if (typeof column.fk === 'string') {
        const dot = column.fk.lastIndexOf('.');
        if (dot < 1) throw new Error(`Некорректная связь ${table.name}.${column.name}.`);
        refs.push(`Ref: ${identifier(table.name)}.${identifier(column.name)} > ${identifier(column.fk.slice(0, dot))}.${identifier(column.fk.slice(dot + 1))}`);
      }
    }
    if (primary.length > 1) lines.push('', '  indexes {', `    (${primary.map(identifier).join(', ')}) [pk]`, '  }');
    lines.push('}', '');
    for (const relation of table.foreignKeys || []) {
      if (!Array.isArray(relation.columns) || relation.columns.length < 2) continue;
      compositeForeignKeys.push({
        fromTable: table.name,
        fromColumns: [...relation.columns],
        toTable: relation.references.table,
        toColumns: [...relation.references.columns]
      });
    }
  }
  lines.push(...refs);
  if (compositeForeignKeys.length) {
    lines.push('', '// Дополнительные составные FK (единые ограничения):');
    for (const relation of compositeForeignKeys) lines.push(`// ${relation.fromTable}.(${relation.fromColumns.join(', ')}) > ${relation.toTable}.(${relation.toColumns.join(', ')})`);
  }
  const source = `${lines.join('\n')}\n`;
  const model = parseSchema(source);
  if (model.errors.length) throw new Error(`Не удалось построить ER-модель: ${model.errors[0].message}`);
  return { source, model, compositeForeignKeys };
}

/** A readable reference to the selected base schema; never infer business rules. */
export function buildDatasetErReference(dataset, dialect = 'sqlite') {
  if (!dataset || !Array.isArray(dataset.tables)) throw new Error('Для описания таблиц нужны метаданные учебной базы.');
  const relations = [];
  for (const table of dataset.tables) {
    for (const column of table.columns || []) {
      if (typeof column.fk !== 'string') continue;
      const dot = column.fk.lastIndexOf('.');
      if (dot > 0 && dot < column.fk.length - 1) relations.push({ fromTable: table.name, fromColumns: [column.name], toTable: column.fk.slice(0, dot), toColumns: [column.fk.slice(dot + 1)] });
    }
    for (const key of table.foreignKeys || []) {
      if (!Array.isArray(key.columns) || !key.columns.length || !key.references?.table || !Array.isArray(key.references.columns) || key.columns.length !== key.references.columns.length) continue;
      const relation = { fromTable: table.name, fromColumns: [...key.columns], toTable: key.references.table, toColumns: [...key.references.columns] };
      if (!relations.some(previous => JSON.stringify(previous) === JSON.stringify(relation))) relations.push(relation);
    }
  }
  return {
    title: String(dataset.title || ''),
    tables: dataset.tables.map(table => ({
      name: String(table.name ?? ''), label: String(table.label || ''), description: String(table.description || ''),
      primaryKey: (table.columns || []).filter(column => column.pk).map(column => String(column.name)),
      uniqueKeys: (table.uniqueKeys || []).filter(Array.isArray).map(columns => columns.map(String)),
      columns: (table.columns || []).map(column => ({
        name: String(column.name ?? ''), type: String((dialect === 'postgres' ? column.postgresType || column.type : column.type) || 'Тип не указан'),
        pk: !!column.pk, fk: !!column.fk || (table.foreignKeys || []).some(key => key.columns?.includes(column.name)), unique: !!column.unique,
        nullable: column.pk || column.nullable === false ? false : column.nullable === true ? true : null,
      })),
      outgoing: relations.filter(relation => relation.fromTable === table.name).map(relation => ({ ...relation, fromColumns: [...relation.fromColumns], toColumns: [...relation.toColumns] })),
      incoming: relations.filter(relation => relation.toTable === table.name).map(relation => ({ ...relation, fromColumns: [...relation.fromColumns], toColumns: [...relation.toColumns] })),
    })),
  };
}

/** All metadata is inserted as text, including imported/custom identifiers. */
export function renderDatasetErReference(mount, reference) {
  const doc = mount.ownerDocument;
  const node = (tag, text, className) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = String(text);
    if (className) element.className = className;
    return element;
  };
  const search = node('input'); search.type = 'search'; search.placeholder = 'Название или назначение';
  search.setAttribute('aria-label', 'Найти таблицу в ER-модели');
  const label = node('label', undefined, 'sql-er-search'); label.append(node('span', 'Найти таблицу'), search);
  const status = node('p', '', 'sql-er-reference-status'); status.setAttribute('role', 'status');
  const list = node('div', undefined, 'sql-er-reference-list');
  const relationText = relation => `${relation.fromTable} (${relation.fromColumns.join(', ')}) → ${relation.toTable} (${relation.toColumns.join(', ')})`;
  const cards = reference.tables.map((table, index) => {
    const card = node('article', undefined, 'sql-er-table-card');
    const heading = node('h4'); heading.append(node('code', table.name)); if (table.label) heading.append(node('span', table.label));
    card.append(heading, node('p', table.description || 'Описание таблицы пока не задано.', 'sql-er-table-description'));
    const details = node('details', undefined, 'sql-er-table-details'); details.open = index === 0;
    details.append(node('summary', `Поля и связи · ${table.columns.length}`));
    details.append(node('p', table.primaryKey.length ? `Первичный ключ (PK): ${table.primaryKey.join(' + ')}` : 'Первичный ключ в описании схемы не указан.', 'sql-er-key-summary'));
    if (table.uniqueKeys.length) details.append(node('p', `Уникальные группы: ${table.uniqueKeys.map(columns => '(' + columns.join(', ') + ')').join('; ')}`, 'sql-er-key-summary'));
    const fields = node('table'); const caption = node('caption', `Поля таблицы ${table.name}`); fields.append(caption);
    const header = node('tr');
    for (const title of ['Поле', 'Тип', 'Ключи / NULL']) { const cell = node('th', title); cell.setAttribute('scope', 'col'); header.append(cell); }
    const thead = node('thead'); thead.append(header); fields.append(thead);
    const tbody = node('tbody');
    for (const column of table.columns) {
      const row = node('tr'), name = node('td'); name.append(node('code', column.name));
      const flags = [column.pk ? 'PK' : '', column.fk ? 'FK' : '', column.unique ? 'UNIQUE' : '', column.nullable === false ? 'NOT NULL' : column.nullable === true ? 'NULL допустим' : 'NULL: не указано'].filter(Boolean);
      row.append(name, node('td', column.type), node('td', flags.join(' · '))); tbody.append(row);
    }
    fields.append(tbody); const fieldsScroll = node('div', undefined, 'sql-er-fields-scroll'); fieldsScroll.append(fields); details.append(fieldsScroll);
    for (const [title, relations] of [['Внешние ключи (FK)', table.outgoing], ['На таблицу ссылаются', table.incoming]]) {
      if (!relations.length) continue;
      const group = node('div', undefined, 'sql-er-relations'); group.append(node('h5', title)); const items = node('ul');
      for (const relation of relations) { const item = node('li'); item.append(node('code', relationText(relation))); items.append(item); }
      group.append(items); details.append(group);
    }
    if (!table.outgoing.length) details.append(node('p', 'Внешние ключи в описании таблицы не указаны.', 'sql-er-key-summary'));
    card.append(details); list.append(card);
    return { card, details, text: [table.name, table.label, table.description, ...table.columns.map(column => column.name)].join(' ').toLocaleLowerCase('ru-RU') };
  });
  const filter = () => {
    const query = search.value.trim().toLocaleLowerCase('ru-RU'); let visible = 0;
    for (const item of cards) { item.card.hidden = !!query && !item.text.includes(query); if (!item.card.hidden) { visible++; if (query) item.details.open = true; } }
    status.textContent = visible ? `Таблиц: ${visible} из ${cards.length}` : 'Таблицы не найдены. Измените запрос.';
  };
  search.addEventListener('input', filter); mount.replaceChildren(label, status, list); filter();
}

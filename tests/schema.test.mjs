import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
// Import as a data module so tests also run before root creates package.json.
const moduleSource = await readFile(new URL('../frontend/src/schema.js', import.meta.url), 'utf8');
const {parseSchema} = await import(`data:text/javascript;base64,${Buffer.from(moduleSource).toString('base64')}`);

const baseline = `
Table book {
  id uuid [pk]
  title varchar(255) [not null, note: 'Title // not a comment']
  price decimal(12, 2) [not null, default: 0]
}
Table warehouse { id uuid [primary key] }
Table stock {
  book_id uuid [not null, ref: > book.id]
  warehouse_id uuid [ref: > warehouse.id]
  available integer [not null, default: 0]
  indexes {
    (book_id, warehouse_id) [pk]
  }
}
`;
const model = parseSchema(baseline);
assert.deepEqual(model.errors, []);
assert.deepEqual(model.warnings, []);
assert.equal(model.tables.length, 3);
assert.equal(model.refs.length, 2);
assert.equal(model.tables[2].fields[1].nullable, false);
assert.equal(model.tables[2].fields[0].pk, true);
assert.equal(model.tables[0].fields[1].type, 'varchar(255)');
assert.equal(model.tables[0].fields[2].type, 'decimal(12, 2)');
assert.deepEqual(model.refs[0].from, {table: 'stock', field: 'book_id'});

const inverted = parseSchema(`Table parent { id int [pk] }\nTable child { parent_id int [unique] }\nRef: parent.id < child.parent_id`);
assert.deepEqual(inverted.errors, []);
assert.equal(inverted.refs[0].from.table, 'child');
assert.equal(inverted.refs[0].to.table, 'parent');

const oneToOne = parseSchema(`Table parent { id int [pk] }\nTable child { parent_id int [unique] }\nRef: parent.id - child.parent_id`);
assert.equal(oneToOne.refs[0].from.table, 'child');
assert.equal(oneToOne.refs[0].kind, 'one-to-one');
const oneToOneInline = parseSchema(`Table parent { id int [pk] }\nTable child { parent_id int [unique, ref: - parent.id] }`);
assert.deepEqual(oneToOneInline.refs[0].from, oneToOne.refs[0].from);
assert.deepEqual(oneToOneInline.refs[0].to, oneToOne.refs[0].to);

const compositeTarget = parseSchema(`${baseline}\nTable probe { stock_book_id uuid [pk, ref: > stock.book_id] }`);
assert.equal(compositeTarget.errors.length, 0);
assert.ok(compositeTarget.warnings.some((w) => w.message.includes('Часть составного PK')));
assert.ok(!compositeTarget.tables[2].fields[0].unique);

const uniqueIndex = parseSchema(`Table a {\nid int\nindexes { id [unique] }\n}\nTable b { aid int [pk, ref: > a.id] }`);
assert.equal(uniqueIndex.errors.length, 0);
assert.ok(!uniqueIndex.warnings.some((w) => w.message.includes('Цель ссылки')));

const bad = parseSchema(`Table a {\nid uuid [pk]\nid int\nother int [wat]\n}\nTable a { id int }\nRef: a.id > missing.id\nRef: a.wrong > a.id`);
assert.ok(bad.errors.some((e) => e.message.includes('уже существует')));
assert.ok(bad.errors.some((e) => e.message.includes('уже определена')));
assert.ok(bad.errors.some((e) => e.message.includes('не поддерживается')));
assert.ok(bad.errors.some((e) => e.message.includes('missing')));
assert.ok(bad.errors.some((e) => e.message.includes('a.wrong')));

const notClosed = parseSchema('Table book {\n id uuid [pk]');
assert.ok(notClosed.errors.some((e) => e.message.includes('Не закрыта таблица')));
assert.equal(notClosed.errors.at(-1).line, 1);
assert.ok(parseSchema('Table b { id uuid [pk, null] }').errors.some((e) => e.message.includes('конфликтуют')));
assert.ok(parseSchema('Table b { id uuid [pk,').errors.some((e) => e.message.includes('Не закрыта скобка')));
assert.ok(parseSchema('Table b {\n id uuid [pk]\n junk\n}').errors.length);
assert.ok(parseSchema('x'.repeat(100001)).errors.some((e) => e.message.includes('100 000')));
assert.ok(parseSchema(1).errors.length);

const metadata = parseSchema(`/* before */\nTable "book title" {\n "book id" uuid [pk, note: 'A, B']\n created_at timestamp [default: \`now()\`]\n Note: 'Comment with {braces}'\n}\n// end\nTable q { id uuid [ref: > "book title"."book id"] }`);
assert.deepEqual(metadata.errors, []);
assert.equal(metadata.refs[0].to.table, 'book title');

const many = parseSchema(`Table a { id uuid [pk] }\nTable b { id uuid [pk] }\nRef: a.id <> b.id`);
assert.equal(many.refs[0].kind, 'many-to-many');
assert.ok(many.warnings.some((w) => w.message.includes('M:N')));

const typeWarning = parseSchema(`Table a { id uuid [pk] }\nTable b { id int [pk, ref: > a.id] }`);
assert.ok(typeWarning.warnings.some((w) => w.message.includes('разные типы')));
const aliases = parseSchema(`Table a { id integer [pk] }\nTable b { id int4 [pk, ref: > a.id] }`);
assert.deepEqual(aliases.warnings, []);

const lineCheck = parseSchema('// x\n\nTable a {\n id int [pk]\n missing\n}');
assert.equal(lineCheck.errors[0].line, 5);
console.log('schema: 12 meaningful groups passed');

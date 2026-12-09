import assert from 'node:assert/strict';
import test from 'node:test';
import { formatDbml } from '../frontend/src/dbml-format.js';
import { parseSchema } from '../frontend/src/schema.js';
import { SQL_DATASETS } from '../frontend/src/sql-domains.js';
import { buildDatasetEr } from '../frontend/src/sql-er.js';

const model = source => {
  const parsed = parseSchema(source);
  assert.deepEqual(parsed.errors, []);
  return JSON.parse(JSON.stringify({ tables: parsed.tables, refs: parsed.refs }, (key, value) => {
    if (key === 'line') return undefined;
    return key === 'type' && typeof value === 'string' ? value.replace(/\s*([(),])\s*/g, '$1') : value;
  }));
};
const equivalent = source => {
  const output = formatDbml(source);
  assert.deepEqual(model(output), model(source));
  assert.equal(formatDbml(output), output, 'formatting must be idempotent');
  return output;
};

test('canonical indentation, type punctuation, settings and a split Table header', () => {
  const source = 'Table products\n{\nid int[pk]\n price decimal ( 12 ,2 )[not null,default:-1.25]\n}\n';
  assert.equal(equivalent(source), 'Table products {\n  id int [pk]\n  price decimal(12, 2) [not null, default: -1.25]\n}\n');
});

test('Unicode names, quoted comment markers, escaped quotes and default expressions remain literal', () => {
  const source = String.raw`/* Заголовок: { > , } */
Table "Книги 𝒜"{
"ключ" uuid[pk,default:\`gen_random_uuid()\`]
"цена" decimal(12,2)[default:-0.25,note:'URL https://example.test/x, /* keep */']
"строка" text[note:'He said \'hi\' // stays',default:"a""b"]
Note:'Описание: <> [ ] // текст'
}`.replaceAll('\\`', '`');
  const output = equivalent(source);
  for (const literal of [
    '/* Заголовок: { > , } */', '"Книги 𝒜"', '`gen_random_uuid()`',
    "'URL https://example.test/x, /* keep */'", String.raw`'He said \'hi\' // stays'`, '"a""b"',
    "'Описание: <> [ ] // текст'"
  ]) assert.ok(output.includes(literal), literal);
  assert.match(equivalent('Table 𝒜 { id int [pk] }'), /Table 𝒜 \{/u);
});

test('inline block comments separate adjacent tokens without joining or removing them', () => {
  const source = 'Table/* header */items{\nid/* between */int[pk/* key */]\nvalue decimal/* type */(12,2)[default:0,note:/* note */\'x\']\n}';
  const output = equivalent(source);
  for (const comment of ['/* header */', '/* between */', '/* key */', '/* type */', '/* note */']) assert.ok(output.includes(comment));
  assert.match(output, /id \/\* between \*\/ int/);
});

test('line comments inside settings force safe continuation lines', () => {
  const source = `Table record {
id int [
pk, // first flag, do not eat the following flag
note:'a, b > c',
default:-1
]
}`;
  const output = equivalent(source);
  assert.ok(output.includes('// first flag, do not eat the following flag\n'));
  assert.match(output, /note: 'a, b > c', default: -1\]/);
});

test('nested parentheses in backticks and multiline literals/comments are preserved verbatim', () => {
  const expression = '`coalesce((price + tax), round(10.5, 2))`';
  const note = "'первая строка\nвторая строка, // literal'";
  const block = '/* первая строка\n   вторая строка */';
  const source = `Table totals {\nid int[pk]\namount decimal(12,2)[default:${expression},note:${note}] ${block}\n}`;
  const output = equivalent(source);
  assert.ok(output.includes(expression));
  assert.ok(output.includes(note));
  assert.ok(output.includes(block));
});

test('composite PK, named indexes and index settings remain intact', () => {
  const source = `Table links{
left_id int
right_id int
indexes{(left_id,right_id)[pk,name:'links_pk',note:'two, columns']
right_id[unique]
}
}`;
  const output = equivalent(source);
  assert.ok(output.includes("  indexes {\n    (left_id, right_id) [pk, name: 'links_pk', note: 'two, columns']\n    right_id [unique]\n  }"));
  assert.deepEqual(parseSchema(output).tables[0].fields.filter(field => field.pk).map(field => field.name), ['left_id', 'right_id']);
});

test('all relationship operators and inline references receive spacing without changing direction', () => {
  const source = `Table a{id int[pk]}
Table b{id int[pk]
a_id int[ref:>a.id]
one_id int[unique]
}
Ref:b.a_id>a.id
Ref reverse:a.id<b.a_id
Ref single:a.id-b.one_id
Ref collection:a.id<>b.id`;
  const output = equivalent(source);
  assert.ok(output.includes('a_id int [ref: > a.id]'));
  for (const line of ['Ref: b.a_id > a.id', 'Ref reverse: a.id < b.a_id', 'Ref single: a.id - b.one_id', 'Ref collection: a.id <> b.id']) assert.ok(output.includes(line));
});

test('CRLF outside literals becomes LF, while CRLF inside a quoted note remains unchanged', () => {
  const simple = equivalent('// comment\r\nTable a\r\n{\r\nid int[pk]\r\n}\r\n');
  assert.equal(simple.includes('\r'), false);
  const note = "'line one\r\nline two'";
  const withLiteral = equivalent(`Table a {\r\nid int [pk, note: ${note}]\r\n}\r\n`);
  assert.ok(withLiteral.includes(note));
});

test('incomplete or unsupported syntax fails without attempting repair', () => {
  for (const source of [
    'Table a { id int [pk]',
    'Table a { id int [pk) }',
    'Table a { id int [pk] /* unfinished',
    "Table a { id text [note: 'unfinished] }",
    'Table a { id int [default: `unfinished] }',
    'Table a { id int; }',
    'Table a { id int [pk] name text }',
    'Table a { id int [unknown] }',
    'Table a { id int [ref: > missing.id] }',
  ]) assert.throws(() => formatDbml(source), Error, source);
  assert.throws(() => formatDbml(null), /текстом/);
  assert.throws(() => formatDbml('x'.repeat(100001)), /100 000/);
});

test('empty/comment-only drafts and trailing comments are stable', () => {
  assert.equal(formatDbml('  \r\n\t'), '');
  assert.equal(equivalent('// только комментарий'), '// только комментарий\n');
  const source = 'Table a { // table\n id int [pk] // field\n} // end';
  const output = equivalent(source);
  for (const comment of ['// table', '// field', '// end']) assert.ok(output.includes(comment));
});

test('expanded output respects the same 100k bound and fails atomically', () => {
  const prefix = "Table a{id text[note:'", suffix = "']}";
  const source = `${prefix}${'x'.repeat(100000 - prefix.length - suffix.length)}${suffix}`;
  assert.equal(source.length, 100000);
  assert.throws(() => formatDbml(source), /100 000/);
});

test('all five real SQL-derived schemas retain model semantics and comments in both dialects', () => {
  for (const dataset of SQL_DATASETS) for (const dialect of ['sqlite', 'postgres']) {
    const source = buildDatasetEr(dataset, dialect).source;
    const output = equivalent(source);
    const comments = source.split('\n').filter(line => line.trimStart().startsWith('//'));
    for (const comment of comments) assert.ok(output.includes(comment.trimStart()), `${dataset.id}/${dialect}: ${comment}`);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import initSqlJs from '../node_modules/sql.js/dist/sql-wasm.js';
import { PGlite } from '@electric-sql/pglite';
import { formatSql } from '../frontend/src/sql-format.js';

const browser = vm.createContext({});
const bundle = await readFile(new URL('../frontend/src/vendor/sql-formatter/sql-formatter.min.js', import.meta.url), 'utf8');
vm.runInContext(bundle, browser);
const format = browser.sqlFormatter?.format;

test('the browser bundle formats SQLite without changing literals, column names or results', async () => {
  assert.equal(typeof format, 'function');
  const source = `-- select; и from в комментарии
with input("First name", value) as (values ('007',1),('it''s; select from',2)) select "First name",value * 1.25 as "Цена",length("First name") as n,typeof('01') as kind from input where value > 0 order by value;
select '0001' as "Text",0.0007 as number; /* from; end */`;
  const formatted = formatSql(source, 'sqlite', format);
  assert.match(formatted, /WITH\s+input/);
  assert.match(formatted, /'it''s; select from'/);
  assert.match(formatted, /-- select; и from в комментарии/);
  assert.equal(formatSql(formatted, 'sqlite', format), formatted);
  const SQLite = await initSqlJs();
  const db = new SQLite.Database();
  try { assert.deepEqual(db.exec(formatted), db.exec(source)); }
  finally { db.close(); }
});

test('PostgreSQL formatting preserves native syntax, dollar quoted strings and result types', async () => {
  const source = `with src(group_id,score,title) as (values (1,10,'Book'),(1,20,$label$select; from "quoted"$label$),(2,5,'Another')) select distinct on (group_id) group_id,score::numeric(8,2) as score,title,sum(score) filter(where score>5) over(partition by group_id) as total,title ilike '%book%' as found,jsonb_build_object('code','001','text',title)->>'code' as code from src order by group_id,score desc;`;
  const formatted = formatSql(source, 'postgres', format);
  assert.match(formatted, /DISTINCT\s+ON/);
  assert.ok(formatted.includes('$label$select; from "quoted"$label$'));
  assert.equal(formatSql(formatted, 'postgres', format), formatted);
  const db = await PGlite.create();
  try {
    const original = await db.query(source, [], { rowMode: 'array' });
    const result = await db.query(formatted, [], { rowMode: 'array' });
    assert.deepEqual(result.rows, original.rows);
    assert.deepEqual(result.fields, original.fields);
  } finally { await db.close(); }
});

test('formatting rejects malformed SQL and oversized output instead of truncating or coercing code', () => {
  assert.throws(() => formatSql("select 'unfinished", 'sqlite', format));
  assert.throws(() => formatSql(123, 'sqlite', format), /текстом/);
  assert.throws(() => formatSql('select 1', 'unknown', format), /диалект/);
  assert.throws(() => formatSql('x'.repeat(100001), 'sqlite', format), /100 000/);
  assert.throws(() => formatSql('select 1', 'sqlite', () => 'x'.repeat(100001)), /После форматирования/);
  assert.throws(() => formatSql('select 1', 'sqlite', undefined), /не загрузилось/);
  const exactLimit = 'x'.repeat(100000);
  assert.equal(formatSql(exactLimit, 'sqlite', value => value), exactLimit);
  assert.equal(formatSql(' \n\t ', 'sqlite', format), ' \n\t ');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import initSqlJs from '../node_modules/sql.js/dist/sql-wasm.js';
import { SQL_DATASETS, getSqlDataset } from '../frontend/src/sql-domains.js';
import { SqlEngine } from '../frontend/src/sql-engine.js';
import { buildDatasetEr } from '../frontend/src/sql-er.js';
import { validateSqlPayload, encodeSqlPayload, decodeSqlPayload } from '../frontend/src/sql-share.js';

const sqlDirectory = fileURLToPath(new URL('../node_modules/sql.js/dist/', import.meta.url));
const SQL = await initSqlJs({ locateFile: filename => sqlDirectory + filename });
const quote = value => `"${value.replaceAll('"', '""')}"`;

test('ER models reproduce actual dataset PKs and individual FK columns for both dialects', () => {
  assert.equal(SQL_DATASETS.length, 5);
  for (const dataset of SQL_DATASETS) {
    const db = new SQL.Database();
    try {
      db.run(dataset.seedSql);
      for (const dialect of ['sqlite','postgres']) {
        const { model, compositeForeignKeys } = buildDatasetEr(dataset, dialect);
        assert.equal(model.tables.length, dataset.tables.length, dataset.id);
        assert.deepEqual(model.errors, []);
        for (const table of dataset.tables) {
          const rendered = model.tables.find(item => item.name === table.name);
          const columns = db.exec(`PRAGMA table_info(${quote(table.name)});`)[0].values;
          const actualPK = columns.filter(row => row[5] > 0).sort((a,b) => a[5]-b[5]).map(row => row[1]);
          assert.deepEqual(rendered.fields.filter(field => field.pk).map(field => field.name).sort(), actualPK.sort(), `${dataset.id}.${table.name}: PK`);
          assert.deepEqual(rendered.fields.map(field => field.name), columns.map(row => row[1]), `${dataset.id}.${table.name}: fields`);
          for (const column of table.columns) {
            const field = rendered.fields.find(item => item.name === column.name);
            assert.equal(field.type, dialect === 'postgres' ? column.postgresType || column.type : column.type);
          }
          const actualFK = db.exec(`PRAGMA foreign_key_list(${quote(table.name)});`)[0]?.values || [];
          for (const reference of model.refs.filter(ref => ref.from.table === table.name)) {
            assert.ok(actualFK.some(row => row[2]===reference.to.table && row[3]===reference.from.field && row[4]===reference.to.field), `${dataset.id}: rendered FK must exist in SQLite`);
          }
        }
        const expectedRefs = dataset.tables.reduce((count,table) => count + table.columns.filter(column => column.fk).length, 0);
        assert.equal(model.refs.length, expectedRefs);
        const expectedComposite = dataset.tables.reduce((count,table) => count + (table.foreignKeys || []).filter(key => key.columns.length > 1).length, 0);
        assert.equal(compositeForeignKeys.length, expectedComposite);
      }
    } finally { db.close(); }
  }
});

test('SQL task and answer links retain dataset/dialect and use dataset as the domain authority', async () => {
  for (const dataset of SQL_DATASETS) {
    const exercise = dataset.exercises[0];
    for (const dialect of ['sqlite','postgres']) {
      const base = {
        version:1,kind:'sql-answer',dataset:dataset.id,domain:'incorrect-hint',dialect,
        task:{id:`link-${dataset.domainId}`,title:exercise.title,description:exercise.description,minutes:20,exerciseId:exercise.id},
        answer:{sql:dataset.freeSql,notes:'Проверка предметной области',startedAt:null,finishedAt:null}
      };
      const answer = await decodeSqlPayload(await encodeSqlPayload(base));
      assert.equal(answer.dataset,dataset.id); assert.equal(answer.domain,dataset.domainId); assert.equal(answer.dialect,dialect);
      assert.equal(answer.task.exerciseId,exercise.id); assert.equal(answer.answer.sql,dataset.freeSql);
      const task = await decodeSqlPayload(await encodeSqlPayload({...base,kind:'sql-task'}));
      assert.equal(Object.hasOwn(task,'answer'),false); assert.equal(task.domain,dataset.domainId);
      const custom = validateSqlPayload({...base,task:{...base.task,exerciseId:'old-or-other-domain-exercise'}});
      assert.equal(custom.task.exerciseId,null); assert.equal(custom.task.description,base.task.description);
    }
  }
  const legacy=validateSqlPayload({version:1,kind:'sql-task',dataset:'bookstore-v1',task:{id:'legacy',title:'Старое задание',description:'Сохраняется без диалекта и домена.',minutes:20,exerciseId:null}});
  assert.equal(legacy.domain,'bookstore'); assert.equal(legacy.dialect,'sqlite');
  assert.throws(()=>validateSqlPayload({...legacy,dataset:'unknown-v1'}),/не поддерживается/);
});

test('engine init and reset consistently seed the selected domain in each SQL dialect', async () => {
  const originalWorker = globalThis.Worker;
  const messages = [];
  globalThis.Worker = class {
    constructor(url,options){this.url=String(url);this.options=options;}
    postMessage(message){messages.push({message,url:this.url,options:this.options});queueMicrotask(()=>this.onmessage?.({data:{id:message.id,ok:true,result:{ready:true}}}));}
    terminate(){}
  };
  try {
    for (const dataset of SQL_DATASETS) {
      for (const dialect of ['sqlite','postgres']) {
        const engine = new SqlEngine({dataset:dataset.id,dialect});
        try {
          await engine.init(); await engine.reset();
          const [first,second]=messages.slice(-2);
          for(const sent of [first,second]){
            assert.equal(sent.message.type,'init');
            assert.equal(sent.message.seed,dialect==='postgres'?dataset.seedPostgresSql:dataset.seedSql);
            assert.equal(sent.url.endsWith(dialect==='postgres'?'pg-worker.js':'sql-worker.js'),true);
          }
        } finally { engine.destroy(); }
      }
    }
    assert.equal(new SqlEngine().dataset.id,getSqlDataset('bookstore').id);
    assert.throws(()=>new SqlEngine({dataset:'unknown-v1'}),{code:'DATASET'});
    assert.throws(()=>new SqlEngine({dataset:{}}),{code:'DATASET'});
  } finally { globalThis.Worker=originalWorker; }
});

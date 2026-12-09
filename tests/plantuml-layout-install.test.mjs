import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const recipe = new URL('../scripts/plantuml-layout/', import.meta.url);
const sha256 = value => createHash('sha256').update(value).digest('hex');
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'analyst-layout-install-test-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const put = (name, value) => { mkdirSync(join(root, name, '..'), {recursive:true}); writeFileSync(join(root, name), value); };
  const lockBytes = readFileSync(new URL('sources.lock.json', recipe)), lock = JSON.parse(lockBytes);
  put('package.json', '{"type":"module"}');
  put('scripts/plantuml-layout/install.mjs', readFileSync(new URL('install.mjs', recipe)));
  put('scripts/plantuml-layout/sources.lock.json', lockBytes);
  put('artifact/sources.lock.json', lockBytes);
  const names = ['Dockerfile', 'prepare.py', 'bundle.mjs', 'verify.mjs'];
  const rows = names.map(name => { const bytes=readFileSync(new URL(name, recipe)); put('scripts/plantuml-layout/'+name, bytes); return sha256(bytes)+'  scripts/plantuml-layout/'+name; });
  put('artifact/recipe-sha256.txt', rows.join('\n')+'\n');
  put('artifact/source-commit.txt', 'a'.repeat(40));
  const asset='test layout bytes, never executed by negative preflight tests';
  put('artifact/build-inputs.json', JSON.stringify({profile:lock.profile,toolchain:lock.toolchain,sources:lock.sources,sha256:sha256(asset)}));
  for (const name of ['viz-global.js','viz.LICENSE','graphviz.LICENSE','expat.LICENSE']) put('artifact/'+name, name==='viz-global.js'?asset:'test notice '+name);
  const existing = {'plantuml.js':'unchanged parser','viz-global.js':'existing layout','layout-build-proof.json':'existing proof'};
  for (const [name,bytes] of Object.entries(existing)) put('frontend/src/vendor/plantuml/'+name,bytes);
  put('frontend/src/vendor/plantuml/provenance.json',JSON.stringify({engine:{version:'1.2026.10'},sha256:Object.fromEntries(Object.entries(existing).map(([name,bytes])=>[name,sha256(bytes)]))}));
  const snapshot = () => Object.fromEntries(readdirSync(join(root,'frontend/src/vendor/plantuml')).map(name=>[name,sha256(readFileSync(join(root,'frontend/src/vendor/plantuml',name)))]));
  const run = () => spawnSync(process.execPath,['scripts/plantuml-layout/install.mjs','artifact','https://github.com/ilushka-off/Analyst-Lab/actions/runs/123'],{cwd:root,encoding:'utf8'});
  return {root,put,snapshot,run};
}

test('installer refuses a missing final license without changing any vendor byte', t => {
  const f=fixture(t), before=f.snapshot();
  rmSync(join(f.root,'artifact/expat.LICENSE'));
  const result=f.run();
  assert.notEqual(result.status,0); assert.match(result.stderr,/expat\.LICENSE/);
  assert.deepEqual(f.snapshot(),before);
});

test('installer refuses a mismatched CI recipe before changing vendor bytes', t => {
  const f=fixture(t), before=f.snapshot();
  f.put('scripts/plantuml-layout/bundle.mjs','unreviewed recipe');
  const result=f.run();
  assert.notEqual(result.status,0); assert.match(result.stderr,/CI recipe differs: bundle\.mjs/);
  assert.deepEqual(f.snapshot(),before);
});

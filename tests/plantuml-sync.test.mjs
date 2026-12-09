import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const sourceScript = new URL('../scripts/sync-plantuml.mjs', import.meta.url);
const vendor = new URL('../frontend/src/vendor/plantuml/', import.meta.url);
const sha256 = value => createHash('sha256').update(value).digest('hex');
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'analyst-plantuml-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (name, value) => { mkdirSync(join(root, name, '..'), { recursive: true }); writeFileSync(join(root, name), value); };
  put('package.json', '{"type":"module"}');
  put('scripts/sync-plantuml.mjs', readFileSync(sourceScript));
  put('node_modules/esbuild/package.json', '{"type":"module","exports":"./index.js"}');
  put('node_modules/esbuild/index.js', 'export const version="0.28.1"; export async function build() { throw new Error("check must not build"); }');
  put('node_modules/@plantuml/core/package.json', '{"version":"1.2026.10"}');
  put('node_modules/@xmldom/xmldom/package.json', '{"version":"0.9.12"}');
  const layout = 'fixture layout bytes';
  put('node_modules/@plantuml/core/viz-global.js', layout);
  put('frontend/src/vendor/plantuml/viz-global.js', layout);
  put('frontend/src/vendor/plantuml/plantuml.js', 'existing engine must remain untouched');
  for (const name of ['c4.min.js', 'C4.LICENSE']) {
    copyFileSync(new URL(name, vendor), join(root, 'frontend/src/vendor/plantuml', name));
  }
  const provenance = { engine: { package: '@plantuml/core', version: '1.2026.10' }, layout: { wrapper: 'Viz.js 3.24.0', graphviz: '14.1.1', expat: '2.7.3' }, sha256: { 'viz-global.js': sha256(layout) } };
  const save = () => put('frontend/src/vendor/plantuml/provenance.json', JSON.stringify(provenance));
  save();
  const snapshot = () => Object.fromEntries(readdirSync(join(root, 'frontend/src/vendor/plantuml')).map(name => [name, sha256(readFileSync(join(root, 'frontend/src/vendor/plantuml', name)))]));
  const run = (...args) => spawnSync(process.execPath, ['scripts/sync-plantuml.mjs', ...args], { cwd: root, encoding: 'utf8' });
  return { root, put, provenance, save, snapshot, run };
}

test('current core layout profile can be checked without copying or building any asset', t => {
  const f = fixture(t), before = f.snapshot(), result = f.run('--check-layout');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no files changed/);
  assert.deepEqual(f.snapshot(), before);
});

test('vendor synchronization refuses a reviewed custom layout before overwriting its engine or bytes', t => {
  const f = fixture(t);
  const replacement = 'reviewed replacement layout';
  f.provenance.layout = { profile: 'reviewed-custom-layout', wrapper: 'Viz.js custom', graphviz: '16.1.0', expat: '2.11.0' };
  f.provenance.sha256['viz-global.js'] = sha256(replacement);
  f.put('frontend/src/vendor/plantuml/viz-global.js', replacement);
  f.save();
  const before = f.snapshot(), result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No PlantUML assets were copied/);
  assert.deepEqual(f.snapshot(), before);
});

test('changed npm layout bytes cannot silently replace the reviewed vendored copy', t => {
  const f = fixture(t);
  f.put('node_modules/@plantuml/core/viz-global.js', 'different npm bytes');
  const before = f.snapshot(), result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /layout provenance differs/);
  assert.deepEqual(f.snapshot(), before);
});

test('unrecorded vendored layout changes are preserved for review rather than silently reset', t => {
  const f = fixture(t);
  f.put('frontend/src/vendor/plantuml/viz-global.js', 'unrecorded custom change');
  const before = f.snapshot(), result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /layout provenance differs/);
  assert.deepEqual(f.snapshot(), before);
});

function customLayout(f) {
  const lockBytes=readFileSync(new URL('../scripts/plantuml-layout/sources.lock.json',import.meta.url));
  const lock=JSON.parse(lockBytes),replacement='reviewed current custom layout bytes';
  f.put('scripts/plantuml-layout/sources.lock.json',lockBytes);
  f.put('frontend/src/vendor/plantuml/viz-global.js',replacement);
  const proof={accepted:true,profile:lock.profile,sourceLockSha256:sha256(lockBytes),assetSha256:sha256(replacement),actualCompiledVersions:{graphviz:'16.1.0',expat:'2.11.0'}};
  const proofBytes=JSON.stringify(proof);
  f.put('frontend/src/vendor/plantuml/layout-build-proof.json',proofBytes);
  f.provenance.layout={profile:lock.profile,wrapper:'Viz.js 3.31.0',graphviz:'16.1.0',expat:'2.11.0',sourceLockSha256:sha256(lockBytes)};
  f.provenance.sha256['viz-global.js']=sha256(replacement);
  f.provenance.sha256['layout-build-proof.json']=sha256(proofBytes);
  f.save();return replacement;
}

test('current reviewed custom profile verifies without requiring the obsolete npm layout hash',t=>{
 const f=fixture(t);customLayout(f);const before=f.snapshot(),result=f.run('--check-layout');
 assert.equal(result.status,0,result.stderr);assert.deepEqual(f.snapshot(),before);
});

test('normal synchronization preserves the verified custom layout instead of copying npm core layout',t=>{
 const f=fixture(t),replacement=customLayout(f);
 for(const name of ['plantuml.js','themes.js','openiconic.js','LICENSE'])f.put('node_modules/@plantuml/core/'+name,'reviewed npm '+name);
 f.put('node_modules/@xmldom/xmldom/LICENSE','XML DOM license');
 f.put('node_modules/esbuild/index.js',"import {writeFileSync} from 'node:fs';export const version='0.28.1';export async function build(options){writeFileSync(options.outfile,'fixture XML DOM bundle')}");
 const result=f.run();assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/verified custom layout preserved/);
 assert.equal(readFileSync(join(f.root,'frontend/src/vendor/plantuml/viz-global.js'),'utf8'),replacement);
 assert.equal(readFileSync(join(f.root,'frontend/src/vendor/plantuml/plantuml.js'),'utf8'),'reviewed npm plantuml.js');
 const resultProvenance=JSON.parse(readFileSync(join(f.root,'frontend/src/vendor/plantuml/provenance.json')));assert.equal(resultProvenance.xmlDom.bundler,'esbuild 0.28.1');assert.equal(resultProvenance.sha256['xmldom.js'],sha256('fixture XML DOM bundle'));assert.equal(resultProvenance.sha256['viz-global.js'],sha256(replacement));
});

test('custom profile with altered build proof is refused before copying parser assets',t=>{
 const f=fixture(t);customLayout(f);
 f.put('frontend/src/vendor/plantuml/layout-build-proof.json','{"accepted":true}');
 const before=f.snapshot(),result=f.run();assert.notEqual(result.status,0);assert.match(result.stderr,/No PlantUML assets were copied/);assert.deepEqual(f.snapshot(),before);
});

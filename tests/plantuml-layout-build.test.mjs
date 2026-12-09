import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, mkdir, writeFile, readFile, copyFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';

const bundler=fileURLToPath(new URL('../scripts/plantuml-layout/bundle.mjs',import.meta.url));
const lockFile=new URL('../scripts/plantuml-layout/sources.lock.json',import.meta.url);

test('actual layout bundler exposes Viz to an ESM importer without shadowing native globalThis',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'analyst-layout-bundle-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const prepared=path.join(root,'prepared');await mkdir(path.join(prepared,'viz/packages/viz/src'),{recursive:true});
 await copyFile(lockFile,path.join(prepared,'sources.lock.json'));
 await writeFile(path.join(prepared,'package.json'),'{"type":"module"}');
 const backend=path.join(prepared,'backend.js');
 await writeFile(backend,"export default async function(){return {ccall(){if(globalThis.__layoutNativeSentinel!=='native')throw new Error('native globalThis was shadowed');return 'expat_2.11.0';}}}");
 await writeFile(path.join(prepared,'viz/packages/viz/src/viz.js'),"export default class Viz {constructor(module){this.module=module}get graphvizVersion(){return '16.1.0'}}");
 const output=path.join(root,'output');
 const built=spawnSync(process.execPath,[bundler,prepared,backend,output],{encoding:'utf8'});assert.equal(built.status,0,built.stderr);
 const moduleFile=path.join(root,'layout.mjs');await copyFile(path.join(output,'viz-global.js'),moduleFile);
 const code=`import assert from 'node:assert/strict';globalThis.__layoutNativeSentinel='native';const original=globalThis;await import(${JSON.stringify(pathToFileURL(moduleFile).href)});assert.equal(globalThis,original);assert.equal(typeof globalThis.Viz.instance,'function');assert.deepEqual((await globalThis.Viz.instance()).dependencyVersions,{graphviz:'16.1.0',expat:'2.11.0'});`;
 const imported=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8'});assert.equal(imported.status,0,imported.stderr);
 const metadata=JSON.parse(await readFile(path.join(output,'build-inputs.json')));assert.equal(metadata.profile,'analyst-viz-3.31-expat-2.11');
});

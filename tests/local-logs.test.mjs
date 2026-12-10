import test from 'node:test';
import assert from 'node:assert/strict';
import {redact,secretValues} from '../scripts/tail-local.mjs';
test('private known secrets and URI passwords are removed',()=>{
 const secrets=secretValues({database_url:'postgresql://person:ExactPass_123@localhost/db',accounts:[{password:'DemoPass_456'}]});
 const text=redact('postgresql://person:ExactPass_123@localhost/db DemoPass_456 password=unknown123 analyst_session=secretcookie',secrets);
 for(const value of ['ExactPass_123','DemoPass_456','unknown123','secretcookie'])assert.equal(text.includes(value),false);
 assert.ok(text.includes('[redacted]'));
});
test('terminal control characters and arbitrary credential URIs are scrubbed',()=>{
 assert.equal(redact('\u001b[31mhello\u0007'), 'hello');
 assert.equal(redact('redis://user:otherpass@127.0.0.1:7777/0'),'redis://[redacted]@127.0.0.1:7777/0');
});

import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,appendFileSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,spawnSync} from 'node:child_process';
function fixture(){
 const dir=realpathSync(mkdtempSync(path.join(tmpdir(),'local-log-test-')));mkdirSync(path.join(dir,'scripts'));mkdirSync(path.join(dir,'.local/runtime'),{recursive:true});
 writeFileSync(path.join(dir,'scripts/tail-local.mjs'),readFileSync(fileURLToPath(new URL('../scripts/tail-local.mjs',import.meta.url))));
 writeFileSync(path.join(dir,'.local/installation.json'),JSON.stringify({data_directory:path.join(dir,'data')}));
 writeFileSync(path.join(dir,'.local/demo-credentials.json'),JSON.stringify({password:'SyntheticBoundarySecret_123456789'}));
 return dir;
}
test('initial bounded tail discards incomplete credential line',()=>{
 const dir=fixture();try{
  const secret='SyntheticBoundarySecret_123456789',suffix=secret.slice(12);
  writeFileSync(path.join(dir,'.local/runtime/api.log'),'x'.repeat(140000)+secret+'x'.repeat(131072-suffix.length-7)+'\nREADY\n');
  const result=spawnSync(process.execPath,[path.join(dir,'scripts/tail-local.mjs'),'api','--once'],{encoding:'utf8'});
  assert.equal(result.status,0);assert.ok(result.stdout.includes('READY'));assert.equal(result.stdout.includes(suffix),false);assert.equal(result.stdout.includes(secret),false);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('follow skips oversized continuation and an initial partial line until newline',async()=>{
 const dir=fixture();const log=path.join(dir,'.local/runtime/api.log');writeFileSync(log,'initial-partial-SyntheticBoundary');
 const child=spawn(process.execPath,[path.join(dir,'scripts/tail-local.mjs'),'api','--lines','0']);let output='';child.stdout.on('data',d=>output+=d);
 try{
  for(let i=0;i<50&&!output.includes('Following local logs;');i++)await new Promise(resolve=>setTimeout(resolve,200));
  assert.ok(output.includes('Following local logs;'), 'log follower must finish its initial offset before appending');
  appendFileSync(log,'Secret_123456789\n'+'X'.repeat(196608)+'SyntheticBoundarySecret_123456789\nСигнал ✓\n');
  for(let i=0;i<30&&!output.includes('Сигнал ✓');i++)await new Promise(resolve=>setTimeout(resolve,200));
  assert.ok(output.includes('Сигнал ✓'));assert.equal(output.includes('Secret_123456789'),false);assert.ok(output.includes('oversized'));
 }finally{if(child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));}rmSync(dir,{recursive:true,force:true});}
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {installTelemetry,telemetryPath,traceIds} from '../frontend/src/telemetry.js';

test('diagnostic paths remove queries, identities and unknown segments',()=>{
 assert.equal(telemetryPath('/api/account/me'),'/api/account/me');
 assert.equal(telemetryPath('/api/learning/works/name@example.test'),'/api/learning/works/:id');
 assert.equal(telemetryPath('/api/account/login?password=SECRET'),'/api/:unknown');
 assert.equal(telemetryPath('/learning.html'),'/learning');
 assert.match(traceIds(webcrypto).traceparent,/^00-(?!0{32})[a-f0-9]{32}-(?!0{16})[a-f0-9]{16}-01$/);
});

test('real fetch spans preserve API semantics, exclude S3 and never export sensitive strings',async()=>{
 const events=new Map(),calls=[],batches=[];const secret='PRIVATE-password-email@example.test-body';
 const failure=new TypeError(secret);
 const native=async(input,init)=>{
  calls.push({input,init});
  if(input==='/api/telemetry/config')return new Response('{"enabled":true}');
  if(input==='/api/telemetry/traces'){batches.push(JSON.parse(init.body));return new Response('{}');}
  if(String(input).includes('/fail'))throw failure;
  return new Response('{}',{status:200});
 };
 const win={location:{protocol:'http:',origin:'http://127.0.0.1:8088',pathname:'/learning',href:'http://127.0.0.1:8088/learning?'+secret},performance:{timeOrigin:Date.now()-3},crypto:webcrypto,fetch:native,
  addEventListener:(key,fn)=>events.set(key,fn),removeEventListener:key=>events.delete(key),setInterval:()=>1,clearInterval:()=>{}};
 const installed=await installTelemetry(win);
 const controller=new AbortController();const body=JSON.stringify({password:secret});
 const response=await win.fetch('/api/account/login?'+secret,{method:'POST',credentials:'same-origin',headers:{Authorization:'Bearer '+secret},body,signal:controller.signal});
 assert.equal(response.status,200);
 const api=calls.find(c=>String(c.input).startsWith('/api/account/login'));
 assert.equal(api.init.body,body);assert.equal(api.init.signal,controller.signal);assert.equal(api.init.headers.get('authorization'),'Bearer '+secret);
 assert.match(api.init.headers.get('traceparent'),/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/);
 const s3Init={method:'POST',body:secret};await win.fetch('http://127.0.0.1:9028/upload?signature='+secret,s3Init);
 assert.equal(calls.find(c=>String(c.input).includes(':9028')).init,s3Init);
 await assert.rejects(win.fetch('/api/fail'),error=>error===failure);
 events.get('error')({error:new TypeError(secret)});
 await installed.flush();
 const serialized=JSON.stringify(batches);
 assert.equal(serialized.includes(secret),false);assert.equal(serialized.includes('Authorization'),false);assert.equal(serialized.includes('stack'),false);
 assert.equal(batches.flatMap(b=>b.events).filter(e=>e.kind==='fetch').length,2);
 assert.equal(batches.flatMap(b=>b.events).some(e=>e.kind==='navigation'),true);
 assert.equal(batches.flatMap(b=>b.events).some(e=>e.errorType==='network'),true);
 installed.dispose();
});

test('disabled diagnostics do not wrap fetch or add diagnostic side effects',async()=>{
 const native=async()=>new Response('{"enabled":false}');
 const win={location:{protocol:'http:'},crypto:webcrypto,fetch:native};
 await installTelemetry(win);assert.equal(win.fetch,native);
});

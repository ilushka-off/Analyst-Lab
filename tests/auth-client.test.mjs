import test from 'node:test';
import assert from 'node:assert/strict';
import {createAuthTransport} from '../frontend/src/auth-client.js';
const A={id:'11111111-1111-4111-8111-111111111111',role:'teacher',name:'A'},B={id:'22222222-2222-4222-8222-222222222222',role:'admin',name:'B'};
const token=user=>'al_access_'+(user.id===A.id?'a':'b').repeat(43);
const dto=user=>({user,accessToken:token(user),tokenType:'Bearer',expiresIn:900,expiresAt:Date.now()+900000});
const reply=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};

test('parallel protected reads share refresh and genuinely use account Bearer',async()=>{
 const ready=deferred();let refreshes=0;const calls=[];
 const client=createAuthTransport({fetcher:async(path,init)=>{
  if(path==='/api/account/refresh'){refreshes++;await ready.promise;return reply(dto(A));}
  calls.push(init);return reply({user:A});
 }});
 const reads=Array.from({length:6},()=>client.fetch('/api/account/me'));
 ready.resolve();await Promise.all(reads);
 assert.equal(refreshes,1);assert.equal(calls.length,6);
 assert.ok(calls.every(c=>c.headers.get('Authorization')==='Bearer '+token(A)));
});

test('anonymous cookie-less requests cannot silently fall back to protected JSON',async()=>{
 const paths=[];const client=createAuthTransport({fetcher:async(path)=>{paths.push(path);return reply({},401);}});
 await assert.rejects(client.fetch('/api/learning'),error=>error.status===401);
 assert.deepEqual(paths,['/api/account/refresh']);assert.deepEqual(await client.account(),{user:null});
});

test('anonymous guest capability stays compatible; staff receives account plus explicit capability headers',async()=>{
 const cap='c'.repeat(43),calls=[];
 const anonymous=createAuthTransport({fetcher:async(path,init)=>{if(path==='/api/account/refresh')return reply({},401);calls.push(init);return reply({});}});
 await anonymous.fetch('/api/interviews/room',{headers:{Authorization:'Bearer '+cap}});
 assert.equal(calls.pop().headers.get('Authorization'),'Bearer '+cap);
 const staff=createAuthTransport({fetcher:async(path,init)=>{if(path==='/api/account/refresh')return reply(dto(A));calls.push(init);return reply({});}});
 await staff.fetch('/api/interviews/room',{headers:{Authorization:'Bearer '+cap}});
 let sent=calls.pop();assert.equal(sent.headers.get('Authorization'),'Bearer '+token(A));assert.equal(sent.headers.get('X-Interview-Access'),cap);
 await staff.fetch('/api/live/rooms/room',{headers:{Authorization:'Bearer '+cap}});
 sent=calls.pop();assert.equal(sent.headers.get('X-Live-Access'),cap);
});

test('actor-changing refresh never sends an old draft to the new account until the UI acknowledges it',async()=>{
 let actor=A,clock=1000;const writes=[];
 const client=createAuthTransport({now:()=>clock,fetcher:async(path,init)=>{if(path==='/api/account/refresh')return reply(dto(actor));if(path==='/api/account/me')return reply({user:actor});writes.push(init);return reply({});}});
 await client.account();actor=B;clock+=880000;
 const body='{"draft":"still belongs to A"}';
 await assert.rejects(client.fetch('/api/learning',{method:'PUT',body}),error=>error.status===409&&error.body.code==='AUTH_ACTOR_CHANGED');
 assert.equal(writes.length,0);assert.equal((await client.account()).user.id,B.id);
 await assert.rejects(client.fetch('/api/learning',{method:'PUT',body}),error=>error.status===409);
 client.acknowledge(B);await client.fetch('/api/learning',{method:'PUT',body});
 assert.equal(writes.length,1);assert.equal(writes[0].body,body);
});

test('network failure preserves identity and draft; explicit retry sends the unchanged body once',async()=>{
 let offline=false,clock=1000;const writes=[],notices=[];
 const client=createAuthTransport({now:()=>clock,onChange:()=>notices.push('changed'),fetcher:async(path,init)=>{if(path==='/api/account/refresh'){if(offline)throw new TypeError('offline');return reply(dto(A));}if(path==='/api/account/me')return reply({user:A});writes.push(init);return reply({});}});
 await client.account();clock+=880000;offline=true;const body='{"draft":"unsent"}';
 await assert.rejects(client.fetch('/api/learning',{method:'PUT',body}),error=>!error.status);
 assert.equal(writes.length,0);assert.equal(notices.length,0);
 offline=false;await client.fetch('/api/learning',{method:'PUT',body});assert.equal(writes.length,1);assert.equal(writes[0].body,body);
});

test('delayed obsolete refresh cannot overwrite a subsequent explicit login',async()=>{
 const old=deferred();let delayed=false;
 const client=createAuthTransport({fetcher:async(path,init)=>{
  if(path==='/api/account/login')return reply(dto(JSON.parse(init.body).who==='B'?B:A));
  if(path==='/api/account/refresh'){if(delayed){await old.promise;return reply(dto(A));}return reply(dto(A));}
  const isB=init.headers.get('Authorization')==='Bearer '+token(B);return reply({user:isB?B:A});
 }});
 await client.fetch('/api/account/login',{method:'POST',body:'{"who":"A"}'});delayed=true;
 const pending=client.refresh(true);await client.fetch('/api/account/login',{method:'POST',body:'{"who":"B"}'});
 old.resolve();await assert.rejects(pending,error=>error.status===409);
 assert.equal((await client.account()).user.id,B.id);
});

test('logout completion is serialized before a new login and notices never contain access tokens',async()=>{
 const logout=deferred(),calls=[],messages=[];const channel={postMessage:value=>messages.push(value)};
 const client=createAuthTransport({channel,fetcher:async(path,init)=>{
  calls.push(path);
  if(path==='/api/account/login')return reply(dto(JSON.parse(init.body).who==='B'?B:A));
  if(path==='/api/account/logout'){await logout.promise;return reply({user:null});}
  if(path==='/api/account/refresh')return reply(dto(A));
  return reply({user:B});
 }});
 await client.fetch('/api/account/login',{method:'POST',body:'{"who":"A"}'});
 const exit=client.fetch('/api/account/logout',{method:'POST',body:'{}'});
 const login=client.fetch('/api/account/login',{method:'POST',body:'{"who":"B"}'});
 await new Promise(resolve=>setTimeout(resolve,0));assert.equal(calls.filter(p=>p.endsWith('/login')).length,1);
 logout.resolve();await Promise.all([exit,login]);assert.equal((await client.account()).user.id,B.id);
 assert.ok(messages.length>=3);assert.ok(messages.every(m=>JSON.stringify(m)==='{"type":"changed"}'));
});

test('a 401 refresh may retry the same actor but must never retarget a write after cookie identity changes',async()=>{
 let actor=A,first=true;const writes=[];
 const client=createAuthTransport({fetcher:async(path,init)=>{
  if(path==='/api/account/refresh')return reply(dto(actor));
  if(path==='/api/account/me')return reply({user:actor});
  writes.push(init);if(first){first=false;actor=B;return reply({},401);}return reply({});
 }});
 await client.account();await assert.rejects(client.fetch('/api/learning',{method:'POST',body:'unchanged'}),error=>error.status===409);
 assert.equal(writes.length,1);assert.equal(writes[0].headers.get('Authorization'),'Bearer '+token(A));
});

test('signed cross-origin storage upload is passed through untouched without refresh',async()=>{
 const calls=[];const client=createAuthTransport({fetcher:async(...args)=>{calls.push(args);return reply({});}});
 const init={method:'POST',credentials:'omit',body:'signed-storage-body'};
 await client.fetch('http://127.0.0.1:9028/upload?signature=private',init);
 assert.equal(calls.length,1);assert.equal(calls[0][1],init);
});
test('explicit logout clears an expired session but a network failure is not reported as successful',async()=>{
 const calls=[];let expired=false,offline=false;
 const client=createAuthTransport({fetcher:async(path,init)=>{
  calls.push(path);
  if(path==='/api/account/refresh')return expired?reply({},401):reply(dto(A));
  if(path==='/api/account/logout'){if(offline)throw new TypeError('network');return reply({user:null});}
  return reply({user:A});
 }});
 await client.account();offline=true;
 await assert.rejects(client.fetch('/api/account/logout',{method:'POST',body:'{}'}),TypeError);
 assert.equal((await client.account()).user.id,A.id);
 offline=false;expired=true;
 const response=await client.fetch('/api/account/logout',{method:'POST',body:'{}'});
 assert.equal(response.status,200);assert.equal(calls.filter(p=>p.endsWith('/logout')).length,2);
 assert.deepEqual(await client.account(),{user:null});
});
test('a late account response from A cannot replace or acknowledge a newer login B',async()=>{
 const ready=deferred();let delayed=true;
 const client=createAuthTransport({fetcher:async(path,init)=>{
  if(path==='/api/account/refresh')return reply(dto(A));
  if(path==='/api/account/login')return reply(dto(B));
  if(delayed){await ready.promise;return reply({user:A});}return reply({user:B});
 }});
 const pending=client.account();await new Promise(resolve=>setTimeout(resolve,0));
 await client.fetch('/api/account/login',{method:'POST',body:'{}'});ready.resolve();
 await assert.rejects(pending,error=>error.status===409);delayed=false;
 assert.equal((await client.account()).user.id,B.id);
});
test('account bootstrap forwards cancellation and refuses a late response even if a transport ignores abort',async()=>{
 const ready=deferred(),controller=new AbortController();let signal;
 const client=createAuthTransport({fetcher:async(path,init)=>{
  if(path==='/api/account/refresh')return reply(dto(A));
  signal=init.signal;await ready.promise;return reply({user:A});
 }});
 const pending=client.account({signal:controller.signal});await new Promise(resolve=>setTimeout(resolve,0));
 controller.abort();ready.resolve();await assert.rejects(pending,error=>error.name==='AbortError');assert.equal(signal,controller.signal);
});
test('explicit actor metadata still fences a write after the UI globally acknowledges another user',async()=>{
 let actor=A;const writes=[];
 const client=createAuthTransport({fetcher:async(path,init)=>{
  if(path==='/api/account/refresh')return reply(dto(actor));
  if(path==='/api/account/login')return reply(dto(actor));
  if(init.method==='PUT')writes.push(init);return reply({user:actor});
 }});
 await client.account();actor=B;await client.fetch('/api/account/login',{method:'POST',body:'{}'});client.acknowledge(B);
 await assert.rejects(client.fetch('/api/learning',{method:'PUT',body:'kept A draft'},{expectedActorId:A.id}),error=>error.status===409);
 assert.equal(writes.length,0);
});

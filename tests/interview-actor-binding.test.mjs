import test from 'node:test';
import assert from 'node:assert/strict';
import {InterviewClient} from '../frontend/src/interview-client.js';
import {authFetch,acknowledgeAccount} from '../frontend/src/auth-client.js';
const A={id:'11111111-1111-4111-8111-111111111111',role:'teacher'},B={id:'22222222-2222-4222-8222-222222222222',role:'admin'};
const access=user=>'al_access_'+(user===A?'a':'b').repeat(43);
const session=user=>({user,accessToken:access(user),tokenType:'Bearer',expiresIn:900,expiresAt:Date.now()+900000});
const id='deadbeef-1111-2222-3333-0123456789ab',cap='c'.repeat(43);
function room(bound){return {id,role:'observer',revision:1,serverNow:Date.now(),accountBound:bound,...(bound?{accountUserId:A.id}:{}),assessment:{note:'unchanged'},config:{stages:[]},state:{stages:{}}};}

for(const bound of [false,true])test(`old ${bound?'account-bound':'guest observer'} intent never retargets after login B and global acknowledgement`,async t=>{
 const calls=[];let actor=A;const previous=globalThis.fetch;
 globalThis.fetch=async(path,init)=>{
  if(path==='/api/account/login')return Response.json(session(actor));
  if(path==='/api/account/refresh')return Response.json(session(actor));
  if(init.method==='PUT'){calls.push({body:init.body,authorization:init.headers.get('Authorization')});return Response.json(room(bound));}
  return Response.json({...room(bound),...(bound?{accountUserId:actor.id}:{})});
 };
 let invalidated=0;
 const client=new InterviewClient({id,token:cap,onIdentityChange:()=>invalidated++});
 t.after(()=>{client.close();globalThis.fetch=previous;});
 await authFetch('/api/account/login',{method:'POST',body:'{}'});acknowledgeAccount(A);
 await client.load();assert.equal(client.authActorId,A.id,'response metadata must bind guest observer too');
 let release;client.queue=new Promise(resolve=>{release=resolve;});
 const draft={note:'typed as A'};const pending=client.mutate('assessment',{assessment:draft});
 actor=B;await authFetch('/api/account/login',{method:'POST',body:'{}'});acknowledgeAccount(B);release();
 await assert.rejects(pending,error=>error.status===409&&error.body.code==='AUTH_ACTOR_CHANGED');
 assert.equal(calls.length,0);assert.deepEqual(draft,{note:'typed as A'});assert.equal(client.room.assessment.note,'unchanged');
 await assert.rejects(client.refresh(),/Учётная запись/);assert.equal(invalidated,1);
 assert.equal(calls.length,0,'a read-only poll must not replay the old mutation');
});

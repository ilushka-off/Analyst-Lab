import test from 'node:test';
import assert from 'node:assert/strict';
import { statisticsQuery, retainStatisticsChoice, requestStatistics } from '../frontend/src/learning-statistics.js';

test('statistics pagination preserves applied role-scoped filters and inclusive calendar dates',()=>{
 const p=statisticsQuery({groupBy:'course',studentId:'student-id',courseId:'course-id',groupId:'group-id',from:'2026-12-01',to:'2026-12-08',status:'accepted'},50);
 assert.equal(p.get('studentId'),'student-id');assert.equal(p.get('courseId'),'course-id');assert.equal(p.get('from'),'2026-12-01');assert.equal(p.get('to'),'2026-12-08');assert.equal(p.get('status'),'accepted');assert.equal(p.get('offset'),'50');assert.equal(p.get('limit'),'50');
});
test('blank statistics filters do not become invented all-status or null identifiers',()=>{
 const p=statisticsQuery({groupBy:'student',studentId:'',courseId:'',from:'',to:'',status:'',untrusted:'never-forward'});
 assert.deepEqual([...p.keys()],['groupBy','limit','offset']);
});
test('filter values remain single encoded values instead of injecting extra query parameters',()=>{
 const p=statisticsQuery({studentId:'name&courseId=another',domainId:'Книги + заказы'});
 assert.equal(p.get('studentId'),'name&courseId=another');assert.equal(p.get('courseId'),null);assert.equal(p.get('domainId'),'Книги + заказы');
});
test('searching another filter keeps the selected scoped choice without fabricating a missing label',()=>{
 const next=[{id:'course-b',title:'Курс Б'}];
 assert.deepEqual(retainStatisticsChoice(next,'course-a','Курс А'),[{id:'course-a',title:'Курс А'},...next]);
 assert.equal(retainStatisticsChoice(next,'course-b','Old title'),next);
 assert.equal(retainStatisticsChoice(next,'course-a',undefined),next);
 assert.equal(retainStatisticsChoice(next,'','Все курсы'),next);
 assert.deepEqual(next,[{id:'course-b',title:'Курс Б'}]);
});
test('a delayed identity check cannot retarget statistics to the account that replaced the cookie',async()=>{
 let finishCheck, cookieActor='actor-a', called=0;
 const pending=requestStatistics('/api/learning/statistics?groupBy=student',{
  actorId:'actor-a',verifyIdentity:()=>new Promise(resolve=>{finishCheck=resolve;}),
  request:async(path)=>{
   called++;
   assert.equal(new URL(path,'http://local').searchParams.get('expectedActorId'),'actor-a');
   assert.equal(new URL(path,'http://local').searchParams.get('groupBy'),'student');
   if(cookieActor!=='actor-a')throw Object.assign(new Error('Actor changed'),{status:403});
   return {rows:[{label:'Only actor A'}]};
  }
 });
 assert.equal(called,0);cookieActor='actor-b';finishCheck();
 await assert.rejects(pending,error=>error.status===403);assert.equal(called,1);
});
test('network failure remains an ordinary read error and does not become an account invalidation',async()=>{
 const failure=new TypeError('offline');
 await assert.rejects(requestStatistics('/api/learning/statistics/options',{actorId:'actor-a',verifyIdentity:async()=>{},request:async()=>{throw failure;}}),error=>error===failure&&!error.status);
});

/** Independent AL-005 submission and review acceptance; secrets remain in memory. */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {MODULES,buildExercise} from '../frontend/src/assessment-catalog.js';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const primaryRoot='/Users/ilyagorbunov/Documents/ChatGPT/Analyst Lab/interview-labs-v2.3.0';
const base=process.env.QA_BASE||'http://localhost:8085';
assert(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(base),'Only localhost is permitted');
const primary=new URL(base).port==='8080';
const modes=(process.env.QA_MODES||(primary?'readonly':'workflow')).split(',');
assert(modes.every(m=>['workflow','readonly'].includes(m)));
assert(!primary||modes.every(m=>m==='readonly'),'The main deployment is read-only');
const playwrightPath=process.env.QA_PLAYWRIGHT_MODULE||path.join(os.homedir(),'Library/Application Support/Analyst Lab/qa-browser/node_modules/playwright/index.mjs');
const {chromium}=await import(pathToFileURL(playwrightPath));
const privateSpec=await fs.readFile(process.env.QA_PRIVATE_SPEC||path.join(primaryRoot,'.local/spec/analyst-lab-local-spec.md'),'utf8');
const password=privateSpec.match(/Local-QA-only-[A-Za-z0-9_!.-]+/)?.[0];
assert(password,'Private QA credentials must exist');
const evidenceRoot=path.resolve(process.env.QA_EVIDENCE_ROOT||path.join(root,'.sites-runtime/al005-qa/browser'));
await fs.mkdir(evidenceRoot,{recursive:true});
const output=await fs.mkdtemp(path.join(evidenceRoot,'attempt-'));
const report={date:new Date().toISOString(),base,modes,checks:[],failures:[],captures:[],pageErrors:[],httpErrors:[],blockedWrites:[],measurements:[]};
const expectedFailures=new Set();
const sanitize=s=>String(s).split(password).join('[REDACTED]').replace(/#access=[^\s]+/g,'#access=REDACTED').replace(/Bearer\s+[A-Za-z0-9._-]+/g,'Bearer REDACTED').replace(/\S+@analyst\.local/g,'[account]');
const cleanURL=s=>{try{const u=new URL(s);return u.origin+u.pathname;}catch{return '';}};
const browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--disable-background-networking']});
report.browserVersion=browser.version();
const cookies=new Map();
async function check(name,run){try{await run();report.checks.push(name);console.log('PASS',name);}catch(e){const message=sanitize(e.message).slice(0,2000);report.failures.push({name,message});console.log('FAIL',name,message.split('\n')[0]);await fs.writeFile(path.join(output,'report.json'),JSON.stringify(report,null,2));if(process.env.QA_FAIL_FAST==='1')throw new Error(message);}}
async function context(role,{width=1440,zoom=1}={}){
 const c=await browser.newContext({viewport:{width:Math.round(width/zoom),height:Math.round(1000/zoom)},deviceScaleFactor:zoom,colorScheme:'light',reducedMotion:'reduce'});
 if(cookies.has(role))await c.addCookies(cookies.get(role));
 if(primary)await c.route('**/api/**',route=>{const r=route.request(),u=new URL(r.url());if(['GET','HEAD','OPTIONS'].includes(r.method())||r.method()==='POST'&&['/api/account/login','/api/account/logout'].includes(u.pathname))return route.continue();report.blockedWrites.push({method:r.method(),path:u.pathname});return route.abort();});
 c.on('page',p=>{p.setDefaultTimeout(20000);p.on('dialog',d=>d.accept());p.on('pageerror',e=>report.pageErrors.push({page:cleanURL(p.url()),message:sanitize(e.message)}));p.on('response',r=>{if(r.status()>=500&&!expectedFailures.has(r.request().method()+' '+cleanURL(r.url())))report.httpErrors.push({page:cleanURL(r.url()),status:r.status()});});});
 return c;
}
async function login(c,role){const p=await c.newPage();await p.goto(base+'/learning');await p.waitForFunction(()=>!document.getElementById('authView').hidden||!document.getElementById('learningView').hidden);if(await p.locator('#authView').isVisible()){await p.locator('#loginEmail').fill(role+'.qa@analyst.local');await p.locator('#loginPassword').fill(password);await p.locator('#loginForm button[type=submit]').click();}await p.locator('#learningView').waitFor({state:'visible'});await p.waitForFunction(()=>!document.getElementById('pageStatus').textContent.trim());cookies.set(role,await c.cookies());return p;}
async function request(c,endpoint,{method='GET',body,status,origin=base,headers={}}={}){assert(!primary||['GET','HEAD','OPTIONS'].includes(method),'Main helper is read-only');const r=await c.request.fetch(base+endpoint,{method,headers:{...(origin===null?{}:{Origin:origin}),...headers},...(body===undefined?{}:{data:body})});if(status!==undefined)assert.equal(r.status(),status,endpoint);return r;}
async function data(c,endpoint,options={}){const r=await request(c,endpoint,options);assert(r.ok(),endpoint+' returned '+r.status());return r.json();}
async function theme(p,color){await p.locator('[data-theme-control]').first().selectOption(color);await p.waitForFunction(c=>document.documentElement.dataset.theme===c,color);}
async function capture(p,name,{color='light',width=1440,zoom=1}={}){await theme(p,color);await p.evaluate(async()=>{scrollTo(0,0);await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));});const dimensions=await p.evaluate(()=>({viewport:innerWidth,root:document.documentElement.scrollWidth,body:document.body.scrollWidth,build:document.querySelector('script[src*="/assets/"]')?.src.match(/\/assets\/([^/]+)\//)?.[1]||null}));assert(dimensions.root<=dimensions.viewport+1&&dimensions.body<=dimensions.viewport+1,name+' horizontal overflow '+JSON.stringify(dimensions));const filename=`${name}-${width}-${zoom*100}-${color}.png`;await p.screenshot({path:path.join(output,filename),fullPage:true,animations:'disabled',mask:[p.locator('#accountSummary'),p.locator('.learning-user-card p, .learning-user-card strong, .learning-run-card p'),p.getByText(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i),p.locator('input[readonly][id$=Url]'),p.locator('.work-review-event small,.work-review-queue-item small,.work-review-last-feedback small')]});report.captures.push({filename,...dimensions,width,zoom,color});}
async function until(run,label,timeout=25000){const started=Date.now();while(Date.now()-started<timeout){if(await run())return;await new Promise(r=>setTimeout(r,150));}throw new Error('Timed out: '+label);}
const reviewPath=id=>'/api/learning/works/'+id;
const roomPath=id=>'/api/interviews/'+id;
async function status(c,id){return (await data(c,reviewPath(id)+'/review')).review;}
async function openRoom(p,id){await p.goto(base+'/interview?'+new URLSearchParams({room:id,account:'1'}));await p.locator('#roomView').waitFor({state:'visible'});await p.frameLocator('#stageFrame').locator('#labSource').waitFor({state:'visible'});}
async function editable(p){return p.frameLocator('#stageFrame').locator('#labSource').isEditable();}
async function saved(c,id,text){await until(async()=>JSON.stringify((await data(c,roomPath(id))).state).includes(text),'acknowledged answer '+text);}
async function selectReview(p,id){await p.goto(base+'/learning#reviews');const row=p.locator('[data-review-run="'+id+'"]');await row.waitFor();await row.click();await until(()=>p.locator('#reviewDetail').getAttribute('data-review-state').then(Boolean),'review detail loaded');}
async function workflow(){
 assert(!primary,'Workflow fixtures must never run against the main deployment');
 const student=await context('student'),s=await login(student,'student'),teacher=await context('teacher'),t=await login(teacher,'teacher');
 const fixture='AL005_UI_'+Date.now();let work,firstId,firstHref;
 let answerA=fixture+' answer A: identify missing FK, explain the transaction boundary.';
 const answerB=fixture+' answer B: corrected FK and explicit transaction isolation.';
 const returnText='AL005_RETURN: Уточните ограничения и обработку ошибок.';
 const publicText='AL005_COMMENT <img src=x onerror="window.__al005_xss=1"> — поясните допущения';
 try{
 await check('create an isolated assigned homework and prepare a real editor answer',async()=>{
  const lesson=(await data(teacher,'/api/learning/lessons',{method:'POST',body:{title:fixture,body:'QA lifecycle fixture; isolated preview only.',published:true,homework:[{title:fixture+' debug',description:'Исследуйте диагностические материалы и объясните исправление.',lab:'debug',domainId:'warehouse',level:'middle',minutes:5,exerciseId:'debug-warehouse-middle'}]}})).lesson;
  work=await data(student,'/api/learning/homework/'+lesson.homework[0].id+'/start',{method:'POST',body:{}});
  await openRoom(s,work.id);await s.locator('#startStage').click();await until(()=>editable(s),'editor writable after starting');await s.frameLocator('#stageFrame').locator('#labSource').fill(answerA);await saved(student,work.id,answerA);
  const observed=await data(teacher,roomPath(work.id));await data(teacher,roomPath(work.id),{method:'PUT',body:{action:'assessment',revision:observed.revision,mutationId:crypto.randomUUID(),assessment:{stages:{[observed.config.stages[0].id]:{scores:{},notes:'AL005_PRIVATE_ASSESSOR_ONLY'}}}}});
  await s.locator('#workSubmission [data-submit-comment]').fill('AL005 version A: проверьте границы транзакции.');
  await s.waitForTimeout(2800);assert((await s.locator('#workSubmission [data-submit-comment]').inputValue()).includes('version A'),'Polling must retain the submit comment');
 });
 if(!work)return;
 await check('account lookup failure and rejected autosave preserve an unsent editor tail before submit',async()=>{
  const me='**/api/account/me',save='**'+roomPath(work.id),submitUrl=base+reviewPath(work.id)+'/submit';let posts=0;
  const observe=request=>{if(request.method()==='POST'&&request.url()===submitUrl)posts++;};s.on('request',observe);
  expectedFailures.add('PUT '+base+roomPath(work.id));(report.expectedFaults ||= []).push('Aborted account lookup plus deliberately rejected autosave PUT503; unsent tail retained');
  await s.route(me,route=>route.abort('failed'));await s.route(save,route=>route.request().method()==='PUT'?route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'AL005_QA_SAVE_TEMPORARY_ERROR'})}):route.continue());
  answerA+='\nAL005_UNACKNOWLEDGED_NETWORK_TAIL';
  try {
   await s.frameLocator('#stageFrame').locator('#labSource').fill(answerA);await s.locator('#workSubmission [data-submit-comment]').fill('AL005 version A: UNACKNOWLEDGED_NETWORK_NOTE');
   await s.bringToFront();await s.evaluate(()=>window.dispatchEvent(new Event('focus')));await s.waitForTimeout(2800);
   assert.equal((await s.frameLocator('#stageFrame').locator('#labSource').inputValue()).trimEnd(),answerA);assert((await s.locator('#workSubmission [data-submit-comment]').inputValue()).includes('UNACKNOWLEDGED_NETWORK_NOTE'));
   await s.locator('#workSubmission [data-submit-work]').click();await s.locator('#workSubmission [role=alert]:visible').first().waitFor({state:'visible'});
   assert.equal((await s.frameLocator('#stageFrame').locator('#labSource').inputValue()).trimEnd(),answerA);assert.equal(posts,0,'Identity verification must fail before posting a submission');assert.equal((await status(student,work.id)).status,'draft');
  } finally {await s.unroute(me);await s.unroute(save);expectedFailures.delete('PUT '+base+roomPath(work.id));s.off('request',observe);}
 });
 await check('a failed submit preserves the draft and comment without silently submitting',async()=>{
  const matcher='**'+reviewPath(work.id)+'/submit';expectedFailures.add('POST '+base+reviewPath(work.id)+'/submit');(report.expectedFaults ||= []).push('One deliberately injected submit HTTP503, verified draft retention');await s.route(matcher,route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'AL005_QA_TEMPORARY_ERROR'})}));
  await s.locator('#workSubmission [data-submit-work]').click();await s.locator('#workSubmission [role=alert]').filter({hasText:'AL005_QA_TEMPORARY_ERROR'}).waitFor();
  assert.equal((await s.frameLocator('#stageFrame').locator('#labSource').inputValue()).trimEnd(),answerA);assert((await s.locator('#workSubmission [data-submit-comment]').inputValue()).includes('version A'));
  assert.equal((await status(student,work.id)).status,'draft');await s.unroute(matcher);expectedFailures.delete('POST '+base+reviewPath(work.id)+'/submit');
 });
 await check('the student submits an acknowledged answer and the editor becomes read-only',async()=>{
  await s.locator('#workSubmission [data-submit-work]').click();await until(async()=>(await status(student,work.id)).status==='submitted','submitted version A');
  firstId=(await status(student,work.id)).latestSubmissionId;await until(async()=>!(await editable(s)),'editor locked after submit');
  await s.locator('#workSubmission[data-review-state=submitted]').waitFor();firstHref=await s.locator('[data-submission-id="'+firstId+'"] [data-submission-snapshot]').getAttribute('href');assert(firstHref?.includes(firstId));
  await capture(s,'student-submitted-A',{color:'dark'});
 });
 await check('assigned teacher sees the review queue, adds inert public feedback, and returns with a time budget',async()=>{
  await selectReview(t,work.id);await t.locator('#reviewDetail [data-review-comment]').fill(publicText);
  const matcher='**'+reviewPath(work.id)+'/reviews';expectedFailures.add('POST '+base+reviewPath(work.id)+'/reviews');report.expectedFaults.push('One deliberately injected teacher-comment HTTP503, verified text retention');
  await t.route(matcher,route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'AL005_QA_REVIEW_TEMPORARY_ERROR'})}));
  try { await t.locator('#reviewDetail [data-review-decision=comment]').click();await t.locator('#reviewDetail [role=alert]').filter({hasText:'AL005_QA_REVIEW_TEMPORARY_ERROR'}).waitFor();assert.equal(await t.locator('#reviewDetail [data-review-comment]').inputValue(),publicText); }
  finally {await t.unroute(matcher);expectedFailures.delete('POST '+base+reviewPath(work.id)+'/reviews');}
  await t.locator('#reviewDetail [data-review-decision=comment]').click();
  await until(async()=>(await data(student,reviewPath(work.id)+'/review')).comments.some(c=>c.text===publicText),'public feedback saved');
  assert.equal(await t.evaluate(()=>window.__al005_xss),undefined);
  await t.locator('#reviewDetail [data-review-comment]').fill(returnText);await t.waitForTimeout(2800);assert.equal(await t.locator('#reviewDetail [data-review-comment]').inputValue(),returnText,'Polling must retain teacher feedback');await t.locator('#reviewDetail [data-correction-minutes]').fill('2');
  await t.locator('#reviewDetail [data-review-decision=changes_requested]').click();await until(async()=>(await status(student,work.id)).status==='changes_requested','teacher return');
  await capture(t,'teacher-returned-A',{color:'light'});
 });
 await check('rework preserves the previous answer and waits for an explicit new start',async()=>{
  await s.locator('#workSubmission[data-review-state=changes_requested]').waitFor();await s.locator('#workSubmission').getByText(returnText,{exact:true}).first().waitFor();
  await until(async()=>(await s.frameLocator('#stageFrame').locator('#labSource').inputValue()).trimEnd()===answerA,'old answer retained after return');
  assert.equal(await editable(s),false);assert.equal(await s.evaluate(()=>window.__al005_xss),undefined);
  const room=await data(student,roomPath(work.id)),stage=room.config.stages[0],state=room.state.stages[stage.id];assert.equal(state.startedAt,null);assert.equal(state.attempt,2);assert.equal(stage.minutes,2);
  await capture(s,'student-awaiting-rework-start',{color:'light'});await s.locator('#startStage').click();await until(()=>editable(s),'new correction attempt writable');await s.frameLocator('#stageFrame').locator('#labSource').fill(answerB);await saved(student,work.id,answerB);
  await openRoom(t,work.id);await t.locator('#workSubmission [data-review-comment]').fill('AL005_STALE_FOR_A: feedback drafted for the previous submission.');
 });
 await check('resubmission creates a distinct immutable version while the first answer remains readable',async()=>{
  await s.locator('#workSubmission [data-submit-comment]').fill('AL005 version B: ограничения уточнены.');await s.locator('#workSubmission [data-submit-work]').click();
  await until(async()=>{const state=await status(student,work.id);return state.status==='submitted'&&state.attemptCount===2;},'resubmitted version B');
  const old=await data(student,reviewPath(work.id)+'/submissions/'+firstId);assert(Object.values(old.session.state.stages).some(stage=>stage.artifact?.source?.includes(answerA)));assert(!Object.values(old.session.state.stages).some(stage=>stage.artifact?.source?.includes(answerB)));assert.equal(old.session.readOnly,true);assert(!('assessment'in old.session||'rubrics'in old.session||'materials'in old.session));
  const page=await student.newPage();await page.goto(new URL(firstHref,base).href);await page.locator('#submissionSnapshotNotice').waitFor({state:'visible'});await page.frameLocator('#stageFrame').locator('#labSource').waitFor({state:'visible'});
  await until(async()=>(await page.frameLocator('#stageFrame').locator('#labSource').inputValue()).trimEnd()===answerA,'snapshot viewer contains version A');assert.equal(await editable(page),false);assert.equal(await page.locator('#workSubmission').isVisible(),false);await capture(page,'student-original-submission-A',{color:'dark'});await page.close();
 });
 await check('a new submission never silently retargets previously typed teacher feedback',async()=>{
  await t.locator('#workSubmission[data-review-state=submitted]').waitFor();
  assert((await t.locator('#workSubmission [data-review-comment]').inputValue()).includes('AL005_STALE_FOR_A'),'Old feedback remains available for recovery');
  const accept=t.locator('#workSubmission [data-review-decision=accepted]');
  if(await accept.isEnabled()) { await accept.click();await t.locator('#workSubmission [role=alert]:visible').first().waitFor({state:'visible'}); }
  assert.equal((await status(student,work.id)).status,'submitted','Old feedback must not accept the new submission');
  await capture(t,'teacher-stale-feedback-guard',{color:'dark'});
 });
 await check('teacher accepts the latest version and student sees acceptance distinct from finishing',async()=>{
  await selectReview(t,work.id);await t.locator('#reviewDetail [data-review-comment]').fill('AL005_ACCEPT: Ограничения и границы транзакции обоснованы.');await t.locator('#reviewDetail [data-review-decision=accepted]').click();
  await until(async()=>(await status(student,work.id)).status==='accepted','latest version accepted');await s.locator('#workSubmission[data-review-state=accepted]').waitFor();await until(async()=>!(await editable(s)),'accepted editor read-only');
  const aggregate=await data(student,reviewPath(work.id)+'/review');assert.equal(aggregate.submissions.length,2);assert(aggregate.comments.some(c=>c.kind==='changes_requested'));assert(aggregate.comments.some(c=>c.kind==='accepted'));
  await capture(s,'student-accepted-B',{color:'dark'});await selectReview(t,work.id);await t.locator('#reviewStateFilter').selectOption('accepted');await t.locator('[data-review-run="'+work.id+'"]').waitFor();await capture(t,'teacher-accepted-filter',{color:'dark'});
 });
 await check('review queue and snapshot viewer fit desktop at 1024px and 200 percent',async()=>{
  for(const [width,zoom]of[[1024,1],[1440,2]]){await t.setViewportSize({width:Math.round(width/zoom),height:Math.round(1000/zoom)});await selectReview(t,work.id);for(const color of['light','dark'])await capture(t,'teacher-review-'+width+'-'+zoom,{color,width,zoom});}
 });
 await check('account changes clear unsent reviewer text and an already open snapshot on focus',async()=>{
  await openRoom(t,work.id);await t.locator('#workSubmission [data-review-comment]').fill('AL005_PRIVATE_DRAFT_FOR_TEACHER');
  const oldSnapshot=await teacher.newPage();await oldSnapshot.goto(new URL(firstHref,base).href);await oldSnapshot.locator('#submissionSnapshotNotice').waitFor({state:'visible'});
  await data(teacher,'/api/account/login',{method:'POST',body:{email:'admin.qa@analyst.local',password}});
  report.measurements.push({identityStep:'before-current-work-redirect',url:cleanURL(t.url())});await t.bringToFront();await t.evaluate(()=>window.dispatchEvent(new Event('focus')));await t.waitForURL(/\/learning/,{waitUntil:'domcontentloaded'});report.measurements.push({identityStep:'current-work-cleared',url:cleanURL(t.url())});
  assert.equal(await t.locator('textarea').evaluateAll(nodes=>nodes.some(node=>node.value.includes('AL005_PRIVATE_DRAFT_FOR_TEACHER'))),false,'A new administrator must not receive the previous teacher draft');
  report.measurements.push({identityStep:'before-teacher-snapshot-redirect',url:cleanURL(oldSnapshot.url())});await oldSnapshot.bringToFront();await oldSnapshot.evaluate(()=>window.dispatchEvent(new Event('focus')));await oldSnapshot.waitForURL(/\/learning/,{waitUntil:'domcontentloaded'});report.measurements.push({identityStep:'teacher-snapshot-cleared',url:cleanURL(oldSnapshot.url())});assert.equal(await oldSnapshot.locator('#stageFrame').count(),0,'The previous actor snapshot is removed after identity change');await oldSnapshot.close();
  const adminSnapshot=await teacher.newPage();await adminSnapshot.goto(new URL(firstHref,base).href);await adminSnapshot.locator('#submissionSnapshotNotice').waitFor({state:'visible'});
  const adminData=await data(teacher,reviewPath(work.id)+'/submissions/'+firstId);assert(JSON.stringify(adminData.session).includes('AL005_PRIVATE_ASSESSOR_ONLY'));
  await data(teacher,'/api/account/login',{method:'POST',body:{email:'student.qa@analyst.local',password}});await adminSnapshot.bringToFront();await adminSnapshot.evaluate(()=>window.dispatchEvent(new Event('focus')));report.measurements.push({identityStep:'before-admin-snapshot-redirect',url:cleanURL(adminSnapshot.url())});await adminSnapshot.waitForURL(/\/learning/,{waitUntil:'domcontentloaded'});report.measurements.push({identityStep:'admin-snapshot-cleared',url:cleanURL(adminSnapshot.url())});
  assert.equal(await adminSnapshot.locator('textarea').evaluateAll(nodes=>nodes.some(node=>node.value.includes('AL005_PRIVATE_ASSESSOR_ONLY'))),false,'Private assessor text is cleared when the owner logs in');await adminSnapshot.close();
 });
 }finally{await student.close();await teacher.close();}
}
try{if(modes.includes('workflow'))await workflow();if(modes.includes('readonly'))await check('main deployment is reserved for read-only section and laboratory regression',async()=>{assert(primary);const c=await context('student'),p=await login(c,'student');await p.goto(base+'/learning#reviews');await p.locator('#reviewsView').waitFor({state:'visible'});await capture(p,'main-student-reviews',{color:'dark'});await c.close();});}
finally{await fs.writeFile(path.join(output,'report.json'),JSON.stringify(report,null,2));await browser.close();console.log(JSON.stringify({output,checks:report.checks.length,failures:report.failures.length,pageErrors:report.pageErrors.length,httpErrors:report.httpErrors.length,blockedWrites:report.blockedWrites.length}));}
if(report.failures.length||report.pageErrors.length||report.httpErrors.length||report.blockedWrites.length)process.exitCode=1;

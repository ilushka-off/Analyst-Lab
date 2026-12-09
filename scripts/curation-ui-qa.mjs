/** Independent localhost browser and curation acceptance; secrets remain in memory. */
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
const modes=(process.env.QA_MODES||(primary?'ui':'ui,security')).split(',');
assert(modes.every(m=>['ui','labs','security'].includes(m)));
assert(!primary||modes.every(m=>['ui','labs'].includes(m)),'The main deployment is read-only');
const playwrightPath=process.env.QA_PLAYWRIGHT_MODULE||path.join(os.homedir(),'Library/Application Support/Analyst Lab/qa-browser/node_modules/playwright/index.mjs');
const {chromium}=await import(pathToFileURL(playwrightPath));
const privateSpec=await fs.readFile(process.env.QA_PRIVATE_SPEC||path.join(primaryRoot,'.local/spec/analyst-lab-local-spec.md'),'utf8');
const password=privateSpec.match(/Local-QA-only-[A-Za-z0-9_!.-]+/)?.[0];
assert(password,'Private QA credentials must exist');
const evidenceRoot=path.resolve(process.env.QA_EVIDENCE_ROOT||path.join(root,'.sites-runtime/curation-qa'));
await fs.mkdir(evidenceRoot,{recursive:true});
const output=await fs.mkdtemp(path.join(evidenceRoot,'attempt-'));
const report={date:new Date().toISOString(),base,modes,checks:[],failures:[],captures:[],pageErrors:[],httpErrors:[],blockedWrites:[],measurements:[]};
const sanitize=s=>String(s).split(password).join('[REDACTED]').replace(/#access=[^\s]+/g,'#access=REDACTED').replace(/Bearer\s+[A-Za-z0-9._-]+/g,'Bearer REDACTED').replace(/\S+@analyst\.local/g,'[account]');
const cleanURL=s=>{try{const u=new URL(s);return u.origin+u.pathname;}catch{return '';}};
const browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--disable-background-networking']});
report.browserVersion=browser.version();
const cookies=new Map();
async function check(name,run){try{await run();report.checks.push(name);console.log('PASS',name);}catch(e){const message=sanitize(e.message).slice(0,2000);report.failures.push({name,message});console.log('FAIL',name,message.split('\n')[0]);}}
async function context(role,{width=1440,zoom=1}={}){
 const c=await browser.newContext({viewport:{width:Math.round(width/zoom),height:Math.round(1000/zoom)},deviceScaleFactor:zoom,colorScheme:'light',reducedMotion:'reduce'});
 if(cookies.has(role))await c.addCookies(cookies.get(role));
 if(primary)await c.route('**/api/**',route=>{const r=route.request(),u=new URL(r.url());if(['GET','HEAD','OPTIONS'].includes(r.method())||r.method()==='POST'&&['/api/account/login','/api/account/logout'].includes(u.pathname))return route.continue();report.blockedWrites.push({method:r.method(),path:u.pathname});return route.abort();});
 c.on('page',p=>{p.setDefaultTimeout(20000);p.on('dialog',d=>d.accept());p.on('pageerror',e=>report.pageErrors.push({page:cleanURL(p.url()),message:sanitize(e.message)}));p.on('response',r=>{if(r.status()>=500)report.httpErrors.push({page:cleanURL(r.url()),status:r.status()});});});
 return c;
}
async function login(c,role){const p=await c.newPage();await p.goto(base+'/learning');await p.waitForFunction(()=>!document.getElementById('authView').hidden||!document.getElementById('learningView').hidden);if(await p.locator('#authView').isVisible()){await p.locator('#loginEmail').fill(role+'.qa@analyst.local');await p.locator('#loginPassword').fill(password);await p.locator('#loginForm button[type=submit]').click();}await p.locator('#learningView').waitFor({state:'visible'});await p.waitForFunction(()=>!document.getElementById('pageStatus').textContent.trim());cookies.set(role,await c.cookies());return p;}
async function request(c,endpoint,{method='GET',body,status,origin=base,headers={}}={}){assert(!primary||['GET','HEAD','OPTIONS'].includes(method),'Main helper is read-only');const r=await c.request.fetch(base+endpoint,{method,headers:{...(origin===null?{}:{Origin:origin}),...headers},...(body===undefined?{}:{data:body})});if(status!==undefined)assert.equal(r.status(),status,endpoint);return r;}
async function data(c,endpoint,options={}){const r=await request(c,endpoint,options);assert(r.ok(),endpoint+' returned '+r.status());return r.json();}
async function theme(p,color){await p.locator('[data-theme-control]').first().selectOption(color);await p.waitForFunction(c=>document.documentElement.dataset.theme===c,color);}
async function capture(p,name,{color='light',width=1440,zoom=1}={}){await theme(p,color);await p.evaluate(async()=>{scrollTo(0,0);await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));});const dimensions=await p.evaluate(()=>({viewport:innerWidth,root:document.documentElement.scrollWidth,body:document.body.scrollWidth,build:document.querySelector('script[src*="/assets/"]')?.src.match(/\/assets\/([^/]+)\//)?.[1]||null}));assert(dimensions.root<=dimensions.viewport+1&&dimensions.body<=dimensions.viewport+1,name+' horizontal overflow '+JSON.stringify(dimensions));const filename=`${name}-${width}-${zoom*100}-${color}.png`;await p.screenshot({path:path.join(output,filename),fullPage:true,animations:'disabled',mask:[p.locator('#accountSummary'),p.locator('.learning-user-card p, .learning-user-card strong, .learning-run-card p'),p.getByText(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i),p.locator('input[readonly][id$=Url]'),p.locator('.work-review-event small,.work-review-queue-item small,.work-review-last-feedback small')]});report.captures.push({filename,...dimensions,width,zoom,color});}
const urlFor=lab=>lab==='er'?'/':lab==='sql'?'/sql.html':lab==='api'?'/api.html':'/lab.html?lab='+encodeURIComponent(lab);
async function ui(labsOnly=false){
 const c=await context('teacher'),p=await login(c,'teacher');
 for(const module of MODULES)await check('web UI light/dark '+module.title,async()=>{await p.goto(base+urlFor(module.id));await p.locator('[data-theme-control]').first().waitFor();await p.waitForTimeout(500);assert(await p.locator('h1').first().isVisible(),'Page title is visible');for(const color of ['light','dark'])await capture(p,module.id,{color});});
 await c.close();
 if(labsOnly)return;
 for(const role of ['student','teacher','admin']){
  const c=await context(role),p=await login(c,role);
  await check(role+' section navigation and logout',async()=>{assert(await p.getByRole('button',{name:/Выйти|Выход/}).first().isVisible(),'logout is visible');const tabs=await p.locator('[data-view]').evaluateAll(es=>es.filter(e=>!!e.getClientRects().length).map(e=>({id:e.id,view:e.dataset.view})));for(const tab of tabs){await p.locator('.learning-tabs [data-view="'+tab.view+'"]').click();await p.locator('#'+tab.view+'View').waitFor({state:'visible'});await p.waitForTimeout(150);assert.equal(new URL(p.url()).hash,'#'+tab.view);for(const color of ['light','dark'])await capture(p,role+'-'+tab.view,{color});}});
  if(role==='admin')for(const [width,zoom]of [[1024,1],[1440,2]])await check('admin catalog web sizing '+width+'/'+zoom,async()=>{await p.setViewportSize({width:Math.round(width/zoom),height:Math.round(1000/zoom)});await p.goto(base+'/learning#catalog');await p.locator('#catalogView').waitFor({state:'visible'});for(const color of ['light','dark'])await capture(p,'admin-catalog',{width,zoom,color});});
  await c.close();
 }
}

async function security(){
 const admin=await context('admin'),a=await login(admin,'admin'),teacher=await context('teacher'),t=await login(teacher,'teacher'),student=await context('student'),s=await login(student,'student'),anonymous=await context();
 let item,updated;
 const lab='sequence',domain='bookstore',list=`/api/labs/${lab}/exercises?domain=${domain}`,management=list+'&includeHidden=1';
 try{
  const initial=await data(admin,management);item=initial.exercises.find(e=>e.hidden===false);assert(item,'A visible task is available');
  const path=`/api/labs/${lab}/exercises/${encodeURIComponent(item.id)}/visibility`,body={domainId:domain,hidden:true,expectedVersion:item.visibilityVersion};
  await check('only admin can list hidden entries or change visibility',async()=>{for(const actor of [teacher,student]){await request(actor,management,{status:403});await request(actor,path,{method:'PATCH',body,status:403});}await request(anonymous,management,{status:401});await request(anonymous,path,{method:'PATCH',body,status:401});});
  await check('visibility rejects cross-origin/missing-origin and malformed payloads',async()=>{for(const origin of [null,'https://foreign.invalid'])await request(admin,path,{method:'PATCH',body,origin,status:403});for(const bad of [{...body,hidden:'true'},{...body,expectedVersion:-1},{...body,extra:'ignored?'}])await request(admin,path,{method:'PATCH',body:bad,status:400});await request(admin,path,{method:'PATCH',body,headers:{'Sec-Fetch-Site':'cross-site'},status:403});});
  await check('hide is reversible, uncached and optimistic-concurrency protected',async()=>{updated=await data(admin,path,{method:'PATCH',body});const row=updated.exercise||updated;assert.equal(row.hidden,true);assert.equal(row.visibilityVersion,item.visibilityVersion+1);await request(admin,path,{method:'PATCH',body,status:409});for(const actor of [student,teacher,admin])assert(!(await data(actor,list)).exercises.some(e=>e.id===item.id));const fresh=(await data(admin,management)).exercises.find(e=>e.id===item.id);assert.equal(fresh.hidden,true);updated=fresh;await request(student,`/api/labs/${lab}/exercises/${item.id}?domain=${domain}`,{status:404});});
  await check('stale direct practice and interview creation cannot admit hidden task',async()=>{await request(student,'/api/learning/practice',{method:'POST',body:{lab,domainId:domain,level:item.grade||item.level||'middle',exerciseId:item.id},status:409});const ex=buildExercise(lab,domain,'middle');await request(teacher,'/api/interviews',{method:'POST',body:{config:{title:'QA hidden admission',domainId:domain,allowDomainChoice:false,allowTaskChoice:false,reportRetentionDays:1,stages:[{...ex,id:'qa-curation',exerciseId:item.id,lab,minutes:3}]}},status:409});});
  await check('admin catalog displays state and keyboard-operable restoration',async()=>{await a.goto(base+'/learning#catalog');await a.locator('#catalogView').waitFor({state:'visible'});await a.locator('#curationLab').selectOption(lab);await a.locator('#curationDomain').selectOption(domain);await a.locator('#curationState').selectOption('hidden');const row=a.locator(`[data-curation-id="${item.id}"][data-curation-domain="${domain}"]`);await row.waitFor();const toggle=row.locator('[data-curation-toggle]');assert(/Показать/.test(await toggle.getAttribute('aria-label')||await toggle.innerText()));await capture(a,'admin-hidden',{color:'dark'});await toggle.focus();await a.keyboard.press('Enter');await row.waitFor({state:'hidden'});const restored=(await data(admin,management)).exercises.find(e=>e.id===item.id);assert.equal(restored.hidden,false);updated=restored;assert((await data(student,list)).exercises.some(e=>e.id===item.id));});
  await check('student and teacher have no management UI',async()=>{for(const p of[s,t]){await p.goto(base+'/learning#catalog');assert.equal(await p.locator('#catalogTab').isVisible(),false);assert.equal(await p.locator('#catalogView').isVisible(),false);}});
 }finally{
  if(item){const current=(await data(admin,management)).exercises.find(e=>e.id===item.id);if(current?.hidden)await data(admin,`/api/labs/${lab}/exercises/${item.id}/visibility`,{method:'PATCH',body:{domainId:domain,hidden:false,expectedVersion:current.visibilityVersion}});}
  for(const c of[admin,teacher,student,anonymous])await c.close();
 }
}
async function staleRoutes(){
 const c=await context('student'),p=await login(c,'student');
 for(const [lab,startId,sourceId,errorId]of [['er','startBtn','sourceInput','modeBanner'],['sql','sqlStartBtn','sqlInput','sqlModeBanner'],['api','apiStartBtn','apiSource','apiModeBanner'],['sequence','labStart','labSource','labDescription']])await check(lab+' stale URL never substitutes another task or overwrites draft',async()=>{
  const items=(await data(c,`/api/labs/${lab}/exercises?domain=bookstore`)).exercises;
  const item=items.find(e=>e.level==='middle');assert(item,'A middle task exists');
  const u=new URL(urlFor(lab),base);u.searchParams.set('domain','bookstore');u.searchParams.set('level','middle');u.searchParams.set('exercise',item.id);
  await p.goto(u.href);await p.locator('#'+startId).waitFor({state:'visible'});await p.locator('#'+startId).click();await p.locator('#'+sourceId).fill(lab==='er'?'Table qa_keep {\n id uuid [pk]\n}':lab==='sql'?'SELECT 42 AS qa_keep;':lab==='api'?'openapi: 3.1.0\ninfo:\n  title: QA keep\n  version: 1.0.0\npaths: {}':'@startuml\nactor QA\nQA -> QA: keep draft\n@enduml');
  await p.waitForTimeout(1000);await p.goto(base+'/learning');
  const before=await p.evaluate(()=>Object.fromEntries(Object.entries(localStorage).filter(([k])=>/erlab:attempt:|sqllab:|apilab:|sa-lab:v2/.test(k))));assert(Object.values(before).some(v=>v.includes('qa_keep')||v.includes('QA keep')||v.includes('keep draft')),'A real draft was saved');
  const matcher=`**/api/labs/${lab}/exercises?*`;
  await p.route(matcher,async route=>{const original=await route.fetch(),body=await original.json();body.exercises=body.exercises.filter(e=>e.id!==item.id);await route.fulfill({response:original,json:body});});
  await p.goto(u.href);await p.locator('#'+errorId).filter({hasText:/скрыто|недоступно|нет заданий/}).waitFor();assert.equal(await p.locator('#'+startId).isDisabled(),true);assert.equal(new URL(p.url()).searchParams.get('exercise'),item.id,'Original requested task remains in URL');await p.goto(base+'/learning');
  const after=await p.evaluate(()=>Object.fromEntries(Object.entries(localStorage).filter(([k])=>/erlab:attempt:|sqllab:|apilab:|sa-lab:v2/.test(k))));assert.deepEqual(after,before,'Failed route must not save over existing drafts');await p.unroute(matcher);
 });
 for(const [lab,startId]of[['er','startBtn'],['sql','sqlStartBtn'],['api','apiStartBtn'],['sequence','labStart']])await check(lab+' empty catalogue keeps navigation usable without hidden default',async()=>{
  const matcher=`**/api/labs/${lab}/exercises?*`;await p.route(matcher,async route=>{const original=await route.fetch(),body=await original.json();body.exercises=[];await route.fulfill({response:original,json:body});});
  const u=new URL(urlFor(lab),base);u.searchParams.set('domain','bookstore');u.searchParams.set('level','middle');if(lab==='sql')u.searchParams.set('exercise','free');await p.goto(u.href);
  if(lab==='sequence'){await p.locator('#labDescription').filter({hasText:'нет заданий'}).waitFor();assert.equal(await p.locator('#'+startId).isDisabled(),true);}else{await p.locator(lab==='er'?'#taskTitle':lab==='api'?'#apiTaskTitle':'#exerciseTitle').filter({hasText:lab==='sql'?'Исследуйте книжный магазин':'Свободная практика — Книжный магазин'}).waitFor();assert.equal(await p.locator('#'+startId).isDisabled(),false);}
  await capture(p,'empty-'+lab,{color:'dark'});await p.unroute(matcher);
 });
 await c.close();
}
async function existingWorks(){
 const admin=await context('admin');await login(admin,'admin');const student=await context('student'),p=await login(student,'student');
 const lab='review',domain='warehouse',management=`/api/labs/${lab}/exercises?domain=${domain}&includeHidden=1`,item=(await data(admin,management)).exercises.find(e=>e.hidden===false&&e.level==='middle');assert(item);
 const visibility=`/api/labs/${lab}/exercises/${item.id}/visibility`,practice={lab,domainId:domain,level:item.level,exerciseId:item.id};
 let hidden=false;
 try{await check('hiding preserves existing owned work, snapshot and embedded lab',async()=>{
  const original=await data(student,'/api/learning/practice',{method:'POST',body:practice});const before=await data(student,'/api/interviews/'+original.id);
  await data(admin,visibility,{method:'PATCH',body:{domainId:domain,hidden:true,expectedVersion:item.visibilityVersion}});hidden=true;
  const existing=await data(student,'/api/learning/practice',{method:'POST',body:practice});assert.equal(existing.id,original.id);const after=await data(student,'/api/interviews/'+original.id);assert.deepEqual(after.config,before.config);assert.deepEqual(after.state,before.state);
  await p.goto(base+original.url);await p.locator('#stageFrame').waitFor();await p.frameLocator('#stageFrame').locator('#labTitle').filter({hasText:item.title}).waitFor({state:'attached'});await p.frameLocator('#stageFrame').locator('#labSource').waitFor({state:'visible'});await capture(p,'existing-hidden-work',{color:'dark'});
 });}finally{if(hidden){const current=(await data(admin,management)).exercises.find(e=>e.id===item.id);await data(admin,visibility,{method:'PATCH',body:{domainId:domain,hidden:false,expectedVersion:current.visibilityVersion}});}await admin.close();await student.close();}
}
async function templateIsolation(){
 const c=await context('teacher'),p=await login(c,'teacher');
 try{await check('same-browser staff account switch isolates templates; legacy import is explicit',async()=>{
  const teacher=(await data(c,'/api/account/me')).user;await p.goto(base+'/interview.html#builder');await p.locator('#builder').waitFor();await p.waitForFunction(()=>document.querySelector('.builder-stage')&&document.getElementById('builderForm').getAttribute('aria-busy')!=='true');
  await p.locator('#interviewTitle').fill('QA teacher private template');await p.locator('#saveTemplate').click();await p.locator('#loadTemplate').click();await p.locator('#templateList').getByText('QA teacher private template',{exact:true}).waitFor();
  await p.evaluate(id=>{const values=JSON.parse(localStorage.getItem('analyst-lab:templates:v3:'+id));localStorage.setItem('analyst-lab:templates:v2',JSON.stringify([{...values[0],config:{...values[0].config,title:'QA legacy explicit template'}}]));},teacher.id);
  await c.clearCookies();await c.addCookies(cookies.get('admin'));await p.goto(base+'/learning');await p.locator('#learningView').waitFor({state:'visible'});await p.goto(base+'/interview.html#builder');await p.locator('#builder').waitFor();await p.locator('#loadTemplate').click();await p.locator('#templatesDialog').waitFor();
  assert.equal(await p.locator('#templateList').getByText('QA teacher private template',{exact:true}).count(),0);assert.equal(await p.locator('#templateList').getByText('QA legacy explicit template',{exact:true}).count(),0);
  await p.getByRole('button',{name:'Импортировать прежние шаблоны этого браузера',exact:true}).click();await p.locator('#templateList').getByText('QA legacy explicit template',{exact:true}).waitFor();assert.equal(await p.locator('#templateList').getByText('QA teacher private template',{exact:true}).count(),0);
  await c.clearCookies();await c.addCookies(cookies.get('teacher'));await p.goto(base+'/learning');await p.locator('#learningView').waitFor({state:'visible'});await p.goto(base+'/interview.html#builder');await p.locator('#builder').waitFor();await p.locator('#loadTemplate').click();await p.locator('#templateList').getByText('QA teacher private template',{exact:true}).waitFor();assert.equal(await p.locator('#templateList').getByText('QA legacy explicit template',{exact:true}).count(),0);
 });}finally{await c.close();}
}
try{if(modes.includes('security')){await security();await staleRoutes();await existingWorks();await templateIsolation();}if(modes.includes('ui')||modes.includes('labs'))await ui(!modes.includes('ui'));}catch(e){report.failures.push({name:'startup or execution',message:sanitize(e.message).slice(0,2000)});}finally{await browser.close();}
if(report.pageErrors.length)report.failures.push({name:'browser errors',message:JSON.stringify(report.pageErrors)});
if(report.httpErrors.length)report.failures.push({name:'HTTP server errors',message:JSON.stringify(report.httpErrors)});
if(report.blockedWrites.length)report.failures.push({name:'main mutation attempts blocked',message:JSON.stringify(report.blockedWrites)});
if(!report.checks.length)report.failures.push({name:'empty acceptance',message:'No checks passed'});
await fs.writeFile(path.join(output,'report.json'),JSON.stringify(report,null,2));
console.log(report.failures.length?'REJECTED':'ACCEPTED',report.checks.length,'checks',report.captures.length,'captures',output);
for(const f of report.failures)console.log('DETAIL',f.name,f.message.split('\n')[0]);
process.exitCode=report.failures.length?1:0;

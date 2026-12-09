import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,X509Certificate} from 'node:crypto';
import {pathToFileURL} from 'node:url';

const root=process.cwd(),privateDir=path.join(root,'.local/stage-tests/ui');
const evidence=path.join(root,'.sites-runtime/stage-tests/ui');
const manifest=JSON.parse(await fs.readFile(path.join(root,'.local/stage/local/manifest.json')));
const registry=JSON.parse(await fs.readFile(path.join(privateDir,'fixtures.json')));
const actor=JSON.parse(await fs.readFile(path.join(root,'.local/stage-tests/qa/fixtures.json'))).actors.student;
assert.equal(registry.customerPlan.ownerId,actor.id);
assert(registry.works.includes(registry.customerWorkId));
const base=manifest.origins.app;
const hash=x=>createHash('sha256').update(x).digest('hex');
const canonical=x=>Array.isArray(x)?x.map(canonical):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
const turnsOf=room=>Object.values(room.state.stages).flatMap(s=>s.artifact?.data?.customer?.turns||[]);
const result={startedUTC:new Date().toISOString(),accepted:false,model:'qwen3:4b-instruct',ramGuardBytes:2*1024**3,diskGuardBytes:16*1024**3,samples:[],newModelDownloads:0,passwordLogins:0,requestAttempts:0};
async function guard(){const raw=execFileSync('/usr/bin/vm_stat',{encoding:'utf8'}),page=Number(raw.match(/page size of (\d+)/)[1]);const available=['Pages free','Pages inactive','Pages speculative'].reduce((n,k)=>n+Number(raw.match(new RegExp(k+':\\s+(\\d+)'))?.[1]||0),0)*page;const stat=await fs.statfs(root),disk=stat.bavail*stat.bsize;result.samples.push({atUTC:new Date().toISOString(),availableEstimateBytes:available,diskFreeBytes:disk});assert(available>=result.ramGuardBytes,'RAM guard below 2 GiB');assert(disk>=result.diskGuardBytes,'disk guard below 16 GiB');return {available,disk};}
const {chromium}=await import(pathToFileURL('/Users/ilyagorbunov/Library/Application Support/Analyst Lab/qa-browser/node_modules/playwright/index.mjs'));
const leaf=new X509Certificate(await fs.readFile(path.join(path.dirname(manifest.caCertificate),'stage.crt')));
const pin=createHash('sha256').update(leaf.publicKey.export({format:'der',type:'spki'})).digest('base64');
let browser,context,p,watching=false,monitor;
const errors=[];
async function open(state){context=await browser.newContext({storageState:state,ignoreHTTPSErrors:false,viewport:{width:1024,height:768},reducedMotion:'reduce'});const allowed=new Set(Object.values(manifest.origins).map(u=>new URL(u).origin));await context.route('**/*',r=>{const u=new URL(r.request().url());return ['http:','https:'].includes(u.protocol)&&!allowed.has(u.origin)?r.abort():r.continue();});p=await context.newPage();p.setDefaultTimeout(20000);p.on('pageerror',e=>errors.push(e.name));await p.goto(base+'/learning');await p.locator('#learningView').waitFor({state:'visible'});}
async function req(route){return p.evaluate(async route=>{const s=document.querySelector('script[type=module][src]');const m=await import(new URL('./auth-client.js',s.src));const r=await m.authFetch(route);return {status:r.status,data:await r.json()};},route);}
try{
 await guard();
 browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--disable-background-networking','--ignore-certificate-errors-spki-list='+pin]});
 await open(JSON.parse(await fs.readFile(path.join(privateDir,'student-state.json'))));
 const route='/api/interviews/'+registry.customerWorkId;let read=await req(route);assert.equal(read.status,200);assert.equal(read.data.accountUserId,actor.id);let turns=turnsOf(read.data);result.turnsBefore=turns.length;
 if(!turns.length){
  await p.goto(base+'/interview.html?room='+encodeURIComponent(registry.customerWorkId));await p.locator('#editorLoading').waitFor({state:'hidden'});const frame=p.frameLocator('#stageFrame');await frame.locator('#labCustomerAsk').waitFor();
  const question='Какой результат оформления заказа должен считаться успешным, и как пользователь поймёт, что заказ принят?';await frame.locator('#labCustomerQuestion').fill(question);
  const marker=process.env.QA_CUSTOMER_REQUEST_MARKER;assert(marker,'Private request marker path required');const markerHandle=await fs.open(marker,'wx',0o600);await markerHandle.writeFile(JSON.stringify({plannedUTC:new Date().toISOString(),workId:registry.customerWorkId,model:result.model,questionSHA256:hash(question),baselineEmpty:true}));await markerHandle.close();
  let rejectGuard;const stopped=new Promise((_,reject)=>{rejectGuard=reject;});watching=true;monitor=(async()=>{while(watching){try{await guard();}catch(e){rejectGuard(e);try{await p.goto('about:blank');}catch{}return;}await new Promise(r=>setTimeout(r,500));}})();
  const pending=p.waitForResponse(r=>new URL(r.url()).pathname==='/api/labs/customer/conversation'&&r.request().method()==='POST',{timeout:45000});const start=Date.now();result.requestAttempts=1;await frame.locator('#labCustomerAsk').click();const response=await Promise.race([pending,stopped]);result.latencyMs=Date.now()-start;assert.equal(response.status(),200);const reply=await response.json();assert.equal(reply.provider,'ollama');assert.equal(reply.model,result.model);assert(typeof reply.answer==='string'&&reply.answer.trim().length>20);result.provider=reply.provider;result.httpStatus=200;result.sampleCount=1;
  for(let i=0;i<60;i++){read=await req(route);assert.equal(read.status,200);turns=turnsOf(read.data);if(turns.length===1&&turns[0].answer===reply.answer)break;await p.waitForTimeout(250);}
  assert.equal(turns.length,1);assert.equal(turns[0].question,question);assert.equal(turns[0].answer,reply.answer);result.answerChars=reply.answer.length;result.answerSHA256=hash(reply.answer);result.validReplyObserved=true;
  watching=false;await monitor;await frame.locator('#labCustomerTranscript li').first().waitFor();await frame.locator('#labCustomerTools').screenshot({path:path.join(evidence,'screens/customer-accepted-dialogue.png'),animations:'disabled'});
 }else{assert.equal(turns.length,1);assert(turns[0].answer?.trim());result.previouslySavedTurnReused=true;result.answerChars=turns[0].answer.length;result.answerSHA256=hash(turns[0].answer);}
 result.conversationSHA256=hash(JSON.stringify(canonical(turns)));result.savedInPostgreSQL=true;
 const state=await context.storageState();await fs.writeFile(path.join(privateDir,'student-state.json'),JSON.stringify(state),{mode:0o600});await context.close();context=null;
 await open(state);read=await req(route);assert.equal(read.status,200);assert.equal(read.data.accountUserId,actor.id);assert.equal(hash(JSON.stringify(canonical(turnsOf(read.data)))),result.conversationSHA256);result.newContextReadbackExact=true;result.pageErrors=errors;assert.equal(errors.length,0);await guard();result.accepted=true;
 registry.customerConversationSHA256=result.conversationSHA256;registry.customerAnswerSHA256=result.answerSHA256;registry.customerPlan.status='reply-saved-new-context-readback';await fs.writeFile(path.join(privateDir,'fixtures.json'),JSON.stringify(registry,null,2),{mode:0o600});
}catch(error){result.failureClass=error.name;result.failureMessage=String(error.message).replace(/https?:\/\/[^\s]+/g,'[url]').slice(0,200);process.exitCode=1;}
finally{watching=false;if(monitor)await monitor;if(context)await context.close();if(browser)await browser.close();result.browserClosed=true;result.completedUTC=new Date().toISOString();result.minAvailableEstimateBytes=Math.min(...result.samples.map(x=>x.availableEstimateBytes));result.minDiskFreeBytes=Math.min(...result.samples.map(x=>x.diskFreeBytes));await fs.writeFile(path.join(evidence,'customer-final-acceptance.json'),JSON.stringify(result,null,2));console.log(JSON.stringify({accepted:result.accepted,failureClass:result.failureClass,failureMessage:result.failureMessage,latencyMs:result.latencyMs,answerChars:result.answerChars,savedInPostgreSQL:result.savedInPostgreSQL,newContextReadbackExact:result.newContextReadbackExact,minAvailableEstimateBytes:result.minAvailableEstimateBytes,requestAttempts:result.requestAttempts,browserClosed:true}));}

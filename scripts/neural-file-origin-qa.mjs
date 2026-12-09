/** Exact user-reported file origins; main installation is strictly read only. */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const playwrightPath=process.env.QA_PLAYWRIGHT_MODULE||path.join(os.homedir(),'Library/Application Support/Analyst Lab/qa-browser/node_modules/playwright/index.mjs');
const {chromium}=await import(pathToFileURL(path.resolve(playwrightPath)).href);
const base='http://localhost:8080',out=path.resolve(process.env.QA_OUTPUT||'.sites-runtime/neural-ui-qa/accepted/file-origin');
const spec=await fs.readFile(path.join(root,'.local/spec/analyst-lab-local-spec.md'),'utf8');
const password=spec.match(/Local-QA-only-[A-Za-z0-9_!.-]+/)?.[0];
assert(password,'Private QA credentials must be available');
const cases=['src','dist'].flatMap(directory=>[
 [directory+' SQL',pathToFileURL(path.join(root,'frontend',directory,'sql.html')).href+'?domain=delivery&level=senior','/sql.html','delivery','senior'],
 [directory+' API',pathToFileURL(path.join(root,'frontend',directory,'api.html')).href+'?domain=learning&level=middle','/api.html','learning','middle']
]);
const browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--disable-background-networking']});
const report={date:new Date().toISOString(),base,browserVersion:browser.version(),playwrightVersion:JSON.parse(await fs.readFile(path.join(path.dirname(playwrightPath),'package.json'),'utf8')).version,checks:[],failures:[],blockedWrites:[],pageErrors:[]};
async function guarded(){const c=await browser.newContext({viewport:{width:1440,height:1000}});await c.route('**/api/**',route=>{const r=route.request(),u=new URL(r.url());if(['GET','HEAD','OPTIONS'].includes(r.method())||r.method()==='POST'&&['/api/account/login','/api/account/logout'].includes(u.pathname))return route.continue();report.blockedWrites.push({method:r.method(),path:u.pathname});return route.abort();});return c;}
async function login(p){await p.locator('#authView').waitFor({state:'visible'});await p.locator('#loginEmail').fill('teacher.qa@analyst.local');await p.locator('#loginPassword').fill(password);await p.locator('#loginForm button[type=submit]').click();}
async function destination(p,pathname,domain,level){await p.waitForURL(u=>u.origin===base&&u.pathname===pathname);const u=new URL(p.url());assert.equal(u.searchParams.get('domain'),domain);assert.equal(u.searchParams.get('level'),level);await p.locator('[data-theme-control]').waitFor();await p.waitForTimeout(500);}
for(const [name,file,pathname,domain,level] of cases){const c=await guarded(),p=await c.newPage();p.on('pageerror',e=>report.pageErrors.push({page:new URL(p.url()).pathname,message:e.message.slice(0,350)}));try{await p.goto(file);await p.waitForURL(u=>u.origin===base);assert.equal(new URL(p.url()).pathname,'/learning');const target=new URL(new URL(p.url()).searchParams.get('returnTo'),base);assert.equal(target.pathname,pathname);assert.equal(target.searchParams.get('domain'),domain);assert.equal(target.searchParams.get('level'),level);report.checks.push({name:name+' anonymous file restores HTTP/login target'});await login(p);await destination(p,pathname,domain,level);report.checks.push({name:name+' login returns to correct HTTP page and query'});await p.goto(file);await destination(p,pathname,domain,level);report.checks.push({name:name+' authenticated file restores direct HTTP page'});console.log('PASS',name,'anonymous/login/authenticated HTTP restoration');}catch(e){const message=String(e.message).split(password).join('[REDACTED]');report.failures.push({name,message:message.slice(0,1000)});console.log('FAIL',name,message.split('\n')[0]);}await c.close();}
await browser.close();if(report.blockedWrites.length||report.pageErrors.length)report.failures.push({name:'read-only and browser guards',message:'Blocked mutations or page errors occurred.'});
if(report.failures.length){console.log('REJECTED',JSON.stringify(report));process.exitCode=1;}else{await fs.mkdir(out,{recursive:true});await fs.writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2));console.log('ACCEPTED',report.checks.length,'checks',out);}

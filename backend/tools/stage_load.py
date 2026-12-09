"""Bounded, CA-verified, stage-only HTTP RPS / durable SAVE TPS benchmark.

Run from the repository with backend/.venv/bin/python backend/tools/stage_load.py.
prepare and smoke are functional prep; run requires an explicit --exclusive-go.
No password, token, cookie, request body, user ID, SQL or object URL is public.
"""
from __future__ import annotations
import argparse, asyncio, collections, csv, datetime as dt, hashlib, json, math, os
from pathlib import Path
import platform, re, secrets, shutil, socket, ssl, statistics, subprocess, sys, time, uuid
from urllib.parse import urlsplit
import httpx
import psutil

ROOT=Path(__file__).resolve().parents[2]
PRIVATE=ROOT/'.local/stage-tests/load'
PUBLIC=ROOT/'.sites-runtime/stage-tests/load'
REGISTRY=PRIVATE/'registry.json'
APP='https://stage.localhost:8443'
PROJECT='analyst-stage-a5c30662'
GIB=1024**3
MIB=1024**2
STEPS=[{'name':f'read-{r}','kind':'read','target':r,'actors':a,'seconds':60} for r,a in [(5,1),(20,4),(50,8),(100,16)]]+[
 {'name':f'save-{r}','kind':'save','target':r,'actors':a,'seconds':120}for r,a in [(2,1),(5,4),(10,8)]]
BUDGETS={'preflight_disk_GiB':16,'preflight_available_RAM_GiB':2,'preflight_swap_free_MiB':512,
 'immediate_disk_GiB':13,'immediate_available_RAM_GiB':1,'low_RAM_GiB_for_30s':1.5,
 'low_swap_free_MiB':256,'swapout_MiB_per_30s':128,'container_mem_percent_for_30s':95,
 'host_CPU_percent_for_60s':90,'prevent_growth_CPU_percent_for_30s':90,'prevent_growth_RAM_GiB':2,
 'unexpected_errors_in_30s':3,'unexpected_error_ratio_min100':0.01,'throttle_ratio_prevents_growth':0.05,
 'read_p95_ms_two30s':2000,'save_p95_ms_two30s':3000,'request_timeout_seconds':10,
 'generator_lag_p95_ms_invalidates':50,'client_single_core_CPU_percent_for_30s_invalidates':90,'sample_interval_seconds':10,
 'p95_minimum_samples':200,'p99_minimum_samples':1000,'max_measured_window_seconds':780,
 'fixture_max_bytes':100*MIB,'result_max_bytes':256*MIB}

def utc():return dt.datetime.now(dt.timezone.utc).isoformat()
def safe_write(path,data,private=False):
 path.parent.mkdir(parents=True,exist_ok=True,mode=0o700 if private else 0o755)
 if private:os.chmod(path.parent,0o700)
 raw=json.dumps(data,ensure_ascii=False,indent=2).encode()
 temp=path.with_name(path.name+'.tmp')
 fd=os.open(temp,os.O_CREAT|os.O_WRONLY|os.O_TRUNC,0o600 if private else 0o644)
 with os.fdopen(fd,'wb')as f:f.write(raw)
 os.replace(temp,path)
 if private:os.chmod(path,0o600)
def shell(args,input=None,timeout=30):
 r=subprocess.run(args,input=input,capture_output=True,timeout=timeout,cwd=ROOT)
 if r.returncode:raise RuntimeError('Scoped command failed: '+str(args[0])+' '+str(args[1])+'; exit='+str(r.returncode))
 return r.stdout.decode()
def docker(args,**kw):return shell(['docker',*args],**kw)
def manifest():
 m=json.loads((ROOT/'.local/stage/local/manifest.json').read_text())
 assert m['project']==PROJECT and m['dataSource']=='empty-new-stage'
 assert m['origins']['app'].rstrip('/')==APP
 assert Path(m['caCertificate']).resolve()==(ROOT/'.local/stage/local/pki/ca.crt').resolve()
 return m

def containers():
 ids=docker(['ps','-aq','--filter','label=com.docker.compose.project='+PROJECT,'--filter','label=com.docker.compose.oneoff=False']).split()
 fmt='{{json .Id}}|{{json (index .Config.Labels "com.docker.compose.service")}}|{{json .State.Status}}|{{if index .State "Health"}}{{json .State.Health.Status}}{{else}}""{{end}}|{{json .State.OOMKilled}}|{{json .State.ExitCode}}|{{json .Image}}|{{json .HostConfig.Memory}}'
 rows=[]
 for line in docker(['inspect','--format',fmt,*ids]).splitlines():
  x=[json.loads(v)for v in line.split('|')]
  if x[1]not in set(json.loads((ROOT/'configs/stage/compose.yml').read_text())['services']):continue
  rows.append(dict(zip(['id','service','state','health','oom','exit','image','memory_limit_bytes'],x)))
 assert len(rows)==16,'Expected exactly 16 configured stage containers'
 return rows

def service_id(name):
 found=[x for x in containers()if x['service']==name];assert len(found)==1
 return found[0]['id']

def pg_query(sql):
 # Local owner socket; no DSN/password is an argument or output.
 return json.loads(docker(['exec',service_id('postgres'),'psql','-X','-qAt','--set','ON_ERROR_STOP=1','-U','analyst_owner','-d','analyst','-c',sql]))

TELEMETRY_SQL="""SELECT json_build_object('commits',xact_commit,'rollbacks',xact_rollback,'deadlocks',deadlocks,
'connections',(SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()),
'active',(SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()AND state='active'),
'waitingLocks',(SELECT count(*)FROM pg_locks WHERE NOT granted),
'blockerCount',(SELECT count(*)FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid))>0))
FROM pg_stat_database WHERE datname=current_database()"""

def install_resolver():
 old=socket.getaddrinfo
 def resolver(host,*a,**kw):
  normalized=host.decode()if isinstance(host,bytes)else host
  if normalized=='stage.localhost':host='127.0.0.1'
  return old(host,*a,**kw)
 socket.getaddrinfo=resolver

def tls_context():
 ctx=ssl.create_default_context(cafile=manifest()['caCertificate'])
 ctx.minimum_version=ssl.TLSVersion.TLSv1_3;ctx.maximum_version=ssl.TLSVersion.TLSv1_3
 assert ctx.check_hostname and ctx.verify_mode==ssl.CERT_REQUIRED
 return ctx

class Actor:
 def __init__(self,index,record):
  self.index=index;self.r=record;self.revision=None;self.sequence=0
  self.client=httpx.AsyncClient(base_url=APP,verify=tls_context(),trust_env=False,timeout=10,
   follow_redirects=False,http2=False,headers={'Origin':APP},limits=httpx.Limits(max_connections=1,max_keepalive_connections=1,keepalive_expiry=120))
  self.lock=asyncio.Lock();self.token='';self.expires=0;self.tls_seen=set();self.http_seen=set();self.connections_seen=set()
  if record.get('cookies'):
   for c in record['cookies']:self.client.cookies.set(c['name'],c['value'],domain=c['domain'],path=c['path'])
 def auth(self):return {'Authorization':'Bearer '+self.token}
 async def login_or_refresh(self):
  if self.r.get('cookies'):
   r=await self.client.post('/api/account/refresh',json={})
  else:r=await self.client.post('/api/account/login',json={'email':self.r['email'],'password':self.r['password']})
  assert r.status_code==200,'Actor auth status='+str(r.status_code)
  body=r.json();assert body['user']['id']==self.r['id']and body['user']['role']=='student'
  self.token=body['accessToken'];self.expires=time.monotonic()+body['expiresIn']
  self.r['cookies']=[{'name':c.name,'value':c.value,'domain':c.domain,'path':c.path}for c in self.client.cookies.jar]
 async def ready(self):
  if self.expires-time.monotonic()<90:await self.login_or_refresh()
 async def request(self,method,path,**kw):
  await self.ready()
  r=await self.client.request(method,path,headers=self.auth(),**kw)
  self.http_seen.add(r.http_version)
  stream=r.extensions.get('network_stream')
  if stream:
   self.connections_seen.add(id(stream))
   obj=stream.get_extra_info('ssl_object')
   if obj:self.tls_seen.add(obj.version())
  return r
 async def work_view(self):
  r=await self.request('GET','/api/interviews/'+self.r['workId']);assert r.status_code==200
  view=r.json();self.revision=view['revision']
  artifact=view['state']['stages']['work'].get('artifact')or{}
  if artifact.get('source')==self.r['marker']:self.sequence=artifact.get('sequence',0)
  return view
 async def save(self):
  self.sequence+=1
  value={'action':'save','stageId':'work','revision':self.revision,'mutationId':str(uuid.uuid4()),
   'artifact':{'source':self.r['marker'],'sequence':self.sequence,'data':{'source':'-- Synthetic load draft\n'+'select 1;\n'*110}}}
  r=await self.request('PUT','/api/interviews/'+self.r['workId'],json=value)
  if r.status_code==200:
   body=r.json();assert body['revision']==self.revision+1,'Revision integrity failure'
   assert body['state']['stages']['work']['artifact']==value['artifact'],'Artifact integrity failure'
   self.revision=body['revision']
  return r
 async def read(self,tick):
  mix=tick%10
  if mix<4:path=f"/api/labs/{self.r['lab']}/exercises?domain=bookstore"
  elif mix<6:path=f"/api/labs/{self.r['lab']}/exercises/{self.r['exerciseId']}?domain=bookstore"
  elif mix<8:path='/api/learning'
  else:path='/api/interviews/'+self.r['workId']
  return await self.request('GET',path)
 async def close(self):await self.client.aclose()

def prepare():
 manifest();PRIVATE.mkdir(parents=True,exist_ok=True,mode=0o700);os.chmod(PRIVATE,0o700)
 PUBLIC.mkdir(parents=True,exist_ok=True)
 if REGISTRY.exists():
  x=json.loads(REGISTRY.read_text());assert x['project']==PROJECT and not x.get('removed')
  quoted=','.join("'"+str(uuid.UUID(a['id']))+"'"for a in x['actors'])
  existing=pg_query("SELECT json_build_object('count',count(*),'students',count(*)FILTER(WHERE role='student'))FROM account_users WHERE id IN ("+quoted+")")
  assert existing['count']in {0,16}and existing['count']==existing['students'],'Partial actor creation requires review'
  if existing['count']==16:
   x['createdRows']['account_users']=16;safe_write(REGISTRY,x,True)
   print(json.dumps({'prepared':True,'actors':len(x['actors']),'reusedRegistry':True}));return
 catalog=json.loads((ROOT/'backend/data/catalog.json').read_text())
 runid=uuid.uuid4().hex;actors=[]
 for i,m in enumerate(catalog['modules']):
  ex=catalog['exercisesByLabDomain'][m['id']+':bookstore'][0]
  actors.append({'id':str(uuid.uuid4()),'email':f'load-{runid}-{i:02}@stage.test','name':f'Load actor {i+1:02}',
   'password':secrets.token_urlsafe(27),'role':'student','lab':m['id'],'exerciseId':ex['id'],'level':ex['level'],
   'marker':'STAGE_LOAD_'+runid+'_'+str(i),'workId':None})
 registry={'project':PROJECT,'runId':runid,'createdUTC':utc(),'actors':actors,'originalAccountIDs':[],
  'datasetScope':'16 unique students; one owned practice per actor; no teacher, course, media or immutable submissions',
  'createdRows':{},'teardownRequired':True}
 originals=json.loads(Path(manifest()['accountsFile']).read_text())['accounts']
 registry['originalAccountIDs']=[a['id']for a in originals]
 safe_write(REGISTRY,registry,True) # Register identity before creating it.
 script="""import json,sys,time,pathlib,psycopg
from psycopg.rows import dict_row
from app.services.identity import hash_password
from app.db.session import Database
from app.db.repositories.accounts import AccountsRepository
x=json.load(sys.stdin);password=pathlib.Path('/run/secrets/PG_APP_PASSWORD').read_text().strip()
with psycopg.connect('postgresql://analyst_app:'+password+'@postgres:5432/analyst',row_factory=dict_row)as conn:
 conn.execute('SELECT pg_advisory_xact_lock(619293009)')
 originals=conn.execute('SELECT id FROM account_users WHERE id=ANY(%s)',(x['originalAccountIDs'],)).fetchall()
 assert len(originals)==3
 repo=AccountsRepository(Database(conn));now=int(time.time()*1000)
 for a in x['actors']:
  assert conn.execute('SELECT 1 FROM account_users WHERE id=%s OR email=%s',(a['id'],a['email'])).fetchone()is None
  repo.create_user(a['id'],a['email'],a['name'],hash_password(a['password']),now)
print(json.dumps({'createdActors':len(x['actors']),'officialHashAndAccountsRepository':True,'original3Unchanged':True}))
"""
 result=json.loads(docker(['exec','-i',service_id('api'),'/app/backend/.venv/bin/python','-c',script],input=json.dumps(registry).encode(),timeout=90))
 registry['createdRows']['account_users']=len(actors);safe_write(REGISTRY,registry,True)
 safe_write(PUBLIC/'configuration.json',{'createdUTC':utc(),'origin':APP,'project':PROJECT,'steps':STEPS,'budgets':BUDGETS,
  'readMix':{'labList':0.4,'exerciseDetail':0.2,'learningOwnPractice':0.2,'ownWork':0.2},'payloadBytesApprox':1200,
  'RPSDefinition':'Completed HTTP responses per second; all status classes separately',
  'TPSDefinition':'200 SAVE responses with revision+1 and exact accepted artifact; verified durable by GET after each step',
  'SQLLabExecution':'Browser WASM; no server PostgreSQL exercise SQL execution',
  'TLS':'TLS1.3 only; CA file, hostname/SNI and validity verification; loopback resolver is process-local',
  'classroomThroughput':'NOT RUN: submission lifecycle belongs to separate functional QA',
  'cleanup':'Exact own registry IDs only; no truncation/pruning or modifications of original three users'})
 print(json.dumps(result))

async def create_work(actor):
 if actor.r.get('workId'):return await actor.work_view()
 r=await actor.request('POST','/api/learning/practice',json={'lab':actor.r['lab'],'domainId':'bookstore','level':actor.r['level'],'exerciseId':actor.r['exerciseId']})
 assert r.status_code==201,'Owned practice creation status='+str(r.status_code)
 actor.r['workId']=r.json()['id'];registry=json.loads(REGISTRY.read_text());registry['actors'][actor.index]=actor.r
 safe_write(REGISTRY,registry,True)
 r=await actor.request('PUT','/api/interviews/'+actor.r['workId'],json={'action':'start','stageId':'work','revision':0,'mutationId':str(uuid.uuid4())})
 assert r.status_code==200 and r.json()['revision']==1,'Owned work start failed'
 actor.revision=1;return r.json()

async def smoke(all_actors=False):
 install_resolver();registry=json.loads(REGISTRY.read_text());selected=registry['actors']if all_actors else registry['actors'][:1]
 checks=[]
 for i,rec in enumerate(selected):
  a=Actor(i,rec)
  try:
   await a.login_or_refresh();await create_work(a)
   for tick in range(10):
    r=await a.read(tick);assert r.status_code==200;checks.append({'actor':i+1,'kind':'read','status':200})
   r=await a.save();assert r.status_code==200
   previous=a.revision;v=await a.work_view();assert v['revision']==previous and a.sequence>=1
   assert a.tls_seen=={'TLSv1.3'}
   checks.append({'actor':i+1,'kind':'durableSAVE','status':200})
   registry=json.loads(REGISTRY.read_text());registry['actors'][i]=rec;registry['createdRows']['interview_sessions']=sum(bool(x.get('workId'))for x in registry['actors'])
   safe_write(REGISTRY,registry,True)
  finally:await a.close()
 report={'checkedUTC':utc(),'functionalOnly':True,'measuredLoadStarted':False,'actors':len(selected),'checks':checks,'TLS1_3':True,'revisionAndArtifactReadBack':True}
 safe_write(PUBLIC/('all-actors-smoke.json'if all_actors else 'single-user-smoke.json'),report)
 print(json.dumps({k:v for k,v in report.items()if k!='checks'}))

def units(value):
 match=re.fullmatch(r'([\d.]+)([KMGT]?i?B)',value.strip());assert match
 return float(match[1])*{'B':1,'kB':1000,'KB':1000,'MB':1000**2,'GB':1000**3,'TB':1000**4,'KiB':1024,'MiB':MIB,'GiB':GIB,'TiB':1024**4}[match[2]]

class Resources:
 def __init__(self):self.samples=[];self.stop=None;self.phase='preflight';self.client=psutil.Process();self.ids=None;self.initial_swap=None;self.deadline=None;psutil.cpu_percent();self.client.cpu_percent()
 def sample_sync(self):
  before=time.monotonic();state=containers();self.ids={r['service']:r['id']for r in state};limits={r['service']:r['memory_limit_bytes']for r in state}
  healthy=all(r['state']=='running'and r['health']in {'','healthy'}and not r['oom']for r in state if r['service']not in {'init-observe','storage-init'})and all(r['state']=='exited'and r['exit']==0 for r in state if r['service']in {'init-observe','storage-init'})
  stats=[]
  for line in docker(['stats','--no-stream','--format','{{json .}}',*[r['id']for r in state if r['state']=='running']],timeout=20).splitlines():
   x=json.loads(line);name=next(k for k,v in self.ids.items()if v.startswith(x['ID'])or x['ID'].startswith(v))
   stats.append({'service':name,'CPUPercent':float(x['CPUPerc'].strip('%')),'memoryWorkingSetBytes':units(x['MemUsage'].split('/')[0]),'memoryPercent':float(x['MemPerc'].strip('%')),'memoryLimitBytes':limits[name]})
  for metric in stats:
   lines=docker(['top',self.ids[metric['service']],'-eo','pid,rss']).splitlines()[1:]
   metric['aggregateProcessRSSBytes']=sum(int(row.split()[1])*1024 for row in lines if len(row.split())==2 and row.split()[1].isdigit())
  mem=psutil.virtual_memory();swap=psutil.swap_memory()
  av_code="import json,os;from app.media.config import MediaSettings;from app.media.antivirus import scanner_version;s=MediaSettings(enabled=False,clamd_host=os.environ.get('MEDIA_CLAMD_HOST','clamav'),clamd_port=int(os.environ.get('MEDIA_CLAMD_PORT','3310')),av_max_db_age_seconds=int(os.environ.get('MEDIA_AV_MAX_DB_AGE_SECONDS','604800')));e,v=scanner_version(s);print(json.dumps({'fresh':True,'engine':e,'databaseVersion':v,'maxDatabaseAgeSeconds':s.av_max_db_age_seconds}))"
  try:av=json.loads(docker(['exec',self.ids['media-worker'],'/app/backend/.venv/bin/python','-c',av_code],timeout=15))
  except Exception:av={'fresh':False}
  pg=json.loads(docker(['exec',self.ids['postgres'],'psql','-X','-qAt','--set','ON_ERROR_STOP=1','-U','analyst_owner','-d','analyst','-c',TELEMETRY_SQL]))
  result={'utc':utc(),'monotonic':time.monotonic(),'phase':self.phase,'hostCPUPercent':psutil.cpu_percent(),'availableRAMBytes':mem.available,
   'swapFreeBytes':swap.free,'swapoutBytes':swap.sout,'diskFreeBytes':shutil.disk_usage(ROOT).free,
   'clientCPUPercentOneCoreScale':self.client.cpu_percent(),'clientRSSBytes':self.client.memory_info().rss,
   'ready':healthy,'antivirus':av,'redisINFO':'NOT AVAILABLE: least-privilege cache ACL denies INFO; ACL unchanged','OOM':any(x['oom']for x in state),'containers':stats,'postgres':pg,'collectionSeconds':round(time.monotonic()-before,3)}
  self.samples.append(result);self.evaluate(result)
  safe_write(PUBLIC/'resources.json',self.samples)
  return result
 def sustained(self,key,predicate,seconds):
  last=self.samples[-1]['monotonic'];s=[x for x in self.samples if x['monotonic']>=last-seconds-11]
  return len(s)>=max(2,math.ceil(seconds/10))and last-s[0]['monotonic']>=seconds and all(predicate(x[key])for x in s)
 def evaluate(self,s):
  if self.deadline and time.monotonic()>=self.deadline:self.stop='bounded_test_time_budget'
  elif not s['ready']or s['OOM']:self.stop='readiness_or_OOM'
  elif not s['antivirus']['fresh']:self.stop='antivirus_unavailable_or_stale'
  elif s['diskFreeBytes']<13*GIB:self.stop='disk_below_13GiB'
  elif s['availableRAMBytes']<GIB:self.stop='available_RAM_below_1GiB'
  elif s['swapFreeBytes']<256*MIB:self.stop='swap_free_below_256MiB'
  elif self.sustained('availableRAMBytes',lambda x:x<1.5*GIB,30):self.stop='available_RAM_below_1.5GiB_30s'
  elif self.sustained('hostCPUPercent',lambda x:x>90,60):self.stop='host_CPU_above_90percent_60s'
  for service in self.ids or {}:
   ss=[x for x in self.samples if s['monotonic']-x['monotonic']<=41]
   if len(ss)>=4 and ss[-1]['monotonic']-ss[0]['monotonic']>=30 and all(any(y['service']==service and y['memoryPercent']>95 for y in x['containers'])for x in ss):self.stop='container_memory_above_95percent_30s:'+service
  old=next((x for x in reversed(self.samples)if s['monotonic']-x['monotonic']>=30),None)
  if old and s['swapoutBytes']-old['swapoutBytes']>128*MIB:self.stop='swapout_above_128MiB_per_30s'
 def allow_growth(self):
  s=self.samples[-1]
  return not self.stop and psutil.virtual_memory().available>=2*GIB and s['availableRAMBytes']>=2*GIB and not self.sustained('hostCPUPercent',lambda x:x>90,30)
 async def loop(self,finished):
  while not finished.is_set():
   began=time.monotonic()
   try:await asyncio.to_thread(self.sample_sync)
   except Exception as exc:
    self.stop='resource_monitor_failure:'+type(exc).__name__
    safe_write(PUBLIC/'monitor-failure.json',{'utc':utc(),'type':type(exc).__name__})
    break
   try:await asyncio.wait_for(finished.wait(),max(.01,10-(time.monotonic()-began)))
   except asyncio.TimeoutError:pass

def quantile(values,p):
 if not values:return None
 v=sorted(values);pos=(len(v)-1)*p;lo=math.floor(pos);hi=math.ceil(pos)
 return round(v[lo]+(v[hi]-v[lo])*(pos-lo),3)
def latency_summary(values):
 return {'samples':len(values),'min_ms':round(min(values),3)if values else None,'mean_ms':round(statistics.mean(values),3)if values else None,
  'p50_ms':quantile(values,.5),'p95_ms':quantile(values,.95)if len(values)>=200 else None,'p99_ms':quantile(values,.99)if len(values)>=1000 else None,'max_ms':round(max(values),3)if values else None}
def normalize_route(url):
 path=urlsplit(str(url)).path
 if path.startswith('/api/interviews/'):return '/api/interviews/{owned-work}'
 if '/exercises/'in path:return '/api/labs/{lab}/exercises/{exercise}'
 if path.startswith('/api/labs/'):return '/api/labs/{lab}/exercises'
 return path

async def run_step(spec,actors,resources):
 active=actors[:spec['actors']];samples=[];skipped=0;inflight=0;peak=0;reason=None;recent=collections.deque();latency_window_failures=0;last_window=0
 # Warm connections/routes outside steady-state; cannot mutate revisions concurrently.
 resources.phase=spec['name']+'-warmup'
 for a in active:
  await a.login_or_refresh();await a.work_view()
 for actor in active:
  if resources.stop:break
  for tick in [0,4,6,8]:
   r=await actor.read(tick)
   assert r.status_code==200,'Warmup status='+str(r.status_code)
  await asyncio.sleep(.05)
 await asyncio.sleep(2)
 resources.phase=spec['name'];start=time.monotonic();deadline=start+spec['seconds'];pending=set()
 async def one(actor,tick,scheduled):
  nonlocal inflight,peak,reason
  async with actor.lock:
   begin=time.monotonic();inflight+=1;started_concurrency=inflight;peak=max(peak,inflight);r=None;error=None;accepted=False
   try:
    r=await(actor.save()if spec['kind']=='save'else actor.read(tick))
    accepted=spec['kind']=='save'and r.status_code==200
    if 400<=r.status_code<500 and r.status_code!=429:reason='ACL_or_data_contract_status_'+str(r.status_code)
   except AssertionError:error='integrity_assertion';reason='data_integrity_failure'
   except Exception as exc:error=type(exc).__name__
   finally:
    end=time.monotonic();inflight-=1
   sample={'step':spec['name'],'started_s':round(begin-start,6),'completed_s':round(end-start,6),'duration_ms':round((end-begin)*1000,3),
    'generator_lag_ms':round(max(0,begin-scheduled)*1000,3),'route':normalize_route(r.url)if r else 'transport',
    'status':r.status_code if r else None,'error':error,'response_bytes':len(r.content)if r else 0,'request_bytes':len(r.request.content)if r else 0,'acceptedSAVE':accepted,'inflight_at_start':started_concurrency}
   samples.append(sample);recent.append(sample)
   while recent and end-start-recent[0]['completed_s']>30:recent.popleft()
   unexpected=sum(bool(x['error'])or(x['status']is not None and x['status']>=500)for x in recent)
   if unexpected>=3 or(len(recent)>=100 and unexpected/len(recent)>=.01):reason='unexpected_error_budget'
 tasks_expected=math.floor(spec['seconds']*spec['target'])
 for tick in range(tasks_expected):
  scheduled=start+tick/spec['target'];await asyncio.sleep(max(0,scheduled-time.monotonic()))
  if reason or resources.stop:break
  actor=active[tick%len(active)]
  if actor.lock.locked():skipped+=1;continue
  task=asyncio.create_task(one(actor,tick,scheduled));pending.add(task);task.add_done_callback(pending.discard)
  elapsed=time.monotonic()-start
  if elapsed-last_window>=30:
   last_window=elapsed;threshold=2000 if spec['kind']=='read'else 3000
   p=quantile([x['duration_ms']for x in recent],.95)
   latency_window_failures=latency_window_failures+1 if p and p>threshold else 0
   if latency_window_failures>=2:reason='two_30s_latency_budget_windows'
 if pending:await asyncio.gather(*pending)
 if not reason and not resources.stop and len(samples)+skipped==tasks_expected:
  await asyncio.sleep(max(0,deadline-time.monotonic()))
 end=time.monotonic();actual_elapsed=end-start
 # Only responses completed by the predeclared steady deadline count in headline throughput.
 steady=[x for x in samples if x['completed_s']<=spec['seconds']]
 elapsed=min(actual_elapsed,spec['seconds']);denominator=max(elapsed,.001)
 status=collections.Counter(str(x['status'])if x['status']is not None else 'transport'for x in samples)
 steady_status=collections.Counter(str(x['status'])if x['status']is not None else 'transport'for x in steady)
 errors=sum(bool(x['error'])or(x['status']is not None and x['status']>=500)for x in samples)
 accepted=sum(x['acceptedSAVE']for x in steady);http_completed=sum(x['status']is not None for x in steady)
 lag95=quantile([x['generator_lag_ms']for x in samples],.95)
 client_bound=resources.sustained('clientCPUPercentOneCoreScale',lambda x:x>90,30)
 invalid=bool(skipped or(lag95 is not None and lag95>50)or client_bound)
 with open(PUBLIC/(spec['name']+'-samples.csv'),'w',newline='')as f:
  w=csv.DictWriter(f,fieldnames=list(samples[0])if samples else ['step']);w.writeheader();w.writerows(samples)
 durable=True
 try:
  for a in active:
   old=a.revision;seq=a.sequence;await a.work_view()
   assert a.revision==old and a.sequence==seq,'Durable final readback differs'
 except Exception:
  durable=False;reason='post_window_durable_readback_failure'
 result={**spec,'startedUTC':(dt.datetime.now(dt.timezone.utc)-dt.timedelta(seconds=actual_elapsed)).isoformat(),'elapsedSeconds':round(elapsed,3),
  'scheduledRequests':tasks_expected,'attemptedRequests':len(samples),'completedWithinSteadyWindow':len(steady),'lateCompletions':len(samples)-len(steady),
  'skippedBusyActorSchedules':skipped,'HTTPCompletedRPS':round(http_completed/denominator,3),'successfulHTTPRPS':round(sum(x['status']is not None and 200<=x['status']<300 for x in steady)/denominator,3),
  'acceptedSaveTPS':round(accepted/denominator,3),'acceptedSaveCount':accepted,'acceptedSaveCountAll':sum(x['acceptedSAVE']for x in samples),'statusCounts':dict(status),'statusCountsWithinSteadyWindow':dict(steady_status),'unexpectedErrors':errors,
  'throttled429Count':status.get('429',0),'throttleRatio':status.get('429',0)/max(len(samples),1),'actualPeakConcurrency':peak,
  'responseBytes':sum(x['response_bytes']for x in samples),'latency':latency_summary([x['duration_ms']for x in samples]),
  'generatorLagP95_ms':lag95,'clientCPUBound':client_bound,'activeLabs':[a.r['lab']for a in active],'routeCounts':dict(collections.Counter(x['route']for x in samples)),'perRouteLatency':{route:latency_summary([x['duration_ms']for x in samples if x['route']==route])for route in sorted({x['route']for x in samples})},'invalidForCapacityClaim':invalid,'stopReason':reason or resources.stop,
  'durableReadBack':durable,'latencyHistogram_ms':{str(bound):sum(x['duration_ms']<=bound for x in samples)for bound in [5,10,20,50,100,200,500,1000,2000,3000,5000,10000]}}
 safe_write(PUBLIC/(spec['name']+'.json'),result)
 with open(PUBLIC/(spec['name']+'-samples.csv'),'w',newline='')as f:
  w=csv.DictWriter(f,fieldnames=list(samples[0])if samples else ['step']);w.writeheader();w.writerows(samples)
 resources.phase=spec['name']+'-cooldown';await asyncio.sleep(5)
 return result

async def benchmark(exclusive_go):
 assert exclusive_go,'Measured load requires root EXCLUSIVE_GO'
 assert not(PUBLIC/'results.json').exists(),'Prior measurement results exist; preserve them before an explicitly scoped rerun'
 configuration=json.loads((PUBLIC/'configuration.json').read_text());configuration.update(budgets=BUDGETS,steps=STEPS,scriptSHA256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),frozenUTC=utc());safe_write(PUBLIC/'configuration.json',configuration)
 install_resolver();registry=json.loads(REGISTRY.read_text());assert all(x.get('workId')and x.get('cookies')for x in registry['actors']),'Run functional all-actor smoke first'
 resources=Resources();resources.deadline=time.monotonic()+780;pre=await asyncio.to_thread(resources.sample_sync)
 assert pre['ready']and not pre['OOM']and pre['antivirus']['fresh'],'Stage or AV is not ready'
 assert sum(p.stat().st_size for p in PRIVATE.rglob('*')if p.is_file())<=100*MIB,'Fixture budget exceeded'
 assert sum(p.stat().st_size for p in PUBLIC.rglob('*')if p.is_file())<=256*MIB,'Result budget exceeded'
 assert pre['diskFreeBytes']>=16*GIB and pre['availableRAMBytes']>=2*GIB and pre['swapFreeBytes']>=512*MIB,'Preflight resource budget failed'
 states=containers();actors=[Actor(i,r)for i,r in enumerate(registry['actors'])];finished=asyncio.Event();monitor=asyncio.create_task(resources.loop(finished));results=[]
 meta={'startedUTC':utc(),'startedMoscow':dt.datetime.now(dt.timezone(dt.timedelta(hours=3))).isoformat(),'origin':APP,'project':PROJECT,
  'host':{'model':shell(['sysctl','-n','hw.model']).strip(),'architecture':platform.machine(),'CPUCount':psutil.cpu_count(),'physicalMemoryBytes':psutil.virtual_memory().total},
  'scriptSHA256':hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),'sourceSnapshotSHA256':hashlib.sha256('\n'.join(str(p.relative_to(ROOT))+':'+hashlib.sha256(p.read_bytes()).hexdigest()for pattern in ['backend/app/**/*.py','backend/migrations/*.sql','configs/stage/**/*','configs/docker/*','configs/storage/*']for p in sorted(ROOT.glob(pattern))if p.is_file()and '__pycache__'not in str(p)and p.stat().st_size<10*MIB).encode()).hexdigest(),'catalogSHA256':hashlib.sha256((ROOT/'backend/data/catalog.json').read_bytes()).hexdigest(),
  'serviceImageIDs':{x['service']:x['image']for x in states},'resourceLimitsBytes':{x['service']:x['memory_limit_bytes']for x in states},
  'dockerInfo':json.loads(docker(['info','--format','{"CPUs":{{.NCPU}},"memoryBytes":{{.MemTotal}}}'])),
  'technicalPGMetric':'xact_commit sampled separately including telemetry/read/auth and sampler queries; not business TPS',
  'backgroundContours':'native8088/API3008/PG and old Alloy were offline before this stage; UAT8180/copy8181 and old observability remain running',
  'generatorVersions':{'Python':platform.python_version(),'httpx':httpx.__version__,'psutil':psutil.__version__,'OpenSSL':ssl.OPENSSL_VERSION,'HTTP2Enabled':False,'maxConnectionsPerActor':1,'keepaliveExpirySeconds':120},'byteMetric':'Request body bytes and decoded response body bytes; excludes headers and TLS wire overhead','sameHostGenerator':True,'budgets':BUDGETS,'exclusiveGoRecorded':True,'fixturesAutoTeardown':'Exact registry teardown is mandatory after QA reports/screens; invocation in finally by coordinator'}
 safe_write(PUBLIC/'run-metadata.json',meta)
 try:
  for a in actors:await a.login_or_refresh();v=await a.work_view();assert v['config']['stages'][0].get('untimed')and v['state']['stages']['work'].get('deadlineAt')is None,'Practice must be untimed by normal contract'
  meta['practiceTiming']={'untimedByNormalPracticeContract':True,'deadlineAt':None,'limitDisabledByTest':False}
  registry['actors']=[a.r for a in actors];safe_write(REGISTRY,registry,True)
  safe_write(PUBLIC/'run-metadata.json',meta)
  resources.phase='idle-baseline';await asyncio.sleep(30)
  baseline=[x for x in resources.samples if x['phase']=='idle-baseline']
  for spec in STEPS:
   if time.monotonic()+spec['seconds']+8>resources.deadline:
    resources.stop='bounded_test_time_budget';break
   if not resources.allow_growth():break
   result=await run_step(spec,actors,resources);results.append(result)
   safe_write(PUBLIC/'results.json',{'metadata':meta,'steps':results,'stopReason':resources.stop,'finishedUTC':None})
   if result['stopReason']or result['invalidForCapacityClaim']or result['throttleRatio']>=.05:break
  pg_delta=None
  if len(baseline)>=2:
   d=baseline[-1]['monotonic']-baseline[0]['monotonic'];pg_delta={'seconds':d,'commitsPerSecond':(baseline[-1]['postgres']['commits']-baseline[0]['postgres']['commits'])/d,'includesBackgroundAndPolling':True}
  report={'metadata':meta,'steps':results,'idlePostgresBaseline':pg_delta,'resourceStopReason':resources.stop,'finishedUTC':utc(),
   'TLSVersionsObserved':sorted(set().union(*(a.tls_seen for a in actors))),'HTTPVersionsObserved':sorted(set().union(*(a.http_seen for a in actors))),'connectionReuse':{'uniqueStreamsPerActor':[len(a.connections_seen)for a in actors],'keepaliveConfigured':True},
   'capacityClaim':'Tested lower bound for this same-host Mac stage, never maximum users or production SLA',
   'integrity':{'durableArtifactAndRevisionReadbackEveryStep':all(x['durableReadBack']for x in results),'originalAccountsUnmodifiedByHarness':True},
   'classroom':'NOT RUN; lifecycle functional QA reported separately','mediaAndInference':'Excluded; separately measured after LOAD_DONE'}
  for step in results:
   rs=[x for x in resources.samples if x['phase']==step['name']]
   if len(rs)>=2:
    elapsed=rs[-1]['monotonic']-rs[0]['monotonic']
    step['technicalPostgres']={'sampledSeconds':round(elapsed,3),'commitDelta':rs[-1]['postgres']['commits']-rs[0]['postgres']['commits'],'commitsPerSecond':round((rs[-1]['postgres']['commits']-rs[0]['postgres']['commits'])/elapsed,3),'includesTelemetryAuthReadAndSampler':True,'maxConnections':max(x['postgres']['connections']for x in rs),'maxWaitingLocks':max(x['postgres']['waitingLocks']for x in rs),'maxBlockerCount':max(x['postgres']['blockerCount']for x in rs)}
    step['resources']={'hostCPUMaxPercent':max(x['hostCPUPercent']for x in rs),'availableRAMMinBytes':min(x['availableRAMBytes']for x in rs),'swapFreeMinBytes':min(x['swapFreeBytes']for x in rs),'diskFreeMinBytes':min(x['diskFreeBytes']for x in rs),'clientCPUMaxPercentOneCoreScale':max(x['clientCPUPercentOneCoreScale']for x in rs),'clientRSSMaxBytes':max(x['clientRSSBytes']for x in rs)}
  safe_write(PUBLIC/'results.json',report)
  print(json.dumps({'LOAD_DONE':True,'stepsCompleted':len(results),'resourceStopReason':resources.stop,'lastStep':results[-1]if results else None,'report':str(PUBLIC/'results.json')}))
 except Exception as exc:
  safe_write(PUBLIC/'run-failure.json',{'utc':utc(),'type':type(exc).__name__,'completedSteps':results,'resourceStopReason':resources.stop,'metadata':meta})
  raise
 finally:
  finished.set();await monitor
  await asyncio.gather(*(a.close()for a in actors))
  registry['actors']=[a.r for a in actors];registry['loadFinishedUTC']=utc();safe_write(REGISTRY,registry,True)
  # Fixtures remain registered for the coordinator's post-report exact teardown;
  # never silently remove actor data while another acceptance check is using it.

def teardown():
 registry=json.loads(REGISTRY.read_text());assert registry['project']==PROJECT
 if registry.get('removed'):print(json.dumps({'alreadyRemoved':True}));return
 ids=[a['id']for a in registry['actors']];works=[a['workId']for a in registry['actors']if a.get('workId')]
 assert len(ids)==16 and len(set(ids))==16 and not(set(ids)&set(registry['originalAccountIDs']))
 script="""import json,sys,pathlib,psycopg,hashlib
x=json.load(sys.stdin);p=pathlib.Path('/run/secrets/PG_APP_PASSWORD').read_text().strip()
with psycopg.connect('postgresql://analyst_app:'+p+'@postgres:5432/analyst')as c:
 c.execute('SELECT pg_advisory_xact_lock(619293009)')
 originals=c.execute('SELECT * FROM account_users WHERE id=ANY(%s)ORDER BY id',(x['originalAccountIDs'],)).fetchall()
 own=c.execute('SELECT id,owner_user_id,homework_id FROM interview_sessions WHERE owner_user_id=ANY(%s)',(x['ids'],)).fetchall()
 assert {r[0]for r in own}==set(x['works'])and all(r[1]in x['ids']and r[2]is None for r in own)
 assert not c.execute('SELECT 1 FROM learning_submissions WHERE run_id=ANY(%s)',(x['works'],)).fetchone()
 counts={}
 rate_ids=['login-email:'+hashlib.sha256(a['email'].encode()).hexdigest()for a in x['actors']]
 counts['account_rate_limits_owned_email']=c.execute('DELETE FROM account_rate_limits WHERE id=ANY(%s)',(rate_ids,)).rowcount
 for table,col,values in [('interview_history','session_id',x['works']),('interview_sessions','id',x['works']),('account_users','id',x['ids'])]:
  counts[table]=c.execute('DELETE FROM '+table+' WHERE '+col+'=ANY(%s)',(values,)).rowcount
 assert c.execute('SELECT * FROM account_users WHERE id=ANY(%s)ORDER BY id',(x['originalAccountIDs'],)).fetchall()==originals
 assert c.execute('SELECT count(*)FROM account_users WHERE id=ANY(%s)',(x['ids'],)).fetchone()[0]==0
print(json.dumps({'removedExactOwnRows':counts,'original3Exact':True,'noGlobalDeletion':True}))
"""
 result=json.loads(docker(['exec','-i',service_id('api'),'/app/backend/.venv/bin/python','-c',script],input=json.dumps({'ids':ids,'works':works,'originalAccountIDs':registry['originalAccountIDs'],'actors':[{'email':a['email']}for a in registry['actors']]}).encode()))
 registry['removed']=True;registry['teardownRequired']=False;registry['removedUTC']=utc();safe_write(REGISTRY,registry,True)
 safe_write(PUBLIC/'teardown.json',result);print(json.dumps(result))

def main():
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('action',choices=['prepare','smoke','all-actors-smoke','preflight','run','teardown']);p.add_argument('--exclusive-go',action='store_true');args=p.parse_args()
 if args.action=='prepare':prepare()
 elif args.action=='smoke':asyncio.run(smoke())
 elif args.action=='all-actors-smoke':asyncio.run(smoke(True))
 elif args.action=='preflight':print(json.dumps(Resources().sample_sync()))
 elif args.action=='run':asyncio.run(benchmark(args.exclusive_go))
 elif args.action=='teardown':teardown()
if __name__=='__main__':
 try:main()
 except Exception as exc:
  # Avoid printing HTTP exceptions (may include URLs) or authentication values.
  print(json.dumps({'failed':True,'errorType':type(exc).__name__,'safeMessage':str(exc)if isinstance(exc,AssertionError)else 'See private controlled diagnostics'}));raise SystemExit(1)

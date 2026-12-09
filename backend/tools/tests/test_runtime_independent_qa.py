"""Independent OS-process diagnostics checks with owned fixture roots only."""
import json,os,pathlib,socket,subprocess,sys,time,uuid
from urllib.parse import urlsplit,urlunsplit,parse_qsl,urlencode,quote
import psycopg
from psycopg import sql
import psutil
import pytest
from test_runtime_diagnostics import isolated,TOOLS
import runtime_local as runtime
ROOT=pathlib.Path(__file__).resolve().parents[3]


def healthy_program(ports,delay=0):
 return '''import socket,threading,signal,time,sys
time.sleep(DELAY)
servers=[]
for port in PORTS:
 s=socket.socket();s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind(('127.0.0.1',port));s.listen();servers.append(s)
def serve(s):
 while True:
  c,_=s.accept()
  with c:
   c.recv(2048);c.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\n{}')
for s in servers:threading.Thread(target=serve,args=(s,),daemon=True).start()
signal.signal(signal.SIGTERM,lambda *a:sys.exit(0))
while True:time.sleep(.1)
'''.replace('PORTS',repr(ports)).replace('DELAY',repr(delay))


def test_qa_actual_backend_wrong_schema_is_diagnosed_without_secret_or_sql(tmp_path,monkeypatch):
 url=os.environ['ANALYST_TEST_DATABASE_URL'];schema='qa_technical_schema_'+uuid.uuid4().hex;u=urlsplit(url);options=dict(parse_qsl(u.query));options['options']='-c search_path='+schema;scoped=urlunsplit((u.scheme,u.netloc,u.path,urlencode(options,quote_via=quote),u.fragment))
 with psycopg.connect(url,autocommit=True)as db:
  db.execute(sql.SQL('CREATE SCHEMA {}').format(sql.Identifier(schema)))
  db.execute(sql.SQL('CREATE TABLE {}.schema_migrations(version TEXT PRIMARY KEY,checksum TEXT NOT NULL)').format(sql.Identifier(schema)))
 try:
  p=isolated(tmp_path,monkeypatch,'');program='import os,uvicorn\nfrom app.main import create_app\nfrom app.core.config import Settings\nos.environ.update(CUSTOMER_MODEL_ENDPOINT="http://127.0.0.1:11434",CUSTOMER_MODEL_NAME="qwen3:4b-instruct",CUSTOMER_MODEL_TIMEOUT_SECONDS="25")\nsettings=Settings(database_url=os.environ["DATABASE_URL"],redis_url="redis://unused.invalid/0")\nuvicorn.run(create_app(settings),host="127.0.0.1",port=int(os.environ["API_PORT"]),proxy_headers=False,log_level="warning",access_log=False)\n';(tmp_path/'backend/tools/run_local.py').write_text(program)
  monkeypatch.setenv('DATABASE_URL',scoped);monkeypatch.setenv('API_PORT',str(p['ports']['api']));monkeypatch.setenv('API_HOST','127.0.0.1')
  with pytest.raises(runtime.StartupFailure)as error:runtime.start(p,timeout=10)
  assert error.value.details['code']=='LAUNCHER_EXITED'
  log=(tmp_path/'.local/runtime/launcher.log').read_text();assert 'schema_check_failed'in log
  assert schema not in log and scoped not in log and 'SELECT'not in log
  password=u.password
  if password:assert password not in log
  assert json.loads((tmp_path/'.local/runtime/runner-exit.json').read_text())['exitCode']!=0
 finally:
  with psycopg.connect(url,autocommit=True)as db:db.execute(sql.SQL('DROP SCHEMA {} CASCADE').format(sql.Identifier(schema)))


def test_qa_two_real_control_processes_cannot_start_duplicate_launcher(tmp_path,monkeypatch):
 p=isolated(tmp_path,monkeypatch,'');(tmp_path/'backend/tools/run_local.py').write_text(healthy_program(list(p['ports'].values()),1.2))
 code='import runtime_local as r,os,json,sys;from pathlib import Path;r.ROOT=Path(os.environ["QA_ROOT"]);r.STATE=r.ROOT/".local/runtime/launcher.json";r.profile=lambda:json.loads(os.environ["QA_PROFILE"]);r.apply_profile_environment=lambda p:None;sys.argv=["runtime_local","start"];sys.exit(r.cli())'
 env={**os.environ,'PYTHONPATH':str(TOOLS),'QA_ROOT':str(tmp_path),'QA_PROFILE':json.dumps(p)};first=subprocess.Popen([sys.executable,'-c',code],env=env,cwd=tmp_path,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
 try:
  deadline=time.monotonic()+5
  while not runtime.STATE.exists()and time.monotonic()<deadline:time.sleep(.03)
  assert runtime.STATE.exists()
  second=subprocess.run([sys.executable,'-c',code],env=env,cwd=tmp_path,capture_output=True,text=True,timeout=5)
  assert second.returncode==1 and json.loads(second.stderr)['code']=='CONTROL_BUSY'
  output,stderr=first.communicate(timeout=10);assert first.returncode==0
  result=json.loads(output);assert result['apiReady']and result['nginxReady'];assert runtime.owned_process(p).pid==result['launcherPid']
 finally:
  if first.poll()is None:first.terminate();first.communicate(timeout=5)
  runtime.stop(p)


def test_qa_retained_timeout_process_can_become_ready_without_duplicate_start(tmp_path,monkeypatch):
 p=isolated(tmp_path,monkeypatch,'');(tmp_path/'backend/tools/run_local.py').write_text(healthy_program(list(p['ports'].values()),.8))
 try:
  with pytest.raises(runtime.StartupFailure)as error:runtime.start(p,timeout=.1)
  assert error.value.details['code']=='READINESS_TIMEOUT';pid=runtime.owned_process(p).pid
  deadline=time.monotonic()+5
  while time.monotonic()<deadline:
   current=runtime.status(p)
   if current['apiReady']and current['nginxReady']:break
   time.sleep(.05)
  recovered=runtime.start(p);assert recovered['launcherPid']==pid and recovered['apiReady']and recovered['nginxReady']
 finally:runtime.stop(p)


def test_qa_wrong_live_pid_identity_is_not_signalled(tmp_path,monkeypatch):
 p=isolated(tmp_path,monkeypatch,'');foreign=subprocess.Popen([sys.executable,'-c','import time;time.sleep(20)'],cwd=tmp_path)
 try:
  runtime.STATE.parent.mkdir(mode=0o700,parents=True,exist_ok=True);runtime.STATE.write_text(json.dumps({'pid':foreign.pid,'created_at':psutil.Process(foreign.pid).create_time(),'root':str(tmp_path),'installation_id':p['installation_id'],'script':str(tmp_path/'backend/tools/runtime_capture.py')}));runtime.STATE.chmod(0o600)
  with pytest.raises(runtime.StartupFailure)as error:runtime.stop(p)
  assert error.value.details['code']=='PID_IDENTITY_MISMATCH';assert foreign.poll()is None
 finally:foreign.terminate();foreign.wait(5)

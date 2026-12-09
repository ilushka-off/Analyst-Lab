"""Real isolated capture/child failure paths; never touch an installed profile."""
from pathlib import Path
import json,os,shutil,socket,subprocess,sys,time
from types import SimpleNamespace
import pytest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import runtime_local as runtime
from runtime_logs import safe_startup_line
TOOLS=Path(__file__).resolve().parents[1]


def isolated(tmp_path,monkeypatch,program):
    tools=tmp_path/'backend/tools';tools.mkdir(parents=True);(tmp_path/'.local').mkdir(mode=0o700)
    for name in ['runtime_capture.py','runtime_logs.py']:shutil.copyfile(TOOLS/name,tools/name)
    (tools/'run_local.py').write_text(program)
    monkeypatch.setattr(runtime,'ROOT',tmp_path);monkeypatch.setattr(runtime,'STATE',tmp_path/'.local/runtime/launcher.json');monkeypatch.setattr(runtime,'apply_profile_environment',lambda p:None)
    ports=[]
    for _ in range(2):
        with socket.socket() as sock:sock.bind(('127.0.0.1',0));ports.append(sock.getsockname()[1])
    return {'ports':{'http':ports[0],'api':ports[1]},'public_origin':f'http://127.0.0.1:{ports[0]}','profile':'isolated-qa','installation_id':'test','customer_model_endpoint':f'http://127.0.0.1:{ports[1]}'}


def test_child_crash_retains_bounded_closed_stderr_after_supervisor_exits(tmp_path,monkeypatch):
    p=isolated(tmp_path,monkeypatch,'import sys\nprint("postgresql://name:CANARY_SECRET@localhost/db SELECT CANARY_SQL",file=sys.stderr)\nraise SystemExit(17)\n')
    with pytest.raises(runtime.StartupFailure) as failure:runtime.start(p,timeout=3)
    assert failure.value.details['code']=='LAUNCHER_EXITED'
    log=(tmp_path/'.local/runtime/launcher.log').read_text();assert 'CANARY' not in log and 'SELECT' not in log and 'postgresql://' not in log
    assert json.loads((tmp_path/'.local/runtime/runner-exit.json').read_text())['exitCode']==17
    assert (tmp_path/'.local/runtime/launcher.log').stat().st_mode&0o777==0o600


def test_timeout_is_non_success_and_owned_retained_process_can_stop(tmp_path,monkeypatch):
    p=isolated(tmp_path,monkeypatch,'import time\ntime.sleep(30)\n')
    try:
        with pytest.raises(runtime.StartupFailure,match='READINESS_TIMEOUT'):runtime.start(p,timeout=.4)
        assert runtime.owned_process(p) is not None
        assert json.loads((tmp_path/'.local/runtime/last-start.json').read_text())['code']=='READINESS_TIMEOUT'
    finally:runtime.stop(p)
    assert runtime.owned_process(p) is None


def test_successful_isolated_start_repeated_start_and_restart(tmp_path,monkeypatch):
    p=isolated(tmp_path,monkeypatch,'')
    program='''import json,socket,threading,signal,time,sys
print(json.dumps({'event':'startup_phase','phase':'fixture_init'}),flush=True)
servers=[]
for port in PORTS:
 sock=socket.socket();sock.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);sock.bind(('127.0.0.1',port));sock.listen();servers.append(sock)
print(json.dumps({'event':'startup_phase','phase':'fixture_bound'}),flush=True)
def serve(sock):
 while True:
  c,_=sock.accept()
  with c:
   c.recv(1024);c.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\n{}')
for server in servers:threading.Thread(target=serve,args=(server,),daemon=True).start()
signal.signal(signal.SIGTERM,lambda *a:sys.exit(0))
while True:time.sleep(.1)
'''.replace('PORTS',repr(list(p['ports'].values())))
    (tmp_path/'backend/tools/run_local.py').write_text(program)
    try:
        first=runtime.start(p,timeout=20);assert first['apiReady'] and first['nginxReady'] and first['detached']
        same=runtime.start(p);assert same['launcherPid']==first['launcherPid']
        runtime.stop(p);second=runtime.start(p,timeout=20);assert second['launcherPid']!=first['launcherPid']
    finally:runtime.stop(p)
    assert runtime.owned_process(p) is None


def test_port_refusal_records_errno_without_claiming_unobserved_owner(tmp_path,monkeypatch):
    p=isolated(tmp_path,monkeypatch,'raise SystemExit(90)')
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0));sock.listen();p['ports']['http']=sock.getsockname()[1]
        with pytest.raises(runtime.StartupFailure,match='PORT_UNAVAILABLE') as failure:runtime.start(p)
        assert failure.value.details['port']==sock.getsockname()[1] and failure.value.details['errno']>0
        assert sock.fileno()>=0 and not runtime.STATE.exists()


def test_raw_schema_errors_are_classified_without_sql_or_password():
    value=json.loads(safe_startup_line(b'RuntimeError: schema missing SELECT secret FROM password_table postgresql://x:y@local/db'))
    assert value['code']=='schema_check_failed' and value['errorType']=='RuntimeError'
    assert not any(x in str(value) for x in ['SELECT','password','postgresql','secret'])


def test_cli_refusal_has_nonzero_exit_and_closed_json_no_environment_echo(tmp_path,monkeypatch):
    p=isolated(tmp_path,monkeypatch,'raise SystemExit(90)')
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0));sock.listen();p['ports']['http']=sock.getsockname()[1]
        code="import runtime_local as r,sys;from pathlib import Path;r.ROOT=Path("+repr(str(tmp_path))+");r.STATE=r.ROOT/'.local/runtime/launcher.json';r.profile=lambda:"+repr(p)+";sys.argv=['runtime_local','start'];sys.exit(r.cli())"
        result=subprocess.run([sys.executable,'-c',code],env={**os.environ,'PYTHONPATH':str(TOOLS),'DATABASE_URL':'postgresql://x:CANARY_SECRET@localhost/db'},capture_output=True,text=True,timeout=10)
        assert result.returncode==1 and result.stdout==''
        value=json.loads(result.stderr);assert value['code']=='PORT_UNAVAILABLE'
        assert 'CANARY' not in result.stderr and 'postgresql' not in result.stderr
        assert sock.fileno()>=0


def test_structured_capture_does_not_accept_free_text_diagnostic_fields():
    value=json.loads(safe_startup_line(b'{"event":"startup_failed","code":"CANARY_SECRET","phase":"CANARY_SQL","message":"SELECT password FROM users","errorType":"RuntimeError"}'))
    assert value=={'event':'startup_failed','errorType':'RuntimeError'}


def test_control_lock_refuses_concurrent_operation_without_stopping_process(tmp_path):
    with runtime.control_lock(tmp_path/'control.lock'):
        with pytest.raises(runtime.StartupFailure,match='CONTROL_BUSY'):
            with runtime.control_lock(tmp_path/'control.lock'):raise AssertionError('must never enter')


def test_successful_nginx_stderr_is_not_a_failure_or_reflected_filename():
    for line in [b'nginx: the configuration file /secret/path/nginx.conf syntax is ok',b'nginx: configuration file /secret/path/nginx.conf test is successful']:
        value=json.loads(safe_startup_line(line));assert value['code']=='proxy_configuration_valid' and value['level']=='info';assert '/secret' not in str(value)
    value=json.loads(safe_startup_line(b'nginx: [emerg] invalid configuration SECRET'));assert value['code']=='proxy_configuration_failed' and value['level']=='error';assert 'SECRET' not in str(value)

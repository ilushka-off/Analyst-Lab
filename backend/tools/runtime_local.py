"""Start/status/stop only this installation's detached native application launcher."""
from __future__ import annotations
import argparse,json,os,signal,socket,subprocess,sys,time,fcntl,stat
from contextlib import contextmanager
from pathlib import Path
import urllib.request
import psutil
from local_services import ROOT,private_json
from installation import load_installation,apply_profile_environment

STATE=ROOT/'.local/runtime/launcher.json'

class StartupFailure(RuntimeError):
    def __init__(self,code,**details):
        self.details={'code':code,**details};super().__init__(code)


def failure(code,**details):
    value={'status':'failed','code':code,'at':time.time(),**details}
    private_json(STATE.parent/'last-start.json',value)
    raise StartupFailure(code,**details)


@contextmanager
def control_lock(path):
    descriptor=os.open(path,os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
    try:
        value=os.fstat(descriptor)
        if not stat.S_ISREG(value.st_mode) or value.st_uid!=os.getuid() or value.st_nlink!=1:raise StartupFailure('UNSAFE_CONTROL_LOCK')
        os.fchmod(descriptor,0o600)
        try:fcntl.flock(descriptor,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:raise StartupFailure('CONTROL_BUSY') from None
        yield
    finally:os.close(descriptor)


def profile():
    p=load_installation()
    if not p:raise StartupFailure('PROFILE_NOT_INITIALIZED')
    return p


def owned_process(p):
    if not STATE.exists():return None
    if STATE.is_symlink() or STATE.stat().st_mode&0o077:raise StartupFailure('UNSAFE_LAUNCHER_METADATA')
    s=json.loads(STATE.read_text())
    if s.get('installation_id')!=p['installation_id'] or s.get('root')!=str(ROOT):raise StartupFailure('PROFILE_IDENTITY_MISMATCH')
    try:
        child=psutil.Process(s['pid'])
        if child.status()==psutil.STATUS_ZOMBIE:return None
        if abs(child.create_time()-s['created_at'])>.01:return None
        c=child.cmdline()
        allowed={ROOT/'backend/tools/run_local.py',ROOT/'backend/tools/runtime_capture.py'}
        expected=Path(s.get('script',str(ROOT/'backend/tools/run_local.py'))).resolve()
        if expected not in allowed or child.uids().real!=os.getuid() or child.cwd()!=str(ROOT) or not c or Path(c[-1]).resolve()!=expected:raise StartupFailure('PID_IDENTITY_MISMATCH')
        return child
    except psutil.NoSuchProcess:return None


def http_json(url):
    try:
        opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(url,timeout=2) as response:
            raw=response.read()
            try:return json.loads(raw)
            except ValueError:return {'httpStatus':response.status} if response.status==200 else None
    except (OSError,ValueError):return None


def status(p):
    process=owned_process(p);api=http_json(f'http://127.0.0.1:{p["ports"]["api"]}/healthz');web=http_json(p['public_origin']+'/healthz');model=http_json(p['customer_model_endpoint']+'/api/tags')
    result={'url':p['public_origin']+'/learning','profile':p['profile'],'installation_id':p['installation_id'],'launcherRunning':bool(process),'launcherPid':process.pid if process else None,'detached':bool(process and os.getsid(process.pid)==process.pid),'apiReady':api is not None,'nginxReady':web is not None,'model':{'endpoint':p['customer_model_endpoint'],'shared':bool(p.get('model_service_shared')),'ready':bool(model and any(x.get('name')=='qwen3:4b-instruct' for x in model.get('models',[])))},'logs':str(ROOT/'.local/runtime'),'ports':p['ports']}
    diagnostic=STATE.parent/'last-start.json'
    if diagnostic.is_file() and not diagnostic.is_symlink():result['lastStart']=json.loads(diagnostic.read_text())
    return result


def start(p,*,timeout=120):
    current=owned_process(p)
    if current:
        result=status(p)
        if not result['apiReady'] or not result['nginxReady']:failure('OWNED_NOT_READY',phase='readiness',launcherRetained=True)
        return result
    for key in ['http','api']:
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
            try:sock.bind(('127.0.0.1',p['ports'][key]))
            except OSError as error:failure('PORT_UNAVAILABLE',phase='port_check',service=key,port=p['ports'][key],errno=error.errno)
    apply_profile_environment(p)
    directory=STATE.parent;directory.mkdir(parents=True,exist_ok=True,mode=0o700);directory.chmod(0o700)
    boot=directory/'capture-failure.log'
    fd=os.open(boot,os.O_WRONLY|os.O_CREAT|os.O_TRUNC|os.O_NOFOLLOW,0o600);os.fchmod(fd,0o600)
    with os.fdopen(fd,'wb') as output:
        child=subprocess.Popen([sys.executable,str(ROOT/'backend/tools/runtime_capture.py')],cwd=ROOT,env={**os.environ,'ANALYST_SERVICE_LOGS':'1','PYTHONUNBUFFERED':'1'},stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=output,start_new_session=True)
    info=psutil.Process(child.pid);private_json(STATE,{'owner':'analyst-local-launcher-v2','pid':child.pid,'created_at':info.create_time(),'root':str(ROOT),'script':str(ROOT/'backend/tools/runtime_capture.py'),'installation_id':p['installation_id']})
    deadline=time.monotonic()+timeout
    while time.monotonic()<deadline:
        if child.poll() is not None:failure('LAUNCHER_EXITED',phase='readiness',exitCode=child.returncode)
        if http_json(p['public_origin']+'/healthz') is not None and http_json(f'http://127.0.0.1:{p["ports"]["api"]}/healthz') is not None:
            private_json(STATE.parent/'last-start.json',{'status':'ready','at':time.time()});return status(p)
        time.sleep(.25)
    failure('READINESS_TIMEOUT',phase='readiness',launcherRetained=True)


def stop(p):
    process=owned_process(p)
    if process:
        process.send_signal(signal.SIGTERM)
        try:process.wait(20)
        except psutil.TimeoutExpired:raise RuntimeError('Owned launcher did not stop gracefully; no force kill performed') from None
    return {'launcherStopped':True,'profileDataPreserved':True,'supportServicesRetained':True,'message':'PostgreSQL/Redis/MinIO/ClamAV and shared Ollama retain their separately managed processes'}


def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('action',choices=['start','status','stop','restart']);args=parser.parse_args();p=profile()
    if args.action=='status':result=status(p)
    else:
        lock=ROOT/'.local/runtime-control.lock'
        with control_lock(lock):
            if args.action=='stop':result=stop(p)
            elif args.action=='restart':stop(p);result=start(p)
            else:result=start(p)
    print(json.dumps(result,ensure_ascii=False,indent=2))


def cli():
    try:
        main()
        return 0
    except StartupFailure as error:
        print(json.dumps({'status':'failed',**error.details,'diagnostics':str(STATE.parent/'last-start.json'),'logs':str(STATE.parent/'launcher.log')}),file=sys.stderr)
        return 1
    except BlockingIOError:
        print(json.dumps({'status':'failed','code':'CONTROL_BUSY'}),file=sys.stderr)
        return 1
    except Exception as error:
        print(json.dumps({'status':'failed','code':'RUNTIME_CONTROL_FAILED','errorType':type(error).__name__,'diagnostics':str(STATE.parent/'last-start.json')}),file=sys.stderr)
        return 1


if __name__=='__main__':raise SystemExit(cli())

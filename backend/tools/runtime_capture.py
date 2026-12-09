"""Durable, bounded diagnostic capture for the owned native runner (no raw stderr)."""
from __future__ import annotations
import json,os,signal,subprocess,sys,time
from pathlib import Path
from runtime_logs import RotatingOutput,secret_values,safe_startup_line
ROOT=Path(__file__).resolve().parents[2]

def save(path,data):
    temporary=path.with_suffix('.tmp')
    fd=os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_TRUNC|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,'w') as f:json.dump(data,f)
    os.replace(temporary,path)


def main():
    folder=ROOT/'.local/runtime';folder.mkdir(parents=True,exist_ok=True,mode=0o700)
    secrets_env=dict(os.environ)
    for name in ['services.json','media-services.json']:
        p=ROOT/'.local'/name
        if p.is_file():
            value=json.loads(p.read_text());secrets_env.update(value.get('environment',value))
    sink=RotatingOutput(folder/'launcher.log',secret_values(secrets_env),max_bytes=256*1024,backups=2)
    child=None
    def stop(_signal,_frame):
        if child and child.poll() is None:child.terminate()
    signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
    try:
        child=subprocess.Popen([sys.executable,str(ROOT/'backend/tools/run_local.py')],cwd=ROOT,env={**os.environ,'PYTHONUNBUFFERED':'1'},stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
        save(folder/'runner.json',{'pid':child.pid,'root':str(ROOT),'startedAt':time.time()})
        while data:=child.stdout.readline(65536):
            if len(data)==65536 and not data.endswith(b'\n'):
                while data and not data.endswith(b'\n'):data=child.stdout.readline(65536)
                sink.write(safe_startup_line(b'oversized output'))
            else:sink.write(safe_startup_line(data))
        code=child.wait();result={'event':'runner_exit','level':'error' if code else 'info','exitCode':code,'at':time.time()}
        sink.write((json.dumps(result)+'\n').encode());save(folder/'runner-exit.json',result)
        return code if code>=0 else 128-code
    finally:
        if child and child.poll() is None:
            child.terminate()
            try:child.wait(15)
            except subprocess.TimeoutExpired:child.kill();child.wait()
        sink.close()

if __name__=='__main__':
    try:raise SystemExit(main())
    except Exception as error:
        # Never stringify exceptions: configuration errors can include credentials.
        print(json.dumps({'event':'capture_failed','errorType':type(error).__name__}),file=sys.stderr)
        raise SystemExit(1) from None

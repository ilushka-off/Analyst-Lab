"""Start nginx and FastAPI against the configured private PostgreSQL/Redis services."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time
import urllib.request

from local_services import ROOT,load_services,ensure_running,binary
from media_services import load_media_config,ensure_minio
from customer_services import ensure_customer_model

PHASE='initializing'

def phase(name):
    global PHASE
    PHASE=name
    print(json.dumps({'event':'startup_phase','phase':name,'level':'info','at':time.time()}),flush=True)


class RunnerFailure(RuntimeError):
    def __init__(self,code,**details):self.code,self.details=code,details;super().__init__(code)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build",action="store_true")
    args=parser.parse_args()
    phase('profile')
    os.chdir(ROOT)
    from installation import load_installation, apply_profile_environment
    installation = load_installation()
    if installation: apply_profile_environment(installation)
    services=load_services()
    phase('dependencies')
    ensure_running(services)
    media_config=load_media_config(optional=True)
    env={**(media_config.get("environment",{}) if media_config else {}),**os.environ}
    telemetry_file=ROOT/".local/observability/manifest.json"
    if installation and telemetry_file.is_file():
        telemetry=json.loads(telemetry_file.read_text())
        if telemetry.get("installation_id")!=installation["installation_id"] or telemetry.get("root")!=str(ROOT):
            raise RuntimeError("Observability metadata belongs to another installation")
        env.update(ANALYST_TELEMETRY_ENABLED="1",OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://127.0.0.1:14318/v1/traces",OTEL_SERVICE_NAME="api",ANALYST_ENV="local")
    ensure_customer_model(env)
    if media_config and env.get("MEDIA_ENABLED")=="1":
        ensure_minio(media_config)
        if env.get("MEDIA_CLAMD_SOCKET"):
            from antivirus_services import ensure_running as ensure_antivirus
            ensure_antivirus(media_config)
    port=int(os.environ.get("NGINX_PORT","8080"));api_port=int(os.environ.get("API_PORT","3001"))
    if port==api_port or not 1024<=port<=65535 or not 1024<=api_port<=65535:
        raise RuntimeError("Choose two different unprivileged ports")
    node=shutil.which("node");nginx=os.environ.get("NGINX_BINARY") or binary("nginx")
    if not node or not nginx:
        raise RuntimeError("Node.js for frontend tooling and nginx are required")
    if args.build or not (ROOT/"frontend/dist/asset-manifest.json").exists():
        phase('frontend_build')
        subprocess.run([node,"frontend/build.mjs"],check=True)
    phase('nginx_configuration')
    from runtime_logs import minimal_environment
    nginx_env=minimal_environment(os.environ)
    render_env={**nginx_env,"MEDIA_RELAY_TOKEN":env.get("MEDIA_RELAY_TOKEN","")}
    configured=subprocess.check_output([node,"configs/nginx/render.mjs","--out",".local/nginx-python","--root",str(ROOT/"frontend/dist"),"--upstream",f"127.0.0.1:{api_port}","--host","127.0.0.1","--port",str(port),"--media-endpoint",env.get("S3_ENDPOINT_INTERNAL","http://127.0.0.1:9000")],text=True,env=render_env)
    config=json.loads(configured)
    prefix=config["prefix"]+"/";config_path=config["configPath"]
    subprocess.run([nginx,"-p",prefix,"-c",config_path,"-e","stderr","-t"],check=True,env=nginx_env)
    children=[];stopping=False;log_threads=[]
    def spawn_service(name,args,service_env,redact_env=None):
        if os.environ.get("ANALYST_SERVICE_LOGS")=="1":
            from runtime_logs import spawn_logged
            return spawn_logged(args,env=service_env,path=ROOT/".local/runtime"/(name+".log"),threads=log_threads,redact_env=redact_env)
        return subprocess.Popen(args,env=service_env)
    def stop(_signal=None,_frame=None):
        nonlocal stopping
        stopping=True
        for child in children:
            if child.poll() is None:
                child.terminate()
    signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
    env={**env,"DATABASE_URL":os.environ.get("DATABASE_URL",services["database_url"]),"REDIS_URL":os.environ.get("REDIS_URL",services["redis_url"]),
         "PUBLIC_ORIGIN":os.environ.get("PUBLIC_ORIGIN",f"http://localhost:{port}"),"API_HOST":"127.0.0.1","API_PORT":str(api_port),"TRUST_PROXY":"loopback"}
    api=spawn_service("api",[sys.executable,"backend/tools/serve.py"],env)
    children.append(api)
    try:
        phase('api_readiness')
        healthy=False
        # A cold File Provider checkout may hydrate imports after process start.
        # Wait for readiness while still failing immediately if the API exits.
        startup_deadline=time.monotonic()+120
        while time.monotonic()<startup_deadline:
            if stopping or api.poll() is not None:
                break
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{api_port}/healthz",timeout=.5) as response:
                    healthy=response.status==200
                if healthy:
                    break
            except Exception:
                pass
            time.sleep(.1)
        if not healthy:
            if stopping:return
            raise RunnerFailure('API_EXITED' if api.poll() is not None else 'API_READINESS_TIMEOUT',**({'exitCode':api.returncode} if api.poll() is not None else {}))
        phase('web_services')
        if env.get("MEDIA_ENABLED")=="1":
            worker_env={**env,"PYTHONPATH":str(ROOT/"backend")}
            children.append(spawn_service("worker",[sys.executable,"-m","app.workers.media"],worker_env))
        children.append(spawn_service("nginx",[nginx,"-p",prefix,"-c",config_path,"-e","stderr","-g","daemon off;"],nginx_env,redact_env=env))
        print(f"Analyst Lab: {env['PUBLIC_ORIGIN']}/learning (FastAPI + PostgreSQL + Redis + nginx)",flush=True)
        phase('serving')
        while not stopping:
            if any(child.poll() is not None for child in children):
                raise RuntimeError("A local application service stopped")
            time.sleep(.2)
    finally:
        stop()
        for child in children:
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill();child.wait()
        for thread in log_threads:thread.join(timeout=2)
        # PostgreSQL and Redis retain their separately managed native processes.


if __name__=="__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception as error:
        detail={'event':'startup_failed','phase':PHASE,'level':'error','code':getattr(error,'code','STARTUP_FAILED'),'errorType':type(error).__name__}
        if isinstance(error,RunnerFailure):detail.update(error.details)
        if isinstance(error,subprocess.CalledProcessError):detail.update(code='COMMAND_EXITED',exitCode=error.returncode)
        if isinstance(error,OSError):detail['errno']=error.errno
        print(json.dumps(detail),file=sys.stderr,flush=True)
        raise SystemExit(1) from None

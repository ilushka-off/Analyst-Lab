"""Optional private, bounded per-service output for the native application runner."""
from __future__ import annotations
import os
import json
from datetime import datetime,timezone
from pathlib import Path
import re
import subprocess
import threading
from urllib.parse import urlsplit, unquote


def secret_values(environment):
    values=set()
    for key,value in environment.items():
        if isinstance(value,str) and len(value)>=6 and re.search(r'PASSWORD|SECRET|TOKEN|(?:ACCESS_)?KEY|DATABASE_URL|REDIS_URL',key,re.I):
            values.add(value)
            if '://' in value:
                try:
                    parsed=urlsplit(value)
                    if parsed.password: values.add(unquote(parsed.password))
                except ValueError: pass
    return sorted((v.encode() for v in values),key=len,reverse=True)


class RotatingOutput:
    def __init__(self,path,secrets=(),max_bytes=10*1024*1024,backups=3):
        self.path=Path(path);self.secrets=secrets;self.max_bytes=max_bytes;self.backups=backups
        self.path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        self.path.parent.chmod(0o700)
        if self.path.is_symlink():raise RuntimeError('Service log cannot be a symbolic link')
        self.handle=self._open()
    def _open(self):
        fd=os.open(self.path,os.O_WRONLY|os.O_CREAT|os.O_APPEND|os.O_NOFOLLOW,0o600);os.fchmod(fd,0o600)
        return os.fdopen(fd,'ab',buffering=0)
    def write(self,data):
        for secret in self.secrets:data=data.replace(secret,b'[redacted]')
        data=data[:self.max_bytes]
        if os.fstat(self.handle.fileno()).st_size+len(data)>self.max_bytes:
            self.handle.close()
            for i in range(self.backups,0,-1):
                source=self.path if i==1 else self.path.with_name(self.path.name+'.'+str(i-1))
                target=self.path.with_name(self.path.name+'.'+str(i))
                if source.exists():os.replace(source,target)
            self.handle=self._open()
        self.handle.write(data)
    def close(self):self.handle.close()


def minimal_environment(source):
    """Proxy tooling never receives inherited DB/S3 credentials or loader overrides."""
    return {key:source[key] for key in ('PATH','HOME','TMPDIR','LANG','LC_ALL','LC_CTYPE','TZ') if key in source}


def safe_startup_line(data):
    """Keep useful closed diagnostic fields; never persist raw SQL/DSN/traceback."""
    try:
        value=json.loads(data)
        if isinstance(value,dict) and value.get('event') in {'startup_phase','startup_failed','runner_exit'}:
            allowed={'event','phase','level','code','exitCode','errno','service','port','at','errorType'}
            clean={k:v for k,v in value.items() if k in allowed and isinstance(v,(str,int,float))}
            for k,v in list(clean.items()):
                if isinstance(v,str) and not re.fullmatch(r'[A-Za-z0-9_.-]{1,80}',v):clean.pop(k)
            enums={'phase':{'initializing','profile','dependencies','frontend_build','nginx_configuration','api_readiness','web_services','serving'},
                   'code':{'STARTUP_FAILED','API_EXITED','API_READINESS_TIMEOUT','COMMAND_EXITED'},
                   'level':{'error','info','warn'},'service':{'api','nginx','worker'}}
            for key,values in enums.items():
                if key in clean and clean[key] not in values:clean.pop(key)
            return (json.dumps(clean,separators=(',',':'))+'\n').encode()
    except (ValueError,UnicodeError):pass
    text=data.decode('utf-8',errors='replace')
    code='child_output_omitted'
    for pattern,reason in [('address already in use','address_in_use'),('connection refused','dependency_unreachable'),('modulenotfounderror','module_missing'),('permission denied','permission_denied'),('schema','schema_check_failed')]:
        if pattern in text.lower():code=reason;break
    kind=re.search(r'\b([A-Za-z]{1,40}(?:Error|Exception))\b',text)
    if 'nginx:' in text.lower():
        if 'syntax is ok' in text.lower() or 'test is successful' in text.lower():code='proxy_configuration_valid'
        elif 'test failed' in text.lower() or re.search(r'\[(?:error|crit|alert|emerg)\]',text):code='proxy_configuration_failed'
    level='error' if kind or code not in {'child_output_omitted','proxy_configuration_valid'} else 'info'
    return (json.dumps({'event':'startup_stderr','level':level,'code':code,**({'errorType':kind[1]} if kind else {})},separators=(',',':'))+'\n').encode()


def safe_proxy_line(data):
    """Never retain raw nginx stderr request/referrer/headers in local files."""
    try:
        value=json.loads(data)
        if isinstance(value,dict) and value.get('service')=='nginx':
            keys={'timestamp','service','level','event','method','path','status','duration_ms','trace_id','request_id'}
            return (json.dumps({k:v for k,v in value.items() if k in keys},ensure_ascii=False,separators=(',',':'))+'\n').encode()
    except (ValueError,UnicodeError):pass
    text=data.decode('utf-8',errors='replace')
    reason='proxy_runtime'
    for match,kind in [('limiting requests','rate_limited'),('upstream timed out','upstream_timeout'),('connect() failed','upstream_connect'),('client sent','invalid_request'),('open()','static_open')]:
        if match in text:reason=kind;break
    level='error' if re.search(r'\[(?:error|crit|alert|emerg)\]',text) else 'warn'
    return (json.dumps({'timestamp':datetime.now(timezone.utc).isoformat(),'service':'nginx','level':level,'event':'proxy_error','error_type':reason},separators=(',',':'))+'\n').encode()


def spawn_logged(args,*,env,path,threads,redact_env=None):
    sink=RotatingOutput(path,secret_values(redact_env if redact_env is not None else env));child=subprocess.Popen(args,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    def drain():
        try:
            while data:=child.stdout.readline(65536):
                if len(data)==65536 and not data.endswith(b'\n'):
                    while data and not data.endswith(b'\n'):data=child.stdout.readline(65536)
                    sink.write(b'[oversized service output omitted]\n')
                else:sink.write(safe_proxy_line(data) if Path(path).stem=="nginx" else data)
        finally:child.stdout.close();sink.close()
    thread=threading.Thread(target=drain,name='service-log-'+Path(path).stem,daemon=True);thread.start();threads.append(thread)
    return child

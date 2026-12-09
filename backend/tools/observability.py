"""Per-installation Docker observability; never receives app database or S3 secrets in containers."""
from __future__ import annotations
import argparse,json,os,re,secrets,shutil,socket,subprocess,sys,time,urllib.request,signal,stat,math
from datetime import datetime,timezone
from pathlib import Path
import psutil
from local_services import ROOT,load_services,private_json,private_text
from installation import load_installation

PRIVATE=ROOT/'.local/observability'
CONFIG=ROOT/'configs/observability'
PORTS={'grafana':3300,'loki':3310,'tempo':3320,'alloy':12345,'otlp_http':14318}
LOGGING={'log_min_messages':'log','log_statement':'none','log_duration':'on','log_min_duration_statement':'-1','log_min_duration_sample':'-1','log_transaction_sample_rate':'0','log_parameter_max_length':'0','log_parameter_max_length_on_error':'0','log_min_error_statement':'panic','log_error_verbosity':'terse','log_line_prefix':'%m [%p] app=%a sqlstate=%e '}


def docker_env():
    return {k:v for k,v in os.environ.items() if k in {'PATH','HOME','TMPDIR','DOCKER_HOST','DOCKER_CONTEXT','DOCKER_CONFIG'}}


def profile():
    p=load_installation()
    if not p:raise RuntimeError('Initialize this native installation first')
    return p


def command(metadata,*args,capture=False):
    result=subprocess.run(['docker','compose','--project-name',metadata['project'],'--env-file',str(PRIVATE/'compose.env'),'--file',str(CONFIG/'compose.yaml'),*args],cwd=ROOT,env=docker_env(),capture_output=capture,text=True,timeout=600)
    if result.returncode:raise RuntimeError('Observability Docker command failed; use observability:logs for details')
    return result.stdout if capture else ''


def load_metadata():
    path=PRIVATE/'manifest.json'
    if not path.is_file() or path.is_symlink():raise RuntimeError('Run observability:start once for this profile')
    data=json.loads(path.read_text());p=profile()
    if data['installation_id']!=p['installation_id'] or data['root']!=str(ROOT):raise RuntimeError('Observability metadata belongs to another installation')
    expected={'application':str(ROOT/'.local/runtime'),'postgres':str(Path(p['data_directory'])/'postgres/postgres.log')}
    if data['project']!='analyst-observe-'+p['installation_id'][:12] or data['log_sources']!=expected:raise RuntimeError('Observability ownership paths differ; refusing to attach or rotate')
    return data


def setup():
    p=profile();PRIVATE.mkdir(parents=True,exist_ok=True,mode=0o700);PRIVATE.chmod(0o700)
    if (PRIVATE/'manifest.json').exists():
        data=load_metadata()
        for name in ['grafana-credentials.json','grafana-admin-password','compose.env']:
            if not (PRIVATE/name).is_file():raise RuntimeError('Existing observability secret/metadata missing; restore it, do not rotate silently')
        return data
    for name in ['grafana-admin-password','grafana-credentials.json']:
        if (PRIVATE/name).exists():raise RuntimeError('Partial observability metadata found; restore manifest before starting')
    for port in PORTS.values():
        with socket.socket() as connection:
            try:connection.bind(('127.0.0.1',port))
            except OSError:raise RuntimeError('An observability port is occupied; no existing process stopped') from None
    project='analyst-observe-'+p['installation_id'][:12];password=secrets.token_urlsafe(36)
    app_logs=ROOT/'.local/runtime';pg_log=Path(p['data_directory'])/'postgres/postgres.log'
    if not app_logs.is_dir() or not pg_log.is_file() or pg_log.is_symlink():raise RuntimeError('Start this native profile before observability')
    credentials={'url':'http://127.0.0.1:3300','username':'admin','password':password};private_json(PRIVATE/'grafana-credentials.json',credentials);private_text(PRIVATE/'grafana-admin-password',password)
    private_text(PRIVATE/'grafana-credentials.md','# Приватный вход в локальную Grafana\n\nАдрес: http://127.0.0.1:3300\n\nПользователь: `admin`\n\nПароль: `'+password+'`\n\nЭта учётная запись относится только к Grafana. API Analyst Lab использует отдельный Bearer.\n')
    values={'OBS_CONFIG':str(CONFIG),'OBS_PRIVATE':str(PRIVATE),'OBS_APP_LOGS':str(app_logs),'OBS_POSTGRES_LOG':str(pg_log),'OBS_UID':str(os.getuid()),'OBS_GID':str(os.getgid()),'ANALYST_INSTALLATION_ID':p['installation_id']}
    private_text(PRIVATE/'compose.env','\n'.join(k+'='+json.dumps(v) for k,v in values.items())+'\n')
    data={'format':1,'installation_id':p['installation_id'],'root':str(ROOT),'project':project,'ports':PORTS,'log_sources':{'application':str(app_logs),'postgres':str(pg_log)},'retention_hours':72,'images':json.loads((CONFIG/'images.lock.json').read_text())};private_json(PRIVATE/'manifest.json',data);return data


def pg_logging(enabled):
    import psycopg
    from psycopg import sql
    from urllib.parse import urlsplit
    p=profile();settings=load_services();url=settings['migration_database_url'];u=urlsplit(url)
    if u.hostname!='127.0.0.1' or u.port!=p['ports']['postgres']:raise RuntimeError('Refusing to configure another PostgreSQL instance')
    with psycopg.connect(url,autocommit=True) as db:
        before={key:db.execute(sql.SQL('SHOW {}').format(sql.Identifier(key))).fetchone()[0] for key in LOGGING}
        if not (PRIVATE/'postgres-before.json').exists():private_json(PRIVATE/'postgres-before.json',before)
        wanted={**LOGGING,'log_duration':'on' if enabled else 'off'}
        for key,value in wanted.items():db.execute(sql.SQL('ALTER SYSTEM SET {} TO {}').format(sql.Identifier(key),sql.Literal(value)))
        db.execute('SELECT pg_reload_conf()')


def maintenance_process(metadata):
    file=PRIVATE/'maintenance.json'
    if not file.exists():return None
    s=json.loads(file.read_text())
    if s.get('installation_id')!=metadata['installation_id']:raise RuntimeError('Wrong maintenance ownership')
    try:
        process=psutil.Process(s['pid'])
        if process.status()==psutil.STATUS_ZOMBIE or abs(process.create_time()-s['created_at'])>.01:return None
        if process.cwd()!=str(ROOT) or process.cmdline()[-2:]!=[str(Path(__file__).resolve()),'maintain']:raise RuntimeError('Maintenance identity mismatch')
        return process
    except psutil.NoSuchProcess:return None


def ensure_maintenance(metadata):
    if maintenance_process(metadata):return
    fd=os.open(PRIVATE/'maintenance.log',os.O_WRONLY|os.O_CREAT|os.O_APPEND,0o600)
    with os.fdopen(fd,'ab',buffering=0) as output:p=subprocess.Popen([sys.executable,str(Path(__file__).resolve()),'maintain'],cwd=ROOT,env={**docker_env(),'PYTHONUNBUFFERED':'1'},stdin=subprocess.DEVNULL,stdout=output,stderr=subprocess.STDOUT,start_new_session=True)
    private_json(PRIVATE/'maintenance.json',{'installation_id':metadata['installation_id'],'pid':p.pid,'created_at':psutil.Process(p.pid).create_time()})


def rotate_postgres_log(path,limit=10*1024*1024):
    path=Path(path)
    if not path.exists():return False
    st=path.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_uid!=os.getuid():raise RuntimeError('Unsafe PostgreSQL diagnostic log')
    if st.st_size<=limit:return False
    fd=os.open(path,os.O_RDWR|os.O_NOFOLLOW)
    temporary=path.with_name(path.name+'.rotate-next')
    try:
        opened=os.fstat(fd)
        if (opened.st_ino,opened.st_dev)!=(st.st_ino,st.st_dev):raise RuntimeError('PostgreSQL log changed identity')
        output=os.open(temporary,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
        try:
            os.lseek(fd,max(0,opened.st_size-limit),os.SEEK_SET)
            with os.fdopen(output,'wb') as target:
                left=min(opened.st_size,limit)
                while left:
                    chunk=os.read(fd,min(left,65536))
                    if not chunk:break
                    target.write(chunk);left-=len(chunk)
            for i in [3,2]:
                source=path.with_name(path.name+'.'+str(i-1));destination=path.with_name(path.name+'.'+str(i))
                if source.exists() or source.is_symlink():os.replace(source,destination)
            os.replace(temporary,path.with_name(path.name+'.1'));os.ftruncate(fd,0)
        finally:temporary.unlink(missing_ok=True)
    finally:os.close(fd)
    return True


PG_DURATION=re.compile(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \S+ \[\d+\] app=analyst_api trace=(?P<trace_id>[0-9a-f]{32}) sqlstate=(?P<sqlstate>[0-9A-Z]{5}) LOG:\s+duration: (?P<duration_ms>[0-9.]+) ms\s*$")


def parse_postgres_duration(line):
    match=PG_DURATION.fullmatch(line)
    if not match or match['trace_id']=='0'*32:return None
    try:duration=float(match['duration_ms'])
    except ValueError:return None
    if not math.isfinite(duration) or not 0<=duration<=86400000:return None
    return {'timestamp':datetime.now(timezone.utc).isoformat(),'service':'postgres','level':'info','event':'db_duration','duration_ms':duration,'trace_id':match['trace_id'],'error_code':match['sqlstate']}


def forward_postgres(metadata,sink,state):
    path=Path(metadata['log_sources']['postgres'])
    if not path.is_file() or path.is_symlink():return state
    info=path.stat();current=dict(state)
    if current.get('inode')!=info.st_ino or current.get('offset',0)>info.st_size:current={'inode':info.st_ino,'offset':0,'skipping':False}
    budget=min(64*1024*1024,info.st_size-current['offset'])
    with path.open('rb') as source:
        source.seek(current['offset'])
        while budget>0:
            before=source.tell();line=source.readline(min(65536,budget))
            if not line:break
            budget-=len(line);complete=line.endswith(b'\n')
            if current.get('skipping'):
                current['offset']=source.tell();current['skipping']=not complete;continue
            if not complete:
                if len(line)==65536:current['offset']=source.tell();current['skipping']=True;continue
                source.seek(before);break
            current['offset']=source.tell();event=parse_postgres_duration(line.decode('utf-8',errors='replace'))
            if event:sink.write((json.dumps(event,separators=(',',':'))+'\n').encode())
    if current!=state:private_json(PRIVATE/'postgres-position.json',current)
    return current


def maintain(metadata):
    # Native raw PG never enters Docker. Only allowlisted bounded JSON is tailed.
    from runtime_logs import RotatingOutput
    stopping=False
    def stop(*args):
        nonlocal stopping
        stopping=True
    signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
    path=Path(metadata['log_sources']['postgres']);position=PRIVATE/'postgres-position.json'
    try:state=json.loads(position.read_text()) if position.exists() else {}
    except (ValueError,OSError):state={}
    sink=RotatingOutput(ROOT/'.local/runtime/postgres.log');last_rotation=0
    try:
        while not stopping:
            state=forward_postgres(metadata,sink,state)
            if time.monotonic()-last_rotation>=10:
                if rotate_postgres_log(path):
                    state={'inode':path.stat().st_ino,'offset':0,'skipping':False};private_json(position,state)
                last_rotation=time.monotonic()
            time.sleep(.5)
    finally:sink.close()


def native_process(metadata):
    file=PRIVATE/'alloy-native.json'
    if not file.exists():return None
    s=json.loads(file.read_text())
    if s.get('installation_id')!=metadata['installation_id']:raise RuntimeError('Wrong native collector ownership')
    try:
        p=psutil.Process(s['pid'])
        if p.status()==psutil.STATUS_ZOMBIE or abs(p.create_time()-s['created_at'])>.01:return None
        if p.uids().real!=os.getuid() or p.cwd()!=str(ROOT) or p.cmdline()[-2:]!=[str(Path(__file__).resolve()),'collector-run']:raise RuntimeError('Native collector identity differs')
        return p
    except psutil.NoSuchProcess:return None


def prepare_native_config():
    text=(CONFIG/'alloy.alloy').read_text()
    for name in ['api.log','nginx.log','worker.log','postgres.log']:
        text=text.replace(json.dumps('/logs/app/'+name),json.dumps(str(ROOT/'.local/runtime'/name)))
    text=text.replace('http://loki:3100/loki/api/v1/push','http://127.0.0.1:3310/loki/api/v1/push').replace('0.0.0.0:4318','127.0.0.1:14318').replace('tempo:4317','127.0.0.1:14317')
    private_text(PRIVATE/'alloy-native.alloy',text)


def install_native():
    import hashlib,platform,zipfile
    if sys.platform!='darwin' or platform.machine() not in {'arm64','aarch64'}:raise RuntimeError('This verified native collector profile requires macOS arm64')
    lock=json.loads((CONFIG/'native-alloy.lock.json').read_text());data=Path(profile()['data_directory'])/'observability';binary=data/'bin'/('alloy-'+lock['version']+'-'+lock['binarySha256'][:12]);binary.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    if not binary.exists():
        cache=PRIVATE/'downloads';cache.mkdir(exist_ok=True,mode=0o700);archive=cache/'alloy.zip'
        if not archive.exists() or hashlib.sha256(archive.read_bytes()).hexdigest()!=lock['archiveSha256']:
            with urllib.request.urlopen(lock['url'],timeout=60) as source,archive.open('wb') as target:
                while chunk:=source.read(1024*1024):target.write(chunk)
        if hashlib.sha256(archive.read_bytes()).hexdigest()!=lock['archiveSha256']:raise RuntimeError('Official Alloy archive checksum differs')
        with zipfile.ZipFile(archive) as zipped:value=zipped.read('alloy-darwin-arm64')
        if hashlib.sha256(value).hexdigest()!=lock['binarySha256']:raise RuntimeError('Alloy binary checksum differs')
        temporary=binary.with_suffix('.next');temporary.write_bytes(value);temporary.chmod(0o700);os.replace(temporary,binary)
    if binary.is_symlink() or hashlib.sha256(binary.read_bytes()).hexdigest()!=lock['binarySha256']:raise RuntimeError('Installed Alloy binary identity differs')
    state=data/'alloy-state';state.mkdir(parents=True,exist_ok=True,mode=0o700);state.chmod(0o700)
    prepare_native_config()
    return binary,state,lock


def stop_native(metadata):
    p=native_process(metadata)
    if p:p.terminate();p.wait(20)


def ensure_native(metadata):
    if native_process(metadata):return
    binary,state,lock=install_native();descriptor=os.open(PRIVATE/'collector-launcher.log',os.O_WRONLY|os.O_CREAT|os.O_APPEND,0o600)
    with os.fdopen(descriptor,'ab',buffering=0) as output:p=subprocess.Popen([sys.executable,str(Path(__file__).resolve()),'collector-run'],cwd=ROOT,env={**docker_env(),'PYTHONUNBUFFERED':'1'},stdin=subprocess.DEVNULL,stdout=output,stderr=subprocess.STDOUT,start_new_session=True)
    private_json(PRIVATE/'alloy-native.json',{'installation_id':metadata['installation_id'],'pid':p.pid,'created_at':psutil.Process(p.pid).create_time(),'binary':str(binary),'binarySha256':lock['binarySha256'],'version':lock['version'],'state':str(state)})


def collector_run(metadata):
    from runtime_logs import spawn_logged,minimal_environment
    binary,state,lock=install_native();threads=[];args=[str(binary),'run','--server.http.listen-addr=127.0.0.1:12345','--storage.path='+str(state),str(PRIVATE/'alloy-native.alloy')]
    process=spawn_logged(args,env=minimal_environment(os.environ),path=PRIVATE/'alloy.log',threads=threads)
    private_json(PRIVATE/'alloy-binary.json',{'pid':process.pid,'created_at':psutil.Process(process.pid).create_time(),'binary':str(binary),'binarySha256':lock['binarySha256'],'version':lock['version']})
    def stop(*args):
        if process.poll() is None:process.terminate()
    signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
    try:
        while process.poll() is None:time.sleep(.2)
    finally:
        stop()
        try:process.wait(15)
        except subprocess.TimeoutExpired:process.kill();process.wait()
        for thread in threads:thread.join(2)


def follow_logs(metadata):
    import threading
    args=['docker','compose','--project-name',metadata['project'],'--env-file',str(PRIVATE/'compose.env'),'--file',str(CONFIG/'compose.yaml'),'logs','--tail','30','--follow']
    children=[subprocess.Popen(args,env=docker_env(),stdout=subprocess.PIPE,stderr=subprocess.STDOUT),subprocess.Popen(['/usr/bin/tail','-n','30','-F',str(PRIVATE/'alloy.log'),str(PRIVATE/'maintenance.log')],stdout=subprocess.PIPE,stderr=subprocess.STDOUT)]
    def drain(child):
        for data in iter(child.stdout.readline,b''):sys.stdout.buffer.write(data);sys.stdout.buffer.flush()
    threads=[threading.Thread(target=drain,args=(p,),daemon=True) for p in children]
    for t in threads:t.start()
    try:
        while any(p.poll() is None for p in children):time.sleep(.2)
    finally:
        for p in children:
            if p.poll() is None:p.terminate()
        for p in children:
            try:p.wait(5)
            except subprocess.TimeoutExpired:p.kill();p.wait()

def ready(url):
    try:
        opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(url,timeout=2) as response:return response.status==200
    except OSError:return False


def status(metadata):
    return {'project':metadata['project'],'grafana':'http://127.0.0.1:3300','ready':{name:ready(url) for name,url in {'grafana':'http://127.0.0.1:3300/api/health','loki':'http://127.0.0.1:3310/ready','tempo':'http://127.0.0.1:3320/ready','alloy':'http://127.0.0.1:12345/-/ready'}.items()},'otlp_traces':'http://127.0.0.1:14318/v1/traces','credentials':str(PRIVATE/'grafana-credentials.md'),'retention_hours':72,'collectorMode':'native-alloy','collectorPid':native_process(metadata).pid if native_process(metadata) else None}


def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('action',choices=['start','status','stop','logs','collector-stop','collector-start','maintain','collector-run']);args=parser.parse_args()
    if args.action=='maintain':maintain(load_metadata());return
    if args.action=='collector-run':collector_run(load_metadata());return
    if args.action in {'status','logs'}:
        m=load_metadata()
        if args.action=='status':print(json.dumps(status(m),indent=2))
        else:follow_logs(m)
        return
    from antivirus_services import exclusive_lock
    if args.action=='start':PRIVATE.mkdir(parents=True,exist_ok=True,mode=0o700)
    with exclusive_lock(PRIVATE/'control.lock',blocking=False):
        m=setup() if args.action=='start' else load_metadata()
        if args.action=='start':
            command(m,'config','--quiet');pg_logging(True);command(m,'up','-d');ensure_maintenance(m);ensure_native(m)
            deadline=time.monotonic()+120
            while time.monotonic()<deadline:
                current=status(m)
                if all(current['ready'].values()):print(json.dumps(current,indent=2));return
                time.sleep(1)
            raise RuntimeError('Readiness timed out; inspect observability:logs, app remains running')
        elif args.action=='status':print(json.dumps(status(m),indent=2))
        elif args.action=='stop':
            stop_native(m);command(m,'stop');pg_logging(False);p=maintenance_process(m)
            if p:p.terminate();p.wait(10)
            print('Observability stopped; volumes, positions, credentials and native application preserved')
        elif args.action=='logs':command(m,'logs','--tail','50','--follow')
        elif args.action=='collector-stop':stop_native(m)
        elif args.action=='collector-start':ensure_native(m)


if __name__=='__main__':
    try:main()
    except KeyboardInterrupt:pass
    except Exception as error:raise SystemExit('Observability refused: '+type(error).__name__+': '+str(error)) from None

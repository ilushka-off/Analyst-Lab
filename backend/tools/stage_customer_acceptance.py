"""One bounded Customer UI acceptance with an explicit stage-only maintenance pause.

Default is read-only preflight. --run --pause-own-services temporarily stops
only this stage's media-worker, AV and telemetry, and restores the same IDs in
finally. No other profiles, model weights, rate limits or guards are changed.
"""
from __future__ import annotations
if not __debug__:
    raise RuntimeError('Safety checks require normal Python; -O/PYTHONOPTIMIZE refused')
import argparse,datetime,fcntl,hashlib,hmac,json,os,pathlib,re,shutil,signal,socket,ssl,subprocess,time,urllib.parse,urllib.request,uuid


def run(args,**kwargs):
    result=subprocess.run(args,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=kwargs.pop('timeout',120),**kwargs)
    if result.returncode:raise RuntimeError('Command failed: '+pathlib.Path(args[0]).name+' exit='+str(result.returncode))
    return result.stdout


def sample(root):
    raw=run(['/usr/bin/vm_stat']).decode();page=int(re.search(r'page size of (\d+)',raw)[1])
    available=sum(int(re.search(re.escape(key)+r':\s+(\d+)',raw)[1])for key in ['Pages free','Pages inactive','Pages speculative'])*page
    return {'atUTC':datetime.datetime.now(datetime.timezone.utc).isoformat(),'availableEstimateBytes':available,'diskFreeBytes':shutil.disk_usage(root).free}


def model_ps():
    with urllib.request.urlopen('http://127.0.0.1:11434/api/ps',timeout=5)as response:return json.load(response)


def tls_preflight(manifest):
    ca=pathlib.Path(manifest['caCertificate']);leaf=ca.parent/'stage.crt';der=ssl.PEM_cert_to_DER_cert(leaf.read_text())
    context=ssl.create_default_context(cafile=str(ca));context.check_hostname=True
    for origin in manifest['origins'].values():
        parsed=urllib.parse.urlsplit(origin);assert parsed.scheme=='https'
        with socket.create_connection(('127.0.0.1',parsed.port),5)as raw:
            with context.wrap_socket(raw,server_hostname=parsed.hostname)as connection:assert hmac.compare_digest(connection.getpeercert(binary_form=True),der)
    return {'strictCAHostnameSNIExpiryDERVerified':True,'origins':len(manifest['origins']),'leafSHA256':hashlib.sha256(der).hexdigest(),'globalIgnoreTLS':False,'systemTrustModified':False}


def customer_acceptance(root,manifest):
    directory=root/'.local/stage/local';evidence=root/'.sites-runtime/stage-tests/ui';project=manifest['project']
    result={'project':project,'startedUTC':datetime.datetime.now(datetime.timezone.utc).isoformat(),'accepted':False,'guardRAMBytes':2*1024**3,'guardDiskBytes':16*1024**3,'coldStartMinimumBytes':int(5.25*1024**3),'coldStartBasis':'observed cold-load delta2.794GiB + guard2GiB + margin0.456GiB','pausedServices':[],'noForeignServicesChanged':True,'samples':[]}
    lock=os.open(directory/'control.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600);fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    paused=[];child=None;marker=root/'.local/stage-tests/ui'/('customer-request-'+uuid.uuid4().hex+'.json')
    try:
        result['tls']=tls_preflight(manifest)
        baseline=model_ps();assert not baseline['models'],'Existing model activity; no model request allowed';result['baselineLoadedModels']=0
        ids=run(['docker','ps','-q','--filter','label=com.docker.compose.project='+project]).decode().split();rows=json.loads(run(['docker','inspect',*ids]))
        own={row['Config']['Labels']['com.docker.compose.service']:row for row in rows if row['Config']['Labels'].get('com.docker.compose.project.working_dir')==str(root/'configs/stage')}
        for name in ['api','nginx','postgres','redis','minio','model-relay','model-gateway']:assert own[name]['State']['Running']
        for name in ['media-worker','clamav','grafana','alloy','loki','tempo']:
            row=own[name];assert row['Config']['Labels']['com.docker.compose.project.config_files']==manifest['composeFile'];paused.append((name,row['Id']))
        result['samples'].append(sample(root));assert result['samples'][-1]['diskFreeBytes']>=result['guardDiskBytes']
        run(['docker','stop','--time','20',*[item[1]for item in paused]],timeout=180);result['pausedServices']=[item[0]for item in paused]
        for _ in range(12):
            resources=sample(root);result['samples'].append(resources)
            if resources['availableEstimateBytes']>=result['coldStartMinimumBytes']:break
            time.sleep(2)
        assert resources['availableEstimateBytes']>=result['coldStartMinimumBytes'],'Cold model preflight needs >=5.25 GiB available'
        assert resources['diskFreeBytes']>=result['guardDiskBytes']
        child=subprocess.Popen(['node',str(root/'scripts/qa-stage-customer.mjs')],stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True,env={**os.environ,'QA_CUSTOMER_REQUEST_MARKER':str(marker)})
        try:stdout,_=child.communicate(timeout=180)
        finally:
            if child.poll()is None:
                os.killpg(child.pid,signal.SIGTERM)
                try:child.wait(timeout=10)
                except subprocess.TimeoutExpired:os.killpg(child.pid,signal.SIGKILL);child.wait(timeout=5)
        result['customerRunnerExit']=child.returncode
        for line in stdout.decode(errors='replace').splitlines():
            try:result['customerSummary']=json.loads(line)
            except json.JSONDecodeError:pass
        result['accepted']=child.returncode==0 and bool(result.get('customerSummary',{}).get('accepted'))
        if child.returncode:result['failureClass']='CustomerCheckFailed'
    except Exception as error:
        result['failureClass']=type(error).__name__;result['failureMessage']=str(error)[:200]
    finally:
        try:
            models=model_ps().get('models',[])
            expected=next(row['digest']for row in json.loads((root/'.local/stage-tests/ui/model-baseline.json').read_text())['tags']['models']if row['name']=='qwen3:4b-instruct')
            own_request=result.get('baselineLoadedModels')==0 and marker.exists()
            if own_request and any(row['name']=='qwen3:4b-instruct'and row['digest']==expected for row in models):
                request=urllib.request.Request('http://127.0.0.1:11434/api/generate',data=json.dumps({'model':'qwen3:4b-instruct','keep_alive':0}).encode(),headers={'Content-Type':'application/json'})
                with urllib.request.urlopen(request,timeout=20)as response:result['modelUnloadDoneReason']=json.load(response).get('done_reason')
            if any(row['name']!='qwen3:4b-instruct'or row['digest']!=expected for row in models):result['sharedUnexpectedModelDetected']=True
            result['loadedModelsAfter']=len(model_ps().get('models',[]));result['privatePlannedRequestMarker']=str(marker.relative_to(root))if marker.exists()else None
        finally:
            if paused:
                run(['docker','start',*[item[1]for item in paused]],timeout=180);restored={}
                for _ in range(90):
                    rows=json.loads(run(['docker','inspect',*[item[1]for item in paused]]))
                    restored={row['Config']['Labels']['com.docker.compose.service']:{'idExact':row['Id']==dict(paused)[row['Config']['Labels']['com.docker.compose.service']],'running':row['State']['Running'],'health':row['State'].get('Health',{}).get('Status')}for row in rows}
                    if all(row['running']and row['health']in(None,'healthy')for row in restored.values()):break
                    time.sleep(1)
                result['restoredServices']=restored;result['allPausedExactServicesRestored']=all(row['idExact']and row['running']and row['health']in(None,'healthy')for row in restored.values())
            os.close(lock);result['completedUTC']=datetime.datetime.now(datetime.timezone.utc).isoformat();(evidence/'customer-maintenance.json').write_text(json.dumps(result,indent=2))
    return result


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run',action='store_true',help='Run one Customer check; requires a coordinated maintenance window')
    parser.add_argument('--pause-own-services',action='store_true',help='Explicitly allow temporary pause of own stage worker/AV/telemetry')
    args=parser.parse_args(argv);root=pathlib.Path(__file__).resolve().parents[2]
    manifest=json.loads((root/'.local/stage/local/manifest.json').read_text())
    assert manifest['root']==str(root)and manifest['kind']=='analyst-isolated-stage'and re.fullmatch('analyst-stage-[a-f0-9]{8}',manifest['project'])
    if not args.run:
        print(json.dumps({'readOnlyPreflight':True,'tls':tls_preflight(manifest),'resources':sample(root),'loadedModels':len(model_ps().get('models',[]))}));return 0
    if not args.pause_own_services:parser.error('--run requires explicit --pause-own-services')
    result=customer_acceptance(root,manifest)
    print(json.dumps(result))
    return 0 if result['accepted']and result.get('allPausedExactServicesRestored')else 1


if __name__=='__main__':
    try:raise SystemExit(main())
    except Exception as error:raise SystemExit('Customer acceptance refused: '+type(error).__name__+'; private diagnostics withheld')from None

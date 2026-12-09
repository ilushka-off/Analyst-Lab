"""Coordinated local-stage backup and restore into new QA resources only.

Never restores over live data. Archives and manifests contain private data and
stay mode 0600 under .local/stage-qa. Run after stage functional QA, in a
coordinated maintenance window. No resource is deleted by this tool.
"""
from __future__ import annotations
import argparse,datetime,fcntl,hashlib,json,os,pathlib,re,subprocess,sys,tarfile,time,uuid
ROOT=pathlib.Path(__file__).resolve().parents[2]
DIR=ROOT/'.local/stage/local'
Q=ROOT/'.local/stage-qa'
TABLES=['account_users','interview_sessions','interview_history','learning_lessons','learning_homework','learning_courses','learning_topics','learning_groups','learning_group_members','learning_group_enrollments','learning_group_assignments','live_rooms','media_assets','media_renditions','lab_exercise_visibility','learning_submissions','learning_workflows','learning_review_events']

def dump_json(path,data):
 fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
 with os.fdopen(fd,'w')as f:json.dump(data,f,indent=2)

def run(args,*,input=None,output=None,timeout=120):
 result=subprocess.run(args,input=input,stdout=output if output is not None else subprocess.PIPE,stderr=subprocess.PIPE,timeout=timeout,cwd=ROOT)
 if result.returncode:
  log=Q/'backup-subprocess-failures.log';fd=os.open(log,os.O_WRONLY|os.O_CREAT|os.O_APPEND|os.O_NOFOLLOW,0o600)
  with os.fdopen(fd,'ab')as f:f.write(('executable='+pathlib.Path(args[0]).name+' exit='+str(result.returncode)+'\n').encode()+result.stderr[:65536]+b'\n')
  raise RuntimeError('Private subprocess failed: '+pathlib.Path(args[0]).name+' exit='+str(result.returncode))
 return result.stdout

def docker(*args,**kwargs):return run(['docker',*args],**kwargs)

def snapshot(pg,database):
 assert re.fullmatch('[a-z0-9_]+',database)
 sql="BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;SELECT jsonb_build_object('tables',jsonb_build_object("+','.join("'"+t+"',(SELECT COALESCE(jsonb_agg(to_jsonb(t)),'[]'::jsonb) FROM "+t+" t)"for t in TABLES)+"),'migrations',(SELECT jsonb_agg(x ORDER BY version)FROM(SELECT version,checksum FROM schema_migrations)x));COMMIT;"
 data=json.loads(docker('exec',pg,'psql','-X','-qAt','--set','ON_ERROR_STOP=1','-U','analyst_owner','-d',database,'-c',sql));tables={}
 for key,rows in data['tables'].items():
  encoded=[json.dumps(row,sort_keys=True,separators=(',',':'),ensure_ascii=False,default=str)for row in rows];tables[key]={'rows':len(rows),'sha256':hashlib.sha256('\n'.join(sorted(encoded)).encode()).hexdigest()}
 return {'tables':tables,'migrations':data['migrations']}

S3_CODE='''import json,sys,hashlib,boto3
from botocore.config import Config
x=json.load(sys.stdin);s=boto3.client('s3',endpoint_url=x['endpoint'],aws_access_key_id=x['access'],aws_secret_access_key=x['secret'],region_name='us-east-1',config=Config(signature_version='s3v4',s3={'addressing_style':'path'},connect_timeout=3,read_timeout=10,retries={'max_attempts':1}));out=[];total=0
for bucket in ['analyst-quarantine','analyst-media']:
 for page in s.get_paginator('list_object_versions').paginate(Bucket=bucket):
  for v in page.get('Versions',[]):
   assert v['VersionId']not in('', 'null') and len(out)<128 and v['Size']<=32*1024*1024
   body=s.get_object(Bucket=bucket,Key=v['Key'],VersionId=v['VersionId']);raw=body['Body'].read();total+=len(raw);assert total<=64*1024*1024
   out.append({'bucket':bucket,'key':v['Key'],'version':v['VersionId'],'latest':v['IsLatest'],'size':len(raw),'sha256':hashlib.sha256(raw).hexdigest(),'contentType':body.get('ContentType')})
  for v in page.get('DeleteMarkers',[]):out.append({'bucket':bucket,'key':v['Key'],'version':v['VersionId'],'latest':v['IsLatest'],'deleteMarker':True})
print(json.dumps(sorted(out,key=lambda v:(v['bucket'],v['key'],v['version']))))
'''

def s3_inventory(image,network,endpoint,secrets):
 payload={'endpoint':endpoint,'access':secrets['S3_ACCESS_KEY'],'secret':secrets['S3_SECRET_KEY']}
 return json.loads(docker('run','--rm','-i','--network',network,'--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--memory','128m','--pids-limit','32','--user','10001:10001','--entrypoint','/app/backend/.venv/bin/python',image,'-c',S3_CODE,input=json.dumps(payload).encode()))

def independent_image_labels(labels):
 # A standalone restore must not inherit Compose project/service identity from
 # its image. Empty overrides do not change the source or any existing restore.
 args=[]
 for key in sorted(labels or {}):
  if re.fullmatch(r'com\.docker\.compose\.[A-Za-z0-9._-]{1,100}',key):args+=['--label',key+'=']
 return args

def main():
 parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('action',choices=['roundtrip']);parser.parse_args()
 m=json.loads((DIR/'manifest.json').read_text());assert m['kind']=='analyst-isolated-stage'and m['target']=='local-mac'and m['dataSource']=='empty-new-stage'
 project=m['project'];assert re.fullmatch('analyst-stage-[a-f0-9]{8}',project)
 ids=docker('ps','-q','--filter','label=com.docker.compose.project='+project).decode().split();info=json.loads(docker('inspect',*ids));services={v['Config']['Labels']['com.docker.compose.service']:v for v in info}
 for role in ['nginx','api','media-worker','minio']:
  assert services[role]['State']['Running']and services[role]['Config']['Labels']['com.docker.compose.project']==project
 Q.mkdir(parents=True,exist_ok=True,mode=0o700);Q.chmod(0o700)
 (ROOT/'.sites-runtime/stage-qa').mkdir(parents=True,exist_ok=True)
 token=uuid.uuid4().hex;out=Q/('backup-'+token);out.mkdir(mode=0o700);pg=services['postgres']['Id'];image=services['api']['Image'];minio=services['minio'];volume=next(v['Name']for v in minio['Mounts']if v['Destination']=='/data');objects=project+'_objects';restore_db='qa_stage_restore_'+token[:16];qa_network=project+'-restore-'+token[:8];qa_volume=project+'-restore-minio-'+token[:8];qa_container=project+'-restore-minio-'+token[:8]
 dump_json(out/'operation-plan.json',{'qaOwner':token,'project':project,'sourceMinIOVolume':volume,'restoreDatabase':restore_db,'restoreMinIOContainer':qa_container,'restoreMinIOVolume':qa_volume,'restoreNetwork':qa_network,'writesOnlyToNewRestoreResources':True})
 secrets={}
 for name in ['MINIO_ROOT_USER','MINIO_ROOT_PASSWORD','S3_ACCESS_KEY','S3_SECRET_KEY']:
  p=DIR/'secrets'/name;assert p.is_file()and not p.is_symlink()and p.stat().st_mode&0o077==0;secrets[name]=p.read_text().strip()
 compose=['docker','compose','--parallel','1','--project-name',project,'--env-file',m['envFile'],'--file',m['composeFile']]
 lock=os.open(DIR/'control.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600);fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
 stopped=False
 try:
  stopped=True;run(compose+['stop','nginx','api','media-worker'])
  source_db=snapshot(pg,'analyst');source_s3=s3_inventory(image,objects,'http://minio:9000',secrets)
  pgdump=out/'database.pgdump';fd=os.open(pgdump,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
  with os.fdopen(fd,'wb')as f:docker('exec','-e','PGOPTIONS=-c default_transaction_read_only=on',pg,'pg_dump','-U','analyst_owner','--format=custom','analyst',output=f)
  run(compose+['stop','minio'])
  archive=out/'minio.tar';fd=os.open(archive,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
  with os.fdopen(fd,'wb')as f:docker('run','--rm','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--user','10002:10002','--mount','type=volume,source='+volume+',target=/data,readonly','--entrypoint','tar',image,'-C','/data','--numeric-owner','-cf','-','.',output=f)
  with tarfile.open(archive)as tar:
   for member in tar:
    parts=pathlib.PurePosixPath(member.name).parts
    assert not pathlib.PurePosixPath(member.name).is_absolute()and'..'not in parts and(member.isfile()or member.isdir()),'Unsafe archive member'
  secret_dir=out/'secrets';secret_dir.mkdir(mode=0o700)
  for name,value in secrets.items():
   fd=os.open(secret_dir/name,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
   with os.fdopen(fd,'w')as f:f.write(value+'\n')
  dump_json(out/'source-fingerprints.json',{'database':source_db,'objects':source_s3})
 finally:
  try:
   if stopped:
    run(compose+['up','--detach','minio','api','media-worker','nginx'])
    run(compose+['up','--detach','--no-deps','--force-recreate','model-relay'])
  finally:os.close(lock)
 # All restore mutations below are restricted to newly named resources.
 docker('exec',pg,'createdb','-U','analyst_owner','--template','template0',restore_db)
 with pgdump.open('rb')as f:docker('exec','-i',pg,'pg_restore','-U','analyst_owner','--no-owner','--no-acl','--exit-on-error','-d',restore_db,input=f.read())
 restored_db=snapshot(pg,restore_db);assert restored_db==source_db,'Restored QA database differs'
 docker('network','create','--internal','--label','com.analystlab.qa.owner='+token,qa_network)
 docker('volume','create','--label','com.analystlab.qa.owner='+token,qa_volume)
 with archive.open('rb')as f:docker('run','--rm','-i','--network','none','--read-only','--cap-drop','ALL','--cap-add','CHOWN','--cap-add','DAC_OVERRIDE','--cap-add','FOWNER','--security-opt','no-new-privileges:true','--user','0:0','--mount','type=volume,source='+qa_volume+',target=/data','--entrypoint','tar',image,'-C','/data','--numeric-owner','--same-owner','-xf','-',input=f.read())
 args=['run','--detach','--name',qa_container,'--label','com.analystlab.qa.owner='+token,'--network',qa_network,'--read-only','--cap-drop','ALL','--cap-add','CHOWN','--cap-add','DAC_OVERRIDE','--cap-add','FOWNER','--cap-add','SETUID','--cap-add','SETGID','--security-opt','no-new-privileges:true','--init','--memory','512m','--pids-limit','128','--tmpfs','/tmp:rw,noexec,nosuid,size=32m,uid=10002,gid=10002,mode=0700','--tmpfs','/var/log/analyst:rw,noexec,nosuid,size=16m','--mount','type=volume,source='+qa_volume+',target=/data','--env','STAGE_S3_BIND=0.0.0.0','--env','STAGE_CONSOLE_BIND=127.0.0.1']
 for name in ['MINIO_ROOT_USER','MINIO_ROOT_PASSWORD']:args+=['--mount','type=bind,source='+str(secret_dir/name)+',target=/run/secrets/'+name+',readonly']
 image_labels=json.loads(docker('image','inspect','--format','{{json .Config.Labels}}',minio['Image']))
 args+=independent_image_labels(image_labels)
 docker(*args,minio['Image'],'minio')
 try:
  ready=False
  for _ in range(60):
   r=subprocess.run(['docker','exec',qa_container,'curl','--fail','--silent','http://127.0.0.1:9000/minio/health/ready'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=5)
   if r.returncode==0:ready=True;break
   time.sleep(.5)
  assert ready,'Private QA MinIO did not become ready'
  restored_s3=s3_inventory(image,qa_network,'http://'+qa_container+':9000',secrets);assert restored_s3==source_s3,'Restored object versions/bytes differ'
 finally:docker('stop',qa_container)
 manifest={'accepted':True,'createdUTC':datetime.datetime.now(datetime.timezone.utc).isoformat(),'project':project,'sourceDatabaseUnmodified':True,'sourceMinIOVolume':volume,'sourceDatabaseSHA':hashlib.sha256(json.dumps(source_db,sort_keys=True).encode()).hexdigest(),'sourceS3InventorySHA':hashlib.sha256(json.dumps(source_s3,sort_keys=True).encode()).hexdigest(),'archiveSHA256':hashlib.sha256(archive.read_bytes()).hexdigest(),'archiveBytes':archive.stat().st_size,'dumpSHA256':hashlib.sha256(pgdump.read_bytes()).hexdigest(),'dumpBytes':pgdump.stat().st_size,'restoreDatabase':restore_db,'restoreMinIOContainer':qa_container,'restoreMinIOVolume':qa_volume,'restoreNetwork':qa_network,'qaOwner':token,'restoredAll18BusinessTablesAndLedgerExact':True,'restoredAllObjectVersionIDsAndBytesExact':True,'objectVersions':len(source_s3),'objectBytes':sum(v.get('size',0)for v in source_s3),'restoreMinIOHasNoHostPortsAndStopped':True,'offHostOrEncryptedBackup':False,'originalStageResumed':True,'noResourcesDeleted':True}
 dump_json(out/'manifest.json',manifest);(ROOT/'.sites-runtime/stage-qa/stage-backup-restore.json').write_text(json.dumps(manifest,indent=2));print(json.dumps(manifest))

if __name__=='__main__':
 try:main()
 except Exception as error:raise SystemExit('Stage backup QA refused: '+type(error).__name__+': '+str(error))from None

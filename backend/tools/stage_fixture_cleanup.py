"""Plan an exact private UI-fixture cleanup; execute only an approved plan SHA.

Default: retain the pending Customer work, its student and their sessions.
Only use --include-customer after the coordinator closes that acceptance item.
Execution requires an explicit plan SHA and a verified fresh restore manifest.
There is no broad delete, schema reset, bucket purge or backup/resource cleanup.
"""
from __future__ import annotations
if not __debug__:
    raise RuntimeError('Safety checks require normal Python; -O/PYTHONOPTIMIZE refused')
import argparse,ast,datetime,fcntl,hashlib,importlib.util,json,os,pathlib,re,socket,ssl,subprocess,sys,time,urllib.parse,uuid

ROOT=pathlib.Path(__file__).resolve().parents[2]
PRIVATE=ROOT/'.local/stage-tests/finalization'
PUBLIC=ROOT/'.sites-runtime/stage-tests/finalization'
UUID=re.compile(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}')
PUBLIC_ACCOUNT_CONFIG_ROUTE='/api/account/config'

def sha_rows(rows):
    raw='\n'.join(sorted(json.dumps(row,sort_keys=True,separators=(',',':'),ensure_ascii=False,default=str)for row in rows))
    return {'rows':len(rows),'sha256':hashlib.sha256(raw.encode()).hexdigest()}

def private_json(path,value):
    descriptor=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(descriptor,'w')as stream:json.dump(value,stream,indent=2)

def docker(*args,input=None):
    result=subprocess.run(['docker',*args],input=input,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=90,cwd=ROOT)
    if result.returncode:raise RuntimeError('Scoped Docker read failed; diagnostic withheld')
    return result.stdout

def quote_ids(values):
    values=sorted(values)
    if not values:return '(NULL)'
    assert all(UUID.fullmatch(value)for value in values)
    return '('+','.join("'"+value+"'"for value in values)+')'

def build_plan(include_customer=False):
    args=argparse.Namespace(include_customer=include_customer)
    manifest=json.loads((ROOT/'.local/stage/local/manifest.json').read_text())
    assert manifest['root']==str(ROOT)and manifest['kind']=='analyst-isolated-stage'and manifest['dataSource']=='empty-new-stage'
    project=manifest['project'];assert re.fullmatch('analyst-stage-[a-f0-9]{8}',project)
    ui=json.loads((ROOT/'.local/stage-tests/ui/fixtures.json').read_text())
    qa=json.loads((ROOT/'.local/stage-tests/qa/fixtures.json').read_text())
    load=json.loads((ROOT/'.local/stage-tests/load/registry.json').read_text())
    assert qa['project']==load['project']==project and load.get('removed')is True,'Load teardown must be accepted first'
    actors={row['id']:row for row in qa['actors'].values()};assert len(actors)==4
    assert set(ui['actorRefs'].values())==set(actors)
    originals={row['id']for row in json.loads(pathlib.Path(manifest['accountsFile']).read_text())['accounts']}
    assert len(originals)==3 and not originals&set(actors)
    customer=ui['customerWorkId'];assert customer in ui['works']
    protected_actors=set()if args.include_customer else {qa['actors']['student']['id']}
    selected_actors=set(actors)-protected_actors
    work_ids=set(ui['works'])-(set()if args.include_customer else {customer})
    ids_by_type={key:set(ui[key])for key in ['courses','topics','lessons','homework','groups']}
    asset_ids={row['id']for row in ui['assets']}
    assert len(asset_ids)==3 and len(ui['works'])==2
    for values in [originals,set(actors),work_ids,{customer},asset_ids,*ids_by_type.values()]:assert all(UUID.fullmatch(value)for value in values)
    ids=docker('ps','-q','--filter','label=com.docker.compose.project='+project).decode().split()
    infos=json.loads(docker('inspect',*ids));services={row['Config']['Labels']['com.docker.compose.service']:row for row in infos if row['Config']['Labels'].get('com.docker.compose.project.working_dir')==str(ROOT/'configs/stage')}
    for name in ['postgres','api','minio']:
        row=services[name];assert row['State']['Running']and row['Config']['Labels']['com.docker.compose.project.config_files']==manifest['composeFile']
    pg=services['postgres']['Id']
    def query(sql):return json.loads(docker('exec',pg,'psql','-X','-qAt','--set','ON_ERROR_STOP=1','-U','analyst_owner','-d','analyst','-c',sql))
    tables=query("SELECT json_agg(table_name ORDER BY table_name)FROM information_schema.tables WHERE table_schema='public'AND table_type='BASE TABLE'")
    assert all(re.fullmatch('[a-z_]+',table)for table in tables)
    rows=query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;SELECT jsonb_build_object("+','.join("'"+table+"',(SELECT coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb)FROM "+table+' t)'for table in tables)+');COMMIT;')
    original_rows=[row for row in rows['account_users']if row['id']in originals]
    clean=json.loads((ROOT/'.local/stage-qa/stage-data-clean.json').read_text())
    assert sha_rows(original_rows)==clean['tables']['account_users'],'Original account rows differ from accepted Stage1 baseline'
    assert {row['id']for row in rows['account_users']}==originals|set(actors),'Unexpected actor outside reviewed fixtures'
    assert {row['id']for row in rows['interview_sessions']}==set(ui['works']),'Unexpected work outside reviewed UI graph'
    own_runs=[row for row in rows['interview_sessions']if row['id']in work_ids]
    assert all(row['owner_user_id']in actors and(row.get('teacher_user_id')is None or row['teacher_user_id']in actors)for row in own_runs)
    if not args.include_customer:
        pending=next(row for row in rows['interview_sessions']if row['id']==customer)
        assert pending['owner_user_id']in protected_actors and pending.get('teacher_user_id')is None and pending.get('homework_id')is None
    for table,key,parent,expected in [
        ('learning_courses','id','owner_id',ids_by_type['courses']),('learning_groups','id','owner_id',ids_by_type['groups']),
        ('learning_lessons','id','owner_id',ids_by_type['lessons']),('media_assets','id','owner_id',asset_ids)]:
        assert {row[key]for row in rows[table]if row[parent]in actors}==expected
    assert {row['id']for row in rows['learning_topics']if row['course_id']in ids_by_type['courses']}==ids_by_type['topics']
    assert {row['id']for row in rows['learning_homework']if row['lesson_id']in ids_by_type['lessons']}==ids_by_type['homework']
    assert all(row['lesson_id']in ids_by_type['lessons']and row['owner_id']in actors for row in rows['media_assets']if row['id']in asset_ids)
    submissions={row['id']for row in rows['learning_submissions']if row['run_id']in work_ids}
    assert submissions==set(ui['submissions'])and len(submissions)==2
    assert all(row['run_id']in work_ids and row['submission_id']in submissions and row['author_id']in actors for row in rows['learning_review_events'])
    parent_hashes={row['token_hash']for row in rows['account_sessions']if row['user_id']in selected_actors}
    rate_ids={'login-email:'+hashlib.sha256(actors[key]['email'].encode()).hexdigest()for key in selected_actors}
    rate_ids|={'register-email:'+hashlib.sha256(actors[key]['email'].encode()).hexdigest()for key in selected_actors}
    visibility_keys={(x['lab'],x['domainId'],x['exerciseId'])for x in ui['visibility']}
    assert all(x['baselineVersion']==0 and x['baselineHidden']is False and x['status']=='restored'for x in ui['visibility']),'Nonempty visibility baseline requires explicit restore instead of DELETE'
    def selected(table,row):
        if table=='account_users':return row['id']in selected_actors
        if table=='account_sessions':return row['user_id']in selected_actors
        if table=='account_access_tokens':return row['parent_session_hash']in parent_hashes
        if table=='account_rate_limits':return row['id']in rate_ids
        if table=='interview_sessions':return row['id']in work_ids
        if table=='interview_history':return row['session_id']in work_ids
        if table in ['learning_submissions','learning_workflows','learning_review_events']:return row['run_id']in work_ids
        if table=='media_assets':return row['id']in asset_ids
        if table in ['media_jobs','media_renditions']:return row['asset_id']in asset_ids
        if table in ['learning_group_members','learning_group_enrollments','learning_group_assignments']:return row['group_id']in ids_by_type['groups']
        if table=='lab_exercise_visibility':return(row['lab'],row['domain_id'],row['exercise_id'])in visibility_keys
        for key in ids_by_type:
            if table=='learning_'+key:return row['id']in ids_by_type[key]
        return False
    selected_rows={table:[row for row in values if selected(table,row)]for table,values in rows.items()}
    for row in selected_rows['lab_exercise_visibility']:assert row['hidden']is False and row['updated_by']in actors
    relations=ui['relations']
    assert {(r['group_id'],r['user_id'])for r in selected_rows['learning_group_members']}=={(r['groupId'],r['userId'])for r in relations['members']}
    assert {(r['group_id'],r['course_id'])for r in selected_rows['learning_group_enrollments']}=={(r['groupId'],r['courseId'])for r in relations['enrollments']}
    assert {(r['group_id'],r['homework_id'],r['course_id'])for r in selected_rows['learning_group_assignments']}=={(r['groupId'],r['homeworkId'],r['courseId'])for r in relations['assignments']}
    keys=set()
    for row in selected_rows['media_assets']:
        assert row['status']in ['ready','rejected']
        keys.add(('analyst-quarantine',row['upload_key']))
        if row.get('object_key'):keys.add(('analyst-media',row['object_key']))
    for row in selected_rows['media_renditions']:keys.add(('analyst-media',row['object_key']))
    spec=importlib.util.spec_from_file_location('backupqa',ROOT/'backend/tools/stage_backup_qa.py');backup=importlib.util.module_from_spec(spec);spec.loader.exec_module(backup)
    secrets={key:(ROOT/'.local/stage/local/secrets'/key).read_text().strip()for key in ['S3_ACCESS_KEY','S3_SECRET_KEY']}
    objects=backup.s3_inventory(services['api']['Image'],project+'_objects','http://minio:9000',secrets)
    selected_objects=[row for row in objects if(row['bucket'],row['key'])in keys]
    assert len(selected_objects)==len(objects),'Unregistered S3 version: refuse broad cleanup'
    known_backup=json.loads((ROOT/'.sites-runtime/stage-qa/stage-backup-restore.json').read_text())
    assert known_backup['accepted']and known_backup['project']==project and known_backup['restoredAll18BusinessTablesAndLedgerExact']and known_backup['restoredAllObjectVersionIDsAndBytesExact']
    trigger_state=query("SELECT json_agg(json_build_object('table',c.relname,'name',t.tgname,'enabled',t.tgenabled)ORDER BY t.tgname)FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal AND t.tgname IN('immutable_submission','immutable_review_event')")
    assert len(trigger_state)==2 and all(row['enabled']=='O'for row in trigger_state)
    predicates={
        'media_renditions':'asset_id IN '+quote_ids(asset_ids),'media_jobs':'asset_id IN '+quote_ids(asset_ids),'media_assets':'id IN '+quote_ids(asset_ids),
        'learning_review_events':'run_id IN '+quote_ids(work_ids),'learning_workflows':'run_id IN '+quote_ids(work_ids),'learning_submissions':'run_id IN '+quote_ids(work_ids),
        'interview_history':'session_id IN '+quote_ids(work_ids),'interview_sessions':'id IN '+quote_ids(work_ids),
        'learning_group_assignments':'group_id IN '+quote_ids(ids_by_type['groups']),'learning_group_enrollments':'group_id IN '+quote_ids(ids_by_type['groups']),'learning_group_members':'group_id IN '+quote_ids(ids_by_type['groups']),
        'learning_homework':'id IN '+quote_ids(ids_by_type['homework']),'learning_lessons':'id IN '+quote_ids(ids_by_type['lessons']),'learning_topics':'id IN '+quote_ids(ids_by_type['topics']),'learning_groups':'id IN '+quote_ids(ids_by_type['groups']),'learning_courses':'id IN '+quote_ids(ids_by_type['courses']),
        'account_sessions':'user_id IN '+quote_ids(selected_actors),'account_users':'id IN '+quote_ids(selected_actors),
    }
    predicates['lab_exercise_visibility']=' OR '.join('(lab='+repr(lab)+' AND domain_id='+repr(domain)+' AND exercise_id='+repr(exercise)+')'for lab,domain,exercise in sorted(visibility_keys))
    assert all(re.fullmatch('[a-z0-9_-]+',value)for item in visibility_keys for value in item)
    # Access tokens disappear only by FK cascade from the exact selected parents.
    predicates['account_rate_limits']='id IN ('+','.join(repr(value)for value in sorted(rate_ids))+')'
    order=['media_renditions','media_jobs','media_assets','learning_review_events','learning_workflows','learning_submissions','interview_history','interview_sessions','learning_group_assignments','learning_group_enrollments','learning_group_members','learning_homework','learning_lessons','learning_topics','learning_groups','learning_courses','lab_exercise_visibility','account_rate_limits','account_sessions','account_users']
    source_paths=['backend/tools/stage_fixture_cleanup.py','backend/tools/stage_backup_qa.py','backend/migrations/006_work_submissions.sql']
    plan={'format':1,'kind':'stage-ui-exact-cleanup-plan','createdUTC':datetime.datetime.now(datetime.timezone.utc).isoformat(),'project':project,'dryRun':True,'executed':False,'includeCustomer':args.include_customer,'protectedCustomerWork':None if args.include_customer else customer,'protectedActorIDs':sorted(protected_actors),'originalAccountIDs':sorted(originals),'original3AccountRowsExactToStage1':True,'original3Fingerprint':sha_rows(original_rows),'selectedIDs':{'actors':sorted(selected_actors),'works':sorted(work_ids),'assets':sorted(asset_ids),'submissions':sorted(submissions),**{key:sorted(value)for key,value in ids_by_type.items()}},'selectedRows':{table:sha_rows(values)for table,values in selected_rows.items()if values},'unaffectedRowFingerprints':{table:sha_rows([row for row in values if not selected(table,row)])for table,values in rows.items()},'databaseFingerprint':{table:sha_rows(values)for table,values in rows.items()},'ledger':[{'version':row['version'],'checksum':row['checksum']}for row in sorted(rows['schema_migrations'],key=lambda row:row['version'])],'sourceSHA256':{relative:hashlib.sha256((ROOT/relative).read_bytes()).hexdigest()for relative in source_paths},'SQLDeleteOrder':[{'table':table,'predicate':predicates[table],'rows':len(selected_rows[table])}for table in order],'cascadeAccessTokenRows':len(selected_rows['account_access_tokens']),'triggersBefore':trigger_state,'requiredTransaction':['BEGIN',"SET LOCAL lock_timeout='10s'",'LOCK all reviewed public tables IN ACCESS EXCLUSIVE MODE','Recheck selected/unaffected row fingerprints and original3 rows in transaction','ALTER TABLE learning_submissions DISABLE TRIGGER immutable_submission','ALTER TABLE learning_review_events DISABLE TRIGGER immutable_review_event','Execute only exact planned DELETE predicates; validate each rowcount','ALTER TABLE learning_submissions ENABLE TRIGGER immutable_submission','ALTER TABLE learning_review_events ENABLE TRIGGER immutable_review_event','Validate unaffected/original3 fingerprints and enabled triggers before COMMIT','COMMIT; rollback on any assertion'],'exactS3Versions':selected_objects,'knownObjectKeys':[{'bucket':bucket,'key':key}for bucket,key in sorted(keys)],'backup':{'qaOwner':known_backup['qaOwner'],'createdUTC':known_backup['createdUTC'],'dumpSHA256':known_backup['dumpSHA256'],'archiveSHA256':known_backup['archiveSHA256'],'restoreVerified':True},'executionConditions':['Explicit coordinator approval of this exact plan SHA','Fresh backup must match exact current DB/ledger/object inventory','Same stage ownership and no active browser/model/load/security writer','Exact current DB selected/unaffected fingerprints and S3 version inventory still match','S3 deletion uses only listed Key+VersionId, never unversioned delete or bucket reset','Private backup/restore DB, volumes, images, networks and other profiles excluded']}
    return plan

def write_plan(plan):
    PRIVATE.mkdir(parents=True,exist_ok=True,mode=0o700);PRIVATE.chmod(0o700);PUBLIC.mkdir(parents=True,exist_ok=True)
    planpath=PRIVATE/('ui-cleanup-plan-'+uuid.uuid4().hex+'.json');private_json(planpath,plan)
    summary={'acceptedDryRun':True,'executed':False,'project':plan['project'],'includeCustomer':plan['includeCustomer'],'pendingCustomerRetained':not plan['includeCustomer'],'selectedRowCounts':{table:value['rows']for table,value in plan['selectedRows'].items()},'S3VersionCount':len(plan['exactS3Versions']),'S3VersionBytes':sum(row.get('size',0)for row in plan['exactS3Versions']),'original3Exact':True,'immutableTriggersEnabledBefore':True,'backupRestoreVerified':True,'privatePlan':str(planpath.relative_to(ROOT)),'planSHA256':hashlib.sha256(planpath.read_bytes()).hexdigest(),'executorRequiresExactPlanHashAndFreshBackup':True}
    (PUBLIC/'ui-cleanup-dry-run.json').write_text(json.dumps(summary,indent=2));print(json.dumps(summary,indent=2))

DB_EXECUTOR=r'''
if not __debug__:
 raise RuntimeError('Safety checks require normal Python; -O/PYTHONOPTIMIZE refused')
import hashlib,json,re,sys,psycopg
from psycopg.rows import dict_row
x=json.load(sys.stdin);p=x['plan'];predicates={row['table']:row['predicate']for row in p['SQLDeleteOrder']};predicates['account_access_tokens']='parent_session_hash IN(SELECT token_hash FROM account_sessions WHERE '+predicates['account_sessions']+')'
tables=sorted(p['databaseFingerprint']);assert all(re.fullmatch('[a-z_]+',table)for table in tables)
def sha(rows):
 raw='\n'.join(sorted(json.dumps(row,sort_keys=True,separators=(',',':'),ensure_ascii=False,default=str)for row in rows));return {'rows':len(rows),'sha256':hashlib.sha256(raw.encode()).hexdigest()}
with psycopg.connect(host='postgres',dbname='analyst',user='analyst_owner',password=x['ownerPassword'],connect_timeout=5,row_factory=dict_row)as c:
 c.execute("SET LOCAL lock_timeout='10s'");c.execute("SET LOCAL statement_timeout='30s'");c.execute('SELECT pg_advisory_xact_lock(619293009)');c.execute('LOCK TABLE '+','.join(tables)+' IN ACCESS EXCLUSIVE MODE')
 def rows(table,predicate='TRUE'):return c.execute("SELECT coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb)AS items FROM "+table+' t WHERE '+predicate).fetchone()['items']
 def trigger_state():return c.execute("SELECT jsonb_agg(jsonb_build_object('table',c.relname,'name',t.tgname,'enabled',t.tgenabled)ORDER BY t.tgname)AS items FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal AND t.tgname IN('immutable_submission','immutable_review_event')").fetchone()['items']
 assert trigger_state()==p['triggersBefore'],'Immutable trigger state changed'
 for table in tables:
  assert sha(rows(table))==p['databaseFingerprint'][table],'Snapshot changed before transaction'
  predicate=predicates.get(table,'FALSE');chosen=sha(rows(table,predicate));unaffected=sha(rows(table,'NOT('+predicate+')'))
  assert chosen==p['selectedRows'].get(table,{'rows':0,'sha256':hashlib.sha256(b'').hexdigest()}),'Selected rows changed'
  assert unaffected==p['unaffectedRowFingerprints'][table],'Unaffected rows changed'
 assert sha(rows('account_users',"id IN("+','.join("'"+key+"'"for key in p['originalAccountIDs'])+")"))==p['original3Fingerprint']
 c.execute('ALTER TABLE learning_submissions DISABLE TRIGGER immutable_submission');c.execute('ALTER TABLE learning_review_events DISABLE TRIGGER immutable_review_event')
 deleted={}
 for operation in p['SQLDeleteOrder']:
  count=c.execute('DELETE FROM '+operation['table']+' WHERE '+operation['predicate']).rowcount;assert count==operation['rows'],'Exact DELETE count mismatch';deleted[operation['table']]=count
 c.execute('ALTER TABLE learning_submissions ENABLE TRIGGER immutable_submission');c.execute('ALTER TABLE learning_review_events ENABLE TRIGGER immutable_review_event')
 assert trigger_state()==p['triggersBefore'],'Immutable trigger restore mismatch'
 for table in tables:assert sha(rows(table))==p['unaffectedRowFingerprints'][table],'Unaffected rows changed during cleanup'
 originals=rows('account_users',"id IN("+','.join("'"+key+"'"for key in p['originalAccountIDs'])+")");assert sha(originals)==p['original3Fingerprint']
 c.commit()
print(json.dumps({'committed':True,'exactDeletedRows':deleted,'original3Exact':True,'allUnaffectedFingerprintsExact':True,'immutableTriggersEnabledAfter':True,'accessTokenCascadeRows':p['cascadeAccessTokenRows']}))
'''

S3_EXECUTOR=r'''
if not __debug__:
 raise RuntimeError('Safety checks require normal Python; -O/PYTHONOPTIMIZE refused')
import boto3,json,sys
from botocore.config import Config
x=json.load(sys.stdin);client=boto3.client('s3',endpoint_url='http://minio:9000',aws_access_key_id=x['access'],aws_secret_access_key=x['secret'],region_name='us-east-1',config=Config(signature_version='s3v4',s3={'addressing_style':'path'},connect_timeout=3,read_timeout=10,retries={'max_attempts':1}))
for row in x['versions']:client.delete_object(Bucket=row['bucket'],Key=row['key'],VersionId=row['version'])
print(json.dumps({'deletedExactVersions':len(x['versions'])}))
'''

def compare_plan(plan,current):
    keys=['project','includeCustomer','protectedCustomerWork','protectedActorIDs','originalAccountIDs','original3Fingerprint','selectedIDs','selectedRows','unaffectedRowFingerprints','databaseFingerprint','ledger','sourceSHA256','SQLDeleteOrder','cascadeAccessTokenRows','triggersBefore','exactS3Versions','knownObjectKeys']
    for key in keys:
        if plan[key]!=current[key]:raise RuntimeError('Approved plan changed: '+key)

def validate_backup(path,plan):
    assert not path.is_symlink();path=path.resolve();private_root=(ROOT/'.local/stage-qa').resolve();assert path.is_relative_to(private_root)and path.name=='manifest.json'
    manifest=json.loads(path.read_text());assert manifest['accepted']and manifest['project']==plan['project']and manifest['restoredAll18BusinessTablesAndLedgerExact']and manifest['restoredAllObjectVersionIDsAndBytesExact']
    for name,key in [('database.pgdump','dumpSHA256'),('minio.tar','archiveSHA256')]:
        source=path.parent/name;assert source.is_file()and not source.is_symlink()and source.stat().st_mode&0o077==0;assert hashlib.sha256(source.read_bytes()).hexdigest()==manifest[key]
    source=json.loads((path.parent/'source-fingerprints.json').read_text())
    assert source['database']['migrations']==plan['ledger'],'Backup ledger differs'
    assert all(plan['databaseFingerprint'][table]==fingerprint for table,fingerprint in source['database']['tables'].items()),'Fresh backup must match exact planned rows'
    assert source['objects']==plan['exactS3Versions'],'Fresh backup object inventory differs'
    return {'qaOwner':manifest['qaOwner'],'dumpSHA256':manifest['dumpSHA256'],'archiveSHA256':manifest['archiveSHA256'],'restoreVerified':True}

def execute_plan(path,expected_sha,backup_path,include_customer):
    assert not path.is_symlink();path=path.resolve();assert path.is_relative_to(PRIVATE.resolve())and path.stat().st_mode&0o077==0
    raw=path.read_bytes();assert re.fullmatch('[a-f0-9]{64}',expected_sha)and hashlib.sha256(raw).hexdigest()==expected_sha,'Exact plan SHA required'
    plan=json.loads(raw);assert plan['kind']=='stage-ui-exact-cleanup-plan'and plan['includeCustomer']==include_customer,'Explicit matching Customer scope required'
    compare_plan(plan,build_plan(include_customer));backup=validate_backup(backup_path,plan)
    manifest=json.loads((ROOT/'.local/stage/local/manifest.json').read_text());project=manifest['project'];assert project==plan['project']
    ids=docker('ps','-q','--filter','label=com.docker.compose.project='+project).decode().split();infos=json.loads(docker('inspect',*ids));services={row['Config']['Labels']['com.docker.compose.service']:row for row in infos if row['Config']['Labels'].get('com.docker.compose.project.working_dir')==str(ROOT/'configs/stage')}
    for name in ['nginx','api','media-worker','postgres','minio']:
        row=services[name];assert row['State']['Running']and row['Config']['Labels']['com.docker.compose.project.config_files']==manifest['composeFile']
    paused=[services[name]['Id']for name in ['nginx','media-worker']]
    journal_path=PRIVATE/('ui-cleanup-execution-'+uuid.uuid4().hex+'.json');journal={'project':project,'startedUTC':datetime.datetime.now(datetime.timezone.utc).isoformat(),'approvedPlanSHA256':expected_sha,'includeCustomer':include_customer,'backup':backup,'accepted':False,'dbOutcome':'not-started','s3Outcome':'not-started','automaticRetryForbidden':True}
    lock=os.open(ROOT/'.local/stage/local/control.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600);fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    def save():
        descriptor=os.open(journal_path,os.O_WRONLY|os.O_CREAT|os.O_TRUNC|os.O_NOFOLLOW,0o600)
        with os.fdopen(descriptor,'w')as stream:json.dump(journal,stream,indent=2)
    try:
        save();docker('stop','--time','20',*paused)
        compare_plan(plan,build_plan(include_customer))
        owner=(ROOT/'.local/stage/local/secrets/PG_OWNER_PASSWORD');assert owner.is_file()and not owner.is_symlink()and owner.stat().st_mode&0o077==0
        payload=json.dumps({'plan':plan,'ownerPassword':owner.read_text().strip()}).encode()
        journal['dbOutcome']='started-unknown';save()
        db=json.loads(docker('exec','-i',services['api']['Id'],'/app/backend/.venv/bin/python','-c',DB_EXECUTOR,input=payload));assert db['committed'];journal['dbOutcome']='committed-acknowledged';journal['databaseResult']=db;save()
        secrets={key:(ROOT/'.local/stage/local/secrets'/key).read_text().strip()for key in ['S3_ACCESS_KEY','S3_SECRET_KEY']}
        payload=json.dumps({'access':secrets['S3_ACCESS_KEY'],'secret':secrets['S3_SECRET_KEY'],'versions':plan['exactS3Versions']}).encode()
        journal['s3Outcome']='started-partial-unknown';save()
        objects=json.loads(docker('exec','-i',services['api']['Id'],'/app/backend/.venv/bin/python','-c',S3_EXECUTOR,input=payload));assert objects['deletedExactVersions']==len(plan['exactS3Versions']);journal['s3Outcome']='deleted-acknowledged';journal['S3Result']=objects;save()
        spec=importlib.util.spec_from_file_location('backupqa',ROOT/'backend/tools/stage_backup_qa.py');backup_module=importlib.util.module_from_spec(spec);spec.loader.exec_module(backup_module)
        assert backup_module.s3_inventory(services['api']['Image'],project+'_objects','http://minio:9000',secrets)==[],'Object versions remain; no broad retry allowed'
        journal['accepted']=True;journal['original3Exact']=db['original3Exact'];journal['immutableTriggersEnabledAfter']=db['immutableTriggersEnabledAfter'];journal['allUnaffectedFingerprintsExact']=db['allUnaffectedFingerprintsExact'];journal['S3VersionsAndDeleteMarkersRemaining']=0
    except Exception as error:
        journal['failureClass']=type(error).__name__;journal['requiredReconciliation']='Read-only selected/unaffected DB fingerprints and exact S3 Key+VersionId inventory before any separately approved recovery';raise
    finally:
        try:
            docker('start',*paused);restored=[]
            for _ in range(90):
                rows=json.loads(docker('inspect',*paused));restored=[{'service':row['Config']['Labels']['com.docker.compose.service'],'idExact':row['Id']in paused,'running':row['State']['Running'],'health':row['State'].get('Health',{}).get('Status')}for row in rows]
                if all(row['idExact']and row['running']and row['health']in(None,'healthy')for row in restored):break
                time.sleep(1)
            journal['restoredServices']=restored;journal['exactPausedServiceIDsRestored']=all(row['idExact']and row['running']and row['health']in(None,'healthy')for row in restored)
            context=ssl.create_default_context(cafile=manifest['caCertificate']);origin=urllib.parse.urlsplit(manifest['origins']['app'])
            with socket.create_connection(('127.0.0.1',origin.port),5)as connection:
                with context.wrap_socket(connection,server_hostname=origin.hostname)as secured:
                    secured.sendall(('GET '+PUBLIC_ACCOUNT_CONFIG_ROUTE+' HTTP/1.1\r\nHost: '+origin.netloc+'\r\nConnection: close\r\n\r\n').encode());status=secured.recv(512).split(b'\r\n',1)[0];journal['restoredTLSAccountConfigHTTP200']=status==b'HTTP/1.1 200 OK'
            assert journal['exactPausedServiceIDsRestored']and journal['restoredTLSAccountConfigHTTP200'],'Restoration readiness did not pass'
        except Exception as error:
            journal['accepted']=False;journal['restorationFailureClass']=type(error).__name__;raise
        finally:
            os.close(lock);journal['completedUTC']=datetime.datetime.now(datetime.timezone.utc).isoformat();save();(PUBLIC/'ui-cleanup-execution.json').write_text(json.dumps(journal,indent=2));print(json.dumps(journal,indent=2))

def self_test():
    function=next(node for node in ast.parse(DB_EXECUTOR).body if isinstance(node,ast.FunctionDef)and node.name=='sha')
    source='import hashlib,json,sys\n'+ast.unparse(function)+'\nprint(json.dumps(sha(json.load(sys.stdin))))'
    rows=[{'id':'one','answer':'Первая строка\nвторая строка','number':1},{'id':'two','answer':'界','flag':False}]
    actual=json.loads(subprocess.check_output([sys.executable,'-c',source],input=json.dumps(rows,ensure_ascii=False).encode()))
    assert actual==sha_rows(rows),'Host/transaction row hashing differs'
    optimize=[]
    for name,code in [('DB_EXECUTOR',DB_EXECUTOR),('S3_EXECUTOR',S3_EXECUTOR)]:
        check=subprocess.run([sys.executable,'-O','-c',code],stdout=subprocess.PIPE,stderr=subprocess.PIPE,input=b'')
        assert check.returncode!=0 and b'-O/PYTHONOPTIMIZE refused'in check.stderr,'Optimized embedded executor did not refuse before imports/connect'
        optimize.append(name)
    check=subprocess.run([sys.executable,'-O',str(pathlib.Path(__file__)),'--help'],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    assert check.returncode!=0 and b'-O/PYTHONOPTIMIZE refused'in check.stderr,'Optimized host did not refuse before private files/Docker'
    optimize.append('host')
    assert quote_ids([])=='(NULL)'
    try:quote_ids(["invalid' OR TRUE"])
    except AssertionError:pass
    else:raise AssertionError('Unsafe ID accepted')
    client=(ROOT/'frontend/src/learning-app.js').read_text();server=(ROOT/'backend/app/services/accounts.py').read_text()
    policy=client.split('async function loadAuthPolicy()',1)[1].split('async function ',1)[0]
    route=re.search(r"fetch\(['\"]([^'\"]+)['\"]",policy).group(1)
    assert PUBLIC_ACCOUNT_CONFIG_ROUTE==route and 'if path == "config" and request.method == "GET"'in server,'Readiness route differs from public account configuration contract'
    print(json.dumps({'crossProcessMultirowHashConsistency':'PASS','rows':len(rows),'unicodeAndNewlines':True,'unsafeUUIDRejected':True,'optimizedExecutionRefusedBeforeConnect':optimize,'publicReadinessRouteContract':'PASS','databaseAccess':False,'sideEffects':False}))

def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['plan','execute','self-test'],nargs='?',default='plan')
    parser.add_argument('--include-customer',action='store_true')
    parser.add_argument('--plan',type=pathlib.Path)
    parser.add_argument('--plan-sha256')
    parser.add_argument('--backup-manifest',type=pathlib.Path)
    args=parser.parse_args(argv)
    if args.action=='self-test':self_test();return
    if args.action=='plan':write_plan(build_plan(args.include_customer));return
    if not(args.plan and args.plan_sha256 and args.backup_manifest):parser.error('execute requires --plan, --plan-sha256 and --backup-manifest')
    execute_plan(args.plan,args.plan_sha256,args.backup_manifest,args.include_customer)

if __name__=='__main__':
    try:main()
    except Exception as error:raise SystemExit('Stage cleanup refused: '+type(error).__name__+'; inspect execution journal; no automatic retry')from None

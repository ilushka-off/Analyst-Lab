import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const controller = fileURLToPath(new URL('../scripts/qa/dependency-python.py', import.meta.url));
const s3Helper = fileURLToPath(new URL('../scripts/qa/s3-exact.py', import.meta.url));
function python(code, args = []) {
  return spawnSync('python3', ['-B', '-c', code, ...args], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
}
test('QA controller requires explicit execution and refuses optimized Python', () => {
  for (const command of ['run', 'cleanup']) {
    const result = spawnSync('python3', ['-B', controller, command, '--directory', '/does/not/exist'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Explicit --execute/);
  }
  const optimized = spawnSync('python3', ['-B', '-O', controller, 'plan'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(optimized.status, 1); assert.match(optimized.stderr, /Optimized Python/);
  const plan = spawnSync('python3', ['-B', controller, 'plan'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(plan.status, 0); assert.equal(JSON.parse(plan.stdout).noHardcodedTestCount, true);
});
test('QA ownership mismatch rejects private registry before resource commands', () => {
  const result = python(`
import importlib.util,json,os,pathlib,tempfile
spec=importlib.util.spec_from_file_location('qa',__import__('sys').argv[1]);qa=importlib.util.module_from_spec(spec);spec.loader.exec_module(qa)
with tempfile.TemporaryDirectory() as name:
 p=pathlib.Path(name);os.chmod(p,0o700)
 registry={'kind':'owned-dependency-qa','owner':'a'*32,'database':'analyst','role':'analyst','directory':str(p)}
 qa.private(p/'registry.json',registry)
 qa.command=lambda *a,**k: (_ for _ in ()).throw(Exception('Docker must not be called'))
 try:qa.load_run(p)
 except RuntimeError as error:
  assert str(error)=='Invalid QA database ownership'
 else:raise Exception('Unsafe registry accepted')
`, [controller]);
  assert.equal(result.status, 0, result.stderr);
});
test('S3 cleanup validates the entire exact-version plan before deleting anything', () => {
  const result = python(`
import importlib.util,io,json,sys,types
spec=importlib.util.spec_from_file_location('qa_s3',sys.argv[1]);qa=importlib.util.module_from_spec(spec);spec.loader.exec_module(qa)
asset='11111111-1111-4111-8111-111111111111'
row={'bucket':'analyst-quarantine','key':'uploads/'+asset+'/owned','version':'v1','deleteMarker':False,'size':1}
deleted=[]
class Client:
 def get_bucket_versioning(self,**kw):return {'Status':'Enabled'}
 def get_paginator(self,*a):return self
 def paginate(self,**kw):return [{'Versions':[{'Key':row['key'],'VersionId':'v1','Size':1}]}] if kw['Bucket']=='analyst-quarantine' else [{}]
 def delete_objects(self,**kw):deleted.append(kw);return {}
sys.modules['boto3']=types.SimpleNamespace(client=lambda *a,**kw:Client())
sys.modules['botocore']=types.ModuleType('botocore');sys.modules['botocore.config']=types.SimpleNamespace(Config=lambda **kw:None)
base={'action':'delete','endpoint':'http://qa.invalid','access':'synthetic','secret':'synthetic','assetIDs':[asset]}
for invalid in [dict(row,version='null'),dict(row,key='verified/22222222-2222-4222-8222-222222222222/unowned'),dict(row,version='missing')]:
 sys.stdin=io.StringIO(json.dumps(dict(base,exactVersions=[row,invalid])))
 try:qa.main()
 except RuntimeError:pass
 else:raise Exception('Unsafe exact-version plan accepted')
 assert not deleted,'Partial deletion happened before plan validation'
sys.stdin=io.StringIO(json.dumps(dict(base,exactVersions=[row])));qa.main()
assert len(deleted)==1 and deleted[0]['Delete']['Objects']==[{'Key':row['key'],'VersionId':'v1'}]
`, [s3Helper]);
  assert.equal(result.status, 0, result.stderr);
});
test('QA mountpoint cleanup never deletes contents or replaces an existing directory', () => {
  const result = python(`
import importlib.util,pathlib,tempfile,sys
spec=importlib.util.spec_from_file_location('qa',sys.argv[1]);qa=importlib.util.module_from_spec(spec);spec.loader.exec_module(qa)
with tempfile.TemporaryDirectory() as name:
 base=pathlib.Path(name);root=base/'repo';root.mkdir();private=base/'private';private.mkdir()
 registry={};qa.private(private/'registry.json',registry);qa.create_mountpoints(root,private,registry)
 assert len(registry['mountpointsCreated'])==2
 protected=root/'.sites-runtime'/'keep';protected.write_text('leave intact')
 try:qa.cleanup_mountpoints(root,registry)
 except RuntimeError as error:assert 'not empty' in str(error)
 else:raise Exception('Nonempty directory accepted')
 assert protected.read_text()=='leave intact' and (root/'.local').is_dir()
 protected.unlink();qa.cleanup_mountpoints(root,registry)
 assert not (root/'.local').exists() and not (root/'.sites-runtime').exists()
 (root/'.sites-runtime').mkdir();(root/'.sites-runtime'/'existing').write_text('existing data')
 qa.create_mountpoints(root,private,registry);qa.cleanup_mountpoints(root,registry)
 assert (root/'.sites-runtime'/'existing').read_text()=='existing data'
`, [controller]);
  assert.equal(result.status, 0, result.stderr);
});

test('QA cleanup accepts a proved absent DB/role but rejects a foreign owner', () => {
  const result = python(`
import contextlib,importlib.util,io,pathlib,tempfile,types,sys
spec=importlib.util.spec_from_file_location('qa',sys.argv[1]);qa=importlib.util.module_from_spec(spec);spec.loader.exec_module(qa)
for absent in [True,False]:
 with tempfile.TemporaryDirectory() as name:
  base=pathlib.Path(name).resolve();root=base/'repo';root.mkdir();private=base/'private';private.mkdir(mode=0o700)
  owner='b'*32;database='qa_dep_'+owner[:16]
  registry={'kind':'owned-dependency-qa','owner':owner,'database':database,'role':database,'directory':str(private),'root':str(root),'databaseCreated':True,'roleCreated':True,'status':'FAILED'}
  qa.private(private/'registry.json',registry)
  qa.command=lambda *a,**kw: (_ for _ in ()).throw(Exception('Unexpected Docker operation'))
  def query(registry,database,sql):
   if 'SELECT count(*) FROM pg_database' in sql:return '0' if absent else '1'
   if 'SELECT count(*) FROM pg_roles' in sql:return '0'
   if 'pg_get_userbyid' in sql:return 'foreign_owner'
   raise Exception('Unexpected query or mutation')
  qa.psql=query
  try:
   with contextlib.redirect_stdout(io.StringIO()):qa.cleanup(types.SimpleNamespace(directory=str(private)))
  except RuntimeError as error:
   assert not absent and 'owner changed' in str(error)
  else:
   assert absent and __import__('json').loads((private/'cleanup.json').read_text())['accepted'] is True
`, [controller]);
  assert.equal(result.status, 0, result.stderr);
});

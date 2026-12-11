"""Deterministic stage source/deployment ZIP. No machine state, runtime data or images."""
from __future__ import annotations
import argparse,hashlib,json,os,pathlib,re,stat,sys,urllib.parse,zipfile
ROOT=pathlib.Path(__file__).resolve().parents[1]
PREFIX='analyst-lab-stage'
TREES=('frontend/src','backend/app','backend/migrations','configs/nginx','configs/storage','configs/stage')
FILES=('.dockerignore','.python-version','frontend/build.mjs','backend/pyproject.toml','backend/uv.lock',
 'backend/data/catalog.json','backend/data/customer-scenarios.json','backend/tools/stage.py','backend/tools/stage_backup_qa.py',
 'configs/docker/backend.Dockerfile','configs/docker/libxml2-backport.Dockerfile','configs/docker/postgres.Dockerfile','configs/docker/clamav.Dockerfile','configs/docker/frontend.Dockerfile','configs/docker/nginx-entrypoint.sh','configs/docker/nginx_runner.py','configs/docker/ffmpeg-budget.sh',
 'configs/postgres/01-init.sh','configs/redis/entrypoint.sh','configs/clamav/clamd.conf','configs/observability/images.lock.json','configs/observability/loki.yaml','configs/observability/tempo.yaml',
 'docs/architecture/c4/06-stage-containers.puml','docs/architecture/c4/06-stage-containers.svg','docs/architecture/c4/06-stage-containers.png','scripts/package-stage-release.py',
 'configs/production/production.env.example','configs/production/av-observation.example.json','configs/production/dependency-gates.json',
 'docs/production-setup.md','docs/dependency-release-gates.md','docs/libxml2-backport.md',
 'docs/xml-wasm-upgrade.md','docs/dependency-remediation-2026-12-09.md','docs/evidence/native-parser-candidates-arm64.json','docs/evidence/native-parser-candidates-arm64.json',
 'configs/dependencies/libxml2/sources.lock.json','configs/dependencies/libxml2/CVE-2026-6653.patch',
 'configs/dependencies/libxml2/bootstrap.sh','configs/dependencies/libxml2/build.py','configs/dependencies/libxml2/install.sh','configs/dependencies/libxml2/ordinary-xml-probe.c')
TOOLS=('serve.py','media_services.py','local_services.py','installation.py','seed_demo.py','bootstrap_admin.py','upgrade_db.py','docker_model_bridge.py','runtime_logs.py','production_preflight.py')
REQUIRED_TREE_FILES=('frontend/src/index.html','frontend/src/sql.html','frontend/src/api.html','frontend/src/lab.html','frontend/src/interview.html','frontend/src/learning.html','frontend/src/live.html','frontend/src/vendor/sql-wasm.js','frontend/src/vendor/sql-wasm.wasm','frontend/src/vendor/sql.js.LICENSE','frontend/src/vendor/pglite/index.js','frontend/src/vendor/pglite/pglite.wasm','frontend/src/vendor/pglite/pglite.data','frontend/src/vendor/pglite/LICENSE','frontend/src/vendor/plantuml/plantuml.js','frontend/src/vendor/plantuml/c4.min.js','frontend/src/vendor/plantuml/LICENSE','frontend/src/vendor/plantuml/C4.LICENSE','frontend/src/vendor/bpmn/bpmn-modeler.js','frontend/src/vendor/bpmn/LICENSE','backend/app/main.py','backend/app/api/router.py','backend/app/core/config.py','backend/app/workers/media.py','backend/app/workers/heartbeat.py')+tuple('backend/migrations/'+x for x in ('001_initial.sql','002_media.sql','003_media_hls.sql','004_learning_courses.sql','005_lab_visibility.sql','006_work_submissions.sql','007_statistics_indexes.sql','008_account_access_tokens.sql','009_catalog_imports.sql'))
GENERATED={'README.md','package.json','package-lock.json','stage-release-manifest.json'}
MAX_MEMBERS=5000
MAX_MEMBER_BYTES=256*1024*1024
MAX_TOTAL_BYTES=512*1024*1024
BLOCKED={'.local','.sites-runtime','.git','.idea','.venv','node_modules','__pycache__','.pytest_cache','legacy','tests','dist'}
FORBIDDEN_SUFFIX={'.deb','.a','.o','.pyc','.pyo','.log','.pid','.dump','.pgdump','.sqlite','.sqlite3','.db','.wal','.shm','.dylib','.so','.exe','.key','.pem','.p12','.pfx'}
PRIVATE_KEY=re.compile(rb'-----BEGIN (?:EC |RSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----')
TOKEN=re.compile(rb'\bal_access_[A-Za-z0-9_-]{43}\b')
README='''# Analyst Lab — stage deployment source

This archive contains the source and build configuration for a **new isolated local Mac stage**, not a copy of existing accounts, documents, progress, secrets, certificates or Docker images. The original installation and all existing profiles remain independent. Do not unpack over a running installation or copy another installation's .local directory.

## Requirements

Docker Desktop with Compose v2; Python 3 (Python 3.14 used in QA), OpenSSL, Node.js 22.13+ and npm. Google Chrome is optional for the separate stage browser. Allow enough Docker memory and free disk space for PostgreSQL, ClamAV and HLS; MinIO refuses writes below its free-space threshold. The source machine had a 7.65 GiB Docker VM; this is not a capacity guarantee.

The Customer Lab additionally requires an already installed Ollama on the Mac at 127.0.0.1:11434 with qwen3:4b-instruct available. Weights/runtime are not bundled or downloaded by stage commands. Start your local Ollama separately; do not expose it on the LAN. Application containers reach it only through two fixed private relays. A missing model is reported by health/Customer checks, not replaced with a cloud provider.

Cold builds require access to container registries, Python packages, Go modules and apt/apk mirrors. Base images are built from the included source; no preexisting UAT/core image IDs are required. uv and its frozen backend/uv.lock run inside Docker. The Debian libxml2 source builder is required for API/worker/gateway, PostgreSQL and ClamAV; it verifies pinned native source archives and an official vendor security backport, retains the native package identity with a +analyst1 suffix, and fails if the native baseline changes. See docs/libxml2-backport.md. A completely cold installation on another Mac was not performed as part of this package verification.

## First start on a machine with free ports

```bash
# No npm install is required: frontend vendor files and licenses are included.
npm run stage:prepare
npm run stage:build
npm run stage:start
npm run stage:accounts
npm run stage:status
```

Prepare generates a new project ID, private secrets and local CA in .local/stage/local (directories0700/files0600). Accounts creates exactly admin/teacher/student with new random passwords, without lessons, groups, assignments or progress. Passwords are in .local/stage/local/credentials.md; never publish this file. Repeated start/accounts does not rotate passwords or reset data. Existing stage profiles must be preserved in place during an upgrade; moving private manifests to another root is refused.

- App: https://stage.localhost:8443/learning
- Staff upload only: https://upload.stage.localhost:9443
- Grafana: https://grafana.stage.localhost:7300
- MinIO console: https://minio.stage.localhost:7301
- HTTP redirect: http://stage.localhost:8083

Every host binding is127.0.0.1; no Internet/LAN ingress. PostgreSQL, Redis, S3, clamd, OTLP, Loki and Tempo have no published ports. Refer to the included C4 [PNG](docs/architecture/c4/06-stage-containers.png), [SVG](docs/architecture/c4/06-stage-containers.svg) and [PlantUML](docs/architecture/c4/06-stage-containers.puml). Separate web/database/cache/objects/scan/ingest/observe/inference/storage-admin zones and fixed model egress preserve the API's internal-only networks. Docker L3 zones are not per-port firewall ACLs.

## TLS and browser

CA stays **file-only**. Commands never import certificates into Keychain/System/user trust. Ordinary Chrome therefore warns about the unknown issuer. Use the dedicated private stage profile with an exact leaf SPKI exception:

```bash
npm run stage:browser
npm run stage:browser -- --page grafana
npm run stage:browser -- --page minio
curl --cacert .local/stage/local/pki/ca.crt \\
  --resolve stage.localhost:8443:127.0.0.1 \\
  https://stage.localhost:8443/api/account/config
```

The browser launcher first strictly verifies chain, SNI/hostname and expiry for all four listeners and compares their DER to the local leaf. It then pins only that leaf public key in a separate0700 Chrome profile; it does not use a global ignore-certificate-errors flag. This browser exception is not ordinary public WebPKI trust. CA lasts a year, leaf30days. Renew with correct SAN/SKI/AKI under controlled maintenance and recreate the two TLS proxy containers to reload bind mounts; restart the dedicated browser if the public key changes. Keys are never included in this archive.

## Operations and data protection

```bash
npm run stage:logs
npm run stage:logs -- --service api
npm run stage:logs -- --service media-worker
npm run stage:restart
npm run stage:stop
```

Logs can stay open during lifecycle operations. Stop preserves volumes, credentials, progress and certificates. Ordinary startup does not seed learning content. Check health and the stage Grafana dashboard; worker heartbeat proves liveness, not successful processing. Structured stage logs omit bodies/SQL/credentials; Loki/Tempo retention72hours. Host/Docker administrators remain trusted.

For the bounded acceptance/recovery procedure, the included operator tool performs a coordinated source snapshot and restores **only into new QA resources**:

```bash
python3 backend/tools/stage_backup_qa.py roundtrip
```

Run only in an agreed maintenance window: it briefly stops stage writers/MinIO, makes a PostgreSQL dump plus offline MinIO volume archive with exact version metadata, resumes stage, then verifies a new restore DB and private MinIO copy. Private backups live under .local/stage-qa; stopped QA resources are retained with ownership manifests. The checker caps inventory at128versions/32MiB per version/64MiB total. It is not a general production backup scheduler and does not delete QA resources. PostgreSQL-only backups cannot restore versioned documents/HLS. Implement scheduled encrypted off-host backups and agreed RPO/RTO before storing valuable external data; a copy on the same Mac does not protect against disk loss.

Rollback of this new stage is stage:stop and returning to independent prior addresses; no reverse import occurs. For upgrades preserve private manifests/volumes and a consistent PG+MinIO snapshot, deploy reviewed image/config versions and verify migration compatibility. Never use global prune/down-v/reset as routine lifecycle commands.

## Included structure

```text
frontend/src + build.mjs           committed UI/vendor source; dist built in Docker
backend/app                       FastAPI modular monolith, worker and adapters
backend/data                      catalog and synthetic customer scenarios
backend/migrations                PostgreSQL schema001–009
backend/pyproject.toml + uv.lock   authoritative Python graph
backend/tools                     exact base-image tools and stage lifecycle/QA recovery
configs/stage                     standalone networks/TLS/logging/model/Grafana config
configs/docker,nginx,storage       build/proxy/scoped object policies
configs/dependencies/libxml2       locked native source + vendor backport + legacy XML probe
configs/postgres,redis,clamav      init/ACL/scanner configuration
configs/observability              pinned images and Loki/Tempo configuration
scripts/package-stage-release.py  artifact build/verify with strict allowlist
stage-release-manifest.json       exact member sizes and SHA-256
```

The included configs/production templates and production_preflight.py prepare a separate external deployment. They are not a Compose profile, do not deploy or upload backups, and deliberately remain blocked until real settings and accepted dependency evidence are supplied. See docs/production-setup.md.

The package.json is deliberately stage/build-only with zero npm dependencies. Developer tests, archived Node backend/framework, historical docs, source installers and the full developer npm graph remain in the original repository and are not promised by this deployment artifact. Static assets/licenses required for SQL engines, PlantUML, BPMN and saved Mermaid answers remain included. The archive has no frontend/dist; the first build generates the current immutable graph. Updating an existing environment to a different frontend fingerprint requires retaining the old asset graphs for open clients; do not remove an active installation's dist.

This is a single-Mac pilot, not HA/production certification. Public TLS/domain/VPN/firewall, off-host recovery, maintained S3 support and measured load/security limits require separate work. The exact artifact manifest proves content/integrity, not a publisher signature or cold-network reproducibility.
'''


def digest(data):return hashlib.sha256(data).hexdigest()

def safe_name(name):
 if name in {'.dockerignore','.python-version'}:return True
 p=pathlib.PurePosixPath(name)
 return bool(name)and p.as_posix()==name and not name.endswith('/')and'\\'not in name and not p.is_absolute()and all(x not in {'','..','.'}for x in p.parts)and not any(x in BLOCKED or x.startswith('.')for x in p.parts)

def admitted(name):
 return name in FILES or name in GENERATED or name in {'backend/tools/'+x for x in TOOLS}or any(name.startswith(t+'/')for t in TREES)

def private_secrets():
 values=set()
 def visit(value):
  if isinstance(value,dict):
   for key,item in value.items():
    if isinstance(item,str)and len(item)>=12 and re.search(r'password|secret|token|access.?key|database.?url|redis.?url',key,re.I):
     values.add(item.encode())
     if'://'in item:
      try:
       parsed=urllib.parse.urlsplit(item)
       if parsed.password:values.add(urllib.parse.unquote(parsed.password).encode())
      except ValueError:pass
    else:visit(item)
  elif isinstance(value,list):
   for item in value:visit(item)
 for name in ['.local/services.json','.local/media-services.json','.local/demo-credentials.json','.local/core-compose/uat/demo-credentials.json','.local/stage/local/accounts.json']:
  path=ROOT/name
  if path.is_file()and not path.is_symlink():visit(json.loads(path.read_text()))
 env=ROOT/'.local/core-compose/uat/compose.env'
 if env.is_file()and not env.is_symlink():
  for line in env.read_text().splitlines():
   if'='in line:
    key,value=line.split('=',1)
    if re.search(r'PASSWORD|SECRET|TOKEN|ACCESS_KEY|MINIO_ROOT_USER',key)and len(value)>=12:values.add(value.encode())
 for name in ['PG_OWNER_PASSWORD','PG_APP_PASSWORD','REDIS_PASSWORD','MINIO_ROOT_USER','MINIO_ROOT_PASSWORD','S3_ACCESS_KEY','S3_SECRET_KEY','MEDIA_RELAY_TOKEN','GRAFANA_ADMIN_PASSWORD']:
  path=ROOT/'.local/stage/local/secrets'/name
  if path.is_file()and not path.is_symlink():values.add(path.read_bytes().strip())
 for name in ['.local/stage/local/pki/ca.key','.local/stage/local/pki/stage.key','.local/observability/grafana-admin-password']:
  path=ROOT/name
  if path.is_file()and not path.is_symlink():
   value=path.read_bytes().strip()
   if len(value)>=12:values.add(value)
 return sorted((x for x in values if len(x)>=12),key=len,reverse=True)

def guard_payload(name,data,secrets):
 path=pathlib.PurePosixPath(name)
 if path.suffix.lower()in FORBIDDEN_SUFFIX or re.search(r'(?:credentials?|private[-_]?key|secrets?)\.(?:json|txt|md|ya?ml)$',path.name,re.I):raise RuntimeError('Private/data file refused: '+name)
 if len(data)>MAX_MEMBER_BYTES:raise RuntimeError('Member exceeds size budget')
 if data[:4]in {b'\x7fELF',b'\xfe\xed\xfa\xce',b'\xce\xfa\xed\xfe',b'\xfe\xed\xfa\xcf',b'\xcf\xfa\xed\xfe',b'\xca\xfe\xba\xbe',b'\xbe\xba\xfe\xca'}or data[:2]==b'MZ':raise RuntimeError('Native binary refused: '+name)
 if PRIVATE_KEY.search(data)or TOKEN.search(data)or any(secret in data for secret in secrets):raise RuntimeError('Credential material refused: '+name)

def checked_data(name,path,secrets):
 if not safe_name(name)or not admitted(name)or path.is_symlink()or not path.is_file():raise RuntimeError('Unsafe source path: '+name)
 relative=path.relative_to(ROOT)
 for parent in (ROOT/relative).parents:
  if parent==ROOT:break
  if parent.is_symlink():raise RuntimeError('Source ancestor symlink refused: '+name)
 if not path.resolve().is_relative_to(ROOT.resolve()):raise RuntimeError('Source leaves repository')
 before=path.stat();data=path.read_bytes();after=path.stat()
 if(before.st_size,before.st_mtime_ns)!=(after.st_size,after.st_mtime_ns)or len(data)!=before.st_size:raise RuntimeError('Source changed: '+name)
 guard_payload(name,data,secrets)
 return data,0o755 if before.st_mode&0o111 else 0o644

def collect():
 paths={}
 for name in FILES+tuple('backend/tools/'+x for x in TOOLS):
  if not(ROOT/name).is_file():raise RuntimeError('Required deployment source missing: '+name)
  paths[name]=ROOT/name
 for tree in TREES:
  base=ROOT/tree
  if not base.is_dir()or base.is_symlink():raise RuntimeError('Missing source tree: '+tree)
  for directory,subdirs,files in os.walk(base,followlinks=False):
   for name in list(subdirs):
    path=pathlib.Path(directory)/name
    if path.is_symlink():raise RuntimeError('Source directory symlink refused')
    if name.startswith('.')or name in BLOCKED:subdirs.remove(name)
   for name in files:
    if name.startswith('.')or name in BLOCKED or pathlib.Path(name).suffix in {'.pyc','.pyo'}:continue
    path=pathlib.Path(directory)/name;paths[str(path.relative_to(ROOT))]=path
 return paths

def generated():
 package={'name':'analyst-lab-stage','version':'3.1.0','private':True,'type':'module','engines':{'node':'>=22.13.0'},'scripts':{'build':'node frontend/build.mjs',**{'stage:'+action:'python3 backend/tools/stage.py '+action for action in ['prepare','build','start','status','stop','restart','logs','accounts','browser']}}}
 lock={'name':package['name'],'version':package['version'],'lockfileVersion':3,'requires':True,'packages':{'':{'name':package['name'],'version':package['version'],'engines':package['engines']}}}
 return {'README.md':README.encode(),'package.json':(json.dumps(package,indent=2)+'\n').encode(),'package-lock.json':(json.dumps(lock,indent=2)+'\n').encode()}

def verify(path):
 secrets=private_secrets()
 with zipfile.ZipFile(path)as archive:
  if archive.testzip()is not None:raise RuntimeError('ZIP CRC differs')
  names=archive.namelist()
  if len(names)!=len(set(names)):raise RuntimeError('Duplicate archive members')
  if len(names)>MAX_MEMBERS or sum(x.file_size for x in archive.infolist())>MAX_TOTAL_BYTES or any(x.file_size>MAX_MEMBER_BYTES for x in archive.infolist()):raise RuntimeError('Archive exceeds size budget')
  for name in names:
   if not name.startswith(PREFIX+'/'):raise RuntimeError('Invalid archive prefix')
   rel=name[len(PREFIX)+1:]
   mode=archive.getinfo(name).external_attr>>16
   if not safe_name(rel)or not admitted(rel)or stat.S_IFMT(mode)!=stat.S_IFREG or mode&0o7777 not in {0o644,0o755}:raise RuntimeError('Non-allowlisted archive member: '+rel)
  manifest=json.loads(archive.read(PREFIX+'/stage-release-manifest.json'))
  expected={PREFIX+'/'+x['path']for x in manifest['files']}|{PREFIX+'/stage-release-manifest.json'}
  if set(names)!=expected:raise RuntimeError('Manifest member set differs')
  for row in manifest['files']:
   data=archive.read(PREFIX+'/'+row['path'])
   mode=archive.getinfo(PREFIX+'/'+row['path']).external_attr>>16
   if row.get('mode')!=oct(mode&0o7777):raise RuntimeError('Member mode differs')
   if len(data)!=row['bytes']or digest(data)!=row['sha256']:raise RuntimeError('Member hash differs')
   guard_payload(row['path'],data,secrets)
  for required in FILES+tuple('backend/tools/'+x for x in TOOLS)+REQUIRED_TREE_FILES:
   if PREFIX+'/'+required not in expected:raise RuntimeError('Required deployment member absent: '+required)
  package=json.loads(archive.read(PREFIX+'/package.json'));lock=json.loads(archive.read(PREFIX+'/package-lock.json'))
  if package.get('dependencies')or package.get('devDependencies')or len(lock.get('packages',{}))!=1:raise RuntimeError('Deployment npm graph must be empty')
  if package!=json.loads(generated()['package.json']):raise RuntimeError('Deployment commands differ')
 return {'accepted':True,'members':len(names),'bytes':path.stat().st_size,'sha256':digest(path.read_bytes()),'allowlist':'PASS','integrity':'PASS','knownCredentialScan':'PASS','privateSecretsChecked':len(secrets),'machineStateIncluded':False,'frontendDistIncluded':False,'npmInstallRequired':False}

def build(output):
 output=output.resolve()
 if output.exists()or output.is_symlink():raise RuntimeError('Output exists; no overwrite')
 if output.is_relative_to(ROOT/'frontend')or output.is_relative_to(ROOT/'backend')or output.is_relative_to(ROOT/'configs'):raise RuntimeError('Output cannot be inside runtime source')
 secrets=private_secrets();payload={name:checked_data(name,path,secrets)for name,path in sorted(collect().items())}
 for name,data in generated().items():payload[name]=(data,0o644)
 records=[{'path':name,'bytes':len(data),'sha256':digest(data),'mode':oct(mode)}for name,(data,mode)in sorted(payload.items())]
 manifest={'format':1,'kind':'analyst-stage-deployment-source','deterministic':True,'machineStateIncluded':False,'frontendDistIncluded':False,'npmDependenciesIncluded':False,'files':records}
 payload['stage-release-manifest.json']=((json.dumps(manifest,indent=2)+'\n').encode(),0o644)
 output.parent.mkdir(parents=True,exist_ok=True);temporary=output.with_suffix(output.suffix+'.next')
 if temporary.exists()or temporary.is_symlink():raise RuntimeError('Temporary output exists')
 try:
  with zipfile.ZipFile(temporary,'x',zipfile.ZIP_DEFLATED,compresslevel=6)as archive:
   for name,(data,mode)in sorted(payload.items()):
    info=zipfile.ZipInfo(PREFIX+'/'+name,date_time=(1980,1,1,0,0,0));info.create_system=3;info.external_attr=(stat.S_IFREG|mode)<<16;info.compress_type=zipfile.ZIP_DEFLATED;archive.writestr(info,data)
  result=verify(temporary);temporary.replace(output);result['archive']=str(output);return result
 finally:temporary.unlink(missing_ok=True)

def main():
 parser=argparse.ArgumentParser(description=__doc__);group=parser.add_mutually_exclusive_group(required=True);group.add_argument('--out',type=pathlib.Path);group.add_argument('--verify',type=pathlib.Path);args=parser.parse_args();print(json.dumps(build(args.out)if args.out else verify(args.verify),indent=2))
if __name__=='__main__':
 try:main()
 except Exception as error:raise SystemExit('Stage package refused: '+type(error).__name__+': '+str(error))from None

/** Safe fresh/native bootstrap: do not inherit another project's Python or service identity. */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(path.join(root,'.local/services.json')) && !existsSync(path.join(root,'.local/installation.json'))) throw new Error('Existing legacy service metadata found. Do not initialize over it; use the existing installation or extract a fresh archive.');
const environmentPath = path.join(root,'backend/.venv');
if (existsSync(environmentPath) && lstatSync(environmentPath).isSymbolicLink()) throw new Error('A portable profile must create its own uv environment; an existing .venv symlink was refused.');
const candidates = [process.env.UV_BINARY,...String(process.env.PATH||'').split(path.delimiter).map(dir=>path.join(dir,process.platform==='win32'?'uv.exe':'uv')),path.join(os.homedir(),'.local/bin/uv'),'/opt/homebrew/bin/uv'].filter(Boolean);
const uv = candidates.find(name=>existsSync(name));
if(!uv)throw new Error('Install official uv 0.13.13 first; see docs/uv-local-install.md.');
const version=spawnSync(uv,['--version'],{encoding:'utf8'});
if(version.status!==0||!/^uv 0\.13\.13\b/.test(version.stdout))throw new Error('This archive requires uv 0.13.13. No environment was changed.');
const env={...process.env};
for(const key of Object.keys(env))if(key==='VIRTUAL_ENV'||key==='PYTHONPATH'||key==='DATABASE_URL'||key==='MIGRATION_DATABASE_URL'||key==='REDIS_URL'||key.startsWith('S3_')||key.startsWith('MEDIA_')||key.startsWith('PIP_')||(key.startsWith('UV_')&&key!=='UV_CACHE_DIR'))delete env[key];
env.UV_PROJECT_ENVIRONMENT=environmentPath;
for(const args of [['sync','--project','backend','--locked','--no-python-downloads'],['run','--project','backend','--locked','--no-python-downloads','python','backend/tools/install_local.py',...process.argv.slice(2)]]){
 const result=spawnSync(uv,args,{cwd:root,env,stdio:'inherit'});
 if(result.error)throw result.error;
 if(result.status!==0){process.exitCode=result.status||1;break;}
}

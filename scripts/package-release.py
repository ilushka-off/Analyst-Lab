"""Build/verify the source + current frontend UAT archive without machine state."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path,PurePosixPath
import re
import stat
import sys
import urllib.parse
import zipfile

ROOT=Path(__file__).resolve().parents[1]
PREFIX='analyst-lab'
SKIP={'.git','.local','.venv','.sites-runtime','node_modules','__pycache__','.pytest_cache','.next','.DS_Store','dist 2'}
TREES=['frontend/src','backend/app','backend/data','backend/migrations','backend/tools','backend/tests','backend/legacy/node','configs','scripts','tests','docs']
FILES=['.python-version','.dockerignore','.gitignore','.env.example','docker-compose.yml','README.md','package.json','package-lock.json','frontend/build.mjs','backend/pyproject.toml','backend/uv.lock','backend/pytest.ini','backend/requirements.txt','backend/requirements.lock','backend/requirements-dev.txt','LICENSE','LICENSE.txt']
FORBIDDEN_SUFFIX={'.pyc','.pyo','.log','.pid','.dump','.sqlite','.sqlite3','.db','.wal','.shm','.dylib','.so','.exe'}
NATIVE_MAGIC={b'\x7fELF',b'\xfe\xed\xfa\xce',b'\xce\xfa\xed\xfe',b'\xfe\xed\xfa\xcf',b'\xcf\xfa\xed\xfe',b'\xca\xfe\xba\xbe',b'\xbe\xba\xfe\xca'}


def digest(data):return hashlib.sha256(data).hexdigest()


def safe_name(name):
    p=PurePosixPath(name)
    return '\\' not in name and not p.is_absolute() and '..' not in p.parts and not any(part in SKIP for part in p.parts)


def collect_tree(source,prefix,files):
    if not source.exists():return
    for p in sorted(source.iterdir(),key=lambda x:x.name):
        name=str(PurePosixPath(prefix)/p.name)
        if p.name in SKIP or (p.name.startswith('.') and p.name!='.env.example') or p.suffix.lower() in FORBIDDEN_SUFFIX:continue
        if p.is_symlink():
            if name=='backend/legacy/node/public':collect_tree(ROOT/'frontend/src',name,files)
            else:raise RuntimeError('External/symbolic path refused: '+name)
        elif p.is_dir():collect_tree(p,name,files)
        elif p.is_file():files[name]=p


def private_secrets(scan_root=None):
    values=[]
    def visit(value):
        if isinstance(value,dict):
            for key,item in value.items():
                if isinstance(item,str) and len(item)>10 and re.search(r'password|secret|token|access_key|database_url|redis_url',key,re.I):values.append(item)
                else:visit(item)
        elif isinstance(value,list):
            for item in value:visit(item)
    roots=[ROOT]+([scan_root] if scan_root and scan_root!=ROOT else [])
    for p in [base/name for base in roots for name in ['.local/services.json','.local/media-services.json','.local/demo-credentials.json']]:
        if p.is_file():visit(json.loads(p.read_text()))
    # Optional local operator file is read for scanning only and is never bundled.
    candidates=[base/'.local/spec/analyst-lab-local-spec.md' for base in roots]
    for p in candidates:
        if p.is_file():
            match=re.search(r'Local-QA-only-[A-Za-z0-9_!.-]+',p.read_text())
            if match:values.append(match.group())
    return [v.encode() for v in set(values)]


def verify(path):
    with zipfile.ZipFile(path) as archive:
        assert archive.testzip() is None,'ZIP CRC failure'
        names=archive.namelist();assert len(names)==len(set(names)),'Duplicate ZIP names'
        for name in names:
            assert name.startswith(PREFIX+'/') and safe_name(name),'Unsafe archive path'
            assert not stat.S_ISLNK(archive.getinfo(name).external_attr>>16),'Archive symlink found'
        manifest=json.loads(archive.read(PREFIX+'/release-manifest.json'))
        expected={PREFIX+'/'+x['path'] for x in manifest['files']}|{PREFIX+'/release-manifest.json'}
        assert set(names)==expected,'Manifest/member set mismatch'
        for row in manifest['files']:
            data=archive.read(PREFIX+'/'+row['path']);assert len(data)==row['bytes'] and digest(data)==row['sha256'],'Member hash differs: '+row['path']
        for required in ['backend/uv.lock','backend/pyproject.toml','backend/migrations/007_statistics_indexes.sql','frontend/dist/asset-manifest.json','package-lock.json','backend/tools/install_local.py','backend/tools/seed_demo.py']:
            assert PREFIX+'/'+required in names,'Required release member missing: '+required
        assert PREFIX+'/backend/legacy/node/public/assessment-catalog.js' in names,'Legacy test source path missing'
    return {'archive':str(path),'members':len(names),'manifestSha256':digest(json.dumps(manifest,sort_keys=True).encode()),'integrity':'PASS','pathsAndHashes':'PASS','buildId':manifest['buildId']}


def build(output,scan_root=None):
    files={}
    for name in TREES:collect_tree(ROOT/name,name,files)
    for name in FILES:
        if (ROOT/name).is_file():files[name]=ROOT/name
    current=json.loads((ROOT/'frontend/dist/asset-manifest.json').read_text());build_id=current['buildId']
    for row in current['files']:
        name='frontend/dist/'+row['path'];files[name]=ROOT/name
        if not name.endswith('.html'):
            name='frontend/dist/assets/'+build_id+'/'+row['path'];files[name]=ROOT/name
    files['frontend/dist/asset-manifest.json']=ROOT/'frontend/dist/asset-manifest.json'
    output=output.resolve();output.parent.mkdir(parents=True,exist_ok=True)
    if output.is_relative_to(ROOT/'frontend') or output.is_relative_to(ROOT/'backend'):raise RuntimeError('Output must not be in runtime source directories')
    secrets=private_secrets(scan_root);records=[];tmp=output.with_suffix(output.suffix+'.next')
    try:
        with zipfile.ZipFile(tmp,'w',zipfile.ZIP_DEFLATED,compresslevel=6) as archive:
            for name,p in sorted(files.items()):
                if not safe_name(name):raise RuntimeError('Unsafe release member '+name)
                before=p.stat();data=p.read_bytes();after=p.stat()
                if before.st_size!=len(data) or before.st_size!=after.st_size or before.st_mtime_ns!=after.st_mtime_ns:raise RuntimeError('Source changed while packaging: '+name)
                if data[:4] in NATIVE_MAGIC or data[:2]==b'MZ':raise RuntimeError('Native OS binary refused: '+name)
                if any(value in data for value in secrets):raise RuntimeError('Actual private credential found in release member: '+name)
                info=zipfile.ZipInfo(PREFIX+'/'+name);info.create_system=3;info.external_attr=((0o755 if before.st_mode&0o111 else 0o644)|stat.S_IFREG)<<16
                info.compress_type=zipfile.ZIP_DEFLATED;archive.writestr(info,data)
                records.append({'path':name,'bytes':len(data),'sha256':digest(data)})
            manifest={'format':1,'buildId':build_id,'machineStateIncluded':False,'legacyPublicMaterialized':True,'nativeBinariesIncluded':False,'files':records}
            archive.writestr(PREFIX+'/release-manifest.json',json.dumps(manifest,ensure_ascii=False,indent=2))
        result=verify(tmp);tmp.replace(output);result.update(archive=str(output),bytes=output.stat().st_size,sha256=digest(output.read_bytes()),actualCredentialScan='PASS')
        return result
    finally:tmp.unlink(missing_ok=True)


def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--out',type=Path);p.add_argument('--verify',type=Path);p.add_argument('--scan-private-root',type=Path,help='Optional operator-only source of credentials for exclusion scanning; never included');args=p.parse_args()
    if bool(args.out)==bool(args.verify):p.error('Choose --out or --verify')
    print(json.dumps(verify(args.verify) if args.verify else build(args.out,args.scan_private_root),ensure_ascii=False))


if __name__=='__main__':main()

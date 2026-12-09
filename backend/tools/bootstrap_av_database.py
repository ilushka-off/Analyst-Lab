"""Install signed databases bundled in the official public ClamAV image.

This explicit fallback does not contact the blocked FreshClam CDN or modify its
cooldown. OCI layer digests and each CVD's digital signature are verified.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import time
import random
import re

import httpx
from antivirus_services import (binary, prepare, require_fresh_daily, exclusive_lock, freshclam_process, install_databases, scanner_environment)
from local_services import private_json

IMAGE_REPOSITORY='clamav/clamav-debian'
REPOSITORY='https://registry-1.docker.io/v2/'+IMAGE_REPOSITORY
ACCEPT='application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'


ALLOWED_TAGS = {'1.4', '1.5', '1.5.5', 'stable'}
REGISTRY_INTERVAL = 43200


def registry_metadata(client, tag='1.4'):
    if tag not in ALLOWED_TAGS:
        raise RuntimeError('Unofficial database image tag refused')
    token = client.get('https://auth.docker.io/token', params={'service': 'registry.docker.io', 'scope': 'repository:'+IMAGE_REPOSITORY+':pull'})
    token.raise_for_status()
    headers = {'Authorization': 'Bearer '+token.json()['token'], 'Accept': ACCEPT}
    index = client.get(REPOSITORY+'/manifests/'+tag, headers=headers)
    index.raise_for_status()
    digest = next(item['digest'] for item in index.json()['manifests'] if item.get('platform', {}).get('architecture') == 'amd64' and item.get('platform', {}).get('os') == 'linux')
    manifest_response = client.get(REPOSITORY+'/manifests/'+digest, headers=headers)
    manifest_response.raise_for_status()
    if hashlib.sha256(manifest_response.content).hexdigest() != digest.split(':')[1]:
        raise RuntimeError('Image manifest digest mismatch')
    manifest = manifest_response.json()
    image_config = client.get(REPOSITORY+'/blobs/'+manifest['config']['digest'], headers=headers)
    image_config.raise_for_status()
    if hashlib.sha256(image_config.content).hexdigest() != manifest['config']['digest'].split(':')[1]:
        raise RuntimeError('Image configuration digest mismatch')
    layers = iter(manifest['layers'])
    candidates = []
    for item in image_config.json()['history']:
        if not item.get('empty_layer'):
            layer = next(layers)
            if 'freshclam --foreground --stdout' in item.get('created_by', ''):
                candidates.append(layer)
    if len(candidates) != 1 or not 1 <= candidates[0]['size'] <= 300*1024**2:
        raise RuntimeError('Unexpected official database layer')
    layer = candidates[0]
    for value in (digest, layer['digest']):
        if not re.fullmatch(r'sha256:[0-9a-f]{64}', value):
            raise RuntimeError('Unexpected official image digest')
    return {'tag': tag, 'manifest': digest, 'layer': layer, 'headers': headers}


def check_registry(config, *, now=None, _locked=False):
    """Poll metadata on success; retry transient failures with bounded backoff.

    Only successfully installed or cryptographically/policy-rejected immutable
    digests are skipped. A failed network attempt never poisons this cache.
    """
    if not _locked:
        root, _, _ = prepare(config)
        with exclusive_lock(root/'database-update.lock'):
            return check_registry(config, now=now, _locked=True)
    root, _, _ = prepare(config)
    current = int(time.time() if now is None else now)
    cache_file = root/'registry-cache.json'
    try:
        cache = json.loads(cache_file.read_text()) if not cache_file.is_symlink() else {}
    except (OSError, ValueError):
        cache = {}
    if current < int(cache.get('next_check_at') or 0):
        return None
    # Persist a bounded retry before network I/O; supervisor crashes must not
    # create a tight request loop either.
    failures = min(10, int(cache.get('transient_failures') or 0)+1)
    retry = min(21600, 300 * 2**min(failures-1, 7))
    cache.update(checked_at=current, next_check_at=current+retry+random.randint(0, 60), transient_failures=failures)
    private_json(cache_file, cache)
    try:
        with httpx.Client(timeout=30, follow_redirects=True, trust_env=False) as client:
            metadata = registry_metadata(client)
        layer = metadata['layer']['digest']
        cache.update(manifest=metadata['manifest'], candidate_layer=layer)
        if layer in {cache.get('installed_layer'), cache.get('rejected_layer')}:
            cache.update(next_check_at=current+REGISTRY_INTERVAL+random.randint(0, 900), transient_failures=0)
            private_json(cache_file, cache)
            return None
        private_json(cache_file, cache)
        report = bootstrap(config, tag=metadata['tag'], _metadata=metadata, _locked=True)
        cache.update(last_success_at=current, installed_layer=layer, error=None, transient_failures=0,
                     next_check_at=current+REGISTRY_INTERVAL+random.randint(0, 900))
        private_json(cache_file, cache)
        return report
    except Exception as error:
        cache['error'] = type(error).__name__
        permanent = ('Official daily database is outside the freshness policy', 'Invalid daily CVD header',
                     'CVD digital signature verification failed', 'Official database rollback refused',
                     'Official database set incomplete', 'Unsigned database source refused', 'Unexpected CVD entry')
        if isinstance(error, RuntimeError) and str(error) in permanent and cache.get('candidate_layer'):
            cache.update(rejected_layer=cache['candidate_layer'], rejection_reason=str(error),
                         rejected_at=current, next_check_at=current+REGISTRY_INTERVAL, transient_failures=0)
        private_json(cache_file, cache)
        raise


def download_layer(archive, layer, headers):
    """Bounded verified-HTTPS byte ranges; tolerate no truncation or extra data.

    Some registry/CDN routes truncate large single responses. Standard Range
    requests fetch the same immutable official blob, without a proxy or altered
    CDN identity. Every byte and the final OCI SHA-256 are checked by bootstrap.
    """
    size, chunk_size = int(layer['size']), 2*1024**2
    deadline = time.monotonic()+600
    archive = Path(archive)
    with httpx.Client(timeout=httpx.Timeout(30, connect=20), follow_redirects=True, trust_env=False) as client:
        def fetch(start, end):
            if time.monotonic() >= deadline:
                raise TimeoutError('Official registry download deadline exceeded')
            expected = end-start+1
            request_headers = {**headers, 'Range': 'bytes='+str(start)+'-'+str(end)}
            with client.stream('GET', REPOSITORY+'/blobs/'+layer['digest'], headers=request_headers) as response:
                response.raise_for_status()
                if response.status_code == 200 and start == 0:
                    # Servers may legitimately ignore Range. Permit one bounded
                    # full response, never an unbounded allocation.
                    result = bytearray()
                    for part in response.iter_bytes():
                        result.extend(part)
                        if len(result) > size or time.monotonic() >= deadline:
                            raise RuntimeError('Unexpected database layer size')
                    if len(result) != size:
                        raise RuntimeError('Unexpected database layer size')
                    return start, bytes(result), True
                if response.status_code != 206 or response.headers.get('Content-Range') != 'bytes '+str(start)+'-'+str(end)+'/'+str(size):
                    raise RuntimeError('Unexpected official registry range response')
                result = bytearray()
                for part in response.iter_bytes():
                    result.extend(part)
                    if len(result) > expected or time.monotonic() >= deadline:
                        raise RuntimeError('Unexpected database layer size')
                if len(result) != expected:
                    raise RuntimeError('Unexpected database layer size')
                return start, bytes(result), False
        start, first, complete = fetch(0, min(size, chunk_size)-1)
        descriptor = os.open(archive, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(descriptor, 'wb') as output:
            output.write(first)
            if complete:
                return
            output.truncate(size)
            with ThreadPoolExecutor(max_workers=4, thread_name_prefix='official-cvd') as executor:
                pending = [executor.submit(fetch, position, min(size, position+chunk_size)-1) for position in range(chunk_size, size, chunk_size)]
                try:
                    for future in as_completed(pending, timeout=max(1, deadline-time.monotonic())):
                        position, data, _complete = future.result()
                        output.seek(position)
                        output.write(data)
                except BaseException:
                    for future in pending: future.cancel()
                    raise
            output.flush(); os.fsync(output.fileno())


def bootstrap(config, archive_path=None, *, tag='1.4', _metadata=None, _locked=False):
    root,_,_=prepare(config)
    if not _locked:
        with exclusive_lock(root/'database-update.lock'):
            return bootstrap(config, archive_path, tag=tag, _metadata=_metadata, _locked=True)
    if freshclam_process(root):
        raise RuntimeError('Existing owned FreshClam writer must finish before bootstrap')
    with httpx.Client(timeout=120,follow_redirects=True,trust_env=False) as client:
        metadata = _metadata or registry_metadata(client, tag)
        digest, layer, headers = metadata['manifest'], metadata['layer'], metadata['headers']
        with tempfile.TemporaryDirectory(prefix='analyst-official-cvd-') as folder:
            folder=Path(folder);archive=Path(archive_path).resolve() if archive_path else folder/'database-layer.tar.gz';checksum=hashlib.sha256();size=0
            if archive_path:
                # The supplied file must match this exact official manifest;
                # it is never trusted merely because a caller says "verified".
                if not archive.is_file() or archive.stat().st_size!=layer['size']:raise RuntimeError('Unexpected local database layer size')
                with archive.open('rb') as source:
                    while chunk:=source.read(1024**2):size+=len(chunk);checksum.update(chunk)
            else:
                download_layer(archive, layer, headers)
                with archive.open('rb') as source:
                    while chunk:=source.read(1024**2):size+=len(chunk);checksum.update(chunk)
            if size!=layer['size'] or checksum.hexdigest()!=layer['digest'].split(':')[1]:raise RuntimeError('Database layer digest mismatch')
            found={}
            with tarfile.open(archive,'r:gz') as tar:
                for member in tar:
                    name=member.name.removeprefix('./')
                    if name not in {'var/lib/clamav/daily.cvd','var/lib/clamav/main.cvd','var/lib/clamav/bytecode.cvd'}:continue
                    if not member.isfile() or not 1<=member.size<=300*1024**2 or Path(name).name in found:raise RuntimeError('Unexpected CVD entry')
                    target=folder/Path(name).name
                    with tar.extractfile(member) as source,target.open('wb') as output:shutil.copyfileobj(source,output)
                    verification=subprocess.run([binary('sigtool'),'--info',str(target)],capture_output=True,timeout=60,env=scanner_environment())
                    if verification.returncode or b'Verification OK' not in verification.stdout:raise RuntimeError('CVD digital signature verification failed')
                    found[target.name]={'path':target,'sha256':hashlib.sha256(target.read_bytes()).hexdigest()}
            if set(found)!={'daily.cvd','main.cvd','bytecode.cvd'}:raise RuntimeError('Official database set incomplete')
            freshness=require_fresh_daily(found['daily.cvd']['path'],config.get('environment',{}).get('MEDIA_AV_MAX_DB_AGE_SECONDS',604800))
            report={'source':'docker.io/'+IMAGE_REPOSITORY+':'+tag,'manifest':digest,'layer':layer['digest'],'daily':freshness,'databases':{name:value['sha256'] for name,value in found.items()}}
            install_databases(root, {name.removesuffix('.cvd'): value['path'] for name,value in found.items()},
                              max_age=config.get('environment',{}).get('MEDIA_AV_MAX_DB_AGE_SECONDS',604800),
                              provenance=report)
            private_json(root/'official-bootstrap.json',report)
            checked = int(time.time())
            private_json(root/'registry-cache.json', {'checked_at': checked, 'next_check_at': checked+REGISTRY_INTERVAL+random.randint(0,900), 'manifest': digest, 'installed_layer': layer['digest'], 'transient_failures': 0, 'last_success_at': checked, 'error': None})
            return report


if __name__=='__main__':
    from media_services import load_media_config
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive',type=Path,help='Existing layer from the official image; its current OCI digest and all CVD signatures are still checked')
    parser.add_argument('--tag',choices=sorted(ALLOWED_TAGS),default='1.4',help='Official database-only image branch; no image binaries are executed')
    args=parser.parse_args()
    try:
        print(json.dumps(bootstrap(load_media_config(optional=True) or {},archive_path=args.archive,tag=args.tag)))
    except Exception as error:
        raise SystemExit('Official database bootstrap refused: '+type(error).__name__) from None

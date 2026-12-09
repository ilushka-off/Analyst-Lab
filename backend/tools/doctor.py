"""Read-only prerequisites and configured-profile diagnostics; never installs or resets data."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys

from local_services import binary, load_services
from installation import load_installation


def postgres_requirements(url):
    import psycopg
    with psycopg.connect(url, connect_timeout=3) as connection:
        connection.execute('SET TRANSACTION READ ONLY')
        version = int(connection.execute('SHOW server_version_num').fetchone()[0])
        collation = connection.execute("SELECT 1 FROM pg_catalog.pg_collation WHERE collname='pg_unicode_fast' AND collprovider='b'").fetchone()
        if version < 180000 or not collation:
            raise RuntimeError('PostgreSQL 18+ with the built-in pg_unicode_fast collation is required for Unicode search')
        return {'server_version_num': version, 'unicode_casefold': True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--configured', action='store_true', help='Also verify this profile PostgreSQL and Redis without writes')
    parser.add_argument('--minio-binary')
    parser.add_argument('--mc-binary')
    args = parser.parse_args()
    if sys.version_info[:2] != (3, 14):
        raise RuntimeError('Python 3.14 is required; run through the locked uv project')
    checks = {'python': sys.version.split()[0], 'binaries': {}}
    for name in ('initdb', 'pg_ctl', 'nginx', 'redis-server', 'ffmpeg', 'ffprobe'):
        checks['binaries'][name] = binary(name)
    result = subprocess.run([checks['binaries']['pg_ctl'], '--version'], capture_output=True, text=True, timeout=5)
    if result.returncode or not re.search(r'\b(?:1[89]|[2-9][0-9])\.', result.stdout):
        raise RuntimeError('PostgreSQL 18+ executables are required')
    from antivirus_services import binary as av_binary
    for name in ('clamd', 'clamscan', 'sigtool', 'freshclam'):
        checks['binaries'][name] = av_binary(name)
    from install_local import executable
    from media_services import load_media_config
    media = load_media_config(optional=True) or {}
    checks['binaries']['minio'] = executable(args.minio_binary or media.get('binary'), 'minio')
    checks['binaries']['mc'] = executable(args.mc_binary or media.get('client'), 'mc')
    profile = load_installation()
    checks['profile'] = profile['profile'] if profile else 'existing legacy installation or fresh archive'
    if args.configured:
        settings = load_services()
        checks['postgres'] = postgres_requirements(settings['database_url'])
        import redis
        cache = redis.Redis.from_url(settings['redis_url'], socket_connect_timeout=2, socket_timeout=2)
        try: checks['redis'] = bool(cache.ping())
        finally: cache.close()
        if profile:
            import urllib.request
            endpoint=profile['customer_model_endpoint']
            ready=False
            if endpoint.startswith('http://127.0.0.1:'):
                try:
                    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
                    with opener.open(endpoint+'/api/tags',timeout=2) as response: models=json.load(response)
                    ready=any(x.get('name')=='qwen3:4b-instruct' for x in models.get('models',[]))
                except (OSError,ValueError):pass
            checks['model']={'endpoint':endpoint,'shared':bool(profile.get('model_service_shared')),'ready':ready}

    print(json.dumps(checks, indent=2))


if __name__ == '__main__':
    try: main()
    except Exception as error: raise SystemExit('Doctor failed: '+str(error)) from None

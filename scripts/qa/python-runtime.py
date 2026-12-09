"""Private-config bootstrap for the bounded dependency regression container."""
from __future__ import annotations

import datetime
import functools
import hashlib
import json
import os
from pathlib import Path
import re
import select
import subprocess
import sys
import threading
import time
from urllib.parse import quote, urlencode, urlsplit, urlunsplit
import xml.etree.ElementTree as ET


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def run():
    require(__debug__, "Optimized Python is not allowed for the QA guard")
    os.umask(0o077)
    work = Path('/qa/work')
    cfg = json.loads(Path('/qa/private/connection.json').read_text())
    owner, name = cfg['owner'], cfg['database']
    require(re.fullmatch('[0-9a-f]{32}', owner) and name == 'qa_dep_' + owner[:16] and cfg['role'] == name, 'Invalid QA ownership')
    # Save real references before tests monkeypatch stdlib objects.
    real_open, real_dumps, real_replace, real_chmod, clock = open, json.dumps, os.replace, os.chmod, time.monotonic

    def save(filename, value):
        destination = work / filename
        temporary = destination.with_suffix(destination.suffix + '.tmp')
        with real_open(temporary, 'w') as stream:
            stream.write(real_dumps(value, indent=2))
        real_chmod(temporary, 0o600)
        real_replace(temporary, destination)

    sys.path[:0] = ['/qa/dev', '/qa/repo/backend', '/qa/repo/backend/tests', '/qa/repo/backend/tools', '/qa/repo/backend/tools/tests']
    import psycopg
    log = os.open(work / 'pg-forward.log', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    forward = None
    with os.fdopen(log, 'w') as errors:
        try:
            forward = subprocess.Popen([sys.executable, '-B', '/qa/helpers/pg-forward.py', cfg['postgresIP']], stdout=subprocess.PIPE, stderr=errors, text=True, env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'PYTHONDONTWRITEBYTECODE': '1'}, close_fds=True, start_new_session=True)
            ready, _, _ = select.select([forward.stdout], [], [], 5)
            require(bool(ready), 'Loopback relay startup deadline exceeded')
            port = json.loads(forward.stdout.readline())['port']
            require(isinstance(port, int) and 1024 <= port <= 65535, 'Invalid relay port')
            parsed = urlsplit(cfg['env']['ANALYST_TEST_DATABASE_URL'])
            authority = parsed.netloc.rsplit('@', 1)[0] + '@127.0.0.1:' + str(port)
            database_url = urlunsplit((parsed.scheme, authority, parsed.path, parsed.query, ''))
            with psycopg.connect(database_url) as db:
                actual = db.execute('SELECT current_database(),current_user,pg_get_userbyid(datdba),(SELECT rolsuper FROM pg_roles WHERE rolname=current_user) FROM pg_database WHERE datname=current_database()').fetchone()
                require(actual == (name, name, name, False), 'Refuse non-owned QA database')
            env = dict(cfg['env'])
            env.update(ANALYST_TEST_DATABASE_URL=database_url, TEST_DATABASE_URL=database_url, DATABASE_URL=database_url, MIGRATION_DATABASE_URL=database_url, PYTHONPATH=':'.join(sys.path[:5]), PYTHONDONTWRITEBYTECODE='1', PYTEST_DISABLE_PLUGIN_AUTOLOAD='1', CUSTOMER_MODEL_ENDPOINT='http://127.0.0.1:11435', CUSTOMER_MODEL_NAME='qa-stub-only')
            os.environ.update(env)
            # Runtime image env is not allowed to select a real model or production database.
            os.environ.pop('PYTHONOPTIMIZE', None)
            import pytest
            from app.db import session
            source_hash = hashlib.sha256(Path(session.__file__).read_bytes()).hexdigest()
            require(source_hash == cfg['sessionSHA256'], 'Source changed after QA preparation')
            with psycopg.connect(database_url, autocommit=True) as db:
                db.execute('CREATE TABLE schema_migrations(version TEXT PRIMARY KEY,checksum TEXT NOT NULL,applied_at BIGINT NOT NULL)')
                from app.core.schema import migrations
                for version, checksum, migration in migrations():
                    db.execute(migration.read_text())
                    db.execute('INSERT INTO schema_migrations(version,checksum,applied_at) VALUES(%s,%s,0)', (version, checksum))
            assets = {'owner': owner, 'database': name, 'asset_ids': [], 'empty_prefix_asset_ids': [], 'upload_keys': [], 'verified_keys': []}
            lock = threading.Lock()

            def record(store, key, kind):
                parts = key.split('/')
                require(len(parts) >= 3 and parts[0] in ('uploads', 'verified') and re.fullmatch('[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', parts[1]), 'Refuse an unowned-format QA object key')
                with lock:
                    if parts[1] not in assets['asset_ids']:
                        # Prove this UUID had no prior versions before its first mutation.
                        for bucket in [store.settings.bucket_quarantine, store.settings.bucket_media]:
                            for prefix in ['uploads/' + parts[1] + '/', 'verified/' + parts[1] + '/']:
                                reply = store.client.list_object_versions(Bucket=bucket, Prefix=prefix, MaxKeys=1)
                                require(not reply.get('Versions') and not reply.get('DeleteMarkers'), 'Refuse a QA UUID with existing S3 history')
                        assets['asset_ids'].append(parts[1])
                        assets['empty_prefix_asset_ids'].append(parts[1])
                    if key not in assets[kind]:
                        assets[kind].append(key)
                    save('asset-registry.json', assets)  # Durable BEFORE the S3 mutation.

            from app.storages.s3 import S3MediaStore
            original_post, original_upload = S3MediaStore.create_post, S3MediaStore.upload_verified

            @functools.wraps(original_post)
            def tracked_post(self, key, *args, **kwargs):
                record(self, key, 'upload_keys')
                return original_post(self, key, *args, **kwargs)

            @functools.wraps(original_upload)
            def tracked_upload(self, filename, key, *args, **kwargs):
                record(self, key, 'verified_keys')
                return original_upload(self, filename, key, *args, **kwargs)

            S3MediaStore.create_post, S3MediaStore.upload_verified = tracked_post, tracked_upload
            save('asset-registry.json', assets)
            progress = {'status': 'OWNED_DATABASE_VALIDATED', 'collected': 0, 'passed': 0, 'failed': 0, 'errors': 0, 'skipped': 0}
            save('progress.json', progress)
            seed, seed_closed, exit_code, started = None, False, 3, clock()
            try:
                from test_media_security_qa import media_qa
                from test_av_hls_security_qa import hls_asset
                seed = media_qa.__wrapped__()
                seed_env = next(seed)
                with psycopg.connect(database_url) as db:
                    schema_owner = db.execute('SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname=%s', (seed_env.db.schema,)).fetchone()
                    require(schema_owner == (name,) and re.fullmatch('qa_media_[0-9a-f]{32}', seed_env.db.schema), 'Refuse non-owned pinned HLS schema')
                hls_asset(seed_env)
                parsed = urlsplit(database_url)
                os.environ['ANALYST_MEDIA_QA_SOURCE_DATABASE_URL'] = urlunsplit((parsed.scheme, parsed.netloc, parsed.path, urlencode({'options': '-c search_path=' + seed_env.db.schema}, quote_via=quote), ''))
                progress['status'] = 'PINNED_HLS_SEED_READY'
                save('progress.json', progress)
                # All source is read-only. Work/temp/cache outputs stay in the own container.
                os.umask(0o022)
                targets = ['/qa/repo/backend/tests', '/qa/repo/backend/tools/tests'] if cfg['lane'] == 'full' else ['/qa/repo/backend/tests/test_av_hls_security_qa.py', '/qa/repo/backend/tests/test_media_security_qa.py', '/qa/repo/backend/tests/test_media_hls_worker.py']
                exit_code = int(pytest.main(['-v', '-c', '/qa/repo/backend/pytest.ini', '--basetemp', '/tmp/qa-cases', '-o', 'cache_dir=/tmp/qa-cache', '--junitxml=/qa/work/junit.xml', '--durations=10', *targets]))
                cases = ET.parse(work / 'junit.xml').getroot().findall('.//testcase')
                failed = sum(case.find('failure') is not None for case in cases)
                errors = sum(case.find('error') is not None for case in cases)
                skipped = sum(case.find('skipped') is not None for case in cases)
                progress.update(status='PYTEST_COMPLETED', collected=len(cases), passed=len(cases) - failed - errors - skipped, failed=failed, errors=errors, skipped=skipped, exitCode=exit_code, sessionSHA256=source_hash, seconds=round(clock() - started, 3))
                real_chmod(work / 'junit.xml', 0o600)
            except BaseException as error:
                progress.update(status='HARNESS_OR_SEED_FAILED', failureType=type(error).__name__)
                raise
            finally:
                if seed is not None:
                    try:
                        seed.close()
                        seed_closed = True
                    except Exception:
                        pass
                progress.update(seedFixtureClosed=seed_closed, ownedAssetIDs=len(assets['asset_ids']), checkedUTC=datetime.datetime.now(datetime.timezone.utc).isoformat())
                save('summary.json', progress)
            return exit_code
        finally:
            if forward is not None and forward.poll() is None:
                forward.terminate()
                try:
                    forward.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    forward.kill()
                    forward.wait(timeout=2)


if __name__ == '__main__':
    sys.exit(run())

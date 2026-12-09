#!/usr/bin/env python3
"""Bounded full/AV pytest on a candidate image. No canonical fixture reuse.

prepare/run/cleanup require --execute; plan is read-only and does not call Docker.
Container IDs, networks and credentials are explicit inputs, never a current profile.
"""
from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
LABEL = 'analyst.qa.owner'
GIB = 1024 ** 3


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def private(path, value, *, replace=False):
    text = value if isinstance(value, str) else json.dumps(value, indent=2) + '\n'
    destination = path.with_suffix(path.suffix + '.tmp') if replace else path
    fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as stream:
        stream.write(text)
    if replace:
        os.replace(destination, path)


def command(args, *, data=None, timeout=30):
    result = subprocess.run(args, input=data, capture_output=True, timeout=timeout)
    # Never include argv/stdout/stderr, which can contain secrets, in an exception.
    require(result.returncode == 0, 'Private QA command failed: ' + Path(args[0]).name + ' rc=' + str(result.returncode))
    return result.stdout


def inspect(kind, identity):
    require(bool(identity) and not identity.startswith('-'), 'Invalid Docker identity')
    args = ['docker', 'inspect'] if kind == 'container' else ['docker', kind, 'inspect']
    return json.loads(command([*args, identity]))[0]


def owned_meta(kind, identity, owner):
    meta = inspect(kind, identity)
    labels = meta.get('Config', {}).get('Labels', {}) if kind == 'container' else meta.get('Labels', {})
    require((labels or {}).get(LABEL) == owner, 'Refuse a resource without this run ownership label')
    return meta


def source_fingerprint(root):
    digest = hashlib.sha256()
    for folder in ['backend/app', 'backend/tests', 'backend/tools', 'backend/migrations', 'configs', 'scripts']:
        for item in sorted((root / folder).rglob('*')):
            if item.is_file() and not item.is_symlink() and '__pycache__' not in item.parts and item.suffix not in ('.pyc',):
                digest.update(str(item.relative_to(root)).encode() + b'\0' + item.read_bytes() + b'\0')
    return digest.hexdigest()


def selected_service(identity, network):
    meta = inspect('container', identity)
    require(meta['State']['Running'], 'Selected service is not running')
    selected = meta['NetworkSettings']['Networks'].get(network)
    require(selected is not None, 'Selected service is not on the specified network')
    address = selected['IPAddress']
    require(ipaddress.ip_address(address).is_private, 'Selected service must have a private Docker IP')
    return meta, address


def psql(registry, database, sql):
    require(re.fullmatch('[a-z][a-z0-9_]{0,62}', database), 'Invalid DB name')
    return command(['docker', 'exec', '-i', registry['postgresContainerID'], 'psql', '-X', '-qAt', '--set', 'ON_ERROR_STOP=1', '-U', registry['adminRole'], '-d', database], data=sql.encode()).decode().strip()


def get_memory():
    # psutil is an explicit QA controller dependency; fail closed if unavailable.
    import psutil
    return psutil.virtual_memory().available


def resource_guard(root, *, start):
    available, free = get_memory(), shutil.disk_usage(root).free
    require(available >= (2 * GIB if start else 1536 * 1024 ** 2), 'Host available RAM is below the QA safety budget')
    require(free >= (13 * GIB if start else 11 * GIB), 'Host free disk is below the QA safety budget')
    return available, free


def load_run(directory):
    directory = Path(directory).resolve()
    require(directory.is_dir() and not directory.is_symlink(), 'Invalid QA directory')
    require(directory.stat().st_mode & 0o077 == 0, 'QA directory must be private')
    registry_path = directory / 'registry.json'
    require(registry_path.stat().st_mode & 0o077 == 0, 'QA registry must be private')
    registry = json.loads(registry_path.read_text())
    require(registry['kind'] == 'owned-dependency-qa' and re.fullmatch('[0-9a-f]{32}', registry['owner']), 'Invalid QA registry')
    require(registry['database'] == registry['role'] == 'qa_dep_' + registry['owner'][:16], 'Invalid QA database ownership')
    require(str(directory) == registry['directory'], 'QA directory moved')
    return directory, registry


def save_run(directory, registry):
    private(directory / 'registry.json', registry, replace=True)


def create_mountpoints(root, directory, registry):
    registry['mountpointsCreated'] = []
    for name in ['.local', '.sites-runtime']:
        target = root / name
        require(not target.is_symlink() and (not target.exists() or target.is_dir()), 'Invalid worktree mountpoint')
        if not target.exists():
            target.mkdir(mode=0o700)
            status = target.stat()
            registry['mountpointsCreated'].append({'name': name, 'device': status.st_dev, 'inode': status.st_ino})
            save_run(directory, registry)


def cleanup_mountpoints(root, registry):
    # Validate the complete plan before removing any empty directory. Never recurse.
    selected = []
    for item in registry.get('mountpointsCreated', []):
        require(item['name'] in ['.local', '.sites-runtime'], 'Invalid owned mountpoint')
        target = root / item['name']
        if not target.exists():
            continue
        status = target.stat()
        require(not target.is_symlink() and (status.st_dev, status.st_ino) == (item['device'], item['inode']), 'Owned mountpoint identity changed')
        require(target.is_dir() and not any(target.iterdir()), 'Owned mountpoint is not empty; leave all content untouched')
        selected.append(target)
    for target in selected:
        target.rmdir()


def cleared_labels(image):
    labels = inspect('image', image)['Config'].get('Labels') or {}
    result = []
    for label in sorted(labels):
        if label.startswith('com.docker.compose.'):
            result += ['--label', label + '=']
    return result


def prepare(options):
    root = Path(options.root).resolve()
    resource_guard(root, start=True)
    require(not (root / '.local').exists(), 'Use a clean worktree without canonical .local data')
    require(re.fullmatch('[a-z][a-z0-9_]{0,62}', options.admin_role), 'Invalid admin role')
    pg, pg_ip = selected_service(options.postgres_container, options.pg_network)
    _, s3_ip = selected_service(options.minio_container, options.object_network)
    _, clam_ip = selected_service(options.clamav_container, options.scan_network)
    image = inspect('image', options.backend_image)['Id']
    redis_image = inspect('image', options.redis_image)['Id']
    pytest_libs = Path(options.pytest_libs).resolve()
    require((pytest_libs / 'pytest').is_dir(), 'Missing pinned pytest libraries')
    owner = uuid.uuid4().hex
    name = 'qa_dep_' + owner[:16]
    directory = Path(tempfile.mkdtemp(prefix='analyst-dependency-qa-', dir=tempfile.gettempdir())).resolve()
    os.chmod(directory, 0o700)
    (directory / 'work').mkdir(mode=0o700)
    registry = {'format': 1, 'kind': 'owned-dependency-qa', 'owner': owner, 'directory': str(directory), 'root': str(root), 'database': name, 'role': name, 'adminRole': options.admin_role, 'postgresContainerID': pg['Id'], 'postgresImageID': pg['Image'], 'minioContainerID': inspect('container', options.minio_container)['Id'], 'clamavContainerID': inspect('container', options.clamav_container)['Id'], 'clamavImageID': inspect('container', options.clamav_container)['Image'], 'networks': sorted(set([options.pg_network, options.object_network, options.scan_network])), 'objectNetwork': options.object_network, 'network': 'analyst-dependency-qa-' + owner[:16], 'backendImageID': image, 'redisImageID': redis_image, 'pytestLibs': str(pytest_libs), 'lane': options.lane, 'sourceSHA256': source_fingerprint(root), 'status': 'PREPARING'}
    private(directory / 'registry.json', registry)
    print(json.dumps({'status': 'PREPARING', 'directory': str(directory), 'owner': owner}), flush=True)
    create_mountpoints(root, directory, registry)
    password, redis_password = secrets.token_urlsafe(36), secrets.token_urlsafe(36)
    require(psql(registry, 'postgres', "SELECT count(*) FROM pg_database WHERE datname='" + name + "';") == '0', 'QA DB already exists')
    require(psql(registry, 'postgres', "SELECT count(*) FROM pg_roles WHERE rolname='" + name + "';") == '0', 'QA role already exists')
    psql(registry, 'postgres', 'CREATE ROLE ' + name + " LOGIN PASSWORD '" + password + "' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;\n")
    registry['roleCreated'] = True
    save_run(directory, registry)
    # Existing stage privileges must deny production access; never alter them.
    if options.production_database:
        require(re.fullmatch('[a-z][a-z0-9_]{0,62}', options.production_database), 'Invalid production guard DB name')
        require(psql(registry, 'postgres', "SELECT has_database_privilege('" + name + "','" + options.production_database + "','CONNECT')::text;") == 'false', 'QA role can connect to production; refuse without changing privileges')
    psql(registry, 'postgres', 'CREATE DATABASE ' + name + ' OWNER ' + name + " TEMPLATE template0 ENCODING 'UTF8';")
    registry['databaseCreated'] = True
    save_run(directory, registry)
    command(['docker', 'network', 'create', '--internal', '--label', LABEL + '=' + owner, registry['network']])
    registry['networkCreated'] = True
    save_run(directory, registry)
    private(directory / 'redis.conf', 'bind 0.0.0.0\nport 6379\nsave ""\nappendonly no\ndir /tmp\nprotected-mode yes\nuser default off\nuser analyst_qa on >' + redis_password + ' ~analyst:qa:* ~analyst:catalog:v1:* -@all +ping +get +set +del +expire +ttl +pttl +exists +hello +client|setinfo +client|setname +scan\nmaxmemory 32mb\nmaxmemory-policy noeviction\n')
    uid, gid = str(os.getuid()), str(os.getgid())
    redis_id = command(['docker', 'run', '-d', '--name', registry['network'] + '-redis', '--label', LABEL + '=' + owner, *cleared_labels(redis_image), '--network', registry['network'], '--network-alias', 'qa-redis', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--memory', '64m', '--memory-swap', '64m', '--cpus', '0.25', '--pids-limit', '32', '--user', uid + ':' + gid, '--tmpfs', '/tmp:rw,noexec,nosuid,size=16m,uid=' + uid + ',gid=' + gid, '--mount', 'type=bind,source=' + str(directory / 'redis.conf') + ',target=/qa-redis.conf,readonly', '--entrypoint', 'redis-server', redis_image, '/qa-redis.conf']).decode().strip()
    registry['redisContainerID'] = redis_id
    save_run(directory, registry)
    secrets_dir = Path(options.secrets_dir).resolve()
    values = {key: (secrets_dir / key).read_text().strip() for key in ['S3_ACCESS_KEY', 'S3_SECRET_KEY', 'MEDIA_RELAY_TOKEN']}
    require(all(values.values()), 'Empty credential file')
    config = {'owner': owner, 'database': name, 'role': name, 'lane': options.lane, 'postgresIP': pg_ip, 'sessionSHA256': hashlib.sha256((root / 'backend/app/db/session.py').read_bytes()).hexdigest(), 'env': {'ANALYST_TEST_DATABASE_URL': 'postgresql://' + name + ':' + password + '@' + pg_ip + ':5432/' + name, 'REDIS_URL': 'redis://analyst_qa:' + redis_password + '@qa-redis:6379/0', 'MEDIA_ENABLED': '1', 'S3_ENDPOINT_INTERNAL': 'http://' + s3_ip + ':9000', 'S3_UPLOAD_ENDPOINT_PUBLIC': 'http://' + s3_ip + ':9000', 'S3_ACCESS_KEY_ID': values['S3_ACCESS_KEY'], 'S3_SECRET_ACCESS_KEY': values['S3_SECRET_KEY'], 'MEDIA_RELAY_TOKEN': values['MEDIA_RELAY_TOKEN'], 'MEDIA_CLAMD_HOST': clam_ip, 'MEDIA_CLAMD_PORT': '3310', 'MEDIA_FFMPEG_BINARY': '/usr/local/bin/analyst-ffmpeg', 'MEDIA_FFPROBE_BINARY': '/usr/bin/ffprobe', 'MEDIA_AV_MAX_DB_AGE_SECONDS': '604800', 'ANALYST_TELEMETRY_ENABLED': '0'}}
    private(directory / 'connection.json', config)
    registry['status'] = 'READY'
    save_run(directory, registry)
    print(json.dumps({'status': 'READY', 'directory': str(directory), 'database': name, 'lane': options.lane, 'privateConfigMode0600': True, 'newHostPorts': 0}), flush=True)


def run(options):
    directory, registry = load_run(options.directory)
    require(registry['status'] == 'READY', 'QA run is not READY')
    root = Path(registry['root'])
    require(source_fingerprint(root) == registry['sourceSHA256'], 'Source changed after QA preparation')
    minimum_ram, minimum_disk = resource_guard(root, start=True)
    uid, gid = str(os.getuid()), str(os.getgid())
    args = ['docker', 'create', '--init', '--name', registry['network'] + '-pytest', '--label', LABEL + '=' + registry['owner'], *cleared_labels(registry['backendImageID']), '--network', registry['network'], '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--memory', '1280m', '--memory-swap', '1280m', '--cpus', '1', '--pids-limit', '256', '--user', uid + ':' + gid]
    for source, target, readonly in [(root, '/qa/repo', True), (Path(registry['pytestLibs']), '/qa/dev', True), (directory / 'work', '/qa/work', False), (HERE, '/qa/helpers', True), (directory / 'connection.json', '/qa/private/connection.json', True)]:
        args += ['--mount', 'type=bind,source=' + str(source) + ',target=' + target + (',readonly' if readonly else '')]
    for target, size in [('/tmp', '256m'), ('/private/tmp', '32m'), ('/qa/repo/.local', '32m'), ('/qa/repo/.sites-runtime', '128m')]:
        args += ['--tmpfs', target + ':rw,nosuid,size=' + size + ',uid=' + uid + ',gid=' + gid]
    args += ['--entrypoint', '/app/backend/.venv/bin/python', registry['backendImageID'], '-B', '/qa/helpers/python-runtime.py']
    cid = command(args).decode().strip()
    registry['runnerContainerID'] = cid
    registry['status'] = 'RUNNER_CREATED'
    save_run(directory, registry)
    for network in registry['networks']:
        command(['docker', 'network', 'connect', network, cid])
    meta = owned_meta('container', cid, registry['owner'])
    config = json.loads((directory / 'connection.json').read_text())
    docker_env = '\n'.join(meta['Config']['Env'])
    require(all(value not in docker_env for key, value in config['env'].items() if key in ['ANALYST_TEST_DATABASE_URL', 'REDIS_URL', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'MEDIA_RELAY_TOKEN']), 'Secret value was copied to Docker Config.Env')
    require(not meta['HostConfig']['PortBindings'] and meta['HostConfig']['ReadonlyRootfs'], 'Runner isolation check failed')
    logfile = directory / 'pytest.log'
    fd = os.open(logfile, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    stop, started, last_output, last_size, last_percent = None, time.monotonic(), time.monotonic(), 0, -10
    active_case, case_started = None, started
    with os.fdopen(fd, 'w') as log:
        child = subprocess.Popen(['docker', 'start', '-a', cid], stdout=log, stderr=subprocess.STDOUT)
        try:
            while child.poll() is None:
                now = time.monotonic()
                ram, disk = get_memory(), shutil.disk_usage(root).free
                minimum_ram, minimum_disk = min(minimum_ram, ram), min(minimum_disk, disk)
                size = logfile.stat().st_size
                if size != last_size:
                    last_output, last_size = now, size
                if ram < 1536 * 1024 ** 2: stop = 'HOST_RAM_BUDGET'
                if disk < 11 * GIB: stop = 'HOST_DISK_BUDGET'
                if now - started > 900: stop = 'SUITE_900S_DEADLINE'
                if now - last_output > 90: stop = 'OUTPUT_90S_DEADLINE'
                require(size < 32 * 1024 ** 2, 'Private pytest log exceeded 32MiB')
                text = logfile.read_text(errors='replace')
                percentages = re.findall(r'\[\s*(\d{1,3})%\]', text)
                if percentages and int(percentages[-1]) >= last_percent + 10:
                    last_percent = int(percentages[-1])
                    print(json.dumps({'status': 'PYTEST_RUNNING', 'processedPercent': last_percent}), flush=True)
                cases = list(re.finditer(r'((?:tools/)?tests/test_[A-Za-z0-9_]+\.py::[A-Za-z0-9_:]+(?:\[[^\r\n]*?\])?)', text))
                if cases:
                    current = cases[-1]
                    if current[1] != active_case:
                        active_case, case_started = current[1], now
                    tail = text[current.end():].split('\n', 1)[0]
                    if not any(status in tail for status in ['PASSED', 'FAILED', 'ERROR', 'SKIPPED', 'XFAIL', 'XPASS']) and now - case_started > 60:
                        stop = 'CASE_60S_DEADLINE'
                if stop:
                    command(['docker', 'kill', '--signal', 'SIGINT', cid])
                    break
                time.sleep(1)
        finally:
            if child.poll() is None:
                try:
                    child.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    command(['docker', 'stop', '--time', '5', cid])
                    child.wait(timeout=10)
    state = owned_meta('container', cid, registry['owner'])['State']
    summary_path = directory / 'work/summary.json'
    summary = json.loads(summary_path.read_text()) if summary_path.exists() else {'status': 'NO_PRIVATE_SUMMARY'}
    unchanged = source_fingerprint(root) == registry['sourceSHA256']
    summary.update(runnerExitCode=state['ExitCode'], OOMKilled=state['OOMKilled'], guardStop=stop, minimumHostAvailableRAMBytes=minimum_ram, minimumHostFreeDiskBytes=minimum_disk, sourceUnchanged=unchanged, sourceSHA256=registry['sourceSHA256'], backendImageID=registry['backendImageID'], postgresImageID=registry['postgresImageID'], clamavImageID=registry['clamavImageID'], lane=registry['lane'], newHostPorts=0, cleanupPending=True)
    summary['accepted'] = summary.get('exitCode') == 0 and state['ExitCode'] == 0 and not state['OOMKilled'] and not stop and unchanged and summary.get('collected', 0) > 0 and not summary.get('failed') and not summary.get('errors') and not summary.get('skipped') and summary.get('seedFixtureClosed')
    private(directory / 'result.json', summary)
    registry['status'] = 'PASSED' if summary['accepted'] else 'FAILED'
    save_run(directory, registry)
    print(json.dumps(summary), flush=True)
    return 0 if summary['accepted'] else 1


def s3(directory, registry, action, **extra):
    cfg = json.loads((directory / 'connection.json').read_text())['env']
    request = {'action': action, 'endpoint': cfg['S3_ENDPOINT_INTERNAL'], 'access': cfg['S3_ACCESS_KEY_ID'], 'secret': cfg['S3_SECRET_ACCESS_KEY'], **extra}
    # Short-lived, labelled helper has no source/profile mounts or persistent storage.
    name = registry['network'] + '-s3-' + uuid.uuid4().hex[:8]
    args = ['docker', 'run', '--rm', '-i', '--name', name, '--label', LABEL + '=' + registry['owner'], *cleared_labels(registry['backendImageID']), '--network', registry['objectNetwork'], '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--memory', '192m', '--memory-swap', '192m', '--cpus', '0.5', '--pids-limit', '32', '--tmpfs', '/tmp:rw,nosuid,size=16m', '--mount', 'type=bind,source=' + str(HERE / 's3-exact.py') + ',target=/qa/s3.py,readonly', '--entrypoint', '/app/backend/.venv/bin/python', registry['backendImageID'], '-B', '/qa/s3.py']
    return json.loads(command(args, data=json.dumps(request).encode(), timeout=120))


def cleanup(options):
    directory, registry = load_run(options.directory)
    require(registry['status'] != 'CLEANED', 'QA resources already cleaned')
    owner = registry['owner']
    # Stop only this run's runner before inspecting/removing its exact S3 versions.
    if registry.get('runnerContainerID'):
        meta = owned_meta('container', registry['runnerContainerID'], owner)
        if meta['State']['Running']:
            command(['docker', 'stop', '--time', '5', meta['Id']])
        command(['docker', 'rm', meta['Id']])
        registry.pop('runnerContainerID')
        save_run(directory, registry)
    assets_path = directory / 'work/asset-registry.json'
    ids, deleted = [], 0
    if assets_path.exists():
        assets = json.loads(assets_path.read_text())
        require(assets['owner'] == owner and assets['database'] == registry['database'], 'S3 registry ownership mismatch')
        ids = assets['asset_ids']
        require(len(ids) == len(set(ids)) and all(re.fullmatch('[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', identity) for identity in ids), 'Invalid S3 registry UUID')
        require(ids == assets['empty_prefix_asset_ids'], 'Missing pre-mutation empty-prefix proof')
        def owned(row):
            parts = row['key'].split('/')
            return len(parts) >= 3 and parts[0] in ['uploads', 'verified'] and parts[1] in ids
        before = s3(directory, registry, 'read')
        exact, others = [row for row in before if owned(row)], [row for row in before if not owned(row)]
        private(directory / ('s3-cleanup-plan-' + uuid.uuid4().hex[:8] + '.json'), {'owner': owner, 'assetIDs': ids, 'exactVersions': exact})
        if exact:
            deleted = s3(directory, registry, 'delete', assetIDs=ids, exactVersions=exact)['exactVersionsDeleted']
        after = s3(directory, registry, 'read')
        require(not any(owned(row) for row in after), 'Owned S3 versions remain')
        require([row for row in after if not owned(row)] == others, 'Unowned S3 versions changed during cleanup')
    if registry.get('redisContainerID'):
        meta = owned_meta('container', registry['redisContainerID'], owner)
        if meta['State']['Running']:
            command(['docker', 'stop', '--time', '5', meta['Id']])
        command(['docker', 'rm', meta['Id']])
        registry.pop('redisContainerID')
        save_run(directory, registry)
    if registry.get('networkCreated'):
        meta = owned_meta('network', registry['network'], owner)
        require(not meta['Containers'], 'Owned network is not empty')
        command(['docker', 'network', 'rm', registry['network']])
        registry['networkCreated'] = False
        save_run(directory, registry)
    cleanup_mountpoints(Path(registry['root']), registry)
    if registry.get('databaseCreated'):
        name = registry['database']
        exists = psql(registry, 'postgres', "SELECT count(*) FROM pg_database WHERE datname='" + name + "';")
        require(exists in ['0', '1'], 'Unexpected owned database count')
        if exists == '1':
            require(psql(registry, 'postgres', "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='" + name + "';") == name, 'Database owner changed; refuse drop')
            require(psql(registry, 'postgres', "SELECT rolsuper::text FROM pg_roles WHERE rolname='" + name + "';") == 'false', 'QA role privileges changed')
            require(psql(registry, 'postgres', "SELECT count(*) FROM pg_stat_activity WHERE datname='" + name + "';") == '0', 'Owned DB still has active sessions; no global termination')
            psql(registry, 'postgres', 'DROP DATABASE ' + name + ';')
        registry['databaseCreated'] = False
        save_run(directory, registry)
    if registry.get('roleCreated'):
        exists = psql(registry, 'postgres', "SELECT count(*) FROM pg_roles WHERE rolname='" + registry['role'] + "';")
        require(exists in ['0', '1'], 'Unexpected owned role count')
        if exists == '1':
            require(psql(registry, 'postgres', "SELECT rolsuper::text FROM pg_roles WHERE rolname='" + registry['role'] + "';") == 'false', 'QA role privileges changed')
            psql(registry, 'postgres', 'DROP ROLE ' + registry['role'] + ';')
        registry['roleCreated'] = False
    registry['status'] = 'CLEANED'
    save_run(directory, registry)
    proof = {'accepted': True, 'registeredUUIDs': len(ids), 'exactS3VersionsDeleted': deleted, 'unregisteredS3VersionsDeleted': 0, 'ownedDatabaseRoleRedisNetworkRemoved': True, 'existingImagesVolumesRemoved': 0}
    private(directory / 'cleanup.json', proof)
    print(json.dumps(proof), flush=True)


def parser():
    result = argparse.ArgumentParser(description=__doc__)
    commands = result.add_subparsers(dest='command', required=True)
    commands.add_parser('plan', help='Print the safe protocol without Docker or writes')
    pre = commands.add_parser('prepare')
    pre.add_argument('--execute', action='store_true')
    pre.add_argument('--root', default=str(HERE.parent.parent))
    for flag in ['backend-image', 'postgres-container', 'minio-container', 'clamav-container', 'redis-image', 'pg-network', 'object-network', 'scan-network', 'pytest-libs', 'secrets-dir']:
        pre.add_argument('--' + flag, required=True)
    pre.add_argument('--admin-role', default='analyst_owner')
    pre.add_argument('--production-database', default='analyst', help='CONNECT must already be denied; empty only for a fresh candidate PG')
    pre.add_argument('--lane', choices=['full', 'av-hls'], default='full')
    for name in ['run', 'cleanup']:
        command_parser = commands.add_parser(name)
        command_parser.add_argument('--execute', action='store_true')
        command_parser.add_argument('--directory', required=True)
    return result


def main():
    require(__debug__, 'Optimized Python is not allowed for the QA guard')
    options = parser().parse_args()
    if options.command == 'plan':
        print(json.dumps({'commands': ['prepare --execute <explicit candidate image, service IDs, networks, private secrets directory and pinned pytest libs>', 'run --execute --directory NEW_TMP_DIR', 'cleanup --execute --directory SAME_TMP_DIR'], 'limits': {'runnerMiB': 1280, 'redisMiB': 64, 'suiteSeconds': 900, 'noOutputSeconds': 90}, 'noHardcodedTestCount': True, 'separateFreshCandidatePostgresClamavRequired': True}))
        return 0
    require(options.execute, 'Explicit --execute is required')
    os.umask(0o077)
    return {'prepare': prepare, 'run': run, 'cleanup': cleanup}[options.command](options) or 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as error:
        # Exception messages from our require() contain only fixed public facts.
        print(json.dumps({'accepted': False, 'failureType': type(error).__name__, 'failure': str(error) if isinstance(error, RuntimeError) else 'Private QA operation failed; inspect private evidence'}), file=sys.stderr)
        sys.exit(1)

"""Owned localhost ClamAV services with private configuration and strict IPC."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import getpass
import json
import os
from pathlib import Path
import re
import shutil
import socket
import stat
import tempfile
import subprocess
import sys
import time

from local_services import persistent_directory, private_json, private_text

MAX_DATABASE_AGE = 604800


def scanner_environment():
    """Never pass application, PostgreSQL, Redis or object-storage credentials."""
    environment = {key: os.environ[key] for key in ('PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR') if key in os.environ}
    environment['TZ'] = 'UTC'
    return environment


def secure_directory(path):
    path = Path(path)
    if path.is_symlink():
        raise RuntimeError('Unsafe antivirus directory')
    path.mkdir(exist_ok=True, parents=True, mode=0o700)
    if path.stat().st_uid != os.getuid() or not path.is_dir():
        raise RuntimeError('Unsafe antivirus directory owner')
    path.chmod(0o700)
    return path


def resolve_definitions(root):
    root = Path(root)
    pointer = root / 'definitions'
    target = pointer.resolve(strict=True)
    if not pointer.is_symlink() or not (target == root / 'database' or target.parent == root / 'database-generations'):
        raise RuntimeError('Unsafe antivirus definitions pointer')
    if target.is_symlink() or target.stat().st_uid != os.getuid():
        raise RuntimeError('Unsafe antivirus definitions owner')
    return target


def database_files(directory):
    files = {}
    for channel in ('main', 'daily', 'bytecode'):
        choices = [Path(directory) / (channel+suffix) for suffix in ('.cvd', '.cld') if (Path(directory) / (channel+suffix)).is_file()]
        if len(choices) != 1 or choices[0].is_symlink():
            raise RuntimeError('Official database set incomplete or ambiguous')
        files[channel] = choices[0]
    return files


def inspect_database(root, max_age=MAX_DATABASE_AGE, *, now=None):
    files = database_files(resolve_definitions(root))
    return require_fresh_daily(files['daily'], max_age, now=now)


def pin_current_generation(root):
    """Preserve the exact initial installed bytes before a workspace update.

    This is storage migration, not acceptance of an update: no date, version or
    freshness-success record is changed. Old definitions still fail the guard.
    """
    root = Path(root)
    if resolve_definitions(root) != root / 'database':
        return
    if not any((root / 'database').glob('*.cvd')) and not any((root / 'database').glob('*.cld')):
        return
    files = database_files(root / 'database')
    generations = secure_directory(root / 'database-generations')
    stage = Path(tempfile.mkdtemp(prefix='.preserve-', dir=generations))
    try:
        for source in files.values():
            target = stage / source.name
            with source.open('rb') as reader, target.open('xb') as writer:
                os.fchmod(writer.fileno(), 0o600)
                shutil.copyfileobj(reader, writer)
                writer.flush(); os.fsync(writer.fileno())
        destination = generations / ('preserved-'+str(time.time_ns()))
        stage.rename(destination)
        pointer = root / ('.definitions-'+str(os.getpid()))
        pointer.unlink(missing_ok=True)
        pointer.symlink_to(destination, target_is_directory=True)
        try: os.replace(pointer, root / 'definitions')
        finally: pointer.unlink(missing_ok=True)
    finally:
        if stage.exists(): shutil.rmtree(stage)


def install_databases(root, sources, *, max_age=MAX_DATABASE_AGE, now=None, provenance=None, official_cld=False):
    """Publish a whole verified generation; caller holds database-update.lock.

    FreshClam's database/freshclam.dat stays in its persistent workspace. A
    failed verification, load test or process crash cannot publish half a set.
    CLDs are accepted only from a successfully completed official FreshClam run;
    their signed diffs were checked by FreshClam, unlike signed CVD archives.
    """
    root = Path(root)
    try:
        current = database_files(resolve_definitions(root))
    except RuntimeError:
        # A first installation has no prior generation to roll back. Partial
        # existing sets remain an error and are never silently trusted.
        if any(resolve_definitions(root).glob('*.cvd')) or any(resolve_definitions(root).glob('*.cld')):
            raise
        current = {}
    if set(sources) != {'main', 'daily', 'bytecode'}:
        raise RuntimeError('Official database set incomplete')
    freshness = require_fresh_daily(sources['daily'], max_age, now=now)
    for channel, source in sources.items():
        if channel in current and database_header(source)['version'] < database_header(current[channel])['version']:
            raise RuntimeError('Official database rollback refused')
    generations = secure_directory(root / 'database-generations')
    stage = Path(tempfile.mkdtemp(prefix='.verified-', dir=generations))
    stage.chmod(0o700)
    try:
        for channel, source in sources.items():
            source = Path(source)
            if source.suffix not in {'.cvd', '.cld'} or (source.suffix == '.cld' and not official_cld):
                raise RuntimeError('Unsigned database source refused')
            target = stage / (channel+source.suffix)
            with source.open('rb') as reader, target.open('xb') as writer:
                os.fchmod(writer.fileno(), 0o600)
                shutil.copyfileobj(reader, writer)
                writer.flush(); os.fsync(writer.fileno())
            verification = subprocess.run([binary('sigtool'), '--info', str(target)], env=scanner_environment(), capture_output=True, timeout=60)
            if verification.returncode or (source.suffix == '.cvd' and b'Verification OK' not in verification.stdout):
                raise RuntimeError('CVD digital signature verification failed')
        # Compile and load the entire staged set before the atomic publication.
        result = subprocess.run([binary('clamscan'), '--database='+str(stage), '--no-summary', '-'],
                                input=b'', capture_output=True, env=scanner_environment(), timeout=180)
        if result.returncode:
            raise RuntimeError('Official database load test failed')
        private_json(stage / 'source.json', {'daily': freshness, **(provenance or {})})
        destination = generations / ('daily-'+str(freshness['version'])+'-'+str(time.time_ns()))
        stage.rename(destination)
        pointer = root / ('.definitions-'+str(os.getpid()))
        pointer.unlink(missing_ok=True)
        pointer.symlink_to(destination, target_is_directory=True)
        try:
            os.replace(pointer, root / 'definitions')
            descriptor = os.open(root, os.O_RDONLY)
            try: os.fsync(descriptor)
            finally: os.close(descriptor)
        finally:
            pointer.unlink(missing_ok=True)
        return freshness
    finally:
        if stage.exists():
            shutil.rmtree(stage)


def prune_generations(root, *, keep=2):
    """Bound disk growth after the scanner confirmed the selected generation."""
    root = Path(root)
    generations = root / 'database-generations'
    if not generations.is_dir() or generations.is_symlink():
        return
    selected = resolve_definitions(root)
    candidates = []
    for path in generations.iterdir():
        if path.is_symlink() or not path.is_dir() or path.stat().st_uid != os.getuid():
            continue
        if path.name.startswith(('daily-', 'preserved-')):
            candidates.append(path)
        elif path.name.startswith(('.verified-', '.preserve-')) and time.time()-path.stat().st_mtime > 86400:
            shutil.rmtree(path)
    previous = sorted((path for path in candidates if path != selected), key=lambda path: path.stat().st_mtime, reverse=True)
    for path in previous[max(0, keep-1):]:
        shutil.rmtree(path)


def secure_file(path, *, append=False):
    descriptor = os.open(path, os.O_CREAT | os.O_WRONLY | (os.O_APPEND if append else 0) | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    try:
        value = os.fstat(descriptor)
        if not stat.S_ISREG(value.st_mode) or value.st_uid != os.getuid() or value.st_nlink != 1:
            raise RuntimeError('Unsafe antivirus log file')
        os.fchmod(descriptor, 0o600)
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def binary(name):
    candidate = Path('/opt/homebrew/opt/clamav') / ('sbin' if name == 'clamd' else 'bin') / name
    found = str(candidate) if candidate.is_file() else shutil.which(name)
    if not found:
        raise RuntimeError('Install the official ClamAV package first')
    return found


def prepare(config=None):
    root = persistent_directory() / 'clamav'
    secure_directory(root)
    database = root / 'database'
    secure_directory(database)
    definitions = root / 'definitions'
    if not definitions.exists() and not definitions.is_symlink():
        definitions.symlink_to(database, target_is_directory=True)
    resolve_definitions(root)
    for filename in ('clamd.log', 'freshclam.log'):
        os.close(secure_file(root / filename, append=True))
    q = lambda value: '"' + str(value).replace('\\', '\\\\').replace('"', '\\"') + '"'
    clamd, freshclam = root / 'clamd.conf', root / 'freshclam.conf'
    private_text(clamd, '\n'.join([
        'Foreground yes', 'LocalSocket ' + q(root / 'clamd.sock'), 'LocalSocketMode 600', 'FixStaleSocket yes',
        'DatabaseDirectory ' + q(definitions), 'PidFile ' + q(root / 'clamd.pid'), 'LogFile ' + q(root / 'clamd.log'),
        'LogTime yes', 'LogRotate yes', 'MaxThreads 2', 'MaxQueue 8', 'MaxConnectionQueueLength 8',
        'StreamMaxLength 250M', 'MaxFileSize 250M', 'MaxScanSize 500M', 'MaxRecursion 16', 'MaxFiles 10000',
        'MaxScanTime 120000', 'ReadTimeout 120', 'CommandReadTimeout 10', 'SendBufTimeout 1000',
        'AlertExceedsMax yes', 'AlertEncrypted yes', 'SelfCheck 600', 'ConcurrentDatabaseReload no', 'ScanArchive yes', 'Bytecode yes', '']))
    private_text(freshclam, '\n'.join([
        'DatabaseDirectory ' + q(database), 'DatabaseOwner ' + getpass.getuser(),
        'UpdateLogFile ' + q(root / 'freshclam.log'), 'PidFile ' + q(root / 'freshclam.pid'),
        'DatabaseMirror database.clamav.net', 'Checks 12', 'MaxAttempts 2',
        'ConnectTimeout 20', 'ReceiveTimeout 120', 'TestDatabases yes',
        'LogTime yes', 'LogRotate yes', '']))
    return root, clamd, freshclam


@contextmanager
def exclusive_lock(path, *, blocking=False):
    """Kernel-owned lock: process death releases it without trusting a PID file."""
    descriptor = os.open(path, os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    try:
        value = os.fstat(descriptor)
        if not stat.S_ISREG(value.st_mode) or value.st_uid != os.getuid() or value.st_nlink != 1:
            raise RuntimeError('Unsafe antivirus lock file')
        os.fchmod(descriptor, 0o600)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        except BlockingIOError:
            raise RuntimeError('Another owned antivirus operation is running') from None
        yield
    finally:
        os.close(descriptor)


def command(path, value, timeout=5):
    if value not in {'PING', 'VERSION', 'RELOAD'}:
        raise ValueError('Unsupported antivirus command')
    deadline = time.monotonic() + timeout
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(timeout)
        client.connect(str(path))
        client.sendall(b'z' + value.encode('ascii') + b'\0')
        result = bytearray()
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('Antivirus response deadline exceeded')
            client.settimeout(remaining)
            chunk = client.recv(min(4096, 8193-len(result)))
            if not chunk:
                raise RuntimeError('Incomplete antivirus response')
            result.extend(chunk)
            if len(result) > 8192:
                raise RuntimeError('Unexpected antivirus response')
            if b'\0' in result:
                if result.index(0) != len(result)-1:
                    raise RuntimeError('Unexpected antivirus response')
                return bytes(result[:-1]).decode('ascii', errors='strict')


def database_header(path):
    with Path(path).open('rb') as source:
        header = source.read(512).decode('ascii', errors='strict').strip().split(':')
    if len(header) != 9 or header[0] != 'ClamAV-VDB':
        raise RuntimeError('Invalid daily CVD header')
    return {'version': int(header[2]), 'created_at': int(header[8])}


def require_fresh_daily(path, maximum_age=MAX_DATABASE_AGE, *, now=None):
    value = database_header(path)
    current = time.time() if now is None else now
    maximum_age = min(int(maximum_age), MAX_DATABASE_AGE)
    if maximum_age < 3600 or value['created_at'] > current+3600 or current-value['created_at'] > maximum_age:
        raise RuntimeError('Official daily database is outside the freshness policy')
    return {**value, 'verified_at': int(current), 'max_age_seconds': maximum_age}


def loaded_database(root):
    response = command(Path(root) / 'clamd.sock', 'VERSION')
    match = re.fullmatch(r'ClamAV ([0-9A-Za-z._-]{1,80})/(\d{1,12})/(.{20,40})', response)
    if not match:
        raise RuntimeError('Invalid antivirus version')
    created = datetime.strptime(match[3], '%a %b %d %H:%M:%S %Y').replace(tzinfo=timezone.utc).timestamp()
    return {'engine': match[1], 'version': int(match[2]), 'created_at': int(created)}


def process_identity(pid, args):
    """Verify same owner, executable and complete argv; never signal a PID."""
    import psutil
    try:
        process = psutil.Process(int(pid))
        if process.uids().real != os.getuid() or process.status() == psutil.STATUS_ZOMBIE:
            return None
        actual = process.cmdline()
        if Path(process.exe()).resolve() != Path(args[0]).resolve() or actual[1:] != list(args)[1:]:
            return None
        return {'pid': process.pid, 'created_at': process.create_time(), 'argv': actual}
    except (psutil.Error, OSError, ValueError):
        return None


def freshclam_process(root):
    """Detect a legacy owned writer even when its old PID metadata is absent."""
    import psutil
    executable = Path(binary('freshclam')).resolve()
    config = str(Path(root) / 'freshclam.conf')
    for process in psutil.process_iter(['pid', 'name']):
        if 'freshclam' not in (process.info['name'] or ''):
            continue
        try:
            args = process.cmdline()
            options = args[1:]
            owns_config = '--config-file='+config in options or any(options[index:index+2] == ['--config-file', config] for index in range(len(options)))
            if owns_config and process.uids().real == os.getuid() and Path(process.exe()).resolve() == executable and process.status() != psutil.STATUS_ZOMBIE:
                return {'pid': process.pid, 'created_at': process.create_time()}
        except (psutil.Error, OSError):
            continue
    return None


def _start(root, name, args):
    process_file = root / (name+'-process.json')
    if process_file.exists():
        try:
            previous = json.loads(process_file.read_text())
            identity = process_identity(previous['pid'], args)
            if identity and ('created_at' not in previous or identity['created_at'] == previous['created_at']):
                raise RuntimeError('Owned '+name+' process exists but is not ready')
        except (KeyError, ValueError, OSError):
            pass
    descriptor = secure_file(root / (name+'-process.log'), append=True)
    with os.fdopen(descriptor, 'ab') as log:
        child = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                 env={**scanner_environment(), **({'ANALYST_DATA_DIR': str(root.parent)} if name == 'updater' else {})}, start_new_session=True)
    identity = process_identity(child.pid, args)
    private_json(process_file, identity or {'pid': child.pid})
    return child


def update(config):
    # CLI and supervisor share the same writer lock and persistent FreshClam data.
    from antivirus_updater import run_once
    result = run_once(config, force=True)
    if result['status'] != 'ready':
        raise RuntimeError('Official ClamAV update is not ready; inspect private updater-state.json')
    return result


def ensure_running(config, *, updater=True):
    root, clamd, _ = prepare(config)
    with exclusive_lock(root / 'services.lock', blocking=True):
        try:
            ready = command(root / 'clamd.sock', 'PING') == 'PONG'
        except (OSError, ValueError, RuntimeError):
            ready = False
        if not ready:
            child = _start(root, 'clamd', [binary('clamd'), '--config-file='+str(clamd), '--foreground=true'])
            for attempt in range(600):
                if child.poll() is not None:
                    raise RuntimeError('ClamAV did not start; inspect its private log')
                try:
                    if command(root / 'clamd.sock', 'PING', timeout=.5) == 'PONG':
                        break
                except (OSError, RuntimeError):
                    pass
                if attempt == 599:
                    raise RuntimeError('ClamAV startup timed out')
                time.sleep(.1)
        if updater:
            from antivirus_updater import managed_launch_agent
            if managed_launch_agent(root):
                return command(root / 'clamd.sock', 'VERSION')
            args = [sys.executable, str(Path(__file__).with_name('antivirus_updater.py')), 'run']
            process_file = root / 'updater-process.json'
            alive = False
            try:
                previous = json.loads(process_file.read_text())
                identity = process_identity(previous['pid'], args)
                alive = bool(identity and ('created_at' not in previous or identity['created_at'] == previous['created_at']))
            except (OSError, ValueError, KeyError):
                pass
            if not alive:
                # A LaunchAgent runtime may use a versioned copy of this script.
                # Its kernel singleton lock is authoritative across code paths.
                try:
                    with exclusive_lock(root / 'updater.lock'):
                        pass
                except RuntimeError:
                    alive = True
            if not alive:
                _start(root, 'updater', args)
    return command(root / 'clamd.sock', 'VERSION')

"""Supervise official antivirus updates without application or storage credentials.

Usage: antivirus_updater.py run | once | status | install [--write-only]
The user LaunchAgent restarts this supervisor after login or a crash. FreshClam
keeps its persistent cooldown database; no cooldown or age policy is bypassed.
"""
from __future__ import annotations

import argparse
import hashlib
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import plistlib
import random
import re
import signal
import stat
import subprocess
import sys
import threading
import time

from antivirus_services import (MAX_DATABASE_AGE, binary, command, database_files,
    database_header, ensure_running, exclusive_lock, freshclam_process,
    inspect_database, install_databases, loaded_database, pin_current_generation, prepare, prune_generations,
    scanner_environment, secure_file, secure_directory, process_identity)
from local_services import private_json, private_text

CHECK_INTERVAL = 7200
MONITOR_INTERVAL = 30
LABEL = 'com.analystlab.antivirus-updater'


def parse_cooldown(log_text):
    """FreshClam is always run with TZ=UTC; retain the greatest reported limit."""
    found = []
    for match in re.finditer(r'cool.down until after:\s*([^\r\n]+)', log_text, re.I):
        value = match[1].strip().rstrip('.')
        for pattern in ('%Y-%m-%d %H:%M:%S', '%a %b %d %H:%M:%S %Y'):
            try:
                found.append(int(datetime.strptime(value.removesuffix(' UTC'), pattern).replace(tzinfo=timezone.utc).timestamp()))
                break
            except ValueError:
                continue
    return max(found) if found else None


def _read_json(path):
    try:
        if path.is_symlink() or path.stat().st_uid != os.getuid():
            return {}
        value = json.loads(path.read_text())
        allowed = {'schema_version', 'checked_at', 'status', 'error', 'cooldown_until', 'next_attempt_at', 'consecutive_failures', 'last_success_at', 'last_database_advance_at', 'installed', 'loaded', 'database_age_seconds', 'source', 'registry_manifest', 'registry_error', 'maintenance_error', 'writer'}
        return {key: item for key, item in value.items() if key in allowed} if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def _read_provenance(path):
    if path.is_symlink():
        return None
    try:
        value = json.loads(path.read_text())
        source = value.get('source')
        return source if source == 'official_freshclam' or (isinstance(source, str) and source.startswith('docker.io/clamav/clamav-debian:')) else None
    except (OSError, ValueError):
        return None


def _tail(path, limit=65536):
    try:
        if path.is_symlink() or path.stat().st_uid != os.getuid():
            return ''
        with path.open('rb') as source:
            source.seek(0, 2)
            source.seek(max(0, source.tell()-limit))
            return source.read(limit).decode('utf-8', errors='replace')
    except OSError:
        return ''


def _freshness_limit(config):
    return min(MAX_DATABASE_AGE, int((config or {}).get('environment', {}).get('MEDIA_AV_MAX_DB_AGE_SECONDS', MAX_DATABASE_AGE)))


def _verify_loaded(root, max_age, now):
    installed = inspect_database(root, max_age, now=now)
    loaded = loaded_database(root)
    if loaded['version'] != installed['version'] or loaded['created_at'] != installed['created_at']:
        response = command(root / 'clamd.sock', 'RELOAD')
        if response != 'RELOADING':
            raise RuntimeError('Antivirus reload refused')
        deadline = time.monotonic()+120
        while time.monotonic() < deadline:
            try:
                loaded = loaded_database(root)
                if loaded['version'] == installed['version'] and loaded['created_at'] == installed['created_at']:
                    break
            except (OSError, ValueError, RuntimeError):
                pass
            time.sleep(.5)
        else:
            raise RuntimeError('Antivirus reload confirmation timed out')
    # Use the actual confirmation clock as reload/compilation can cross expiry.
    checked = time.time() if abs(time.time()-now) < 300 else now
    inspect_database(root, max_age, now=checked)
    return installed, loaded


def run_once(config=None, *, now=None, force=False):
    root, _, freshclam = prepare(config)
    current = int(time.time() if now is None else now)
    maximum_age = _freshness_limit(config)
    state_file = root / 'updater-state.json'
    with exclusive_lock(root / 'database-update.lock'):
        previous = _read_json(state_file)
        state = {**previous, 'schema_version': 1, 'checked_at': current, 'status': 'checking', 'error': None}
        if 'source' not in state:
            try:
                source_file = (root / 'definitions').resolve() / 'source.json'
                provenance = _read_provenance(source_file)
                if provenance: state['source'] = provenance
            except OSError:
                pass
        cooldown = max(int(previous.get('cooldown_until') or 0), parse_cooldown(_tail(root / 'freshclam.log')+'\n'+_tail(root / 'last-update.log')) or 0)
        state['cooldown_until'] = cooldown or None
        next_attempt = max(int(previous.get('next_attempt_at') or 0), cooldown)
        legacy = freshclam_process(root)
        did_check, failed = False, None
        if not legacy:
            state.pop('writer', None)
        if legacy:
            state.update(status='legacy_writer', error='existing_owned_freshclam_writer', writer=legacy)
        elif current < cooldown:
            state.update(status='cooldown', error='official_cdn_cooldown')
        elif not force and current < next_attempt:
            state['status'] = 'waiting'
        else:
            did_check = True
            try:
                try:
                    pin_current_generation(root)
                except RuntimeError:
                    # No definitions on a first install; FreshClam must obtain
                    # a complete signed set before any scanner can start.
                    if any((root / 'database').glob('*.cvd')) or any((root / 'database').glob('*.cld')):
                        raise
                result = subprocess.run([binary('freshclam'), '--config-file='+str(freshclam), '--stdout'],
                                        env=scanner_environment(), capture_output=True, timeout=600)
                output = (result.stdout+result.stderr).decode('utf-8', errors='replace')
                private_text(root / 'last-update.log', output[-131072:])
                cooldown = max(cooldown, parse_cooldown(output) or 0)
                state['cooldown_until'] = cooldown or None
                if result.returncode:
                    failed = 'freshclam_exit_'+str(result.returncode)
                else:
                    # FreshClam wrote only the persistent workspace. Publish a
                    # complete generation only after its updater has exited.
                    candidates = database_files(root / 'database')
                    try:
                        installed_files = database_files((root / 'definitions').resolve())
                        changed = any(database_header(candidates[channel]) != database_header(installed_files[channel]) for channel in candidates)
                    except RuntimeError:
                        changed = True
                    if changed or (root / 'definitions').resolve() == root / 'database':
                        install_databases(root, candidates, max_age=maximum_age, now=current,
                                          provenance={'source': 'official_freshclam'}, official_cld=True)
                    state['source'] = 'official_freshclam'
            except subprocess.TimeoutExpired as error:
                # subprocess.run kills/reaps its own child, never a PID-file PID.
                private_text(root / 'last-update.log', ((error.stdout or b'')+(error.stderr or b'')).decode('utf-8', errors='replace')[-131072:])
                cooldown = max(cooldown, parse_cooldown(_tail(root / 'last-update.log')) or 0)
                state['cooldown_until'] = cooldown or None
                failed = 'freshclam_timeout'
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                failed = 'update_'+type(error).__name__
        # The alternate source is a fixed, official repository. Poll lightweight
        # metadata on a separate persisted schedule and never fetch one layer
        # repeatedly. It does not contact or reset the CDN cooldown.
        if not legacy and (failed or current < cooldown):
            try:
                from bootstrap_av_database import check_registry
                report = check_registry(config or {}, now=current, _locked=True)
                if report:
                    state['source'] = report['source']
                    state['registry_manifest'] = report['manifest']
                    failed = None
                    did_check = True
            except Exception as error:
                state['registry_error'] = type(error).__name__
        if did_check:
            failures = int(previous.get('consecutive_failures') or 0)+1 if failed else 0
            delay = min(CHECK_INTERVAL, 300 * 2**min(failures, 5)) if failed else CHECK_INTERVAL
            next_attempt = max(current+delay+random.randint(0, min(300, delay//5)), cooldown)
            state['consecutive_failures'] = failures
        state['next_attempt_at'] = max(next_attempt, cooldown, current+30)
        try:
            # Existing healthy clamd is preserved. If it died, restart only our
            # verified private service and then prove which definitions loaded.
            ensure_running(config or {}, updater=False)
            installed, loaded = _verify_loaded(root, maximum_age, current)
            try:
                prune_generations(root)
                state.pop('maintenance_error', None)
            except (OSError, RuntimeError) as error:
                state['maintenance_error'] = type(error).__name__
            state.update(installed=installed, loaded=loaded, database_age_seconds=max(0, current-installed['created_at']))
            if not legacy and (not failed):
                state['status'] = 'ready' if did_check else state['status']
                if did_check:
                    state['last_success_at'] = current
                    state['error'] = None
                old_loaded = previous.get('loaded') or {}
                advanced = old_loaded.get('version') is not None and loaded['version'] > int(old_loaded['version'])
                if advanced:
                    state['last_database_advance_at'] = current
                # Explicit verified archive installation can precede this first
                # supervisor observation during a CDN cooldown. Record success
                # only after the actual daemon matches that fresh generation.
                if state.get('source') and (advanced or not previous.get('last_success_at')):
                    state['last_success_at'] = current
            if failed:
                state.update(status='retry', error=failed)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            state.update(status='unavailable', error='database_'+type(error).__name__)
            # Keep diagnostics accurate even when freshness/reload fails.
            try:
                state['loaded'] = loaded_database(root)
                state['database_age_seconds'] = max(0, current-state['loaded']['created_at'])
            except (OSError, ValueError, RuntimeError):
                state['loaded'] = None
        private_json(state_file, state)
        return state


def run():
    root, _, _ = prepare()
    stopping = threading.Event()
    for number in (signal.SIGTERM, signal.SIGINT):
        signal.signal(number, lambda *_: stopping.set())
    with exclusive_lock(root / 'updater.lock'):
        while not stopping.is_set():
            try:
                run_once()
            except Exception as error:
                # No raw exception strings: they may include private URLs.
                previous = _read_json(root / 'updater-state.json')
                private_json(root / 'updater-state.json', {**previous, 'checked_at': int(time.time()), 'status': 'supervisor_retry', 'error': type(error).__name__})
            stopping.wait(MONITOR_INTERVAL)


def prepare_runtime(root):
    """Private self-contained code bundle, independent of Documents or /tmp."""
    runtime = secure_directory(root / 'updater-runtime')
    names = ('antivirus_updater.py', 'antivirus_services.py', 'bootstrap_av_database.py', 'local_services.py')
    sources = {name: Path(__file__).with_name(name).read_bytes() for name in names}
    version = hashlib.sha256(b''.join(name.encode()+sources[name] for name in names)).hexdigest()
    bundle = runtime / version
    secure_directory(bundle)
    for name, value in sources.items():
        target = bundle / name
        if target.is_symlink():
            raise RuntimeError('Unsafe updater runtime file')
        private_text(target, value.decode('utf-8'))
    private_json(bundle / 'bundle.json', {'sha256': version, 'files': {name: hashlib.sha256(value).hexdigest() for name, value in sources.items()}})
    return bundle


def launch_agent_definition(root, python=None, *, runtime=None):
    environment = scanner_environment()
    environment['ANALYST_DATA_DIR'] = str(root.parent)
    directory = Path(runtime) if runtime is not None else Path(__file__).parent
    interpreter = Path(python) if python else Path(sys.prefix) / 'bin/python'
    return {'Label': LABEL, 'ProgramArguments': [str(interpreter.absolute()), str((directory / 'antivirus_updater.py').absolute()), 'run'],
            'EnvironmentVariables': environment, 'RunAtLoad': True, 'KeepAlive': True,
            'ThrottleInterval': 30, 'ProcessType': 'Background', 'Umask': 0o077,
            'WorkingDirectory': str(directory.absolute()),
            'StandardOutPath': str(root / 'supervisor.log'), 'StandardErrorPath': str(root / 'supervisor-error.log')}


def _private_document(path):
    path = Path(path)
    if not path.exists() and not path.is_symlink():
        return None
    descriptor = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    try:
        value = os.fstat(descriptor)
        if not stat.S_ISREG(value.st_mode) or value.st_uid != os.getuid() or value.st_nlink != 1 or value.st_mode & 0o077 or value.st_size > 1024**2:
            raise RuntimeError('Unsafe antivirus ownership metadata')
        with os.fdopen(descriptor, 'r', encoding='utf-8', closefd=False) as source:
            result = json.load(source)
        if not isinstance(result, dict):
            raise RuntimeError('Invalid antivirus ownership metadata')
        return result
    finally:
        os.close(descriptor)


def _verified_bundle(root, runtime):
    bundle = Path(runtime)
    if not re.fullmatch(r'[0-9a-f]{64}', bundle.name) or bundle.parent != root / 'updater-runtime' or bundle.is_symlink() or bundle.resolve() != bundle.absolute():
        raise RuntimeError('Unverified antivirus runtime path')
    marker = _private_document(bundle / 'bundle.json') or {}
    names = ('antivirus_updater.py', 'antivirus_services.py', 'bootstrap_av_database.py', 'local_services.py')
    if marker.get('sha256') != bundle.name or set(marker.get('files', {})) != set(names):
        raise RuntimeError('Unverified antivirus runtime manifest')
    sources = {}
    for name in names:
        path = bundle / name
        if path.is_symlink() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
            raise RuntimeError('Unsafe antivirus runtime file')
        sources[name] = path.read_bytes()
        if hashlib.sha256(sources[name]).hexdigest() != marker['files'][name]:
            raise RuntimeError('Antivirus runtime checksum mismatch')
    if hashlib.sha256(b''.join(name.encode()+sources[name] for name in names)).hexdigest() != bundle.name:
        raise RuntimeError('Antivirus runtime version mismatch')
    return bundle


def _saved_agent_definition(root):
    marker = _private_document(root / 'launch-agent.json')
    if marker is None:
        return None
    if marker.get('label') != LABEL:
        raise RuntimeError('Unverified antivirus LaunchAgent label')
    bundle = _verified_bundle(root, marker.get('runtime', ''))
    target = Path.home() / 'Library/LaunchAgents' / (LABEL+'.plist')
    if target.is_symlink() or target.stat().st_uid != os.getuid() or target.stat().st_mode & 0o077:
        raise RuntimeError('Unsafe antivirus LaunchAgent file')
    previous = plistlib.loads(target.read_bytes())
    on_disk = previous.get('ProgramArguments', [])
    if previous.get('Label') != LABEL or not isinstance(on_disk, list) or len(on_disk) != 3 or on_disk[2] != 'run':
        raise RuntimeError('Unverified antivirus LaunchAgent arguments')
    disk_bundle = _verified_bundle(root, Path(on_disk[1]).parent)
    if on_disk[1] != str(disk_bundle / 'antivirus_updater.py') or not Path(on_disk[0]).is_absolute():
        raise RuntimeError('Unverified antivirus LaunchAgent arguments')
    arguments = marker.get('program_arguments')
    if arguments is None:
        # Compatibility with the first installed version, whose private marker
        # recorded runtime but not argv. Its exact script must still match.
        arguments = [on_disk[0], str(bundle / 'antivirus_updater.py'), 'run']
    if not isinstance(arguments, list) or len(arguments) != 3 or arguments[1:] != [str(bundle / 'antivirus_updater.py'), 'run'] or not Path(arguments[0]).is_absolute():
        raise RuntimeError('Unverified antivirus LaunchAgent arguments')
    if on_disk != arguments:
        # Only an explicit reviewed write-only/installation stage may prepare a
        # different verified job for next login while the old job is registered.
        staged = _private_document(root / 'launch-agent-staged.json') or {}
        if staged.get('label') != LABEL or staged.get('runtime') != str(disk_bundle) or staged.get('program_arguments') != on_disk:
            raise RuntimeError('Saved and on-disk antivirus LaunchAgent arguments differ')
    return {'Label': LABEL, 'ProgramArguments': arguments}


def _agent_result(root, definition):
    domain = 'gui/'+str(os.getuid())
    result = subprocess.run(['launchctl', 'print', domain+'/'+LABEL], env=scanner_environment(), capture_output=True, timeout=10)
    if result.returncode:
        raise RuntimeError('Owned antivirus LaunchAgent is not loaded; run install')
    output = result.stdout.decode('utf-8', errors='replace')
    target = Path.home() / 'Library/LaunchAgents' / (LABEL+'.plist')
    if str(target) not in output or any(argument not in output for argument in definition['ProgramArguments'][:2]):
        raise RuntimeError('Registered antivirus LaunchAgent ownership mismatch')
    return result


def managed_launch_agent(root):
    """Registered launchd ownership survives throttle/restart and free locks."""
    root = Path(root)
    if sys.platform != 'darwin':
        return False
    definition = _saved_agent_definition(root)
    if definition is None:
        return False
    _agent_result(root, definition)
    return True


def handoff_detached(root, *, timeout=10):
    """Stop only a fully verified saved detached supervisor, never its group.

    SIGTERM lets a current official writer complete and preserve its own state.
    A bounded wait failure refuses installation rather than killing a child or
    declaring launchd ownership transferred. Orphan owned FreshClam writers are
    observed by run_once and cannot cause a second writer to start.
    """
    import psutil
    root = Path(root)
    previous = _private_document(root / 'updater-process.json')
    if previous is None:
        return False
    try:
        process = psutil.Process(int(previous['pid']))
    except (psutil.NoSuchProcess, KeyError, ValueError):
        return False
    if not process.is_running() or process.status() == psutil.STATUS_ZOMBIE:
        return False
    arguments = previous.get('argv')
    if not isinstance(arguments, list) or len(arguments) != 3 or arguments[2] != 'run' or previous.get('created_at') is None:
        raise RuntimeError('Live detached antivirus supervisor ownership is incomplete')
    script = Path(arguments[1])
    if script.resolve() != Path(__file__).resolve():
        # A detached process can also use an older private managed bundle.
        bundle = _verified_bundle(root, script.parent)
        if script != bundle / 'antivirus_updater.py':
            raise RuntimeError('Unverified detached antivirus supervisor script')
    identity = process_identity(previous['pid'], arguments)
    if not identity or identity['created_at'] != previous['created_at'] or process.create_time() != previous['created_at']:
        raise RuntimeError('Live detached antivirus supervisor ownership mismatch')
    if os.getpgid(process.pid) != process.pid:
        raise RuntimeError('Antivirus supervisor is not an owned detached process')
    # psutil also checks its captured creation identity immediately before
    # signaling, closing the PID reuse gap of a bare os.kill(saved_pid, ...).
    if process_identity(previous['pid'], arguments) != identity:
        raise RuntimeError('Detached antivirus supervisor changed identity')
    process.send_signal(signal.SIGTERM)
    try:
        process.wait(timeout=timeout)
    except psutil.TimeoutExpired:
        raise RuntimeError('Owned antivirus supervisor is still finishing; installation not transferred') from None
    # Keep identity metadata for diagnosis; a dead PID is never reused as proof.
    return True


def _wait_stopped_agent(definition, output, *, timeout=10):
    """After launchctl bootout, reap no process and signal no additional PID."""
    import psutil
    match = re.search(r'^\s*pid = (\d+)\s*$', output, re.M)
    if not match:
        return
    pid = int(match[1])
    identity = process_identity(pid, definition['ProgramArguments'])
    if not identity:
        # launchctl may already have completed the termination.
        if psutil.pid_exists(pid):
            raise RuntimeError('Stopped antivirus job identity could not be verified')
        return
    try:
        process = psutil.Process(pid)
        if process.create_time() != identity['created_at']:
            raise RuntimeError('Stopped antivirus job changed identity')
        process.wait(timeout=timeout)
    except psutil.NoSuchProcess:
        return
    except psutil.TimeoutExpired:
        raise RuntimeError('Owned antivirus job is still finishing; installation not transferred') from None


def _lock_available(root, definition=None, output=''):
    try:
        with exclusive_lock(root / 'updater.lock'):
            return
    except RuntimeError:
        # The registered job itself may already hold the singleton. Prove its
        # live owner; a manual or unknown lock holder is never stopped/adopted.
        match = re.search(r'^\s*pid = (\d+)\s*$', output, re.M)
        if definition and match and process_identity(int(match[1]), definition['ProgramArguments']):
            return
        raise RuntimeError('Antivirus singleton is held by an unverified supervisor') from None


def install(*, write_only=False):
    if sys.platform != 'darwin':
        raise RuntimeError('User LaunchAgent installation requires macOS')
    root, _, _ = prepare()
    # The same lock gates ensure_running: no detached process can appear
    # between a verified handoff and registration of launchd ownership.
    with exclusive_lock(root / 'services.lock', blocking=True):
        return _install_locked(root, write_only=write_only)


def _install_locked(root, *, write_only=False):
    bundle = prepare_runtime(root)
    target = Path.home() / 'Library/LaunchAgents' / (LABEL+'.plist')
    previous = None
    if target.exists() or target.is_symlink():
        if target.is_symlink() or target.stat().st_uid != os.getuid():
            raise RuntimeError('Unsafe existing antivirus LaunchAgent file')
        try: previous = plistlib.loads(target.read_bytes())
        except (OSError, ValueError): raise RuntimeError('Invalid existing antivirus LaunchAgent file') from None
    saved = _saved_agent_definition(root)
    for filename in ('supervisor.log', 'supervisor-error.log'):
        os.close(secure_file(root / filename, append=True))
    definition = launch_agent_definition(root, runtime=bundle)
    value = plistlib.dumps(definition).decode('utf-8')
    stage_file = root / 'launch-agent-staged.json'
    stage = {'label': LABEL, 'runtime': str(bundle), 'program_arguments': definition['ProgramArguments'], 'staged_at': int(time.time())}
    if write_only:
        private_json(stage_file, stage)
        private_text(target, value)
        return {'launch_agent': str(target), 'runtime': str(bundle), 'loaded': False, 'state_file': str(root / 'updater-state.json')}
    domain = 'gui/'+str(os.getuid())
    existing = subprocess.run(['launchctl', 'print', domain+'/'+LABEL], env=scanner_environment(), capture_output=True, timeout=10)
    output = existing.stdout.decode('utf-8', errors='replace') if existing.returncode == 0 else ''
    if existing.returncode == 0:
        # New installs have no marker. An existing job then needs the old
        # private plist + exact managed bundle proof before it can be refreshed.
        candidate = saved or previous
        if not candidate or candidate.get('Label') != LABEL:
            raise RuntimeError('Existing LaunchAgent ownership could not be verified')
        args = candidate.get('ProgramArguments', [])
        if len(args) != 3 or args[2] != 'run':
            raise RuntimeError('Existing LaunchAgent ownership could not be verified')
        _verified_bundle(root, Path(args[1]).parent)
        if str(target) not in output or any(argument not in output for argument in args[:2]):
            raise RuntimeError('Existing LaunchAgent ownership could not be verified')
        if args != definition['ProgramArguments']:
            result = subprocess.run(['launchctl', 'bootout', domain+'/'+LABEL], env=scanner_environment(), capture_output=True, timeout=15)
            if result.returncode:
                raise RuntimeError('Owned antivirus LaunchAgent could not refresh')
            _wait_stopped_agent(candidate, output)
            existing, output = None, ''
    handoff_detached(root)
    _lock_available(root, definition if existing is not None and existing.returncode == 0 else None, output)
    private_json(stage_file, stage)
    private_text(target, value)
    if existing is None or existing.returncode:
        result = subprocess.run(['launchctl', 'bootstrap', domain, str(target)], env=scanner_environment(), capture_output=True, timeout=15)
        if result.returncode:
            raise RuntimeError('User antivirus LaunchAgent could not be installed')
    _agent_result(root, definition)
    private_json(root / 'launch-agent.json', {'label': LABEL, 'runtime': str(bundle), 'program_arguments': definition['ProgramArguments'], 'installed_at': int(time.time())})
    stage_file.unlink(missing_ok=True)
    return {'launch_agent': str(target), 'runtime': str(bundle), 'loaded': True, 'state_file': str(root / 'updater-state.json')}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('run', 'once', 'status', 'install'))
    parser.add_argument('--write-only', action='store_true', help='Write a reviewable user LaunchAgent without loading it')
    args = parser.parse_args()
    if args.action == 'run':
        run()
        return
    if args.action == 'install':
        result = install(write_only=args.write_only)
    elif args.action == 'once':
        result = run_once(force=True)
    else:
        root, _, _ = prepare()
        result = _read_json(root / 'updater-state.json') or {'status': 'not_started'}
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        raise SystemExit('Antivirus updater refused: '+type(error).__name__) from None

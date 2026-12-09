"""Durable PostgreSQL media jobs; Redis is never the job source of truth."""
from __future__ import annotations
from app.db.repositories.media import MediaRepository
import hashlib
import json
import os
from pathlib import Path
import signal
import selectors
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from app.media.config import MediaSettings
from app.storages.s3 import S3MediaStore, StorageError
from app.media.antivirus import scan as antivirus_scan, scanner_version, Infected, ScanUnavailable

class FileRejected(Exception):

    def __init__(self, code):
        super().__init__(code)
        self.code = code

class WorkerStopping(BaseException):
    """Stop immediately, preserving the committed job lease for crash recovery."""

def _bounded_process(command, environment, *, timeout=30, memory_bytes=768 * 1024 ** 2, output_directory=None, cancel_event=None, disk_bytes=2*1024**3, max_files=10000):
    import psutil
    process = subprocess.Popen(command, env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    inspector = psutil.Process(process.pid)
    selector = selectors.DefaultSelector()
    selector.register(process.stdout, selectors.EVENT_READ)
    deadline, output, descendants = (time.monotonic() + timeout, bytearray(), [])
    disk_checked = 0
    try:
        while process.poll() is None or selector.get_map():
            if time.monotonic() >= deadline:
                raise FileRejected('invalid_file')
            if cancel_event is not None and cancel_event.is_set():
                raise FileRejected('processing_cancelled')
            if output_directory is not None and time.monotonic() - disk_checked > 0.25:
                files = list(Path(output_directory).rglob('*'))
                total = 0
                for path in files:
                    if path.is_symlink():
                        raise FileRejected('transcode_limit_exceeded')
                    try:
                        if path.is_file():
                            total += path.stat().st_size
                    except FileNotFoundError:
                        pass
                if len(files) > max_files+20 or total > disk_bytes:
                    raise FileRejected('transcode_limit_exceeded')
                disk_checked = time.monotonic()
            try:
                descendants = inspector.children(recursive=True)
                rss = inspector.memory_info().rss
                for child in descendants:
                    try:
                        rss += child.memory_info().rss
                    except psutil.NoSuchProcess:
                        pass
                if rss > memory_bytes:
                    raise FileRejected('invalid_file')
            except psutil.NoSuchProcess:
                pass
            except psutil.Error:
                raise FileRejected('validator_unavailable') from None
            for key, _event in selector.select(timeout=0.05):
                chunk = os.read(key.fileobj.fileno(), 8192)
                if not chunk:
                    selector.unregister(key.fileobj)
                else:
                    output.extend(chunk)
                    if len(output) > 8192:
                        raise FileRejected('invalid_file')
        if process.wait(timeout=1) != 0:
            raise FileRejected('invalid_file')
        if output_directory is not None:
            files=[p for p in Path(output_directory).rglob('*') if p.is_file()]
            if len(files)>max_files or any(p.is_symlink() for p in files) or sum(p.stat().st_size for p in files)>disk_bytes:
                raise FileRejected('transcode_limit_exceeded')
        return bytes(output)
    finally:
        selector.close()
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError:
            for child in descendants:
                try:
                    child.kill()
                except psutil.NoSuchProcess:
                    pass
            if process.poll() is None:
                process.kill()
        process.wait(timeout=2)
        process.stdout.close()

def _validate(path, mime_type, settings):
    environment = {'PATH': os.environ.get('PATH', ''), 'PYTHONPATH': str(Path(__file__).resolve().parents[2])}
    try:
        output = _bounded_process([sys.executable, '-m', 'app.media.validate', str(path), mime_type, settings.ffprobe_binary, '--memory-guarded'], environment)
        value = json.loads(output)
        if not value.get('ok'):
            raise FileRejected(value.get('code', 'invalid_file'))
    except FileRejected:
        raise
    except (subprocess.SubprocessError, OSError, ValueError):
        raise FileRejected('invalid_file') from None
    return (value.get('durationMs'), 'clean')

def _claim(database, now):
    with database.connect() as db, db.transaction():
        MediaRepository(db).expire_uploads(now, now)
        job = MediaRepository(db).claimable_job(now, now)
        if not job:
            exhausted = MediaRepository(db).exhausted_jobs(now)
            for row in exhausted:
                asset = MediaRepository(db).try_lock_asset(row['asset_id'])
                current = MediaRepository(db).try_lock_exhausted_job(row['id'], now) if asset else None
                if not current:
                    continue
                MediaRepository(db).fail_exhausted_job(now, row['id'])
                MediaRepository(db).reject_exhausted_asset(now, row['asset_id'])
            return None
        token = str(uuid.uuid4())
        MediaRepository(db).claim_job(token, now + 5 * 60000, now, job['id'])
        return {**job, 'lease_token': token, 'attempts': job['attempts'] + 1}

_STAGE_JOB_EVENTS = {"worker.job.started", "worker.job.published", "worker.job.not_published"}


def _stage_job_event(event, started=None):
    """Opt-in stage lifecycle signals; never accepts job data or identifiers."""
    if (os.environ.get("ANALYST_ENV") != "stage" or os.environ.get("ANALYST_TELEMETRY_ENABLED") != "1"
            or not isinstance(event, str) or event not in _STAGE_JOB_EVENTS):
        return
    from app.core.telemetry import emit
    fields = {"duration_ms": round(max(0, time.monotonic() - started) * 1000, 3)} if started is not None else {}
    try:
        emit(event, service="worker", **fields)
    except (OSError, ValueError):
        pass


def process_next(database, store, now=None, *, heartbeat=None):
    fixed_clock = now is not None
    now = int(time.time() * 1000) if now is None else int(now)
    job = _claim(database, now)
    if job is None:
        return False
    started = time.monotonic()
    _stage_job_event('worker.job.started')
    outcome, failure, transient = (None, None, False)
    uploaded = []
    clock = lambda: now if fixed_clock else int(time.time() * 1000)
    lease = _Lease(database, job, clock, heartbeat=heartbeat)
    try:
        with lease, tempfile.TemporaryDirectory(prefix='analyst-media-') as folder:
            path = Path(folder) / 'input'
            verified = job['source_kind'] == 'verified'
            if verified:
                size = store.download(job['object_key'], job['object_version'], path, job['expected_size'], quarantine=False)
            else:
                size = store.download(job['upload_key'], job['upload_version'], path, job['expected_size'])
            if size != job['expected_size']:
                raise FileRejected('size_mismatch')
            _phase(database, job, 'scanning', clock())
            scan = antivirus_scan(path, store.settings)
            _phase(database, job, 'validating', clock(), scan)
            duration, _scan_status = _validate(path, job['mime_type'], store.settings)
            artifacts = []
            if job['mime_type'].startswith('video/') and store.settings.hls_enabled:
                _phase(database, job, 'transcoding', clock())
                artifacts = _transcode(path, job, store, Path(folder) / 'hls', lease.cancelled)
            if lease.cancelled.is_set():
                raise FileRejected('processing_cancelled')
            _phase(database, job, 'uploading', clock())
            digest = hashlib.sha256()
            with path.open('rb') as handle:
                while (chunk := handle.read(1024 * 1024)):
                    digest.update(chunk)
            prefix = 'verified/' + job['asset_id'] + '/' + job['lease_token'] + '/'
            key = prefix + 'original'
            version = store.upload_verified(path, key, job['mime_type'], size, digest.hexdigest())
            uploaded.append((key, version))
            rendition_rows = []
            deadline = time.monotonic() + 300
            for artifact in artifacts:
                if lease.cancelled.is_set() or time.monotonic() >= deadline:
                    raise FileRejected('processing_cancelled')
                object_key = prefix + 'hls/' + artifact['path']
                artifact_version = store.upload_verified(artifact['file'], object_key, artifact['mime_type'], artifact['size'], artifact['sha256'])
                uploaded.append((object_key, artifact_version))
                rendition_rows.append({**artifact, 'object_key': object_key, 'object_version': artifact_version})
            outcome = {'original': (key, version, size, digest.hexdigest(), duration, 'clean'), 'scan': scan, 'renditions': rendition_rows, 'generation': job['lease_token'] if rendition_rows else None}
    except Infected as error:
        failure = error.code
    except ScanUnavailable as error:
        failure, transient = (error.code, True)
    except FileRejected as error:
        failure = error.code
    except StorageError as error:
        failure = 'size_mismatch' if error.code == 'size_mismatch' else 'processing_failed'
        transient = error.code not in {'size_mismatch', 'versioning_required'}
    except Exception:
        failure, transient = ('processing_failed', True)
    finished = now if fixed_clock else int(time.time() * 1000)
    published = _finish(database, job, outcome, failure, transient, finished)
    _stage_job_event('worker.job.published' if published else 'worker.job.not_published', started)
    if not published:
        for key, version in uploaded:
            try:
                store.delete_object(key, version=version)
            except StorageError:
                pass
    return True

class _Lease:
    """A fenced heartbeat owns a separate connection during long AV/encoding."""

    def __init__(self, database, job, clock, *, heartbeat=None):
        self.database, self.job, self.clock = (database, job, clock)
        self.heartbeat = heartbeat
        self.stopped = threading.Event()
        self.cancelled = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.interval=10

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_error):
        self.stopped.set()
        self.thread.join(timeout=6)

    def _run(self):
        while not self.stopped.wait(self.interval):
            try:
                now = self.clock()
                with self.database.connect() as db:
                    changed = MediaRepository(db).renew_lease(now + 5 * 60000, now, self.job['id'], self.job['lease_token'], now)
                if not changed:
                    self.cancelled.set()
                    return
                if self.heartbeat is not None:
                    self.heartbeat.beat()
            except Exception:
                self.cancelled.set()
                return

def _phase(database, job, phase, now, scan=None):
    with database.connect() as db:
        if scan:
            MediaRepository(db).record_scan(phase, scan.engine, scan.database_version, scan.scanned_at, now, job['asset_id'], job['lease_token'])
        else:
            MediaRepository(db).set_phase(phase, now, job['asset_id'], job['lease_token'])

def _transcode(path, job, store, folder, cancel_event):
    if not store.settings.ffmpeg_binary or not store.settings.ffprobe_binary:
        raise FileRejected('transcoder_unavailable')
    environment = {'PATH': os.environ.get('PATH', ''), 'PYTHONPATH': str(Path(__file__).resolve().parents[2])}
    folder.mkdir(mode=448)
    try:
        output = _bounded_process([sys.executable, '-m', 'app.media.transcode', str(path), job['mime_type'], str(folder), store.settings.ffmpeg_binary, store.settings.ffprobe_binary, job['lease_token']], environment, timeout=900, memory_bytes=1024 ** 3, output_directory=folder, cancel_event=cancel_event)
        result = json.loads(output)
        if not result.get('ok'):
            raise FileRejected('transcode_failed')
        files = sorted((p for p in folder.rglob('*') if p.is_file()))
        if len(files) != result.get('count') or len(files) > 10000:
            raise FileRejected('transcode_failed')
        rows = []
        for file in files:
            relative = file.relative_to(folder).as_posix()
            import re
            if relative != 'master.m3u8' and (not re.fullmatch('v\\d{1,4}/(?:index\\.m3u8|seg\\d{6}\\.ts)', relative)):
                raise FileRejected('transcode_failed')
            size = file.stat().st_size
            if not size:
                raise FileRejected('transcode_failed')
            digest = hashlib.sha256(file.read_bytes()).hexdigest()
            rows.append({'path': relative, 'file': file, 'size': size, 'sha256': digest, 'mime_type': 'application/vnd.apple.mpegurl' if relative.endswith('.m3u8') else 'video/mp2t'})
        return rows
    except FileRejected:
        raise
    except Exception:
        raise FileRejected('transcode_failed') from None

def _finish(database, job, outcome, failure, transient, finished):
    with database.connect() as db, db.transaction():
        from app.services.learning import lesson_lock
        parent = MediaRepository(db).asset_ownership(job['asset_id'])
        if not parent:
            return False
        lesson_lock(db, parent['lesson_id'])
        owner = MediaRepository(db).share_owner(parent['owner_id'])
        lesson = MediaRepository(db).share_lesson_owner(parent['lesson_id'])
        asset = MediaRepository(db).lock_asset(job['asset_id'])
        current = MediaRepository(db).lock_job(job['id'])
        if not current or current['status'] != 'processing' or current['lease_token'] != job['lease_token'] or (current['lease_until'] <= finished):
            return False
        if asset['status'] != 'processing' or asset['deleted_at'] is not None:
            MediaRepository(db).fail_deleted_job(finished, job['id'])
            return False
        if not owner or not lesson or (not (owner['role'] == 'admin' or (owner['role'] == 'teacher' and lesson['owner_id'] == owner['id']))):
            outcome, failure, transient = (None, 'access_revoked', False)
        if outcome:
            key, version, size, digest, duration, scan = outcome['original']
            MediaRepository(db).delete_renditions(asset['id'])
            for rendition in outcome['renditions']:
                MediaRepository(db).insert_rendition(asset['id'], outcome['generation'], rendition['path'], rendition['mime_type'], rendition['object_key'], rendition['object_version'], rendition['size'], rendition['sha256'])
            MediaRepository(db).publish_asset(key, version, size, digest, duration, scan, outcome['generation'], finished, asset['id'])
            MediaRepository(db).complete_job(finished, job['id'])
        elif failure in {'scan_unavailable', 'scan_database_stale'}:
            retry = min(300000, 5000 * 2 ** min(6, job['scan_retries']))
            MediaRepository(db).mark_scan_unavailable(failure, finished, asset['id'])
            MediaRepository(db).retry_scan(failure, finished + retry, finished, job['id'])
        elif transient and job['attempts'] < 3:
            MediaRepository(db).retry_job(failure, finished + 5000 * 2 ** (job['attempts'] - 1), finished, job['id'])
        else:
            MediaRepository(db).reject_asset(failure, failure, finished, asset['id'])
            MediaRepository(db).fail_job(failure, finished, job['id'])
    return bool(outcome)

def cleanup(database, store, now=None):
    """Bound quarantine replays and retain deleted media for one day before purge."""
    now = int(time.time() * 1000) if now is None else int(now)
    with database.connect() as db:
        rows = MediaRepository(db).cleanup_candidates(now - 6 * 60000, now - 86400000)
    for row in rows:
        if row['quarantine_cleaned_at'] is None:
            store.remove_versions(row['upload_key'], quarantine=True)
            with database.connect() as db:
                MediaRepository(db).mark_quarantine_cleaned(now, row['id'])
        if row['status'] == 'deleted' and row['deleted_at'] is not None and (row['deleted_at'] < now - 86400000) and row['object_key']:
            store.remove_versions(row['object_key'], quarantine=False)
            with database.connect() as db:
                MediaRepository(db).mark_purged(now, row['id'])

def reconcile_orphans(database, store, cursor='', now=None):
    """Eventually reclaim S3 PUTs left by process death before a DB commit."""
    now = int(time.time() * 1000) if now is None else int(now)
    with database.connect() as db:
        rows = MediaRepository(db).reconcile_candidates(cursor, now - 10 * 60000)
    for row in rows:
        keep = row['object_key']
        if row['status'] == 'rejected' or (row['status'] == 'deleted' and row['deleted_at'] is not None and (row['deleted_at'] < now - 86400000)):
            keep = None
        keep_prefix = 'verified/' + row['id'] + '/' + row['hls_generation'] + '/' if keep and row.get('hls_generation') else None
        store.remove_verified_orphans(row['id'], keep_key=keep, keep_prefix=keep_prefix)
    return rows[-1]['id'] if len(rows) == 100 else ''

def requeue_legacy(database, asset_ids=None, now=None):
    """Explicit rescan/re-encode, always from an existing immutable object version."""
    now = int(time.time() * 1000) if now is None else int(now)
    with database.connect() as db, db.transaction():
        rows = MediaRepository(db).lock_legacy_assets()
        changed = []
        for row in rows:
            if asset_ids is not None and row['id'] not in asset_ids:
                continue
            MediaRepository(db).mark_reprocessing(now, row['id'])
            MediaRepository(db).enqueue_reprocessing(str(uuid.uuid4()), row['id'], now, now, now)
            changed.append(row['id'])
        return changed

def observe_scanner(database, settings, previous_version=None):
    """Wake AV-only queued holds after a real loaded and fresh DB advance.

    This is deliberately in the worker: the isolated updater never receives a
    database credential. Restarting a worker alone does not reopen any job.
    """
    try:
        _engine, version = scanner_version(settings)
    except ScanUnavailable:
        return previous_version
    if previous_version is not None and version > previous_version:
        now = int(time.time()*1000)
        with database.connect() as db:
            MediaRepository(db).wake_scan_retries(now)
    return version


def main():
    from app.core.config import Settings
    from app.db.session import DatabasePool
    settings = MediaSettings.from_env()
    if not settings.enabled:
        raise SystemExit('Lesson media is disabled')
    database = DatabasePool(Settings.from_env())
    store = S3MediaStore(settings)

    def stop(_signal, _frame):
        raise WorkerStopping()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    database.open()
    try:
        database.verify_schema()
        from app.workers.heartbeat import WorkerHeartbeat
        heartbeat = WorkerHeartbeat.from_env()
        heartbeat.beat()
        print('Lesson media worker ready', flush=True)
        last_cleanup = 0
        reconcile_cursor = ''
        scanner_checked, scanner_database_version = 0, None
        while True:
            try:
                if time.monotonic()-scanner_checked >= 10:
                    scanner_database_version = observe_scanner(database, settings, scanner_database_version)
                    scanner_checked = time.monotonic()
                found = process_next(database, store, heartbeat=heartbeat)
                if time.monotonic() - last_cleanup >= 60:
                    cleanup(database, store)
                    reconcile_cursor = reconcile_orphans(database, store, reconcile_cursor)
                    last_cleanup = time.monotonic()
            except Exception as error:
                print('Media worker retry: ' + type(error).__name__, flush=True)
                found = False
            heartbeat.beat()
            if not found:
                time.sleep(0.5)
    except WorkerStopping:
        pass
    finally:
        store.close()
        database.close()
if __name__ == '__main__':
    main()

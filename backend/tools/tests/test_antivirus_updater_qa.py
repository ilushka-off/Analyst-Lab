"""Independent controlled-peer QA for the automatic ClamAV updater.

These tests never fetch a database or mutate the installed AV database. Socket
peers and subprocess results are explicit adversarial fixtures, not evidence
that a real official definition update succeeded. Queue integration uses only
fresh assets in the media_qa fixture's random PostgreSQL schema.
"""
from __future__ import annotations

from contextlib import contextmanager
import importlib
import json
import os
from pathlib import Path
import socket
import socketserver
import sys
import threading
import time
import uuid

import pytest

TOOLS = Path(__file__).resolve().parents[1]
BACKEND = TOOLS.parent
sys.path.insert(0, str(TOOLS))
sys.path.insert(0, str(BACKEND))
import antivirus_services as services


@contextmanager
def controlled_clamd(tmp_path, chunks, *, pause=0):
    """One local protocol peer. It sends exactly the requested fixture bytes."""
    # macOS AF_UNIX paths cannot fit pytest's normal long temporary path.
    path = Path("/private/tmp") / ("qaav-" + uuid.uuid4().hex + ".sock")
    calls = []

    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            value = bytearray()
            self.request.settimeout(1)
            try:
                while b"\0" not in value and len(value) < 128:
                    value.extend(self.request.recv(1))
                calls.append(bytes(value))
                for chunk in chunks:
                    if pause:
                        time.sleep(pause)
                    self.request.sendall(chunk)
            except (BrokenPipeError, ConnectionResetError, TimeoutError):
                pass

    class Server(socketserver.UnixStreamServer):
        pass

    with Server(str(path), Handler) as server:
        thread = threading.Thread(target=server.handle_request, daemon=True)
        thread.start()
        try:
            yield path, calls
        finally:
            thread.join(timeout=2)
            path.unlink(missing_ok=True)
            assert not thread.is_alive(), "Controlled socket peer did not finish"


def test_control_command_reads_fragmented_complete_response(tmp_path):
    with controlled_clamd(tmp_path, [b"PO", b"N", b"G\0"]) as (path, calls):
        assert services.command(path, "PING", timeout=.5) == "PONG"
    assert calls == [b"zPING\0"]


@pytest.mark.parametrize("reply", [
    b"PONG",                           # EOF is not NUL framing.
    b"PONG\0ERROR\0",                # Multiple answers are not one result.
    b"PONG\0trailing",                # Trailing garbage cannot be discarded.
    b"PONG\xff\0",                   # Strict text decoding.
    b"x" * 8193 + b"\0",              # Bounded response length.
    b"",                               # Peer closes without a response.
])
def test_control_command_rejects_unframed_or_ambiguous_reply(tmp_path, reply):
    with controlled_clamd(tmp_path, [reply]) as (path, _calls):
        with pytest.raises((OSError, RuntimeError, ValueError)):
            services.command(path, "PING", timeout=.25)


def test_control_command_has_absolute_timeout_under_trickle(tmp_path):
    started = time.monotonic()
    with controlled_clamd(tmp_path, [b"P", b"O", b"N", b"G", b"\0"], pause=.04) as (path, _calls):
        with pytest.raises((OSError, RuntimeError, ValueError)):
            services.command(path, "PING", timeout=.075)
    assert time.monotonic() - started < .45


def test_scanner_environment_excludes_application_credentials(monkeypatch):
    examples = {
        "DATABASE_URL": "postgresql://qa:do-not-inherit@localhost/db",
        "REDIS_URL": "redis://qa:do-not-inherit@localhost/0",
        "S3_SECRET_ACCESS_KEY": "qa-storage-secret-do-not-inherit",
        "MEDIA_RELAY_TOKEN": "qa-relay-secret-do-not-inherit",
        "OPENAI_API_KEY": "qa-api-secret-do-not-inherit",
        "HTTP_PROXY": "http://qa:do-not-inherit@localhost/",
        "DYLD_INSERT_LIBRARIES": "/qa/untrusted.dylib",
        "LD_PRELOAD": "/qa/untrusted.so",
        "PYTHONPATH": "/qa/untrusted-python",
    }
    for key, value in examples.items():
        monkeypatch.setenv(key, value)
    environment = services.scanner_environment()
    assert not (set(environment) & set(examples))
    assert not any(value in json.dumps(environment) for value in examples.values())
    assert environment["TZ"] == "UTC"


def test_foreign_live_pid_is_never_an_owned_clamav_process(tmp_path):
    expected = [sys.executable, "--config-file=" + str(tmp_path / "clamd.conf"), "--foreground=true"]
    # The current pytest process is live and same-user, but its argv has no
    # clamd config. A saved integer PID alone cannot authorize stop/adoption.
    assert not services.process_identity(os.getpid(), expected)

# Reuse the established random-schema fixture; this imports no configured DSN.
sys.path.insert(0, str(BACKEND / "tests"))
from test_media_security_qa import media_qa, initialize, transmit, complete, headers, NOW


def _quarantined(env):
    body = b"Independent updater queue QA\n"
    upload = initialize(env, body)
    assert transmit(env, upload, body).status_code == 201
    assert complete(env, upload).status_code == 202
    return upload["id"]


def test_scanner_outage_remains_private_and_retryable_beyond_file_attempt_limit(media_qa, monkeypatch):
    from app.workers import media as worker
    from app.media.antivirus import ScanUnavailable
    env = media_qa
    asset_id = _quarantined(env)
    calls = []

    def unavailable(*_args, **_kwargs):
        calls.append(True)
        raise ScanUnavailable("scan_database_stale")

    monkeypatch.setattr(worker, "antivirus_scan", unavailable)
    now = NOW
    for retry in range(8):
        assert worker.process_next(env.db, env.store, now=now)
        with env.db.connect() as db:
            job = db.first("SELECT status,attempts,scan_retries,run_after,error_code FROM media_jobs WHERE asset_id=%s", (asset_id,))
            asset = db.first("SELECT status,scan_status,object_key,error_code FROM media_assets WHERE id=%s", (asset_id,))
        assert job["status"] == "queued" and job["attempts"] == 0
        assert job["scan_retries"] == retry + 1 and job["error_code"] == "scan_database_stale"
        assert asset == {"status": "processing", "scan_status": "unavailable", "object_key": None, "error_code": "scan_database_stale"}
        assert env.client.get("/api/media/" + asset_id + "/content", headers=headers(env, "student")).status_code == 404
        assert 0 < job["run_after"] - now <= 300000
        now = job["run_after"] + 1
    assert len(calls) == 8
    # The accounting cap must not turn a prolonged outage into an exhausted job.
    with env.db.connect() as db:
        db.run("UPDATE media_jobs SET scan_retries=1000 WHERE asset_id=%s", (asset_id,))
    assert worker.process_next(env.db, env.store, now=now)
    with env.db.connect() as db:
        assert db.first("SELECT status,attempts,scan_retries FROM media_jobs WHERE asset_id=%s", (asset_id,)) == {"status": "queued", "attempts": 0, "scan_retries": 1000}


def test_only_fresh_advancing_loaded_version_wakes_eligible_av_jobs(media_qa, monkeypatch):
    from app.workers import media as worker
    from app.media.antivirus import ScanUnavailable
    env = media_qa
    cases = [
        ("unavailable", "processing", "unavailable", "queued", "scan_unavailable", False),
        ("stale", "processing", "unavailable", "queued", "scan_database_stale", False),
        ("infected", "rejected", "infected", "failed", "malware", False),
        ("inconsistent_infected", "processing", "infected", "queued", "scan_unavailable", False),
        ("deleted", "deleted", "unavailable", "queued", "scan_unavailable", True),
        ("other_failure", "processing", "pending", "queued", "processing_failed", False),
        ("leased", "processing", "unavailable", "processing", "scan_unavailable", False),
        ("published", "ready", "clean", "queued", "scan_database_stale", False),
    ]
    ids = {}
    future = int(time.time() * 1000) + 3600000
    for name, asset_status, scan_status, job_status, error, deleted in cases:
        asset_id = ids[name] = _quarantined(env)
        with env.db.connect() as db:
            if asset_status == "ready":
                db.run("UPDATE media_assets SET object_key=%s,object_version=%s,verified_size=1,sha256=%s WHERE id=%s", ("verified/" + asset_id + "/qa/nonexistent", "qa-no-such-version", "0" * 64, asset_id))
            db.run("UPDATE media_assets SET status=%s,scan_status=%s,error_code=%s,deleted_at=%s WHERE id=%s", (asset_status, scan_status, error, NOW if deleted else None, asset_id))
            db.run("UPDATE media_jobs SET status=%s,error_code=%s,run_after=%s,attempts=0 WHERE asset_id=%s", (job_status, error, future, asset_id))

    def rows():
        with env.db.connect() as db:
            return {row["asset_id"]: row for row in db.all("SELECT asset_id,status,error_code,run_after,attempts FROM media_jobs")}

    before = rows()
    monkeypatch.setattr(worker, "scanner_version", lambda _settings: ("ClamAV controlled-peer", 100))
    assert worker.observe_scanner(env.db, env.media_settings, previous_version=None) == 100
    assert rows() == before
    assert worker.observe_scanner(env.db, env.media_settings, previous_version=100) == 100
    assert rows() == before
    assert worker.observe_scanner(env.db, env.media_settings, previous_version=101) == 100
    assert rows() == before

    def stale(_settings):
        raise ScanUnavailable("scan_database_stale")

    monkeypatch.setattr(worker, "scanner_version", stale)
    worker.observe_scanner(env.db, env.media_settings, previous_version=100)
    assert rows() == before
    monkeypatch.setattr(worker, "scanner_version", lambda _settings: ("ClamAV controlled-peer", 101))
    assert worker.observe_scanner(env.db, env.media_settings, previous_version=100) == 101
    after = rows()
    for name, asset_id in ids.items():
        if name in {"unavailable", "stale"}:
            assert after[asset_id]["run_after"] < future
            assert after[asset_id]["status"] == "queued" and after[asset_id]["attempts"] == 0
        else:
            assert after[asset_id] == before[asset_id], name


def test_kernel_lock_excludes_another_writer_and_survives_stale_file(tmp_path):
    path = tmp_path / "database-update.lock"
    path.write_text("stale PID is not ownership\n")
    path.chmod(0o644)
    with services.exclusive_lock(path):
        assert path.stat().st_mode & 0o777 == 0o600
        with pytest.raises((OSError, RuntimeError)):
            with services.exclusive_lock(path):
                pytest.fail("A second writer acquired the same lock")
    with services.exclusive_lock(path):
        pass


def test_kernel_lock_never_follows_a_symlink_or_changes_its_target(tmp_path):
    target = tmp_path / "unrelated-private-data"
    target.write_text("keep this file\n")
    target.chmod(0o640)
    path = tmp_path / "database-update.lock"
    path.symlink_to(target)
    with pytest.raises((OSError, RuntimeError)):
        with services.exclusive_lock(path):
            pytest.fail("A symlink was accepted as an owned lock")
    assert target.read_text() == "keep this file\n"
    assert target.stat().st_mode & 0o777 == 0o640


def test_start_replaces_foreign_pid_metadata_and_sanitizes_child_environment(tmp_path, monkeypatch):
    from types import SimpleNamespace
    process_file = tmp_path / "clamd-process.json"
    process_file.write_text(json.dumps({"pid": os.getpid(), "created_at": 0}))
    monkeypatch.setenv("DATABASE_URL", "qa-no-child-dsn")
    monkeypatch.setenv("S3_SECRET_ACCESS_KEY", "qa-no-child-storage-secret")
    captured = []

    def spawn(args, **options):
        captured.append((args, options))
        return SimpleNamespace(pid=99999999)

    monkeypatch.setattr(services.subprocess, "Popen", spawn)
    arguments = [sys.executable, "--config-file=" + str(tmp_path / "clamd.conf"), "--foreground=true"]
    child = services._start(tmp_path, "clamd", arguments)
    assert child.pid == 99999999
    assert len(captured) == 1
    assert "DATABASE_URL" not in captured[0][1]["env"]
    assert "S3_SECRET_ACCESS_KEY" not in captured[0][1]["env"]
    assert captured[0][1]["start_new_session"] is True
    assert process_file.stat().st_mode & 0o777 == 0o600
    assert (tmp_path / "clamd-process.log").stat().st_mode & 0o777 == 0o600


def test_start_never_opens_process_log_symlink(tmp_path, monkeypatch):
    target = tmp_path / "unrelated.log"
    target.write_text("unrelated output\n")
    target.chmod(0o640)
    (tmp_path / "clamd-process.log").symlink_to(target)

    def forbidden(*_args, **_kwargs):
        pytest.fail("A child was spawned with an unrelated symlink as its log")

    monkeypatch.setattr(services.subprocess, "Popen", forbidden)
    with pytest.raises((OSError, RuntimeError)):
        services._start(tmp_path, "clamd", [sys.executable, "--qa-clamd"])
    assert target.read_text() == "unrelated output\n"
    assert target.stat().st_mode & 0o777 == 0o640


@pytest.mark.parametrize("component", ["clamav", "database"])
def test_prepare_rejects_symlinked_private_directory(tmp_path, monkeypatch, component):
    unrelated = tmp_path / "unrelated"
    unrelated.mkdir(mode=0o750)
    if component == "clamav":
        (tmp_path / "clamav").symlink_to(unrelated, target_is_directory=True)
    else:
        (tmp_path / "clamav").mkdir(mode=0o700)
        (tmp_path / "clamav" / "database").symlink_to(unrelated, target_is_directory=True)
    monkeypatch.setattr(services, "persistent_directory", lambda: tmp_path)
    with pytest.raises((OSError, RuntimeError)):
        services.prepare({})
    assert unrelated.stat().st_mode & 0o777 == 0o750
    assert list(unrelated.iterdir()) == []


def test_kernel_lock_rejects_hardlinked_unrelated_file(tmp_path):
    target = tmp_path / "unrelated"
    target.write_text("unrelated content")
    target.chmod(0o640)
    link = tmp_path / "database-update.lock"
    os.link(target, link)
    with pytest.raises((OSError, RuntimeError)):
        with services.exclusive_lock(link):
            pytest.fail("Hardlinked unrelated file accepted as a private lock")
    assert target.stat().st_mode & 0o777 == 0o640
    assert target.read_text() == "unrelated content"


@pytest.fixture
def controlled_definitions(tmp_path, monkeypatch):
    """Synthetic headers + explicit fake verifier, never official acceptance."""
    from types import SimpleNamespace
    now = 1800000000
    root = tmp_path / "clamav"
    root.mkdir(mode=0o700)
    old = root / "database"
    old.mkdir(mode=0o700)
    (root / "definitions").symlink_to(old, target_is_directory=True)
    incoming = tmp_path / "incoming"
    incoming.mkdir()

    def write(path, version, created=now-30):
        header = f"ClamAV-VDB:controlled QA fixture:{version}:1:90:payload:not-a-real-signature:qa:{created}"
        path.write_bytes(header.encode().ljust(512, b" ") + b"QA synthetic payload")
        return path

    for channel in ("main", "daily", "bytecode"):
        write(old / (channel + ".cvd"), 100)
    sources = {channel: write(incoming / (channel + ".cvd"), 101) for channel in ("main", "daily", "bytecode")}
    calls = []

    def verified(args, **options):
        calls.append((args, options))
        return SimpleNamespace(returncode=0, stdout=b"Verification OK\n", stderr=b"")

    monkeypatch.setattr(services, "binary", lambda name: "/qa-controlled/" + name)
    monkeypatch.setattr(services.subprocess, "run", verified)
    return SimpleNamespace(root=root, old=old, sources=sources, now=now, write=write, calls=calls)


def test_verified_generation_is_published_atomically_with_private_files(controlled_definitions):
    value = controlled_definitions
    old_bytes = {p.name: p.read_bytes() for p in value.old.iterdir()}
    with services.exclusive_lock(value.root / "database-update.lock"):
        result = services.install_databases(value.root, value.sources, now=value.now)
    selected = services.resolve_definitions(value.root)
    assert selected.parent == value.root / "database-generations"
    assert selected != value.old and result["version"] == 101
    assert {p.name: p.read_bytes() for p in value.old.iterdir()} == old_bytes
    assert selected.stat().st_mode & 0o777 == 0o700
    assert all(p.stat().st_mode & 0o777 == 0o600 for p in selected.iterdir())
    assert {p.name for p in selected.iterdir()} >= {"main.cvd", "daily.cvd", "bytecode.cvd"}
    assert len(value.calls) == 4
    assert all(options["env"]["TZ"] == "UTC" for _args, options in value.calls)
    assert value.calls[-1][0][0] == "/qa-controlled/clamscan"


@pytest.mark.parametrize("phase", ["signature", "load", "publish"])
def test_failed_verification_or_interrupted_publish_keeps_entire_previous_generation(controlled_definitions, monkeypatch, phase):
    from types import SimpleNamespace
    value = controlled_definitions
    before = {p.name: p.read_bytes() for p in value.old.iterdir()}
    original_replace = services.os.replace

    def verify(args, **options):
        if phase == "signature" and args[-1].endswith("bytecode.cvd"):
            return SimpleNamespace(returncode=1, stdout=b"verification failed", stderr=b"")
        if phase == "load" and args[0].endswith("clamscan"):
            return SimpleNamespace(returncode=2, stdout=b"", stderr=b"corrupt database")
        return SimpleNamespace(returncode=0, stdout=b"Verification OK\n", stderr=b"")

    def interrupted(source, destination):
        if phase == "publish" and Path(destination) == value.root / "definitions":
            raise OSError("Controlled crash at publication boundary")
        return original_replace(source, destination)

    monkeypatch.setattr(services.subprocess, "run", verify)
    monkeypatch.setattr(services.os, "replace", interrupted)
    with services.exclusive_lock(value.root / "database-update.lock"):
        with pytest.raises((OSError, RuntimeError)):
            services.install_databases(value.root, value.sources, now=value.now)
    assert services.resolve_definitions(value.root) == value.old
    assert {p.name: p.read_bytes() for p in value.old.iterdir()} == before
    assert not list((value.root / "database-generations").glob(".verified-*"))


@pytest.mark.parametrize("channel", ["main", "daily", "bytecode"])
def test_any_channel_rollback_is_rejected_before_publication(controlled_definitions, channel):
    value = controlled_definitions
    value.write(value.sources[channel], 99)
    with services.exclusive_lock(value.root / "database-update.lock"):
        with pytest.raises(RuntimeError, match="rollback"):
            services.install_databases(value.root, value.sources, now=value.now)
    assert services.resolve_definitions(value.root) == value.old
    assert not value.calls


@pytest.mark.parametrize("created", [1800000000-604801, 1800000000+3601])
def test_old_or_future_publisher_date_cannot_be_replaced_by_download_time(controlled_definitions, created):
    value = controlled_definitions
    value.write(value.sources["daily"], 101, created)
    os.utime(value.sources["daily"], (value.now, value.now))
    with services.exclusive_lock(value.root / "database-update.lock"):
        with pytest.raises(RuntimeError):
            services.install_databases(value.root, value.sources, max_age=30*86400, now=value.now)
    assert services.resolve_definitions(value.root) == value.old
    assert not value.calls


def test_local_unsigned_cld_cannot_enter_verified_generation(controlled_definitions):
    value = controlled_definitions
    cld = value.sources["daily"].with_suffix(".cld")
    value.sources["daily"].rename(cld)
    value.sources["daily"] = cld
    with services.exclusive_lock(value.root / "database-update.lock"):
        with pytest.raises(RuntimeError, match="Unsigned"):
            services.install_databases(value.root, value.sources, now=value.now)
    assert services.resolve_definitions(value.root) == value.old


@pytest.fixture
def controlled_updater(tmp_path, monkeypatch):
    """No network, no installed scanner: every dependency is explicitly faked."""
    from types import SimpleNamespace
    updater = importlib.import_module("antivirus_updater")
    bootstrap = importlib.import_module("bootstrap_av_database")
    now = 1800000000
    root = tmp_path / "clamav"
    root.mkdir(mode=0o700)
    installed = {"version": 101, "created_at": now-60, "verified_at": now, "max_age_seconds": 604800}
    loaded = {"engine": "controlled-peer", "version": 101, "created_at": now-60}
    calls = []
    registry_calls = []
    monkeypatch.setattr(updater, "prepare", lambda _config=None: (root, root / "clamd.conf", root / "freshclam.conf"))
    monkeypatch.setattr(updater, "freshclam_process", lambda _root: None)
    monkeypatch.setattr(updater, "pin_current_generation", lambda _root: None)
    monkeypatch.setattr(updater, "ensure_running", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(updater, "_verify_loaded", lambda *_args, **_kwargs: (installed, loaded))
    monkeypatch.setattr(updater, "loaded_database", lambda _root: loaded)
    monkeypatch.setattr(updater, "binary", lambda name: "/qa-controlled/" + name)
    monkeypatch.setattr(updater.random, "randint", lambda *_args: 0)

    def no_registry(*args, **kwargs):
        registry_calls.append((args, kwargs))
        return None

    def failed_update(args, **options):
        calls.append((args, options))
        return SimpleNamespace(returncode=1, stdout=b"Controlled transient failure", stderr=b"")

    monkeypatch.setattr(bootstrap, "check_registry", no_registry)
    monkeypatch.setattr(updater.subprocess, "run", failed_update)
    return SimpleNamespace(updater=updater, root=root, now=now, installed=installed, loaded=loaded, calls=calls, registry_calls=registry_calls)


@pytest.mark.parametrize("line", [
    "WARNING: You are on cool-down until after: 2026-12-07 18:14:48",
    "WARNING: You are on cool-down until after: Mon Dec  7 18:14:48 2026 UTC",
])
def test_freshclam_cooldown_parser_uses_reported_utc_and_greatest_limit(line):
    from datetime import datetime, timezone
    updater = importlib.import_module("antivirus_updater")
    expected = int(datetime(2026, 12, 7, 18, 14, 48, tzinfo=timezone.utc).timestamp())
    assert updater.parse_cooldown("HTTP 429\n" + line + "\nWARNING: You are on cool-down until after: 2026-12-06 18:14:48") == expected
    assert updater.parse_cooldown("HTTP 403 without a usable cooldown date") is None


def test_403_or_429_cooldown_survives_restart_and_force_without_cdn_retry(controlled_updater):
    from datetime import datetime, timezone
    value = controlled_updater
    until = value.now + 86400
    date = datetime.fromtimestamp(until, tz=timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    log = value.root / "freshclam.log"
    log.write_text("HTTP 403/429\nWARNING: You are on cool-down until after: " + date + "\n")
    first = value.updater.run_once({}, now=value.now, force=True)
    assert first["cooldown_until"] == until
    assert first["next_attempt_at"] >= until and first["status"] == "cooldown"
    assert not value.calls
    # The supervisor's state remains sufficient after log rotation/restart.
    log.unlink()
    second = value.updater.run_once({}, now=value.now+10, force=True)
    assert second["cooldown_until"] == until and second["next_attempt_at"] >= until
    assert not value.calls
    assert (value.root / "updater-state.json").stat().st_mode & 0o777 == 0o600


def test_failed_update_backoff_is_persisted_without_retrying_on_restart(controlled_updater):
    value = controlled_updater
    first = value.updater.run_once({}, now=value.now)
    assert first["status"] == "retry" and first["consecutive_failures"] == 1
    assert first["next_attempt_at"] > value.now + 30
    assert len(value.calls) == 1
    # A new invocation reads the existing schedule instead of starting again.
    second = value.updater.run_once({}, now=value.now+1)
    assert second["status"] == "waiting" and second["next_attempt_at"] == first["next_attempt_at"]
    assert second["consecutive_failures"] == 1 and len(value.calls) == 1
    third = value.updater.run_once({}, now=first["next_attempt_at"])
    assert third["consecutive_failures"] == 2 and len(value.calls) == 2
    assert third["next_attempt_at"] - first["next_attempt_at"] > first["next_attempt_at"] - value.now
    assert value.calls[0][1]["timeout"] == 600
    assert value.calls[0][1]["capture_output"] is True
    assert not (set(value.calls[0][1]["env"]) & {"DATABASE_URL", "S3_SECRET_ACCESS_KEY", "REDIS_URL"})


def test_raw_failure_text_never_enters_public_state(controlled_updater, monkeypatch):
    value = controlled_updater
    secret = "Authorization: Bearer qa-secret-token postgresql://qa:password@localhost/private"

    def private_failure(*_args, **_kwargs):
        raise RuntimeError(secret)

    monkeypatch.setattr(value.updater.subprocess, "run", private_failure)
    state = value.updater.run_once({}, now=value.now)
    assert secret not in json.dumps(state)
    assert secret not in (value.root / "updater-state.json").read_text()
    assert state["error"] == "update_RuntimeError"


def test_unconfirmed_reload_cannot_claim_success_or_advance_time(controlled_updater, monkeypatch):
    value = controlled_updater
    previous = {"last_success_at": value.now-1000, "last_database_advance_at": value.now-2000}
    (value.root / "updater-state.json").write_text(json.dumps(previous))

    def unconfirmed(*_args, **_kwargs):
        raise RuntimeError("Controlled mismatch: installed101 loaded100")

    monkeypatch.setattr(value.updater, "_verify_loaded", unconfirmed)
    state = value.updater.run_once({}, now=value.now)
    assert state["status"] == "unavailable"
    assert state["last_success_at"] == previous["last_success_at"]
    assert state["last_database_advance_at"] == previous["last_database_advance_at"]


def test_state_read_does_not_follow_symlink_or_expose_unrelated_json(controlled_updater):
    value = controlled_updater
    target = value.root.parent / "unrelated-secret.json"
    secret = "qa-private-dsn-never-status"
    target.write_text(json.dumps({"DATABASE_URL": secret}))
    target.chmod(0o640)
    (value.root / "updater-state.json").symlink_to(target)
    try:
        state = value.updater.run_once({}, now=value.now)
    except (OSError, RuntimeError):
        state = {}
    assert secret not in json.dumps(state)
    assert target.read_text() == json.dumps({"DATABASE_URL": secret})
    assert target.stat().st_mode & 0o777 == 0o640


def test_reload_acknowledgement_without_actual_version_advance_is_unhealthy(tmp_path, monkeypatch):
    updater = importlib.import_module("antivirus_updater")
    installed = {"version": 101, "created_at": 1799999940}
    old = {"engine": "controlled-peer", "version": 100, "created_at": 1799999840}
    commands = []
    ticks = iter([0, 0, 121])
    monkeypatch.setattr(updater, "inspect_database", lambda *_args, **_kwargs: installed)
    monkeypatch.setattr(updater, "loaded_database", lambda _root: old)
    monkeypatch.setattr(updater, "command", lambda _path, value: commands.append(value) or "RELOADING")
    monkeypatch.setattr(updater.time, "monotonic", lambda: next(ticks))
    monkeypatch.setattr(updater.time, "sleep", lambda _delay: None)
    with pytest.raises(RuntimeError, match="confirmation"):
        updater._verify_loaded(tmp_path, 604800, 1800000000)
    assert commands == ["RELOAD"]


def test_reload_success_requires_both_loaded_publisher_date_and_version(tmp_path, monkeypatch):
    updater = importlib.import_module("antivirus_updater")
    installed = {"version": 101, "created_at": 1799999940}
    same_version_wrong_date = {"engine": "controlled-peer", "version": 101, "created_at": 1799999840}
    exact = {**same_version_wrong_date, "created_at": installed["created_at"]}
    observations = iter([same_version_wrong_date, exact])
    commands = []
    checks = []
    monkeypatch.setattr(updater, "inspect_database", lambda *_args, **kwargs: checks.append(kwargs) or installed)
    monkeypatch.setattr(updater, "loaded_database", lambda _root: next(observations))
    monkeypatch.setattr(updater, "command", lambda _path, value: commands.append(value) or "RELOADING")
    assert updater._verify_loaded(tmp_path, 604800, 1800000000) == (installed, exact)
    assert commands == ["RELOAD"] and len(checks) == 2


def test_writer_lock_blocks_concurrent_once_and_supervisor_lock_blocks_duplicate_run(controlled_updater, monkeypatch):
    value = controlled_updater
    with services.exclusive_lock(value.root / "database-update.lock"):
        with pytest.raises(RuntimeError):
            value.updater.run_once({}, now=value.now)
    assert not value.calls and not (value.root / "updater-state.json").exists()
    monkeypatch.setattr(value.updater.signal, "signal", lambda *_args: None)
    with services.exclusive_lock(value.root / "updater.lock"):
        with pytest.raises(RuntimeError):
            value.updater.run()
    assert not value.calls


def test_launch_agent_uses_literal_paths_private_umask_and_safe_environment(tmp_path, monkeypatch):
    import plistlib
    updater = importlib.import_module("antivirus_updater")
    secret = "qa-do-not-copy-app-credentials"
    monkeypatch.setenv("DATABASE_URL", secret)
    monkeypatch.setenv("S3_SECRET_ACCESS_KEY", secret)
    root = tmp_path / 'User Files & Reports' / 'clamav "owned"'
    python = tmp_path / 'Python Tools & Binaries' / 'python "literal"'
    value = updater.launch_agent_definition(root, python=python)
    restored = plistlib.loads(plistlib.dumps(value))
    assert restored["ProgramArguments"][0] == str(python.absolute())
    assert restored["ProgramArguments"][-1] == "run"
    assert len(restored["ProgramArguments"]) == 3
    assert restored["EnvironmentVariables"]["ANALYST_DATA_DIR"] == str(root.parent)
    assert secret not in json.dumps(restored)
    assert restored["Umask"] == 0o077 and restored["RunAtLoad"] is True and restored["KeepAlive"] is True
    assert restored["ThrottleInterval"] >= 30
    assert restored["StandardOutPath"] == str(root / "supervisor.log")
    assert restored["StandardErrorPath"] == str(root / "supervisor-error.log")
    assert Path(restored["WorkingDirectory"]).is_absolute()


def test_write_only_launch_agent_is_owner_only_and_does_not_run_launchctl(controlled_updater, monkeypatch):
    import plistlib
    value = controlled_updater
    fake_home = value.root.parent / "qa-home"
    fake_home.mkdir()
    target = fake_home / "Library" / "LaunchAgents" / (value.updater.LABEL + ".plist")
    target.parent.mkdir(parents=True)
    unrelated = fake_home / "unrelated.plist"
    unrelated.write_text("unrelated private file")
    unrelated.chmod(0o640)
    target.symlink_to(unrelated)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    monkeypatch.setattr(value.updater.sys, "platform", "darwin")

    def no_launchctl(*_args, **_kwargs):
        pytest.fail("--write-only must not launch or inspect a user service")

    monkeypatch.setattr(value.updater.subprocess, "run", no_launchctl)
    with pytest.raises((OSError, RuntimeError)):
        value.updater.install(write_only=True)
    assert unrelated.read_text() == "unrelated private file"
    assert unrelated.stat().st_mode & 0o777 == 0o640
    target.unlink()
    result = value.updater.install(write_only=True)
    assert result["loaded"] is False and result["launch_agent"] == str(target)
    assert not target.is_symlink() and target.stat().st_mode & 0o777 == 0o600
    assert plistlib.loads(target.read_bytes())["Label"] == value.updater.LABEL
    assert unrelated.read_text() == "unrelated private file"
    assert unrelated.stat().st_mode & 0o777 == 0o640


def test_first_workspace_update_preserves_exact_old_bytes_without_faking_freshness(controlled_definitions):
    value = controlled_definitions
    value.write(value.old / "daily.cvd", 100, value.now-604801)
    before = {p.name: p.read_bytes() for p in value.old.iterdir()}
    cooldown = value.old / "freshclam.dat"
    cooldown.write_bytes(b"persistent official cooldown QA placeholder")
    with services.exclusive_lock(value.root / "database-update.lock"):
        services.pin_current_generation(value.root)
    selected = services.resolve_definitions(value.root)
    assert selected != value.old and selected.parent == value.root / "database-generations"
    assert {p.name: p.read_bytes() for p in selected.iterdir()} == before
    assert cooldown.read_bytes() == b"persistent official cooldown QA placeholder"
    assert not (value.root / "updater-state.json").exists()
    for path in value.old.glob("*.cvd"):
        path.write_bytes(b"Controlled failed FreshClam workspace update")
    assert {p.name: p.read_bytes() for p in selected.iterdir()} == before
    with pytest.raises(RuntimeError):
        services.inspect_database(value.root, now=value.now)


@pytest.fixture
def controlled_registry(tmp_path, monkeypatch):
    from types import SimpleNamespace
    bootstrap = importlib.import_module("bootstrap_av_database")
    root = tmp_path / "clamav"
    root.mkdir(mode=0o700)
    requests = []
    installs = []
    layer = {"digest": "sha256:" + "a" * 64, "size": 1}
    metadata = {"tag": "1.4", "manifest": "sha256:" + "b" * 64, "layer": layer, "headers": {"Authorization": "Bearer qa-registry-token-private"}}
    report = {"source": "docker.io/clamav/clamav-debian:1.4", "manifest": metadata["manifest"], "layer": layer["digest"]}

    class Client:
        def __init__(self, **options):
            requests.append(options)
        def __enter__(self):
            return self
        def __exit__(self, *_error):
            pass

    def install(*args, **kwargs):
        installs.append((args, kwargs))
        return report

    monkeypatch.setattr(bootstrap, "prepare", lambda _config: (root, root / "clamd.conf", root / "freshclam.conf"))
    monkeypatch.setattr(bootstrap.httpx, "Client", Client)
    monkeypatch.setattr(bootstrap, "registry_metadata", lambda *_args, **_kwargs: metadata)
    monkeypatch.setattr(bootstrap, "bootstrap", install)
    monkeypatch.setattr(bootstrap.random, "randint", lambda *_args: 0)
    return SimpleNamespace(module=bootstrap, root=root, requests=requests, installs=installs, metadata=metadata, report=report)


def test_registry_schedule_and_successful_layer_cache_survive_restarts_without_tokens(controlled_registry):
    value = controlled_registry
    now = 1800000000
    assert value.module.check_registry({}, now=now) == value.report
    assert len(value.requests) == 1 and len(value.installs) == 1
    cache_file = value.root / "registry-cache.json"
    first = json.loads(cache_file.read_text())
    assert first["next_check_at"] >= now + 43200
    assert first["installed_layer"] == value.metadata["layer"]["digest"]
    assert "Authorization" not in cache_file.read_text() and "qa-registry-token-private" not in cache_file.read_text()
    assert cache_file.stat().st_mode & 0o777 == 0o600
    assert value.module.check_registry({}, now=now+1) is None
    assert len(value.requests) == 1 and len(value.installs) == 1
    assert value.module.check_registry({}, now=first["next_check_at"]) is None
    assert len(value.requests) == 2 and len(value.installs) == 1
    assert all(call["trust_env"] is False and call["timeout"] == 30 for call in value.requests)


def test_registry_failure_has_persisted_retry_delay_and_sanitized_error(controlled_registry, monkeypatch):
    value = controlled_registry
    now = 1800000000
    calls = []

    def failed(*_args, **_kwargs):
        calls.append(True)
        raise RuntimeError("Authorization: Bearer qa-registry-token-private")

    monkeypatch.setattr(value.module, "bootstrap", failed)
    with pytest.raises(RuntimeError):
        value.module.check_registry({}, now=now)
    cache = json.loads((value.root / "registry-cache.json").read_text())
    assert cache["error"] == "RuntimeError" and cache["next_check_at"] > now
    assert "qa-registry-token-private" not in json.dumps(cache)
    assert value.module.check_registry({}, now=now+1) is None
    assert len(calls) == 1 and len(value.requests) == 1


def test_first_install_can_start_with_no_database_to_preserve(tmp_path):
    root = tmp_path / "clamav"
    database = root / "database"
    database.mkdir(parents=True, mode=0o700)
    (root / "definitions").symlink_to(database, target_is_directory=True)
    with services.exclusive_lock(root / "database-update.lock"):
        services.pin_current_generation(root)
    assert services.resolve_definitions(root) == database
    assert list(database.iterdir()) == []


def test_first_install_rejects_partial_prior_database_instead_of_trusting_it(tmp_path):
    root = tmp_path / "clamav"
    database = root / "database"
    database.mkdir(parents=True, mode=0o700)
    (root / "definitions").symlink_to(database, target_is_directory=True)
    (database / "daily.cvd").write_bytes(b"not a complete prior database")
    with services.exclusive_lock(root / "database-update.lock"):
        with pytest.raises(RuntimeError):
            services.pin_current_generation(root)
    assert services.resolve_definitions(root) == database


def test_installed_runtime_bundle_imports_without_repository_or_application_environment(tmp_path):
    import hashlib
    import subprocess
    updater = importlib.import_module("antivirus_updater")
    root = tmp_path / "private runtime" / "clamav"
    root.mkdir(parents=True, mode=0o700)
    bundle = updater.prepare_runtime(root)
    manifest = json.loads((bundle / "bundle.json").read_text())
    assert bundle.stat().st_mode & 0o777 == 0o700
    for name, digest in manifest["files"].items():
        path = bundle / name
        assert hashlib.sha256(path.read_bytes()).hexdigest() == digest
        assert path.stat().st_mode & 0o777 == 0o600
    # -I drops cwd/PYTHONPATH, so an accidentally unbundled application import
    # cannot succeed merely because pytest is running inside the repository.
    code = "import sys; sys.path.insert(0," + repr(str(bundle)) + "); import antivirus_updater; import bootstrap_av_database"
    result = subprocess.run([sys.executable, "-I", "-B", "-c", code], env=services.scanner_environment(), capture_output=True, timeout=15)
    assert result.returncode == 0, result.stderr.decode("utf-8", errors="replace")


def test_transport_failure_retries_same_digest_after_persisted_backoff_then_caches_success(controlled_registry, monkeypatch):
    value = controlled_registry
    now = 1800000000
    calls = []

    def transient(*_args, **_kwargs):
        calls.append(True)
        if len(calls) <= 2:
            raise OSError("Controlled registry transport interruption")
        return value.report

    monkeypatch.setattr(value.module, "bootstrap", transient)
    with pytest.raises(OSError):
        value.module.check_registry({}, now=now)
    cache_file = value.root / "registry-cache.json"
    first = json.loads(cache_file.read_text())
    assert first["candidate_layer"] == value.metadata["layer"]["digest"]
    assert not first.get("installed_layer") and not first.get("rejected_layer")
    assert 300 <= first["next_check_at"] - now <= 21660
    assert value.module.check_registry({}, now=first["next_check_at"]-1) is None
    assert len(calls) == 1
    with pytest.raises(OSError):
        value.module.check_registry({}, now=first["next_check_at"])
    second = json.loads(cache_file.read_text())
    assert second["next_check_at"] - first["next_check_at"] > first["next_check_at"] - now
    assert second["candidate_layer"] == first["candidate_layer"]
    assert value.module.check_registry({}, now=second["next_check_at"]) == value.report
    final = json.loads(cache_file.read_text())
    assert final["installed_layer"] == first["candidate_layer"] and final["transient_failures"] == 0
    assert final["next_check_at"] - second["next_check_at"] >= 43200
    assert len(calls) == 3


def test_immutable_stale_signed_generation_is_negative_cached_without_redownload(controlled_registry, monkeypatch):
    value = controlled_registry
    calls = []

    def stale(*_args, **_kwargs):
        calls.append(True)
        raise RuntimeError("Official daily database is outside the freshness policy")

    monkeypatch.setattr(value.module, "bootstrap", stale)
    with pytest.raises(RuntimeError):
        value.module.check_registry({}, now=1800000000)
    cache_file = value.root / "registry-cache.json"
    cache = json.loads(cache_file.read_text())
    assert cache["rejected_layer"] == value.metadata["layer"]["digest"]
    assert not cache.get("installed_layer")
    assert value.module.check_registry({}, now=cache["next_check_at"]) is None
    assert len(calls) == 1


@pytest.mark.parametrize("mode", ["ranges", "full", "short", "extra", "wrong_range", "later_full", "full_extra"])
def test_registry_download_is_bounded_and_requires_exact_range_framing(tmp_path, monkeypatch, mode):
    import hashlib
    bootstrap = importlib.import_module("bootstrap_av_database")
    payload = b"a" * (2*1024**2) + b"last bounded bytes"
    requests = []
    options = []

    class Response:
        def __init__(self, status, headers, body):
            self.status_code, self.headers, self.body = status, headers, body
        def __enter__(self):
            return self
        def __exit__(self, *_error):
            pass
        def raise_for_status(self):
            pass
        def iter_bytes(self):
            yield self.body[:17]
            yield self.body[17:]

    class Client:
        def __init__(self, **kwargs):
            options.append(kwargs)
        def __enter__(self):
            return self
        def __exit__(self, *_error):
            pass
        def stream(self, method, url, *, headers):
            requests.append((method, url, headers))
            span = headers["Range"].removeprefix("bytes=").split("-")
            start, end = map(int, span)
            status, body = 206, payload[start:end+1]
            content_range = f"bytes {start}-{end}/{len(payload)}"
            if mode in {"full", "full_extra"}:
                status, body = 200, payload + (b"extra" if mode == "full_extra" else b"")
            elif mode == "short":
                body = body[:-1]
            elif mode == "extra":
                body += b"extra"
            elif mode == "wrong_range":
                content_range = f"bytes {start+1}-{end}/{len(payload)}"
            elif mode == "later_full" and start:
                status = 200
            return Response(status, {"Content-Range": content_range}, body)

    monkeypatch.setattr(bootstrap.httpx, "Client", Client)
    archive = tmp_path / "database-layer.tar.gz"
    layer = {"size": len(payload), "digest": "sha256:" + hashlib.sha256(payload).hexdigest()}
    if mode in {"ranges", "full"}:
        bootstrap.download_layer(archive, layer, {"Authorization": "Bearer qa-private-registry-token"})
        assert archive.read_bytes() == payload
        assert archive.stat().st_mode & 0o777 == 0o600
        assert len(requests) == (1 if mode == "full" else 2)
    else:
        with pytest.raises((OSError, RuntimeError)):
            bootstrap.download_layer(archive, layer, {"Authorization": "Bearer qa-private-registry-token"})
    assert options and all(item["trust_env"] is False for item in options)
    assert all(url.startswith(bootstrap.REPOSITORY + "/blobs/sha256:") for _method, url, _headers in requests)


def test_generation_cleanup_preserves_selected_backup_unrelated_and_symlink_targets(controlled_definitions):
    value = controlled_definitions
    generations = value.root / "database-generations"
    generations.mkdir(mode=0o700)
    selected = generations / "daily-selected"
    selected.mkdir()
    backup = generations / "preserved-newest-backup"
    backup.mkdir()
    older = generations / "daily-obsolete"
    older.mkdir()
    staging_old = generations / ".verified-abandoned"
    staging_old.mkdir()
    staging_new = generations / ".preserve-in-progress"
    staging_new.mkdir()
    unrelated = generations / "unrelated-directory"
    unrelated.mkdir()
    external = value.root.parent / "unrelated-outside-generations"
    external.mkdir()
    (external / "keep").write_text("unrelated data")
    (generations / "daily-symlink").symlink_to(external, target_is_directory=True)
    value.root.joinpath("definitions").unlink()
    value.root.joinpath("definitions").symlink_to(selected, target_is_directory=True)
    now = time.time()
    os.utime(selected, (now-30, now-30))
    os.utime(backup, (now-10, now-10))
    os.utime(older, (now-20, now-20))
    os.utime(staging_old, (now-86401, now-86401))
    services.prune_generations(value.root)
    assert services.resolve_definitions(value.root) == selected
    assert selected.is_dir() and backup.is_dir() and not older.exists()
    assert not staging_old.exists() and staging_new.is_dir() and unrelated.is_dir()
    assert (external / "keep").read_text() == "unrelated data"
    assert (generations / "daily-symlink").is_symlink()


def test_generation_cleanup_error_is_private_maintenance_diagnostic(controlled_updater, monkeypatch):
    value = controlled_updater

    def failed_cleanup(_root):
        raise OSError("qa-private-storage-location-do-not-report")

    monkeypatch.setattr(value.updater, "prune_generations", failed_cleanup)
    state = value.updater.run_once({}, now=value.now)
    assert state["status"] == "retry" and state["error"] == "freshclam_exit_1"
    assert state["maintenance_error"] == "OSError"
    assert state["loaded"] == value.loaded
    assert "qa-private-storage-location-do-not-report" not in json.dumps(state)


def test_owned_orphan_freshclam_writer_prevents_another_update_or_registry_install(controlled_updater, monkeypatch):
    value = controlled_updater
    orphan = {"pid": 99999997, "created_at": 1799999000}
    monkeypatch.setattr(value.updater, "freshclam_process", lambda _root: orphan)
    state = value.updater.run_once({}, now=value.now, force=True)
    assert state["status"] == "legacy_writer"
    assert state["error"] == "existing_owned_freshclam_writer"
    assert state["writer"] == orphan
    assert not value.calls and not value.registry_calls
    assert state["loaded"] == value.loaded
    assert not state.get("last_success_at")


@pytest.mark.parametrize("foreign", ["config", "executable", "owner", "zombie"])
def test_freshclam_discovery_never_adopts_an_unrelated_process(tmp_path, monkeypatch, foreign):
    import psutil
    from types import SimpleNamespace
    executable = str(tmp_path / "official-freshclam")
    root = tmp_path / "clamav"

    class Process:
        pid = 99999997
        info = {"pid": pid, "name": "freshclam"}
        def cmdline(self):
            config = tmp_path / "foreign.conf" if foreign == "config" else root / "freshclam.conf"
            return [executable, "--config-file=" + str(config), "--stdout"]
        def uids(self):
            return SimpleNamespace(real=os.getuid()+1 if foreign == "owner" else os.getuid())
        def exe(self):
            return executable + ".foreign" if foreign == "executable" else executable
        def status(self):
            return psutil.STATUS_ZOMBIE if foreign == "zombie" else psutil.STATUS_RUNNING
        def create_time(self):
            return 1799999000

    monkeypatch.setattr(services, "binary", lambda _name: executable)
    monkeypatch.setattr(psutil, "process_iter", lambda _attrs: [Process()])
    assert services.freshclam_process(root) is None


@pytest.fixture
def controlled_managed_agent(tmp_path, monkeypatch):
    import plistlib
    from types import SimpleNamespace
    updater = importlib.import_module("antivirus_updater")
    root = tmp_path / "private-data" / "clamav"
    root.mkdir(parents=True, mode=0o700)
    fake_home = tmp_path / "qa-home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    monkeypatch.setattr(updater.sys, "platform", "darwin")
    bundle = updater.prepare_runtime(root)
    target = fake_home / "Library" / "LaunchAgents" / (updater.LABEL + ".plist")
    definition = updater.launch_agent_definition(root, runtime=bundle)
    services.private_text(target, plistlib.dumps(definition).decode())
    services.private_json(root / "launch-agent.json", {"label": updater.LABEL, "runtime": str(bundle), "installed_at": 1800000000})
    output = ("state = waiting\npath = " + str(target) + "\nprogram = " + definition["ProgramArguments"][0]
              + "\narguments = {\n" + "\n".join("  " + str(n) + " = " + argument for n, argument in enumerate(definition["ProgramArguments"])) + "\n}\n")
    calls = []

    def registered(args, **options):
        calls.append((args, options))
        return SimpleNamespace(returncode=0, stdout=output.encode(), stderr=b"")

    monkeypatch.setattr(updater.subprocess, "run", registered)
    return SimpleNamespace(updater=updater, root=root, bundle=bundle, target=target, definition=definition, output=output, calls=calls)


def test_registered_managed_agent_is_authoritative_while_waiting_without_pid_or_lock(controlled_managed_agent):
    value = controlled_managed_agent
    assert not (value.root / "updater.lock").exists()
    assert value.updater.managed_launch_agent(value.root) is True
    assert value.calls and all(call[0][1] == "print" for call in value.calls)
    assert not (set(value.calls[0][1]["env"]) & {"DATABASE_URL", "S3_SECRET_ACCESS_KEY", "REDIS_URL"})


@pytest.mark.parametrize("invalid", ["missing_job", "foreign_script", "foreign_interpreter", "corrupt_runtime"])
def test_managed_marker_with_unverified_job_refuses_detached_fallback(controlled_managed_agent, monkeypatch, invalid):
    from types import SimpleNamespace
    value = controlled_managed_agent
    output = value.output
    if invalid == "foreign_script":
        output = output.replace(value.definition["ProgramArguments"][1], "/qa/foreign-supervisor.py")
    elif invalid == "foreign_interpreter":
        output = output.replace(value.definition["ProgramArguments"][0], "/qa/foreign-python")
    elif invalid == "corrupt_runtime":
        with (value.bundle / "antivirus_services.py").open("a") as handle:
            handle.write("\n# Controlled runtime tampering\n")
    monkeypatch.setattr(value.updater.subprocess, "run", lambda *_args, **_kwargs: SimpleNamespace(returncode=113 if invalid == "missing_job" else 0, stdout=output.encode(), stderr=b""))
    with pytest.raises(RuntimeError):
        value.updater.managed_launch_agent(value.root)


def test_ensure_running_does_not_spawn_when_managed_agent_is_restarting(tmp_path, monkeypatch):
    updater = importlib.import_module("antivirus_updater")
    root = tmp_path / "clamav"
    root.mkdir(mode=0o700)
    monkeypatch.setattr(services, "prepare", lambda _config: (root, root / "clamd.conf", root / "freshclam.conf"))
    monkeypatch.setattr(services, "command", lambda _path, value, **_kwargs: "PONG" if value == "PING" else "ClamAV controlled-peer/101/Mon Dec  7 04:00:00 2026")
    monkeypatch.setattr(updater, "managed_launch_agent", lambda _root: True)

    def forbidden(*_args, **_kwargs):
        pytest.fail("A verified managed restarting job must not spawn a detached updater")

    monkeypatch.setattr(services, "_start", forbidden)
    assert not (root / "updater.lock").exists()
    assert services.ensure_running({}).startswith("ClamAV controlled-peer/101/")


def test_ensure_running_refuses_ambiguous_managed_owner_without_detached_spawn(tmp_path, monkeypatch):
    updater = importlib.import_module("antivirus_updater")
    root = tmp_path / "clamav"
    root.mkdir(mode=0o700)
    monkeypatch.setattr(services, "prepare", lambda _config: (root, root / "clamd.conf", root / "freshclam.conf"))
    monkeypatch.setattr(services, "command", lambda _path, value, **_kwargs: "PONG")

    def unverified(_root):
        raise RuntimeError("Controlled unverified managed service")

    def forbidden(*_args, **_kwargs):
        pytest.fail("Ambiguous service ownership must not create a detached fallback")

    monkeypatch.setattr(updater, "managed_launch_agent", unverified)
    monkeypatch.setattr(services, "_start", forbidden)
    with pytest.raises(RuntimeError):
        services.ensure_running({})


@pytest.fixture
def controlled_handoff(tmp_path, monkeypatch):
    import psutil
    from types import SimpleNamespace
    updater = importlib.import_module("antivirus_updater")
    root = tmp_path / "clamav"
    root.mkdir(mode=0o700)
    pid, created = 99999996, 1799999000
    argv = [sys.executable, str(Path(updater.__file__).absolute()), "run"]
    saved = {"pid": pid, "created_at": created, "argv": argv}
    metadata = root / "updater-process.json"
    services.private_json(metadata, saved)
    identity = {**saved}
    actions = []
    state = SimpleNamespace(alive=True, identity=identity, pgid=pid, timeout=False)

    class Process:
        def __init__(self):
            self.pid = pid
        def create_time(self):
            return created
        def is_running(self):
            return state.alive
        def status(self):
            return psutil.STATUS_RUNNING
        def terminate(self):
            actions.append(("terminate", pid))
        def send_signal(self, number):
            actions.append(("signal", pid, number))
        def wait(self, timeout=None):
            actions.append(("wait", timeout))
            if state.timeout:
                raise psutil.TimeoutExpired(timeout, pid=pid)
            state.alive = False
            return 0
        def kill(self):
            pytest.fail("Handoff must not escalate to SIGKILL")

    def no_os_signal(*_args, **_kwargs):
        pytest.fail("Handoff must use its verified process handle, never a raw PID/group signal")

    process = Process()
    def process_for_pid(_pid):
        if not state.alive:
            raise psutil.NoSuchProcess(_pid)
        return process

    monkeypatch.setattr(psutil, "Process", process_for_pid)
    monkeypatch.setattr(psutil, "pid_exists", lambda _pid: state.alive)
    monkeypatch.setattr(services, "process_identity", lambda *_args: state.identity)
    monkeypatch.setattr(updater, "process_identity", lambda *_args: state.identity, raising=False)
    monkeypatch.setattr(updater.os, "getpgid", lambda _pid: state.pgid)
    monkeypatch.setattr(updater.os, "kill", no_os_signal)
    monkeypatch.setattr(updater.os, "killpg", no_os_signal)
    return SimpleNamespace(updater=updater, root=root, pid=pid, created=created, argv=argv, saved=saved, metadata=metadata, state=state, actions=actions)


def test_handoff_only_terminates_verified_detached_owner_and_waits_for_exit(controlled_handoff):
    import signal
    value = controlled_handoff
    assert value.updater.handoff_detached(value.root, timeout=.01) is True
    signals = [item for item in value.actions if item[0] in {"terminate", "signal"}]
    assert signals in [[("terminate", value.pid)], [("signal", value.pid, signal.SIGTERM)]]
    assert ("wait", .01) in value.actions


@pytest.mark.parametrize("foreign", ["identity", "birth_time", "missing_birth_time", "manual_group", "foreign_script"])
def test_handoff_never_signals_a_foreign_stale_or_manual_process(controlled_handoff, foreign):
    value = controlled_handoff
    if foreign == "identity":
        value.state.identity = None
    elif foreign == "birth_time":
        value.state.identity = {**value.saved, "created_at": value.created+1}
    elif foreign == "missing_birth_time":
        value.saved.pop("created_at")
        services.private_json(value.metadata, value.saved)
    elif foreign == "manual_group":
        value.state.pgid = value.pid-1
    else:
        value.saved["argv"] = [sys.executable, "/qa/unrelated-worker.py", "run"]
        value.state.identity = {**value.saved}
        services.private_json(value.metadata, value.saved)
    with pytest.raises(RuntimeError):
        value.updater.handoff_detached(value.root, timeout=.01)
    assert not value.actions


def test_handoff_timeout_refuses_rollout_without_force_kill(controlled_handoff):
    value = controlled_handoff
    value.state.timeout = True
    with pytest.raises(RuntimeError):
        value.updater.handoff_detached(value.root, timeout=.01)
    assert len([item for item in value.actions if item[0] in {"terminate", "signal"}]) == 1
    assert ("wait", .01) in value.actions


def test_dead_detached_metadata_never_causes_a_signal(controlled_handoff):
    value = controlled_handoff
    value.state.identity = None
    value.state.alive = False
    assert value.updater.handoff_detached(value.root, timeout=.01) is False
    assert not value.actions


@pytest.mark.parametrize("marker_style", ["legacy", "complete"])
@pytest.mark.parametrize("invalid", ["script", "mode"])
def test_managed_service_always_verifies_private_on_disk_plist(controlled_managed_agent, marker_style, invalid):
    import plistlib
    value = controlled_managed_agent
    if marker_style == "complete":
        services.private_json(value.root / "launch-agent.json", {"label": value.updater.LABEL, "runtime": str(value.bundle), "program_arguments": value.definition["ProgramArguments"], "installed_at": 1800000000})
    if invalid == "script":
        corrupt = {**value.definition, "ProgramArguments": [value.definition["ProgramArguments"][0], "/qa/unrelated-worker.py", "run"]}
        services.private_text(value.target, plistlib.dumps(corrupt).decode())
    else:
        value.target.chmod(0o666)
    with pytest.raises(RuntimeError):
        value.updater.managed_launch_agent(value.root)


def test_unverified_handoff_prevents_launchctl_bootstrap(controlled_updater, monkeypatch):
    from types import SimpleNamespace
    value = controlled_updater
    fake_home = value.root.parent / "qa-home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    monkeypatch.setattr(value.updater.sys, "platform", "darwin")
    calls = []

    def launchctl(arguments, **_options):
        calls.append(arguments)
        return SimpleNamespace(returncode=113 if arguments[1] == "print" else 0, stdout=b"", stderr=b"")

    def unverified(*_args, **_kwargs):
        raise RuntimeError("Controlled live detached foreign ownership")

    monkeypatch.setattr(value.updater.subprocess, "run", launchctl)
    monkeypatch.setattr(value.updater, "handoff_detached", unverified)
    with pytest.raises(RuntimeError):
        value.updater.install()
    assert all(arguments[1] != "bootstrap" for arguments in calls)
    assert not (value.root / "launch-agent.json").exists()


def test_unknown_busy_singleton_lock_prevents_launchctl_bootstrap(controlled_updater, monkeypatch):
    from types import SimpleNamespace
    value = controlled_updater
    fake_home = value.root.parent / "qa-home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    monkeypatch.setattr(value.updater.sys, "platform", "darwin")
    calls = []

    def launchctl(arguments, **_options):
        calls.append(arguments)
        return SimpleNamespace(returncode=113 if arguments[1] == "print" else 0, stdout=b"", stderr=b"")

    monkeypatch.setattr(value.updater.subprocess, "run", launchctl)
    monkeypatch.setattr(value.updater, "handoff_detached", lambda *_args, **_kwargs: False)
    with services.exclusive_lock(value.root / "updater.lock"):
        with pytest.raises(RuntimeError, match="unverified"):
            value.updater.install()
    assert all(arguments[1] != "bootstrap" for arguments in calls)
    assert not (value.root / "launch-agent.json").exists()


def test_handoff_rechecks_identity_immediately_before_signal(controlled_handoff, monkeypatch):
    value = controlled_handoff
    calls = []

    def replaced(*_args):
        calls.append(True)
        return value.saved if len(calls) == 1 else None

    monkeypatch.setattr(services, "process_identity", replaced)
    monkeypatch.setattr(value.updater, "process_identity", replaced)
    with pytest.raises(RuntimeError, match="identity"):
        value.updater.handoff_detached(value.root, timeout=.01)
    assert len(calls) == 2 and not value.actions


def test_install_serializes_verified_handoff_before_launchctl_bootstrap(controlled_updater, monkeypatch):
    import plistlib
    from types import SimpleNamespace
    value = controlled_updater
    fake_home = value.root.parent / "qa-home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    monkeypatch.setattr(value.updater.sys, "platform", "darwin")
    target = fake_home / "Library" / "LaunchAgents" / (value.updater.LABEL + ".plist")
    actions = []
    registered = False

    def handoff(_root):
        with pytest.raises(RuntimeError):
            with services.exclusive_lock(value.root / "services.lock"):
                pytest.fail("Install handoff was not serialized against ensure_running")
        actions.append("handoff")
        return True

    def launchctl(arguments, **_options):
        nonlocal registered
        if arguments[1] == "bootstrap":
            assert actions == ["handoff"]
            actions.append("bootstrap")
            registered = True
            return SimpleNamespace(returncode=0, stdout=b"", stderr=b"")
        assert arguments[1] == "print"
        if not registered:
            return SimpleNamespace(returncode=113, stdout=b"", stderr=b"")
        definition = plistlib.loads(target.read_bytes())
        output = str(target) + "\n" + "\n".join(definition["ProgramArguments"])
        return SimpleNamespace(returncode=0, stdout=output.encode(), stderr=b"")

    monkeypatch.setattr(value.updater, "handoff_detached", handoff)
    monkeypatch.setattr(value.updater.subprocess, "run", launchctl)
    result = value.updater.install()
    assert result["loaded"] is True and actions == ["handoff", "bootstrap"]
    marker = json.loads((value.root / "launch-agent.json").read_text())
    assert marker["program_arguments"] == plistlib.loads(target.read_bytes())["ProgramArguments"]

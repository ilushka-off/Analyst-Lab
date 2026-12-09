"""Worker liveness detects stale/dead/reused PIDs without touching job state."""
import json
import os
import subprocess
import sys
import time

import psutil
import pytest

from app.workers.heartbeat import WorkerHeartbeat, healthy


def record(path, value):
    path.write_text(json.dumps(value))
    path.chmod(0o600)


def test_heartbeat_disabled_has_no_file_io(monkeypatch, tmp_path):
    monkeypatch.delenv("ANALYST_WORKER_HEARTBEAT_PATH", raising=False)
    heartbeat = WorkerHeartbeat.from_env()
    assert heartbeat.path is None
    assert heartbeat.beat() is False
    assert list(tmp_path.iterdir()) == []
    with pytest.raises(ValueError, match="absolute"):
        WorkerHeartbeat("relative-heartbeat")


def test_private_atomic_marker_tracks_own_pid_and_inaccessible_path_is_nonfatal(tmp_path):
    path = tmp_path / "heartbeat.json"
    heartbeat = WorkerHeartbeat(path)
    assert heartbeat.beat() is True
    assert healthy(path)
    assert path.stat().st_mode & 0o777 == 0o600
    assert json.loads(path.read_text())["pid"] == os.getpid()
    assert heartbeat.beat() is True
    assert list(tmp_path.iterdir()) == [path]
    assert WorkerHeartbeat(tmp_path / "missing-parent" / "heartbeat.json").beat() is False


def test_old_future_dead_or_reused_process_marker_is_unhealthy(tmp_path):
    path = tmp_path / "heartbeat.json"
    heartbeat = WorkerHeartbeat(path)
    heartbeat.beat()
    original = json.loads(path.read_text())
    for change in ({"monotonic": time.monotonic() - 91}, {"monotonic": time.monotonic() + 30}, {"process_started": original["process_started"] - 1}, {"pid": 0}, {"pid": True}, {"monotonic": float("nan")}):
        record(path, {**original, **change})
        assert not healthy(path)
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        started = psutil.Process(child.pid).create_time()
        record(path, {"pid": child.pid, "process_started": started, "monotonic": time.monotonic()})
        assert healthy(path)
    finally:
        child.terminate()
        child.wait(timeout=5)
    assert not healthy(path)


def test_malformed_public_symlink_fifo_and_oversized_markers_fail_closed(tmp_path):
    path = tmp_path / "heartbeat.json"
    heartbeat = WorkerHeartbeat(path)
    heartbeat.beat()
    path.chmod(0o644)
    assert not healthy(path)
    path.chmod(0o600)
    link = tmp_path / "symlink"
    link.symlink_to(path)
    assert not healthy(link)
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo, 0o600)
    assert not healthy(fifo), "a FIFO must not block a healthcheck"
    for payload in (b"{}", b"[]", b"null", b"{" + b"x" * 1024):
        path.write_bytes(payload)
        assert not healthy(path)


def test_healthcheck_command_has_quiet_bounded_exit_code(tmp_path):
    path = tmp_path / "heartbeat.json"
    for expected in (1, 0):
        if expected == 0:
            WorkerHeartbeat(path).beat()
        result = subprocess.run([sys.executable, "-m", "app.workers.heartbeat", "--path", str(path), "--max-age", "90"], capture_output=True, timeout=5)
        assert result.returncode == expected
        assert not result.stdout and not result.stderr

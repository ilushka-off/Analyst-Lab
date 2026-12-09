"""Operational AV/HLS checks using bounded processes and isolated PostgreSQL rows."""
from __future__ import annotations

from dataclasses import replace
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
from types import SimpleNamespace
import uuid

import pytest

from app.media import worker
from app.media.antivirus import ScanUnavailable
from app.media.config import MediaSettings
from test_media_security_qa import media_qa,initialize,transmit,complete,ready,NOW


def test_output_watchdog_bounds_aggregate_bytes_even_on_fast_exit(tmp_path):
    code="from pathlib import Path; p=Path("+repr(str(tmp_path))+"); [(p/str(n)).write_bytes(b'x'*100) for n in range(4)]"
    with pytest.raises(worker.FileRejected) as caught:
        worker._bounded_process([sys.executable,"-c",code],{"PATH":os.environ.get("PATH","")},
                                output_directory=tmp_path,disk_bytes=256)
    assert caught.value.code=="transcode_limit_exceeded"


def test_output_watchdog_bounds_number_of_files(tmp_path):
    code="from pathlib import Path; p=Path("+repr(str(tmp_path))+"); [(p/str(n)).write_text('x') for n in range(5)]"
    with pytest.raises(worker.FileRejected):
        worker._bounded_process([sys.executable,"-c",code],{"PATH":os.environ.get("PATH","")},
                                output_directory=tmp_path,max_files=3)


def test_real_hls_encoder_builds_two_private_relative_renditions(tmp_path):
    ffmpeg=shutil.which("ffmpeg");ffprobe=shutil.which("ffprobe")
    assert ffmpeg and ffprobe,"Real FFmpeg and ffprobe required"
    source=tmp_path/"original.mp4"
    subprocess.run([ffmpeg,"-hide_banner","-loglevel","error","-f","lavfi","-i",
                    "testsrc2=size=1280x720:rate=24:duration=1","-c:v","libx264","-threads","2",
                    "-preset","veryfast","-pix_fmt","yuv420p","-movflags","+faststart","-y",str(source)],
                   check=True,timeout=30,env={"PATH":os.environ.get("PATH","")})
    generation=str(uuid.uuid4())
    settings=MediaSettings(ffmpeg_binary=ffmpeg,ffprobe_binary=ffprobe)
    rows=worker._transcode(source,{"mime_type":"video/mp4","asset_id":str(uuid.uuid4()),"lease_token":generation},
                           SimpleNamespace(settings=settings),tmp_path/"hls",threading.Event())
    paths={row["path"] for row in rows}
    assert {"master.m3u8","v360/index.m3u8","v720/index.m3u8"}<=paths
    master=(tmp_path/"hls/master.m3u8").read_text()
    assert generation+"/v360/index.m3u8" in master and generation+"/v720/index.m3u8" in master
    assert "http" not in master and "X-Amz" not in master and "../" not in master
    for row in rows:
        assert row["size"]==row["file"].stat().st_size
        if row["path"].endswith("index.m3u8"):
            text=row["file"].read_text()
            assert "#EXT-X-ENDLIST" in text
            assert all(line.startswith("seg") and "/" not in line for line in text.splitlines() if line and not line.startswith("#"))


def _queued(env):
    upload=initialize(env,b"Resumable AV job\n")
    assert transmit(env,upload,b"Resumable AV job\n").status_code==201
    assert complete(env,upload).status_code==202
    return upload["id"]


def test_scanner_outage_preserves_queue_and_does_not_spend_file_attempts(media_qa,monkeypatch):
    env=media_qa;asset_id=_queued(env)
    original=worker.antivirus_scan
    def unavailable(*_args,**_kwargs):raise ScanUnavailable()
    monkeypatch.setattr(worker,"antivirus_scan",unavailable)
    assert env.process()
    with env.db.connect() as db:
        asset=db.first("SELECT status,scan_status,processing_phase FROM media_assets WHERE id=%s",(asset_id,))
        job=db.first("SELECT status,attempts,scan_retries FROM media_jobs WHERE asset_id=%s",(asset_id,))
    assert asset=={"status":"processing","scan_status":"unavailable","processing_phase":"scanning"}
    assert job=={"status":"queued","attempts":0,"scan_retries":1}
    monkeypatch.setattr(worker,"antivirus_scan",original)
    assert worker.process_next(env.db,env.store,now=NOW+5001)
    with env.db.connect() as db:
        assert db.first("SELECT status,scan_status FROM media_assets WHERE id=%s",(asset_id,))=={"status":"ready","scan_status":"clean"}


def test_heartbeat_renews_only_its_live_lease_and_cancels_after_fencing(media_qa,tmp_path):
    from app.workers.heartbeat import WorkerHeartbeat, healthy
    env=media_qa;asset_id=_queued(env);job=worker._claim(env.db,NOW)
    heartbeat=WorkerHeartbeat(tmp_path/"worker.json")
    lease=worker._Lease(env.db,job,lambda:NOW,heartbeat=heartbeat);lease.interval=.02
    with env.db.connect() as db:db.run("UPDATE media_jobs SET lease_until=%s WHERE id=%s",(NOW+1,job["id"]))
    with lease:
        deadline=time.monotonic()+2
        while time.monotonic()<deadline:
            with env.db.connect() as db:row=db.first("SELECT lease_until FROM media_jobs WHERE id=%s",(job["id"],))
            if row["lease_until"]==NOW+5*60000:break
            time.sleep(.02)
        assert row["lease_until"]==NOW+5*60000
        deadline=time.monotonic()+1
        while not healthy(heartbeat.path) and time.monotonic()<deadline:time.sleep(.01)
        assert healthy(heartbeat.path), "long-running work updates optional liveness after fenced lease renewal"
        with env.db.connect() as db:db.run("UPDATE media_jobs SET lease_token=%s WHERE id=%s",(str(uuid.uuid4()),job["id"]))
        assert lease.cancelled.wait(2)


def test_legacy_requeue_reads_verified_version_after_quarantine_cleanup(media_qa):
    env=media_qa;upload,before=ready(env)
    worker.cleanup(env.db,env.store,now=NOW+7*60000)
    with env.db.connect() as db:db.run("UPDATE media_assets SET scan_status='legacy' WHERE id=%s",(upload["id"],))
    assert worker.requeue_legacy(env.db,[upload["id"]],now=NOW+8*60000)==[upload["id"]]
    assert worker.process_next(env.db,env.store,now=NOW+8*60000)
    with env.db.connect() as db:
        after=db.first("SELECT status,sha256,scan_status FROM media_assets WHERE id=%s",(upload["id"],))
        assert db.first("SELECT source_kind FROM media_jobs WHERE asset_id=%s",(upload["id"],))["source_kind"]=="verified"
    assert after=={"status":"ready","sha256":before["sha256"],"scan_status":"clean"}

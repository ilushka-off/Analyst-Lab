"""Independent AV/HLS acceptance against isolated PostgreSQL and real MinIO.

EICAR is the harmless standard antivirus test pattern, never real malware.
Only fresh QA asset UUIDs and the fixture's random PostgreSQL schema are used.
"""
from __future__ import annotations

from dataclasses import replace
from functools import lru_cache
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import socket
import socketserver
import struct
import threading
import time
from urllib.parse import urljoin, urlsplit

import pytest
import httpx

from test_media_security_qa import media_qa, initialize, transmit, complete, headers, ready, NOW

EICAR = b"X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"
assert len(EICAR) == 68


@pytest.fixture(autouse=True)
def isolated_hls_schema(request):
    # Keep this independent suite usable while the older shared fixture is
    # upgraded: apply 003 only inside this test's already isolated random schema.
    if "media_qa" not in request.fixturenames:
        yield
        return
    env = request.getfixturevalue("media_qa")
    with env.db.connect() as db:
        if db.first("SELECT to_regclass('media_renditions') AS name")["name"] is None:
            db.execute((Path(__file__).resolve().parents[1] / "migrations/003_media_hls.sql").read_text())
    try:
        yield
    finally:
        with env.db.connect() as db:
            rows = db.all("SELECT id FROM media_assets")
        # Entire prefixes belong to fresh asset UUIDs from this test's schema.
        # This includes HLS artifacts that the older exact-original cleanup
        # cannot see, without a broad bucket-delete fallback.
        for row in rows:
            env.store.remove_verified_orphans(row["id"])


def upload_and_process(env, content, *, name="qa.txt", mime="text/plain"):
    upload = initialize(env, content, name=name, mime=mime)
    assert transmit(env, upload, content).status_code == 201
    assert complete(env, upload).status_code in {200, 202}
    assert env.process()
    with env.db.connect() as db:
        row = db.first("SELECT * FROM media_assets WHERE id=%s", (upload["id"],))
    return upload, row


@pytest.mark.parametrize("name,mime", [
    ("eicar.txt", "text/plain"),
    ("eicar-disguised.pdf", "application/pdf"),
    ("eicar-disguised.mp4", "video/mp4"),
])
def test_real_antivirus_blocks_eicar_before_any_format_publication(media_qa, name, mime):
    env = media_qa
    upload, row = upload_and_process(env, EICAR, name=name, mime=mime)
    assert row["status"] == "rejected"
    assert row["error_code"] == "malware", "AV must run before PDF/video parsing"
    assert row["scan_status"] != "clean" and row["object_key"] is None
    assert env.client.get("/api/media/" + upload["id"] + "/content", headers=headers(env, "student")).status_code == 404
    with env.db.connect() as db:
        assert db.first("SELECT status FROM media_jobs WHERE asset_id=%s", (upload["id"],))["status"] == "failed"


def test_clean_text_has_real_antivirus_result_and_unchanged_pinned_bytes(media_qa):
    env = media_qa
    body = "Обычные материалы урока: антивирусная проверка не меняет документ.\n".encode()
    upload, row = upload_and_process(env, body)
    assert row["status"] == "ready", row["error_code"]
    assert row["scan_status"] == "clean", "No not_configured / unchecked success is accepted"
    assert row["scan_engine"].startswith("ClamAV ") and row["scan_db_version"] > 0 and row["scanned_at"] > 0
    assert row["sha256"] == hashlib.sha256(body).hexdigest()
    response = env.s3.get_object(Bucket=env.media_settings.bucket_media, Key=row["object_key"], VersionId=row["object_version"])
    try:
        assert response["Body"].read() == body
    finally:
        response["Body"].close()
    dto = env.client.get("/api/media/lessons/" + env.lessons["published"], headers=headers(env, "student")).json()
    assert any(asset["id"] == upload["id"] for asset in dto["assets"])


def test_late_clean_reupload_cannot_hide_infected_completed_version(media_qa):
    env = media_qa
    upload = initialize(env, EICAR, name="pinned.txt")
    assert transmit(env, upload, EICAR).status_code == 201
    assert complete(env, upload).status_code in {200, 202}
    assert transmit(env, upload, b"a" * len(EICAR)).status_code == 201
    env.process()
    with env.db.connect() as db:
        row = db.first("SELECT status,error_code,object_key FROM media_assets WHERE id=%s", (upload["id"],))
    assert row["status"] == "rejected" and row["error_code"] == "malware" and row["object_key"] is None


@contextmanager
def fake_clamd(settings, *, version=None, result=b"stream: OK\0"):
    """Adversarial protocol peer, separate from the real ClamAV service."""
    calls = []
    version = version or ("ClamAV 1.5.0/28100/" + datetime.now(timezone.utc).strftime("%a %b %d %H:%M:%S %Y")).encode() + b"\0"
    class Handler(socketserver.BaseRequestHandler):
        def exact(self, count):
            data = bytearray()
            while len(data) < count:
                part = self.request.recv(count-len(data))
                if not part:
                    raise EOFError()
                data.extend(part)
            return bytes(data)
        def handle(self):
            self.request.settimeout(3)
            command = bytearray()
            try:
                while len(command) < 128:
                    part = self.exact(1); command.extend(part)
                    if part == b"\0": break
                calls.append(bytes(command))
                if command == b"zVERSION\0":
                    self.request.sendall(version)
                elif command == b"zINSTREAM\0":
                    total = 0
                    while True:
                        size = struct.unpack("!I", self.exact(4))[0]
                        if size == 0: break
                        assert size <= 1024*1024
                        self.exact(size); total += size
                        assert total <= 200*1024**2
                    self.request.sendall(result)
            except (EOFError, ConnectionError, OSError):
                pass
    class Server(socketserver.ThreadingTCPServer):
        daemon_threads = True
        allow_reuse_address = True
    with Server(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
        thread.start()
        try:
            yield replace(settings, clamd_socket="", clamd_host="127.0.0.1", clamd_port=server.server_address[1]), calls
        finally:
            server.shutdown(); thread.join(timeout=3)


@pytest.mark.parametrize("reply", [
    b"stream: OK",  # Missing required NUL framing must not become clean.
    b"stream: OK\0stream: Eicar-Signature FOUND\0",
    b"stream: INSTREAM size limit exceeded. ERROR\0",
    b"stream: scan failed ERROR\0",
    b"x" * 5000 + b"\0",
])
def test_incomplete_or_error_antivirus_reply_cannot_be_clean(media_qa, tmp_path, reply):
    from app.media.antivirus import scan, ScanUnavailable
    sample = tmp_path / "sample.txt"; sample.write_bytes(b"ordinary text")
    with fake_clamd(media_qa.media_settings, result=reply) as (settings, calls):
        with pytest.raises(ScanUnavailable):
            scan(sample, settings)
        assert b"zINSTREAM\0" in calls


@pytest.mark.parametrize("days", [-2, 60])
def test_unacceptable_antivirus_database_age_blocks_before_file_stream(media_qa, tmp_path, days):
    from app.media.antivirus import scan, ScanUnavailable
    sample = tmp_path / "sample.txt"; sample.write_bytes(b"ordinary text")
    stamp = datetime.now(timezone.utc) - timedelta(days=days)
    version = ("ClamAV 1.5.0/28100/" + stamp.strftime("%a %b %d %H:%M:%S %Y")).encode() + b"\0"
    with fake_clamd(media_qa.media_settings, version=version) as (settings, calls):
        with pytest.raises(ScanUnavailable) as error:
            scan(sample, settings)
        assert error.value.code == "scan_database_stale"
        assert calls == [b"zVERSION\0"]


@pytest.mark.parametrize("signature,code", [
    (b"Heuristics.Limits.Exceeded.MaxScanSize", "scan_limit_exceeded"),
    (b"Heuristics.Encrypted.PDF", "scan_encrypted"),
])
def test_uninspectable_antivirus_results_are_rejected_not_clean(media_qa, tmp_path, signature, code):
    from app.media.antivirus import scan, Infected
    sample = tmp_path / "sample.txt"; sample.write_bytes(b"ordinary text")
    with fake_clamd(media_qa.media_settings, result=b"stream: " + signature + b" FOUND\0") as (settings, _calls):
        with pytest.raises(Infected) as error:
            scan(sample, settings)
        assert error.value.code == code


def test_antivirus_wire_read_obeys_absolute_deadline():
    from app.media.antivirus import _response, ScanUnavailable
    caller, peer = socket.socketpair()
    started = time.monotonic()
    try:
        # A connected peer that sends nothing cannot occupy a worker forever.
        with pytest.raises((ScanUnavailable, TimeoutError)):
            _response(caller, deadline=started + .04)
        assert time.monotonic() - started < .5
    finally:
        caller.close(); peer.close()


def test_scanner_unavailable_keeps_uploaded_document_unpublished(media_qa, tmp_path):
    env = media_qa
    env.store.settings = replace(env.store.settings, clamd_socket=str(tmp_path / "missing.sock"), clamd_host="")
    upload, row = upload_and_process(env, b"ordinary document\n")
    assert row["status"] != "ready" and row["scan_status"] != "clean"
    assert row["object_key"] is None
    assert env.client.get("/api/media/" + upload["id"] + "/content", headers=headers(env, "student")).status_code == 404
    with env.db.connect() as db:
        job = db.first("SELECT status,error_code FROM media_jobs WHERE asset_id=%s", (upload["id"],))
    assert job["status"] == "queued" and job["error_code"] == "scan_unavailable"


@lru_cache(maxsize=1)
def video_bytes():
    folder = Path(__file__).resolve().parents[2] / ".sites-runtime/av-hls-qa-fixtures"
    folder.mkdir(exist_ok=True, parents=True)
    path = folder / "independent-720p-audio.mp4"
    result = subprocess.run([
        os.environ.get("MEDIA_FFMPEG_BINARY", "/opt/homebrew/bin/ffmpeg"),
        "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=1280x720:r=24:d=7",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=7",
        "-t", "7", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", "-y", str(path),
    ], capture_output=True, timeout=30)
    assert result.returncode == 0, "The local real-video test fixture must encode successfully"
    return path.read_bytes()


def hls_asset(env):
    upload, row = upload_and_process(env, video_bytes(), name="lesson-720p.mp4", mime="video/mp4")
    assert row["status"] == "ready", row["error_code"]
    assert row["scan_status"] == "clean" and row.get("hls_generation")
    dto = env.client.get("/api/media/lessons/" + env.lessons["published"], headers=headers(env, "student")).json()
    view = next(item for item in dto["assets"] if item["id"] == upload["id"])
    assert view["playback"]["kind"] == "hls"
    assert view["playback"]["url"] == "/api/media/" + upload["id"] + "/hls/master.m3u8"
    return upload, row, view["playback"]["url"]


def relay_file(env, path, *, role="student", method="GET", extra=None):
    """Simulate nginx consuming its private redirect; real S3 bytes are fetched.

    The parent's separate HTTP acceptance verifies the actual nginx boundary.
    This helper never bypasses the app's account/lesson check before delivery.
    """
    response = env.client.request(method, path, headers=headers(env, role, **(extra or {})))
    if response.status_code != 200 or "x-accel-redirect" not in response.headers:
        return response
    redirect = response.headers["x-accel-redirect"]
    assert redirect.startswith("/_media/") and "\r" not in redirect and "\n" not in redirect
    endpoint = env.media_settings.endpoint_internal.rstrip("/")
    return httpx.request(method, endpoint + redirect[len("/_media"):], headers=extra or {}, timeout=15)


def playlist_children(path, content):
    text = content.decode("utf-8")
    assert text.startswith("#EXTM3U\n")
    assert "X-Amz" not in text and "http:" not in text and "https:" not in text
    children = []
    for line in text.splitlines():
        if not line or line.startswith("#"):
            assert "URI=" not in line, "Unnecessary fetch-capable HLS tags are not emitted"
            continue
        assert not line.startswith(("/", "\\")) and ".." not in line.split("/") and "?" not in line and "#" not in line
        resolved = urljoin(path, line)
        assert resolved.startswith(path.split("/hls/")[0] + "/hls/")
        children.append(resolved)
    assert children
    return text, children


def test_hls_has_real_variants_segments_and_fresh_acl_on_every_resource(media_qa):
    env = media_qa
    upload, row, master_path = hls_asset(env)
    master = relay_file(env, master_path)
    assert master.status_code == 200 and "mpegurl" in master.headers["content-type"].lower()
    master_text, variants = playlist_children(master_path, master.content)
    assert len(variants) == 2 and "RESOLUTION=640x360" in master_text and "RESOLUTION=1280x720" in master_text
    segments = []
    for variant_path in variants:
        variant = relay_file(env, variant_path)
        assert variant.status_code == 200
        text, entries = playlist_children(variant_path, variant.content)
        assert "#EXT-X-ENDLIST" in text and len(entries) >= 2
        segments += entries
        first = relay_file(env, entries[0])
        assert first.status_code == 200 and len(first.content) > 188 and first.content[0] == 0x47
        assert "mp2t" in first.headers["content-type"].lower()
        head = relay_file(env, entries[0], method="HEAD")
        assert head.status_code == 200 and head.content == b"" and int(head.headers["content-length"]) == len(first.content)
        partial = relay_file(env, entries[0], extra={"Range": "bytes=0-187"})
        assert partial.status_code == 206 and partial.content == first.content[:188]
    paths = [master_path, variants[0], segments[0]]
    for path in paths:
        assert env.client.get(path).status_code == 401
        assert env.client.get(path, headers=headers(env, "other_teacher")).status_code in {403, 404}
        assert env.client.get(path, headers=headers(env, "teacher")).status_code == 200
        assert env.client.get(path, headers=headers(env, "admin")).status_code == 200
        bare = {"Origin": "http://localhost:8080", "Cookie": env.cookies["student"]}
        direct = env.client.get(path, headers=bare)
        assert direct.status_code == 404 and "x-accel-redirect" not in direct.headers
        assert "X-Amz" not in direct.text
    invalid_paths = [
        # HTTPX normalizes literal /../ before transmission; percent-encoding
        # exercises the server's raw-path guard instead of a different valid URL.
        "/api/media/" + upload["id"] + "/hls/%2e%2e%2fcontent",
        "/api/media/" + upload["id"] + "/hls/https:%2f%2fexample.com/x.ts",
        "/api/media/" + upload["id"] + "/hls/" + row["hls_generation"] + "/v360/seg999999.ts",
        "/api/media/" + upload["id"] + "/hls/00000000-0000-0000-0000-000000000000/v360/index.m3u8",
    ]
    for path in invalid_paths:
        response = env.client.get(path, headers=headers(env, "student"))
        assert response.status_code == 404, path
        assert "x-accel-redirect" not in response.headers
    invalid_range = env.client.get(segments[0], headers=headers(env, "student", Range="bytes=999999999-"))
    assert invalid_range.status_code == 416


@pytest.mark.parametrize("change", ["session", "role", "unpublish", "delete"])
def test_hls_revocation_applies_to_master_variant_and_segment(media_qa, change):
    env = media_qa
    upload, row, master_path = hls_asset(env)
    master = relay_file(env, master_path)
    _text, variants = playlist_children(master_path, master.content)
    variant = relay_file(env, variants[0])
    _text, segments = playlist_children(variants[0], variant.content)
    if change == "delete":
        assert env.client.delete("/api/media/" + upload["id"], headers=headers(env, "teacher")).status_code == 200
    else:
        with env.db.connect() as db:
            if change == "session":
                db.run("DELETE FROM account_sessions WHERE user_id=%s", (env.users["student"]["id"],))
            elif change == "role":
                db.run("UPDATE account_users SET role='teacher',auth_version=auth_version+1 WHERE id=%s", (env.users["student"]["id"],))
            else:
                db.run("UPDATE learning_lessons SET published=0 WHERE id=%s", (env.lessons["published"],))
    for path in (master_path, variants[0], segments[0]):
        response = env.client.get(path, headers=headers(env, "student"))
        assert response.status_code in {401, 403, 404}
        assert "x-accel-redirect" not in response.headers and "X-Amz" not in response.text


def test_missing_transcoder_cannot_publish_partial_video(media_qa, tmp_path):
    env = media_qa
    env.store.settings = replace(env.store.settings, ffmpeg_binary=str(tmp_path / "missing-ffmpeg"))
    upload, row = upload_and_process(env, video_bytes(), name="unencoded.mp4", mime="video/mp4")
    assert row["status"] != "ready" and row["hls_generation"] is None and row["object_key"] is None
    with env.db.connect() as db:
        assert db.first("SELECT count(*) AS n FROM media_renditions WHERE asset_id=%s", (upload["id"],))["n"] == 0
    assert env.client.get("/api/media/" + upload["id"] + "/hls/master.m3u8", headers=headers(env, "student")).status_code == 404


def test_partial_hls_upload_is_not_visible_before_atomic_publication(media_qa, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    env = media_qa
    upload = initialize(env, video_bytes(), name="atomic.mp4", mime="video/mp4")
    assert transmit(env, upload, video_bytes()).status_code == 201
    assert complete(env, upload).status_code in {200, 202}
    copied, release = threading.Event(), threading.Event()
    original = env.store.upload_verified
    def pause_after_first_playlist(path, key, mime, size, digest):
        version = original(path, key, mime, size, digest)
        if mime == "application/vnd.apple.mpegurl" and not copied.is_set():
            copied.set()
            assert release.wait(20), "QA must release the background HLS upload"
        return version
    monkeypatch.setattr(env.store, "upload_verified", pause_after_first_playlist)
    with ThreadPoolExecutor(max_workers=1) as pool:
        task = pool.submit(env.process)
        try:
            assert copied.wait(30), "Worker did not reach the real HLS S3 upload"
            for suffix in ("content", "hls/master.m3u8"):
                response = env.client.get("/api/media/" + upload["id"] + "/" + suffix, headers=headers(env, "student"))
                assert response.status_code == 404 and "x-accel-redirect" not in response.headers
            listed = env.client.get("/api/media/lessons/" + env.lessons["published"], headers=headers(env, "student")).json()
            assert not any(asset["id"] == upload["id"] for asset in listed["assets"])
        finally:
            release.set()
        assert task.result(timeout=30)
    response = env.client.get("/api/media/" + upload["id"] + "/hls/master.m3u8", headers=headers(env, "student"))
    assert response.status_code == 200
    with env.db.connect() as db:
        row = db.first("SELECT status,hls_generation,scan_status FROM media_assets WHERE id=%s", (upload["id"],))
        count = db.first("SELECT count(*) AS n FROM media_renditions WHERE asset_id=%s", (upload["id"],))["n"]
    assert row["status"] == "ready" and row["scan_status"] == "clean" and row["hls_generation"] and count >= 7



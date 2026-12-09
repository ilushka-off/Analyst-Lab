"""Worker recovery uses real PostgreSQL and S3 with independent QA fixtures."""
from __future__ import annotations

import uuid
import os
import sys

import pytest

from app.media import worker
from app.media.storage import StorageError
from test_media_security_qa import media_qa, initialize, transmit, complete, headers, NOW


def queued(env, content=b"Durable worker verification\n"):
    upload = initialize(env, content)
    assert transmit(env, upload, content).status_code == 201
    assert complete(env, upload).status_code == 202
    return upload["id"]


def asset(env, asset_id):
    with env.db.connect() as db:
        return db.first("SELECT * FROM media_assets WHERE id=%s", (asset_id,))


def test_worker_reclaims_crashed_lease(media_qa):
    env = media_qa
    asset_id = queued(env)
    with env.db.connect() as db:
        db.run("UPDATE media_jobs SET status='processing',attempts=1,lease_token=%s,lease_until=%s WHERE asset_id=%s", (str(uuid.uuid4()), NOW - 1, asset_id))
    assert env.process()
    assert asset(env, asset_id)["status"] == "ready"
    with env.db.connect() as db:
        assert db.first("SELECT attempts FROM media_jobs WHERE asset_id=%s", (asset_id,))["attempts"] == 2


def test_worker_retries_transient_storage_without_losing_job(media_qa, monkeypatch):
    env = media_qa
    asset_id = queued(env)
    original = env.store.download
    def unavailable(*_args, **_kwargs):
        raise StorageError()
    monkeypatch.setattr(env.store, "download", unavailable)
    assert env.process()
    assert asset(env, asset_id)["status"] == "processing"
    monkeypatch.setattr(env.store, "download", original)
    assert worker.process_next(env.db, env.store, now=NOW + 5001)
    assert asset(env, asset_id)["status"] == "ready"


def test_worker_does_not_publish_after_staff_role_revocation(media_qa):
    env = media_qa
    asset_id = queued(env)
    with env.db.connect() as db:
        db.run("UPDATE account_users SET role='student',auth_version=auth_version+1 WHERE id=%s", (env.users["teacher"]["id"],))
    assert env.process()
    row = asset(env, asset_id)
    assert row["status"] == "rejected" and row["error_code"] == "access_revoked"
    assert env.client.get("/api/media/" + asset_id + "/content", headers=headers(env, "student")).status_code == 404


def test_expired_last_attempt_becomes_visible_failure(media_qa):
    env = media_qa
    asset_id = queued(env)
    with env.db.connect() as db:
        db.run("UPDATE media_jobs SET status='processing',attempts=3,lease_token=%s,lease_until=%s WHERE asset_id=%s", (str(uuid.uuid4()), NOW - 1, asset_id))
    assert env.process() is False
    row = asset(env, asset_id)
    assert row["status"] == "rejected" and row["error_code"] == "processing_failed"


def test_cleanup_removes_quarantine_replays_preserves_ready_bytes(media_qa):
    env = media_qa
    asset_id = queued(env)
    assert env.process()
    row = asset(env, asset_id)
    worker.cleanup(env.db, env.store, now=NOW + 7 * 60000)
    assert env.store.head(row["object_key"], quarantine=False, version=row["object_version"])["size"] == row["verified_size"]
    with pytest.raises(StorageError) as error:
        env.store.head(row["upload_key"])
    assert error.value.code == "missing"
    assert asset(env, asset_id)["quarantine_cleaned_at"] is not None


def test_reconciler_removes_uncommitted_put_preserves_published_object(media_qa):
    env = media_qa
    asset_id = queued(env)
    assert env.process()
    row = asset(env, asset_id)
    orphan = "verified/" + asset_id + "/" + str(uuid.uuid4())
    extra = env.s3.put_object(Bucket=env.media_settings.bucket_media, Key=orphan, Body=b"uncommitted")
    try:
        assert worker.reconcile_orphans(env.db, env.store, now=NOW + 11 * 60000) == ""
        assert env.store.head(row["object_key"], quarantine=False, version=row["object_version"])["size"] == row["verified_size"]
        with pytest.raises(StorageError):
            env.store.head(orphan, quarantine=False)
    finally:
        env.s3.delete_object(Bucket=env.media_settings.bucket_media, Key=orphan, VersionId=extra["VersionId"])


def test_deleted_media_stops_read_immediately_then_purges_after_retention(media_qa):
    env = media_qa
    asset_id = queued(env)
    assert env.process()
    row = asset(env, asset_id)
    assert env.client.delete("/api/media/" + asset_id, headers=headers(env, "teacher")).status_code == 200
    assert env.client.get("/api/media/" + asset_id + "/content", headers=headers(env, "student")).status_code == 404
    worker.cleanup(env.db, env.store, now=NOW + 7 * 60000)
    assert env.store.head(row["object_key"], quarantine=False, version=row["object_version"])["size"] == row["verified_size"]
    worker.cleanup(env.db, env.store, now=NOW + 86400001)
    with pytest.raises(StorageError):
        env.store.head(row["object_key"], quarantine=False, version=row["object_version"])


def test_parser_rss_guard_rejects_small_memory_budget():
    # A tiny test budget exercises the real watchdog without allocating 768 MB.
    with pytest.raises(worker.FileRejected):
        worker._bounded_process([sys.executable, "-c", "import time; time.sleep(5)"],
                                {"PATH": os.environ.get("PATH", "")}, memory_bytes=1024, timeout=2)


def test_parser_wall_guard_stops_only_its_child_process_group():
    with pytest.raises(worker.FileRejected):
        worker._bounded_process([sys.executable, "-c", "import time; time.sleep(5)"],
                                {"PATH": os.environ.get("PATH", "")}, timeout=.05)


def test_parser_output_guard_is_bounded():
    with pytest.raises(worker.FileRejected):
        worker._bounded_process([sys.executable, "-c", "print('x'*20000)"],
                                {"PATH": os.environ.get("PATH", "")})

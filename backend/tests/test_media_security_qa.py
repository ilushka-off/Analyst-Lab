"""Independent media ACL and object-integrity checks.

Uses a separate PostgreSQL schema and newly generated asset UUIDs. The caller
must supply an explicitly isolated test database and real authenticated MinIO.
Existing accounts, lessons, assets and objects are never changed.
"""
from __future__ import annotations

import base64
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import secrets
from types import SimpleNamespace
import uuid

import boto3
from botocore.config import Config
from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import psycopg
from psycopg import sql
from psycopg.rows import dict_row
import pytest

from app.accounts.router import router as accounts_router
from app.accounts.service import hash_token
from app.core.config import Settings
from app.core.database import Database
from app.core.http import APIError, reply
from app.main import RequestBoundary

ROOT = Path(__file__).resolve().parents[1]
ORIGIN = "http://localhost:8080"
NOW = 1796467200000


class IsolatedDatabase:
    def __init__(self, url, schema):
        self.url, self.schema = url, schema

    @contextmanager
    def connect(self, cancelled=None, deadline=None):
        with psycopg.connect(self.url, autocommit=True, row_factory=dict_row,
                            options=f"-c search_path={self.schema} -c statement_timeout=15000 -c lock_timeout=5000") as connection:
            yield Database(connection, cancelled, deadline)


@pytest.fixture
def media_qa():
    from app.media.config import MediaSettings
    from app.media.storage import S3MediaStore
    from app.media.router import router as media_router
    from app.media.worker import process_next
    database_url = os.environ.get("ANALYST_TEST_DATABASE_URL") or os.environ.get("TEST_DATABASE_URL")
    if not database_url:
        pytest.fail("Media QA requires a separate TEST_DATABASE_URL")
    media_settings = MediaSettings.from_env()
    if not media_settings.enabled:
        pytest.fail("Media QA requires explicitly enabled real MinIO test settings")
    schema = "qa_media_" + uuid.uuid4().hex
    with psycopg.connect(database_url, autocommit=True) as conn:
        conn.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        conn.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
        for migration in sorted((ROOT / "migrations").glob("[0-9][0-9][0-9]_*.sql")):
            conn.execute(migration.read_text())
    database = IsolatedDatabase(database_url, schema)
    store = S3MediaStore(media_settings)
    client_s3 = boto3.client("s3", endpoint_url=media_settings.endpoint_internal,
        aws_access_key_id=media_settings.access_key, aws_secret_access_key=media_settings.secret_key,
        region_name=media_settings.region, config=Config(signature_version="s3v4", s3={"addressing_style": "path"}))
    app = FastAPI()
    settings = Settings(database_url=database_url, redis_url=os.environ.get("REDIS_URL", "redis://127.0.0.1:56379/0"), public_origin=ORIGIN)
    app.state.settings, app.state.database, app.state.media_store, app.state.clock = settings, database, store, lambda: NOW
    app.add_middleware(RequestBoundary, settings=settings)
    @app.exception_handler(APIError)
    async def api_error(_request, error):
        return reply({"error": error.message, **error.details}, error.status)
    app.include_router(accounts_router)
    app.include_router(media_router)
    users, cookies = {}, {}
    with database.connect() as db:
        for name, role in (("student", "student"), ("teacher", "teacher"), ("other_teacher", "teacher"), ("admin", "admin")):
            user_id, token = str(uuid.uuid4()), secrets.token_urlsafe(32)
            users[name] = {"id": user_id, "role": role}
            cookies[name] = "analyst_session=" + token
            db.run("INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(%s,%s,%s,'unused-by-session-tests',%s,0,%s,%s)", (user_id, name+"@media-qa.local", name, role, NOW, NOW))
            db.run("INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(%s,%s,0,%s,%s)", (hash_token(token), user_id, NOW, NOW+3600000))
        lessons = {}
        for name, published in (("published", 1), ("draft", 0)):
            lesson_id = str(uuid.uuid4()); lessons[name] = lesson_id
            db.run("INSERT INTO learning_lessons(id,owner_id,title,body,video_url,published,created_at,updated_at,last_mutation_id) VALUES(%s,%s,%s,'body','',%s,%s,%s,%s)", (lesson_id, users["teacher"]["id"], name, published, NOW, NOW, str(uuid.uuid4())))
    try:
        with TestClient(app, base_url=ORIGIN) as client:
            tokens = {name: client.post("/api/account/refresh", headers={"Origin": ORIGIN, "Cookie": cookie}).json()["accessToken"] for name, cookie in cookies.items()}
            yield SimpleNamespace(client=client, db=database, store=store, s3=client_s3, media_settings=media_settings,
                                  users=users, cookies=cookies, tokens=tokens, lessons=lessons,
                                  process=lambda: process_next(database, store, now=NOW))
    finally:
        # Only exact keys recorded by this test's schema are eligible for cleanup.
        with database.connect() as db:
            keys = db.all("SELECT id,upload_key,upload_version,object_key,object_version FROM media_assets")
        for row in keys:
            # HLS generations share only this test asset's opaque UUID prefix.
            # Remove exact QA-owned originals and rendition versions together.
            store.remove_verified_orphans(row["id"])
            for key, bucket in ((row["upload_key"], media_settings.bucket_quarantine), (row["object_key"], media_settings.bucket_media)):
                if not key: continue
                try:
                    listed = client_s3.list_object_versions(Bucket=bucket, Prefix=key)
                    versions = [{"Key": item["Key"], "VersionId": item["VersionId"]} for group in ("Versions", "DeleteMarkers") for item in listed.get(group, []) if item["Key"] == key]
                    if versions: client_s3.delete_objects(Bucket=bucket, Delete={"Objects": versions, "Quiet": True})
                except Exception:
                    # No broad delete fallback: a limited IAM role may lack version cleanup.
                    pass
        client_s3.close()
        store.close()
        with psycopg.connect(database_url, autocommit=True) as conn:
            conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


def headers(env, role=None, **extra):
    # ASGI tests simulate nginx's private server-side relay header. Browsers do
    # not know this token; a separate negative case accesses the API directly.
    relay = os.environ.get("MEDIA_RELAY_TOKEN")
    return {"Origin": ORIGIN, **({"Cookie": env.cookies[role], "Authorization": "Bearer " + env.tokens[role]} if role else {}),
            **({"X-Analyst-Media-Relay": relay} if relay else {}), **extra}


def initialize(env, content=b"Independent QA lesson notes\n", *, lesson="published", role="teacher", name="notes.txt", mime="text/plain", size=None):
    response = env.client.post("/api/media/uploads", json={"lessonId": env.lessons[lesson], "name": name, "size": len(content) if size is None else size, "mimeType": mime}, headers=headers(env, role))
    assert response.status_code == 201, response.text
    return response.json()


def transmit(env, upload, content, *, extra_fields=None):
    value = upload["upload"]
    fields = {**value["fields"], **(extra_fields or {})}
    response = httpx.post(value["url"], data=fields, files={"file": ("upload.bin", content, fields.get("Content-Type", "application/octet-stream"))}, timeout=15, follow_redirects=False)
    return response


def complete(env, upload, role="teacher"):
    return env.client.post("/api/media/uploads/"+upload["id"]+"/complete", json={}, headers=headers(env, role))


def ready(env, *, lesson="published", role="teacher", content=b"Independent QA lesson notes\n", name="notes.txt", mime="text/plain"):
    upload=initialize(env, content, lesson=lesson, role=role, name=name, mime=mime)
    assert transmit(env, upload, content).status_code in {200, 201, 204}
    response=complete(env, upload, role); assert response.status_code in {200, 202}, response.text
    env.process()
    with env.db.connect() as db:
        row=db.first("SELECT * FROM media_assets WHERE id=%s", (upload["id"],))
    assert row["status"]=="ready", row["error_code"]
    return upload, row


def test_acl_matrix_and_no_storage_credentials_in_student_dto(media_qa):
    env=media_qa; upload, row=ready(env)
    path="/api/media/lessons/"+env.lessons["published"]
    assert env.client.get(path).status_code==401
    assert env.client.get(path, headers=headers(env,"other_teacher")).status_code in {403,404}
    for role in ("teacher","admin","student"):
        result=env.client.get(path, headers=headers(env,role)); assert result.status_code==200
        asset=next(item for item in result.json()["assets"] if item["id"]==upload["id"])
        assert asset["status"]=="ready" and asset["contentUrl"]=="/api/media/"+upload["id"]+"/content"
        dumped=json.dumps(asset)
        for private in ("X-Amz", "upload_key", "upload_version", "object_key", "object_version", env.media_settings.secret_key, env.media_settings.bucket_media):
            assert private not in dumped
    denied=env.client.post("/api/media/uploads", json={"lessonId":env.lessons["published"],"name":"x.txt","size":1,"mimeType":"text/plain"}, headers=headers(env,"student"))
    assert denied.status_code==403


def test_draft_lesson_media_and_revoked_student_session_are_not_readable(media_qa):
    env=media_qa; upload,row=ready(env,lesson="draft")
    content="/api/media/"+upload["id"]+"/content"
    assert env.client.get("/api/media/lessons/"+env.lessons["draft"],headers=headers(env,"student")).status_code in {403,404}
    assert env.client.get(content,headers=headers(env,"student")).status_code in {403,404}
    assert env.client.head(content,headers=headers(env,"teacher")).status_code==200
    with env.db.connect() as db:
        db.run("UPDATE learning_lessons SET published=1 WHERE id=%s",(env.lessons["draft"],))
    assert env.client.head(content,headers=headers(env,"student")).status_code==200
    with env.db.connect() as db:
        db.run("DELETE FROM account_sessions WHERE user_id=%s",(env.users["student"]["id"],))
    assert env.client.head(content,headers=headers(env,"student")).status_code==401


@pytest.mark.parametrize("origin,site",[(None,None),("https://evil.invalid",None),(ORIGIN,"cross-site")])
def test_upload_creation_requires_same_origin(media_qa, origin, site):
    env=media_qa; supplied={"Cookie":env.cookies["teacher"]}
    if origin is not None:supplied["Origin"]=origin
    if site is not None:supplied["Sec-Fetch-Site"]=site
    response=env.client.post("/api/media/uploads",json={"lessonId":env.lessons["published"],"name":"x.txt","size":1,"mimeType":"text/plain"},headers=supplied)
    assert response.status_code==403
    with env.db.connect() as db:assert db.first("SELECT count(*) AS n FROM media_assets")["n"]==0


@pytest.mark.parametrize("name,mime,size",[("../escape.txt","text/plain",1),("bad\r\nX-Test:yes.txt","text/plain",1),("script.html","text/html",20),("image.svg","image/svg+xml",20),("macro.docm","application/vnd.ms-word.document.macroEnabled.12",20),("x.txt","text/plain",0),("x.txt","text/plain",True),("x.txt","text/plain",2**63)])
def test_invalid_names_types_and_sizes_never_create_asset(media_qa,name,mime,size):
    env=media_qa
    response=env.client.post("/api/media/uploads",json={"lessonId":env.lessons["published"],"name":name,"size":size,"mimeType":mime},headers=headers(env,"teacher"))
    assert response.status_code in {400,413}, response.text
    with env.db.connect() as db:assert db.first("SELECT count(*) AS n FROM media_assets")["n"]==0


def test_post_policy_binds_key_content_type_size_and_rejects_spoofing(media_qa):
    env=media_qa;upload=initialize(env,b"hello")
    fields=upload["upload"]["fields"]
    policy=json.loads(base64.b64decode(fields["policy"]))
    assert ["content-length-range",5,5] in policy["conditions"]
    key=fields["key"]
    assert key and "notes.txt" not in key
    assert any(condition=={"key":key} or condition==["eq","$key",key] for condition in policy["conditions"])
    assert any(condition=={"Content-Type":"text/plain"} or condition==["eq","$Content-Type","text/plain"] for condition in policy["conditions"])
    # This is an actual MinIO POST; no request is sent to unrelated storage.
    oversized=transmit(env,upload,b"too big")
    assert 400<=oversized.status_code<500
    wrongkey=transmit(env,upload,b"hello",extra_fields={"key":key+"-other"})
    assert 400<=wrongkey.status_code<500
    wrongtype=transmit(env,upload,b"hello",extra_fields={"Content-Type":"text/html"})
    assert 400<=wrongtype.status_code<500


def test_pending_content_private_buckets_and_invalid_pdf_are_rejected(media_qa):
    env=media_qa;content=b"%PDF-1.7\nthis is not a PDF document\n"
    upload=initialize(env,content,name="bad.pdf",mime="application/pdf")
    path="/api/media/"+upload["id"]+"/content"
    assert env.client.get(path,headers=headers(env,"student")).status_code in {404,409}
    assert transmit(env,upload,content).status_code in {200,201,204}
    assert complete(env,upload).status_code in {200,202}
    env.process()
    with env.db.connect() as db:row=db.first("SELECT * FROM media_assets WHERE id=%s",(upload["id"],))
    assert row["status"]=="rejected" and row["object_key"] is None
    assert env.client.get(path,headers=headers(env,"teacher")).status_code in {404,409}
    for bucket,key in ((env.media_settings.bucket_quarantine,row["upload_key"]),(env.media_settings.bucket_media,"does-not-exist")):
        url=env.media_settings.endpoint_public.rstrip('/')+'/'+bucket+'/'+key
        response=httpx.get(url,timeout=10,follow_redirects=False)
        assert response.status_code in {401,403}, response.status_code


def test_complete_is_idempotent_and_later_upload_cannot_replace_pinned_bytes(media_qa):
    env=media_qa;original=b"first-version!\n";replacement=b"other-version!\n";assert len(original)==len(replacement)
    upload=initialize(env,original)
    assert transmit(env,upload,original).status_code in {200,201,204}
    first=complete(env,upload);assert first.status_code in {200,202}
    with env.db.connect() as db:before=db.first("SELECT upload_version FROM media_assets WHERE id=%s",(upload["id"],))
    assert before["upload_version"]
    assert transmit(env,upload,replacement).status_code in {200,201,204}
    second=complete(env,upload);assert second.status_code in {200,202}
    with env.db.connect() as db:
        assert db.first("SELECT count(*) AS n FROM media_jobs WHERE asset_id=%s",(upload["id"],))["n"]==1
        assert db.first("SELECT upload_version FROM media_assets WHERE id=%s",(upload["id"],))["upload_version"]==before["upload_version"]
    env.process()
    with env.db.connect() as db:row=db.first("SELECT * FROM media_assets WHERE id=%s",(upload["id"],))
    assert row["status"]=="ready"
    result=env.s3.get_object(Bucket=env.media_settings.bucket_media,Key=row["object_key"],VersionId=row["object_version"])
    try:assert result["Body"].read()==original
    finally:result["Body"].close()
    assert row["sha256"]==hashlib.sha256(original).hexdigest()


def test_revoked_teacher_cannot_finish_or_delete_and_delete_revokes_student_read(media_qa):
    env=media_qa;upload=initialize(env)
    assert transmit(env,upload,b"Independent QA lesson notes\n").status_code in {200,201,204}
    role=env.client.patch("/api/account/users/"+env.users["teacher"]["id"],json={"role":"student"},headers=headers(env,"admin"));assert role.status_code==200
    assert complete(env,upload).status_code in {401,403}
    assert env.client.delete("/api/media/"+upload["id"],headers=headers(env,"teacher")).status_code in {401,403}
    # Admin can cancel the already uploaded pending file, and it cannot be read.
    deleted=env.client.delete("/api/media/"+upload["id"],headers=headers(env,"admin"));assert deleted.status_code in {200,204}
    assert env.client.get("/api/media/"+upload["id"]+"/content",headers=headers(env,"student")).status_code==404


def test_deleted_ready_asset_cannot_reappear_from_reclaimed_job(media_qa):
    env=media_qa;upload,row=ready(env)
    path="/api/media/"+upload["id"]+"/content"
    assert env.client.head(path,headers=headers(env,"student")).status_code==200
    assert env.client.delete("/api/media/"+upload["id"],headers=headers(env,"teacher")).status_code in {200,204}
    assert env.client.head(path,headers=headers(env,"student")).status_code==404
    with env.db.connect() as db:
        db.run("UPDATE media_jobs SET status='processing',lease_until=%s,lease_token=%s WHERE asset_id=%s",(NOW-1,str(uuid.uuid4()),upload["id"]))
    env.process()
    with env.db.connect() as db:assert db.first("SELECT status FROM media_assets WHERE id=%s",(upload["id"],))["status"]=="deleted"
    assert env.client.get(path,headers=headers(env,"student")).status_code==404


def test_expired_worker_lease_can_resume_without_duplicate_job(media_qa):
    env=media_qa;content=b"Independent QA lesson notes\n";upload=initialize(env,content)
    assert transmit(env,upload,content).status_code in {200,201,204}
    assert complete(env,upload).status_code in {200,202}
    with env.db.connect() as db:
        db.run("UPDATE media_jobs SET status='processing',attempts=1,lease_until=%s,lease_token=%s WHERE asset_id=%s",(NOW-1,str(uuid.uuid4()),upload["id"]))
    env.process()
    with env.db.connect() as db:
        assert db.first("SELECT status FROM media_assets WHERE id=%s",(upload["id"],))["status"]=="ready"
        job=db.first("SELECT status,attempts FROM media_jobs WHERE asset_id=%s",(upload["id"],))
        assert job["status"]=="succeeded" and job["attempts"]==2


def test_unsafe_ranges_are_rejected_before_delivery_and_headers_are_private(media_qa):
    env=media_qa;upload,row=ready(env)
    path="/api/media/"+upload["id"]+"/content"
    for value in ("bytes=999999-", "bytes=-0", "bytes=0-1,4-5", "bytes=", "bytes=5-1", "garbage"):
        response=env.client.get(path,headers=headers(env,"student",Range=value))
        assert response.status_code==416,value
        assert response.headers["content-range"]=="bytes */"+str(row["verified_size"])
    response=env.client.head(path,headers=headers(env,"student"))
    assert response.status_code==200 and response.content==b""
    assert response.headers["content-type"]=="text/plain"
    assert response.headers["cache-control"]=="private, no-store"
    assert response.headers["x-content-type-options"]=="nosniff"
    assert "sandbox" in response.headers["content-security-policy"]
    assert "location" not in response.headers


def test_sql_like_filename_is_data_and_cannot_change_schema_or_headers(media_qa):
    env=media_qa;name="x'); DROP TABLE account_users; --.txt";body=b"<script>alert('plain text')</script>\n"
    upload=initialize(env,body,name=name)
    assert transmit(env,upload,body).status_code in {200,201,204}
    assert complete(env,upload).status_code in {200,202}
    env.process()
    with env.db.connect() as db:
        assert db.first("SELECT count(*) AS n FROM account_users")["n"]==4
        assert db.first("SELECT name FROM media_assets WHERE id=%s",(upload["id"],))["name"]==name
    response=env.client.get("/api/media/"+upload["id"]+"/content",headers=headers(env,"student"))
    assert response.status_code==200
    assert response.headers["content-type"]=="text/plain"
    assert "filename*=UTF-8''" in response.headers["content-disposition"]
    assert "\r" not in response.headers["content-disposition"] and "\n" not in response.headers["content-disposition"]
    assert env.client.get("/api/media/'%20OR%201=1--/content",headers=headers(env,"student")).status_code==404


def test_role_revocation_between_complete_and_worker_prevents_publication(media_qa):
    env=media_qa;body=b"Independent QA lesson notes\n";upload=initialize(env,body)
    assert transmit(env,upload,body).status_code in {200,201,204}
    assert complete(env,upload).status_code in {200,202}
    changed=env.client.patch("/api/account/users/"+env.users["teacher"]["id"],json={"role":"student"},headers=headers(env,"admin"))
    assert changed.status_code==200
    env.process()
    with env.db.connect() as db:row=db.first("SELECT status,object_key,error_code FROM media_assets WHERE id=%s",(upload["id"],))
    assert row["status"]=="rejected" and row["object_key"] is None and row["error_code"]=="access_revoked"
    assert env.client.get("/api/media/"+upload["id"]+"/content",headers=headers(env,"student")).status_code==404


def test_stale_worker_cannot_overwrite_result_of_reclaimed_lease(media_qa, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    import threading
    from app.media.storage import S3MediaStore
    from app.media.worker import process_next
    env=media_qa;body=b"Independent QA lesson notes\n";upload=initialize(env,body)
    assert transmit(env,upload,body).status_code in {200,201,204}
    assert complete(env,upload).status_code in {200,202}
    copied=threading.Event();release=threading.Event();first={}
    original=env.store.upload_verified
    def pause_after_copy(path,key,*args,**kwargs):
        version=original(path,key,*args,**kwargs)
        first.update(key=key,version=version);copied.set()
        assert release.wait(15),"QA worker was not released"
        return version
    monkeypatch.setattr(env.store,"upload_verified",pause_after_copy)
    second_store=S3MediaStore(env.media_settings)
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            first_worker=pool.submit(env.process)
            try:
                assert copied.wait(15),"QA worker did not reach copied state"
                with env.db.connect() as db:db.run("UPDATE media_jobs SET lease_until=%s WHERE asset_id=%s",(NOW-1,upload["id"]))
                assert process_next(env.db,second_store,now=NOW)
            finally:release.set()
            assert first_worker.result(timeout=15)
        with env.db.connect() as db:
            row=db.first("SELECT status,object_key FROM media_assets WHERE id=%s",(upload["id"],))
            job=db.first("SELECT status,attempts FROM media_jobs WHERE asset_id=%s",(upload["id"],))
        assert row["status"]=="ready" and row["object_key"]!=first["key"]
        assert job["status"]=="succeeded" and job["attempts"]==2
    finally:
        release.set()
        if first:
            env.store.delete_object(first["key"],version=first["version"])
        second_store.close()


def test_valid_pdf_is_published_but_active_and_encrypted_pdf_are_rejected(media_qa):
    from io import BytesIO
    from pypdf import PdfWriter
    from pypdf.generic import DictionaryObject, NameObject, TextStringObject
    env=media_qa
    def document(mode):
        writer=PdfWriter();writer.add_blank_page(width=612,height=792)
        if mode=="active":
            writer.root_object[NameObject("/OpenAction")]=DictionaryObject({NameObject("/S"):NameObject("/JavaScript"),NameObject("/JS"):TextStringObject("app.alert('not permitted');")})
        if mode=="encrypted":writer.encrypt("QA-private-password")
        output=BytesIO();writer.write(output);return output.getvalue()
    upload,row=ready(env,content=document("plain"),name="lesson.pdf",mime="application/pdf")
    assert row["status"]=="ready" and row["mime_type"]=="application/pdf"
    for mode,code in (("active","active_pdf"),("encrypted","encrypted_pdf")):
        body=document(mode);created=initialize(env,body,name=mode+".pdf",mime="application/pdf")
        assert transmit(env,created,body).status_code in {200,201,204}
        assert complete(env,created).status_code in {200,202}
        env.process()
        with env.db.connect() as db:rejected=db.first("SELECT status,error_code,object_key FROM media_assets WHERE id=%s",(created["id"],))
        accepted_codes={code,"scan_encrypted"} if mode=="encrypted" else {code}
        assert rejected["status"]=="rejected" and rejected["error_code"] in accepted_codes and rejected["object_key"] is None


def test_direct_api_never_reveals_read_signature_without_private_proxy_token(media_qa):
    env=media_qa;upload,row=ready(env)
    path="/api/media/"+upload["id"]+"/content"
    no_proxy={"Origin":ORIGIN,"Cookie":env.cookies["student"]}
    for supplied in (no_proxy,{**no_proxy,"X-Analyst-Media-Relay":"x"*43},
                     list(headers(env,"student").items())+[("X-Analyst-Media-Relay",os.environ["MEDIA_RELAY_TOKEN"])]):
        response=env.client.get(path,headers=supplied)
        assert response.status_code==404
        assert "x-accel-redirect" not in response.headers
        assert "X-Amz" not in response.text and "location" not in response.headers
    assert env.client.get(path,headers=headers(env,"student")).status_code==200

"""Independent security/availability regressions against real PostgreSQL and Redis.

Every test owns a random schema and Redis prefix. Runtime and migrated user data
are never modified. The application is mounted through its real factory/pool.
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import secrets
from types import SimpleNamespace
import time
import uuid

from fastapi import Request
from fastapi.testclient import TestClient
import psycopg
from psycopg import sql
import pytest
import redis

import app.main as application
from app.accounts.service import hash_password, hash_token
from app.core.catalog import get_rubric
from app.core.config import Settings
from app.core.schema import migrations
from app.core.database import Database, DatabasePool, get_db
from app.core.http import APIError, reply, verified_client_ip

ROOT = Path(__file__).resolve().parents[1]
ORIGIN = "http://localhost:8080"
NOW = 1796467200000


@lru_cache(maxsize=1)
def password_hash():
    return hash_password("Independent-QA-only_2026!")


@pytest.fixture
def secure_env(monkeypatch):
    database_url = os.environ.get("ANALYST_TEST_DATABASE_URL") or os.environ.get("TEST_DATABASE_URL")
    redis_url = os.environ.get("REDIS_URL")
    if not database_url or not redis_url:
        pytest.fail("Real PostgreSQL and authenticated Redis URLs are required for independent QA")
    schema = "qa_security_" + uuid.uuid4().hex
    with psycopg.connect(database_url, autocommit=True) as conn:
        conn.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        conn.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
        conn.execute("CREATE TABLE schema_migrations(version TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at BIGINT NOT NULL)")
        for version, checksum, path in migrations():
            conn.execute(path.read_text())
            conn.execute("INSERT INTO schema_migrations(version,checksum,applied_at) VALUES(%s,%s,%s)",
                         (version,checksum,NOW))

    class SchemaPool(DatabasePool):
        @contextmanager
        def connect(self, cancelled=None, deadline=None):
            with super().connect(cancelled, deadline) as db:
                db.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
                yield db

    monkeypatch.setattr(application, "DatabasePool", SchemaPool)
    settings = Settings(database_url=database_url, redis_url=redis_url,
                        public_origin=ORIGIN, trust_proxy="",
                        redis_prefix="analyst:qa:" + schema + ":",
                        pool_min_size=1, pool_max_size=1)
    app = application.create_app(settings, clock=lambda: NOW)
    users, cookies = {}, {}
    original_cache = None
    try:
        with TestClient(app, base_url=ORIGIN, client=("203.0.113.70", 60000)) as client:
            original_cache = app.state.catalog.redis
            with app.state.database.connect() as db:
                for role in ("student", "teacher", "admin"):
                    user_id, token = str(uuid.uuid4()), secrets.token_urlsafe(32)
                    users[role] = {"id": user_id, "email": role + "@security-qa.local", "name": role, "role": role}
                    cookies[role] = "analyst_session=" + token
                    db.run("INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,0,%s,%s)",
                           (user_id, users[role]["email"], role, password_hash(), role, NOW, NOW))
                    db.run("INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(%s,%s,0,%s,%s)",
                           (hash_token(token), user_id, NOW, NOW + 1000000))
            tokens = {name: client.post("/api/account/refresh", headers={"Origin": ORIGIN, "Cookie": cookie}).json()["accessToken"] for name, cookie in cookies.items()}
            yield SimpleNamespace(app=app, client=client, users=users, cookies=cookies, tokens=tokens,
                                  database=app.state.database, catalog=app.state.catalog,
                                  settings=settings, schema=schema)
            app.state.catalog.redis = original_cache
    finally:
        if original_cache is not None:
            original_cache.close()
        cache = redis.Redis.from_url(redis_url, decode_responses=True)
        try:
            for key in cache.scan_iter(match=settings.redis_prefix + "*"):
                cache.delete(key)
        finally:
            cache.close()
        with psycopg.connect(database_url, autocommit=True) as conn:
            conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


def headers(env, role=None, **extra):
    return {"Origin": ORIGIN, **({"Cookie": env.cookies[role], "Authorization": "Bearer " + env.tokens[role]} if role else {}), **extra}


def create_interview(env):
    value = {"config": {"title": "Independent QA", "domainId": "bookstore", "stages": [
        {"id": "one", "lab": "debug", "exerciseId": "debug-bookstore-middle", "level": "middle",
         "title": "Расследование", "description": "Найдите причину сбоя", "minutes": 1}]}}
    response = env.client.post("/api/interviews", json=value, headers=headers(env, "teacher"))
    assert response.status_code == 201, response.text
    return response.json()


def test_forged_forwarding_headers_do_not_split_login_rate_buckets(secure_env):
    env = secure_env
    for index in range(10):
        response = env.client.post("/api/account/login",
            json={"email": "student@security-qa.local", "password": "wrong"},
            headers=headers(env, **{"X-Forwarded-For": f"198.51.100.{index + 1}", "CF-Connecting-IP": f"192.0.2.{index + 1}"}))
        assert response.status_code == 401
    assert env.client.post("/api/account/login",
        json={"email": "student@security-qa.local", "password": "wrong"},
        headers=headers(env, **{"X-Forwarded-For": "198.51.100.250"})).status_code == 429
    with env.database.connect() as db:
        records = db.all("SELECT hits FROM account_rate_limits WHERE id=%s", ("login-ip:" + hash_token("203.0.113.70"),))
        assert len(records) == 1 and records[0]["hits"] == 11


def test_trusted_proxy_chain_and_invalid_addresses_fail_closed():
    assert verified_client_ip("203.0.113.70", "192.0.2.1", "loopback") == "203.0.113.70"
    assert verified_client_ip("127.0.0.1", "192.0.2.1", "loopback") == "192.0.2.1"
    assert verified_client_ip("::ffff:127.0.0.1", "192.0.2.1", "loopback") == "192.0.2.1"
    for value in ("192.0.2.1, 203.0.113.1", "garbage", ""):
        with pytest.raises(APIError) as error:
            verified_client_ip("127.0.0.1", value, "loopback")
        assert error.value.status == 400


@pytest.mark.parametrize("origin,fetch_site", [(None,None),("https://evil.invalid",None),(ORIGIN,"cross-site")])
def test_unsafe_cookie_requests_require_exact_origin(secure_env, origin, fetch_site):
    env = secure_env
    supplied = {"Cookie": env.cookies["teacher"], "Authorization": "Bearer " + env.tokens["teacher"]}
    if origin is not None:
        supplied["Origin"] = origin
    if fetch_site is not None:
        supplied["Sec-Fetch-Site"] = fetch_site
    response = env.client.post("/api/learning/lessons", json={"title": "must not save", "body": "x", "homework": []}, headers=supplied)
    assert response.status_code == 403
    with env.database.connect() as db:
        assert db.first("SELECT count(*) AS n FROM learning_lessons")["n"] == 0


def test_sql_injection_remains_data_and_cannot_authenticate_or_change_schema(secure_env):
    env = secure_env
    response = env.client.post("/api/account/login", json={"email": "x'/**/OR/**/1=1--@qa.local", "password": "wrong"}, headers=headers(env))
    assert response.status_code == 401
    payload = {"email": "injection@qa.local", "name": "x'); DROP TABLE account_users; --", "password": "Independent-QA-only_2026!"}
    created = env.client.post("/api/account/register", json=payload, headers=headers(env))
    assert created.status_code == 201 and created.json()["user"]["name"] == payload["name"]
    with env.database.connect() as db:
        assert db.first("SELECT count(*) AS n FROM account_users")["n"] == 4
        row = db.first("SELECT role FROM account_users WHERE email=%s", (payload["email"],))
        assert row["role"] == "student"
    assert env.client.patch("/api/account/users/' OR 1=1--", json={"role":"admin"}, headers=headers(env,"admin")).status_code == 404


@pytest.mark.parametrize("raw,status", [(b'{"email":NaN}',400),(b'{"email":1e9999}',400),(b'\xff',400),
                                       (b'{"email":"\\ud800"}',400),(b'[]',400),(b'{"x":"'+b'x'*8200+b'"}',413)])
def test_malformed_and_oversized_account_json_never_writes(secure_env, raw, status):
    env = secure_env
    response = env.client.post("/api/account/register", content=raw, headers=headers(env, **{"Content-Type":"application/json"}))
    assert response.status_code == status
    assert response.headers["cache-control"] == "private, no-store"
    assert "etag" not in response.headers
    with env.database.connect() as db:
        assert db.first("SELECT count(*) AS n FROM account_users")["n"] == 3


def test_proto_depth_and_artifact_byte_limits_preserve_revision(secure_env):
    env, room = secure_env, create_interview(secure_env)
    authorization = headers(env, Authorization="Bearer " + room["candidateToken"])
    path = "/api/interviews/" + room["id"]
    started = env.client.put(path, json={"action":"start","stageId":"one","revision":0,"mutationId":str(uuid.uuid4())}, headers=authorization)
    assert started.status_code == 200
    nested = {}
    for _ in range(28):
        nested = {"nested":nested}
    for artifact, expected in [({"__proto__":{"admin":True}},400),(nested,400),({"source":"漢"*90000},413)]:
        result = env.client.put(path, json={"action":"save","stageId":"one","revision":1,"mutationId":str(uuid.uuid4()),"artifact":artifact}, headers=authorization)
        assert result.status_code == expected, result.text
    loaded = env.client.get(path, headers=authorization).json()
    assert loaded["revision"] == 1 and loaded["state"]["stages"]["one"]["artifact"] is None


def test_redis_stores_catalog_only_and_returns_independent_copies(secure_env):
    env = secure_env
    before = env.catalog.hits
    original = get_rubric("debug","bookstore","debug-bookstore-middle","middle")
    original["qa_mutated"] = "must not enter cache"
    another = get_rubric("debug","bookstore","debug-bookstore-middle","middle")
    assert "qa_mutated" not in another and env.catalog.hits > before
    keys = list(env.catalog.redis.scan_iter(match=env.catalog.prefix + "*"))
    assert keys and all(env.catalog.redis.ttl(key) in range(1,601) for key in keys)
    for key in keys:
        assert any(token in key for token in (":exercise:",":rubric:",":materials:"))
        value = env.catalog.redis.get(key)
        assert "password_hash" not in value and "token_hash" not in value and "Independent-QA" not in value


def test_redis_application_credentials_are_namespace_limited(secure_env):
    cache=secure_env.catalog.redis
    with pytest.raises(redis.ResponseError):
        cache.get("outside-analyst-namespace")
    # Read-only command: failure proves the app cannot change Redis server config.
    with pytest.raises(redis.ResponseError):
        cache.config_get("protected-mode")


def test_schema_ledger_mismatch_is_rejected_by_real_pool(secure_env):
    env=secure_env
    env.database.verify_schema()
    with env.database.connect() as db:
        db.run("UPDATE schema_migrations SET checksum=%s",("0"*64,))
    with pytest.raises(RuntimeError,match="schema version"):
        env.database.verify_schema()


def test_redis_failure_does_not_break_owned_progress_or_cache_revoked_identity(secure_env):
    env = secure_env
    original = env.catalog.redis
    class Unavailable:
        def get(self,*_args,**_kwargs): raise redis.ConnectionError("QA simulated unavailable cache")
        def set(self,*_args,**_kwargs): raise redis.ConnectionError("QA simulated unavailable cache")
        def ping(self): raise redis.ConnectionError("QA simulated unavailable cache")
        def close(self): pass
    env.catalog.redis = Unavailable()
    try:
        created = env.client.post("/api/learning/practice", json={"lab":"debug","domainId":"bookstore","level":"middle"}, headers=headers(env,"student"))
        assert created.status_code == 201, created.text
        path = "/api/interviews/" + created.json()["id"]
        assert env.client.put(path, json={"action":"start","stageId":"work","revision":0,"mutationId":str(uuid.uuid4())}, headers=headers(env,"student")).status_code == 200
        text = "Сохранено в PostgreSQL во время отказа Redis"
        saved = env.client.put(path, json={"action":"save","stageId":"work","revision":1,"mutationId":str(uuid.uuid4()),"artifact":{"source":text}}, headers=headers(env,"student"))
        assert saved.status_code == 200, saved.text
        assert env.client.get("/healthz").json()["cache"] == "fallback"
    finally:
        env.catalog.redis = original
    assert env.client.get(path, headers=headers(env,"student")).json()["state"]["stages"]["work"]["artifact"]["source"] == text
    with env.database.connect() as db:
        db.run("UPDATE account_users SET role='student',auth_version=auth_version+1 WHERE id=%s",(env.users["teacher"]["id"],))
    assert env.client.get("/api/account/me",headers=headers(env,"teacher")).status_code == 401
    blocked = env.client.post("/api/interviews",json={"config":{}},headers=headers(env,"teacher"))
    assert blocked.status_code == 401 and env.catalog.failures > 0


def test_candidate_and_revoked_observer_cannot_retrieve_private_criteria(secure_env):
    env, room = secure_env, create_interview(secure_env)
    path = "/api/interviews/" + room["id"]
    observer = headers(env,"teacher",**{"X-Interview-Access":room["observerToken"]})
    assert env.client.get(path,headers=observer).json()["rubrics"]["one"]
    candidate = env.client.get(path,headers=headers(env,Authorization="Bearer "+room["candidateToken"]))
    assert candidate.status_code == 200 and not {"rubrics","materials","assessment"} & candidate.json().keys()
    with env.database.connect() as db:
        db.run("DELETE FROM account_sessions WHERE user_id=%s",(env.users["teacher"]["id"],))
    for method,suffix in [("GET",""),("POST","/presence")]:
        response = env.client.request(method,path+suffix,headers=observer,**({"json":{}} if method=="POST" else {}))
        assert response.status_code == 401 and not {"rubrics","materials","assessment","state"} & response.json().keys()


@pytest.mark.parametrize("kind",["interviews","live"])
def test_global_creation_limit_remains_atomic_for_independent_peers(secure_env, monkeypatch, kind):
    env=secure_env
    is_interview=kind=="interviews"
    endpoint="/api/interviews" if is_interview else "/api/live/rooms"
    table="interview_sessions" if is_interview else "live_rooms"
    def payload():
        if is_interview:
            return {"config":{"domainId":"bookstore","stages":[{"id":"one","lab":"debug","title":"QA","description":"QA","minutes":1}]}}
        return {"lab":"er","taskPayload":{"version":1,"kind":"task","task":{"id":"qa","title":"QA","description":"QA","duration":20,"domainId":"bookstore"}}}
    response=env.client.post(endpoint,json=payload(),headers=headers(env,"teacher"))
    assert response.status_code==201,response.text
    existing=response.json()
    with env.database.connect() as db:
        if is_interview:
            db.run("""INSERT INTO interview_sessions
          (id,config_json,state_json,assessment_json,mutation_log_json,candidate_hash,observer_hash,created_at,expires_at,report_expires_at,updated_at)
          SELECT gen_random_uuid()::text,config_json,state_json,assessment_json,mutation_log_json,candidate_hash,observer_hash,created_at,expires_at,report_expires_at,updated_at
          FROM interview_sessions CROSS JOIN generate_series(1,1998) WHERE id=%s""",(existing["id"],))
        else:
            db.run("""INSERT INTO live_rooms
          (id,lab,task_json,candidate_hash,observer_hash,created_at,expires_at,updated_at)
          SELECT gen_random_uuid()::text,lab,task_json,candidate_hash,observer_hash,created_at,expires_at,updated_at
          FROM live_rooms CROSS JOIN generate_series(1,1998) WHERE id=%s""",(existing["id"],))
        assert db.first(f"SELECT count(*) AS n FROM {table}")["n"]==1999
    env.database.pool.resize(1,4)
    import app.interviews.service as interviews
    import app.live.service as live
    module=interviews if is_interview else live
    # Distinct verified peer values exercise the global cap independently of
    # the separate per-IP quota. No production trust behavior is patched.
    monkeypatch.setattr(module,"client_ip",lambda request:request.headers["x-qa-peer"])
    first=Database.first
    def widen_race(self,statement,params=()):
        result=first(self,statement,params)
        expected="SELECT COUNT(*) AS count FROM interview_sessions WHERE report_expires_at>%s" if is_interview else "SELECT COUNT(*) AS count FROM live_rooms WHERE expires_at>%s"
        if isinstance(statement,str) and statement==expected:
            time.sleep(0.15)
        return result
    monkeypatch.setattr(Database,"first",widen_race)
    def create(peer):
        return env.client.post(endpoint,json=payload(),headers=headers(env,"teacher",**{"X-QA-Peer":peer})).status_code
    with ThreadPoolExecutor(max_workers=2) as pool:
        results=list(pool.map(create,["198.51.100.1","198.51.100.2"]))
    assert sorted(results)==[201,429],results
    with env.database.connect() as db:
        assert db.first(f"SELECT count(*) AS n FROM {table}")["n"]==2000


def test_timeout_rolls_back_an_in_progress_postgresql_transaction(secure_env):
    env = secure_env
    # The route shares the production request boundary and Database transaction
    # guard; a write before the deadline must roll back if work finishes later.
    middleware = next(item for item in env.app.user_middleware if item.cls is application.RequestBoundary)
    middleware.kwargs["settings"] = replace(env.settings,request_timeout_seconds=0.03)
    env.app.middleware_stack = None
    @env.app.post("/qa-timeout")
    def delayed(request:Request):
        with get_db(request) as db:
            with db.transaction():
                db.run("INSERT INTO account_rate_limits(id,hits,expires_at) VALUES('qa-timeout',1,%s)",(NOW+10000,))
                time.sleep(0.08)
        return reply({"saved":True})
    # The catch-all route was registered before this QA route. Move only this
    # isolated test's route before the catch-all, leaving application code intact.
    env.app.router.routes.insert(0,env.app.router.routes.pop())
    response = env.client.post("/qa-timeout",json={},headers=headers(env))
    assert response.status_code == 408, response.text
    time.sleep(0.1)
    with env.database.connect() as db:
        assert db.first("SELECT id FROM account_rate_limits WHERE id='qa-timeout'") is None


def test_cancel_of_returned_connection_cannot_abort_a_later_borrower(secure_env):
    env = secure_env
    with env.database.connect() as first:
        old_handle = first
        pid = first.first("SELECT pg_backend_pid() AS pid")["pid"]
    with env.database.connect() as second:
        assert second.first("SELECT pg_backend_pid() AS pid")["pid"] == pid
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(second.first,"SELECT pg_sleep(0.08), 1 AS preserved")
            time.sleep(0.02)
            old_handle.cancel()
            assert future.result(timeout=2)["preserved"] == 1


def test_chunked_and_stalled_bodies_are_bounded_before_router():
    async def exercise(messages, *, stalled=False):
        called, sent = [],[]
        async def handler(_scope,_receive,_send): called.append(True)
        settings=Settings(database_url="postgresql://localhost/unused",redis_url="redis://localhost/0",body_timeout_seconds=0.01)
        boundary=application.RequestBoundary(handler,settings)
        scope={"type":"http","method":"POST","path":"/api/account/register","headers":[],"client":("203.0.113.1",1),"state":{}}
        iterator=iter(messages)
        async def receive():
            if stalled:
                await asyncio.sleep(0.04)
            return next(iterator)
        async def send(value): sent.append(value)
        await boundary(scope,receive,send)
        return called,next(item["status"] for item in sent if item["type"]=="http.response.start")
    called,status=asyncio.run(exercise([{"type":"http.request","body":b'x'*400000,"more_body":True},{"type":"http.request","body":b'x'*300000,"more_body":False}]))
    assert not called and status==413
    called,status=asyncio.run(exercise([{"type":"http.request","body":b'{}',"more_body":False}],stalled=True))
    assert not called and status==408

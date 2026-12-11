"""Real PostgreSQL integration checks for account and learning compatibility.

Each test creates and drops its own random schema. Existing application tables
are never changed; a PostgreSQL test URL is required rather than silently skipped.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import secrets
from types import SimpleNamespace
import uuid

import psycopg
from psycopg import sql
from psycopg.rows import dict_row
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.accounts.router import router as accounts_router
from app.accounts.service import hash_password, hash_token, verify_password
from app.core.catalog import initialize_catalog
from app.core.config import Settings
from app.core.database import Database
from app.core.http import APIError, reply
from app.learning.router import router as learning_router
from app.main import RequestBoundary

NOW = 1796467200000
ORIGIN = "http://localhost:8080"
PASSWORD = "Account-QA-only_2026!"
ROOT = Path(__file__).resolve().parents[1]


@lru_cache(maxsize=1)
def password_hash():
    return hash_password(PASSWORD)


class TestDatabase:
    __test__ = False

    def __init__(self, url, schema):
        self.url, self.schema = url, schema

    @contextmanager
    def connect(self, cancelled=None, deadline=None):
        with psycopg.connect(self.url, autocommit=True, row_factory=dict_row,
                            options=f"-c search_path={self.schema} -c statement_timeout=10000 -c lock_timeout=5000") as connection:
            yield Database(connection, cancelled, deadline)


@pytest.fixture
def env():
    url = os.environ.get("ANALYST_TEST_DATABASE_URL") or os.environ.get("TEST_DATABASE_URL")
    if not url:
        pytest.fail("Set ANALYST_TEST_DATABASE_URL to run real PostgreSQL integration tests")
    schema = "qa_accounts_" + uuid.uuid4().hex
    with psycopg.connect(url, autocommit=True) as connection:
        connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        connection.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
        for migration in sorted((ROOT / "migrations").glob("[0-9][0-9][0-9]_*.sql")):
            connection.execute(migration.read_text())
    database = TestDatabase(url, schema)
    settings = Settings(database_url=url, redis_url=os.environ.get("REDIS_URL", "redis://127.0.0.1:56379/0"),
                        public_origin=ORIGIN, redis_prefix="analyst:qa:" + schema + ":")
    app = FastAPI()
    app.state.settings, app.state.database, app.state.clock = settings, database, lambda: NOW
    catalog = initialize_catalog(settings)
    app.state.catalog = catalog
    app.add_middleware(RequestBoundary, settings=settings)

    @app.exception_handler(APIError)
    async def api_error(_request, error):
        return reply({"error": error.message, **error.details}, error.status)

    app.include_router(accounts_router)
    app.include_router(learning_router)
    from app.interviews.router import router as interview_router
    app.include_router(interview_router)
    users, cookies = {}, {}
    with database.connect() as db:
        for role in ("student", "teacher", "admin"):
            user_id, token = str(uuid.uuid4()), secrets.token_urlsafe(32)
            users[role] = {"id": user_id, "email": role + "@qa.local", "name": role, "role": role}
            cookies[role] = "analyst_session=" + token
            db.run("INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,0,%s,%s)", (user_id, users[role]["email"], role, password_hash(), role, NOW, NOW))
            db.run("INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(%s,%s,0,%s,%s)", (hash_token(token), user_id, NOW, NOW + 1000000))
    try:
        with TestClient(app, base_url=ORIGIN, raise_server_exceptions=True) as client:
            tokens = {name: client.post("/api/account/refresh", headers={"Origin": ORIGIN, "Cookie": cookie}).json()["accessToken"] for name, cookie in cookies.items()}
            yield SimpleNamespace(client=client, db=database, users=users, cookies=cookies, tokens=tokens, app=app, catalog=catalog)
    finally:
        catalog.close()
        with psycopg.connect(url, autocommit=True) as connection:
            connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


def headers(env, role=None, **extra):
    return {"Origin": ORIGIN, **({"Cookie": env.cookies[role], "Authorization": "Bearer " + env.tokens[role]} if role else {}), **extra}


def test_existing_node_scrypt_credential_is_accepted():
    # Generated once with the pinned @noble/hashes Node implementation, not Python.
    stored = "scrypt$16384$8$5$000102030405060708090a0b0c0d0e0f$f5277b7aa9bc21aae2741d13f92a20f80d4c00eab9665cf12b2de6ed4fdff2d0"
    assert verify_password("Legacy-учётка-2026!", stored)
    assert not verify_password("Legacy-учётка-2026?", stored)


def test_imported_session_shared_access_exact_expiry_and_duplicate_cookie(env):
    client = env.client
    response = client.get("/api/account/me", headers=headers(env, "student"))
    assert response.status_code == 200 and response.json() == {"user": env.users["student"]}
    assert response.headers["cache-control"] == "private, no-store"
    assert client.get("/api/learning", headers=headers(env, "student")).status_code == 200
    assert client.get("/api/account/lab-access", headers=headers(env, "student")).status_code == 204
    with env.db.connect() as db:
        db.run("UPDATE account_sessions SET expires_at=%s WHERE user_id=%s", (NOW, env.users["student"]["id"]))
    assert client.get("/api/account/me", headers=headers(env, "student")).status_code == 401
    anonymous = client.get("/api/account/lab-access", headers={"X-Original-Uri": "/sql.html?domain=booking&dialect=postgres"})
    assert anonymous.status_code == 401
    assert anonymous.headers["x-lab-login"] == "/learning?returnTo=%2Fsql.html%3Fdomain%3Dbooking%26dialect%3Dpostgres"
    duplicate = env.cookies["teacher"] + "; " + env.cookies["admin"]
    assert client.post("/api/account/refresh", headers={"Origin": ORIGIN, "Cookie": duplicate}).status_code == 401


def test_login_preserves_password_hash_rotates_cookie_and_rejects_bad_origin(env):
    with env.db.connect() as db:
        before = db.first("SELECT password_hash FROM account_users WHERE id=%s", (env.users["student"]["id"],))["password_hash"]
    rejected = env.client.post("/api/account/login", json={"email": "student@qa.local", "password": PASSWORD}, headers={"Origin": "https://evil.invalid"})
    assert rejected.status_code == 403
    response = env.client.post("/api/account/login", json={"email": "STUDENT@qa.local", "password": PASSWORD}, headers=headers(env, "student"))
    assert response.status_code == 200 and response.json()["user"] == env.users["student"]
    cookie = response.headers["set-cookie"]
    assert "HttpOnly" in cookie and "SameSite=Lax" in cookie and "Max-Age=604800" in cookie
    assert env.client.get("/api/account/me", headers=headers(env, "student")).status_code == 401, "previous parent and its access were revoked"
    with env.db.connect() as db:
        assert db.first("SELECT password_hash FROM account_users WHERE id=%s", (env.users["student"]["id"],))["password_hash"] == before


def test_failed_password_attempts_are_committed_and_throttled(env):
    for _ in range(10):
        assert env.client.post("/api/account/login", json={"email": "student@qa.local", "password": "wrong"}, headers=headers(env)).status_code == 401
    assert env.client.post("/api/account/login", json={"email": "student@qa.local", "password": PASSWORD}, headers=headers(env)).status_code == 429
    with env.db.connect() as db:
        record = db.first("SELECT hits FROM account_rate_limits WHERE id=%s", ("login-email:" + hash_token("student@qa.local"),))
        assert record["hits"] == 10


def test_registration_cannot_select_role_and_duplicate_is_conflict(env):
    payload = {"email": "new@qa.local", "name": "Новый курсант", "password": PASSWORD}
    assert env.client.post("/api/account/register", json={**payload, "role": "admin"}, headers=headers(env)).status_code == 400
    response = env.client.post("/api/account/register", json=payload, headers=headers(env))
    assert response.status_code == 201 and response.json()["user"]["role"] == "student"
    assert not {"password", "password_hash", "auth_version"} & response.json()["user"].keys()
    assert env.client.post("/api/account/register", json=payload, headers=headers(env)).status_code == 409


def test_role_change_revokes_sessions_and_preserves_last_admin(env):
    target = env.users["teacher"]["id"]
    response = env.client.patch("/api/account/users/" + target, json={"role": "student"}, headers=headers(env, "admin"))
    assert response.status_code == 200 and response.json()["user"]["role"] == "student"
    assert env.client.get("/api/account/me", headers=headers(env, "teacher")).status_code == 401
    with env.db.connect() as db:
        assert db.first("SELECT auth_version FROM account_users WHERE id=%s", (target,))["auth_version"] == 1
    assert env.client.patch("/api/account/users/" + env.users["admin"]["id"], json={"role": "student"}, headers=headers(env, "admin")).status_code == 409


def test_concurrent_admin_demotions_cannot_remove_all_admins(env):
    second, token = str(uuid.uuid4()), secrets.token_urlsafe(32)
    with env.db.connect() as db:
        db.run("INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(%s,'second@qa.local','second',%s,'admin',0,%s,%s)", (second, password_hash(), NOW, NOW))
        db.run("INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(%s,%s,0,%s,%s)", (hash_token(token), second, NOW, NOW + 1000000))
    second_token = env.client.post("/api/account/refresh", headers={"Origin": ORIGIN, "Cookie": "analyst_session=" + token}).json()["accessToken"]
    jobs = [(second, env.tokens["admin"]), (env.users["admin"]["id"], second_token)]
    def demote(job):
        target, access_token = job
        return env.client.patch("/api/account/users/" + target, json={"role": "student"}, headers={"Origin": ORIGIN, "Authorization": "Bearer " + access_token}).status_code
    with ThreadPoolExecutor(max_workers=2) as pool:
        statuses = list(pool.map(demote, jobs))
    assert 200 in statuses and all(status in {200, 401, 403, 409} for status in statuses)
    with env.db.connect() as db:
        assert db.first("SELECT COUNT(*) AS n FROM account_users WHERE role='admin'")["n"] == 1


def lesson_payload():
    return {"title": "Урок PostgreSQL", "body": "Материал", "videoUrl": "https://example.test/lesson", "published": True,
            "homework": [{"title": "Диагностика", "description": "Начальное условие", "lab": "debug", "domainId": "bookstore", "level": "middle", "minutes": 7, "exerciseId": "debug-bookstore-middle"}]}


def test_homework_snapshot_cas_existing_run_and_deletion_guard(env):
    created = env.client.post("/api/learning/lessons", json=lesson_payload(), headers=headers(env, "teacher"))
    assert created.status_code == 201, created.text
    lesson = created.json()["lesson"]
    homework = lesson["homework"][0]
    started = env.client.post("/api/learning/homework/" + homework["id"] + "/start", json={}, headers=headers(env, "student"))
    assert started.status_code == 201, started.text
    run_id = started.json()["id"]
    with env.db.connect() as db:
        original = db.first("SELECT config_json FROM interview_sessions WHERE id=%s", (run_id,))["config_json"]
    update = {**lesson_payload(), "expectedUpdatedAt": lesson["updatedAt"], "homework": [{**homework, "description": "Новое условие", "minutes": 20}]}
    changed = env.client.put("/api/learning/lessons/" + lesson["id"], json=update, headers=headers(env, "teacher"))
    assert changed.status_code == 200, changed.text
    assert changed.json()["lesson"]["updatedAt"] > lesson["updatedAt"]
    assert env.client.put("/api/learning/lessons/" + lesson["id"], json=update, headers=headers(env, "teacher")).status_code == 409
    resumed = env.client.post("/api/learning/homework/" + homework["id"] + "/start", json={}, headers=headers(env, "student"))
    assert resumed.status_code == 200 and resumed.json()["id"] == run_id
    with env.db.connect() as db:
        assert db.first("SELECT config_json FROM interview_sessions WHERE id=%s", (run_id,))["config_json"] == original
    removed = {**update, "expectedUpdatedAt": changed.json()["lesson"]["updatedAt"], "homework": []}
    assert env.client.put("/api/learning/lessons/" + lesson["id"], json=removed, headers=headers(env, "teacher")).status_code == 409
    own = env.client.get("/api/interviews/" + run_id, headers=headers(env, "student"))
    assert own.status_code == 200 and own.json()["role"] == "candidate"
    assert not {"rubrics", "materials", "assessment"} & own.json().keys()


def test_revocation_between_validation_and_lesson_write_cannot_commit(env, monkeypatch):
    import app.services.learning as module
    original = module.lesson_input
    def revoke(value, database=None):
        parsed = original(value, database)
        with env.db.connect() as db:
            db.run("UPDATE account_users SET role='student',auth_version=auth_version+1 WHERE id=%s", (env.users["teacher"]["id"],))
        return parsed
    monkeypatch.setattr(module, "lesson_input", revoke)
    response = env.client.post("/api/learning/lessons", json=lesson_payload(), headers=headers(env, "teacher"))
    assert response.status_code in {401, 403}
    with env.db.connect() as db:
        assert db.first("SELECT COUNT(*) AS n FROM learning_lessons")["n"] == 0


def test_student_practice_is_unique_and_owned(env):
    payload = {"lab": "sequence", "domainId": "bookstore", "level": "middle", "exerciseId": "sequence-bookstore-middle"}
    first = env.client.post("/api/learning/practice", json=payload, headers=headers(env, "student"))
    assert first.status_code == 201, first.text
    second = env.client.post("/api/learning/practice", json=payload, headers=headers(env, "student"))
    assert second.status_code == 200 and second.json()["id"] == first.json()["id"]
    with env.db.connect() as db:
        record = db.first("SELECT * FROM interview_sessions WHERE id=%s", (first.json()["id"],))
        assert record["owner_user_id"] == env.users["student"]["id"]
        assert json.loads(record["config_json"])["stages"][0]["untimed"] is True
    assert env.client.post("/api/learning/practice", json=payload, headers=headers(env, "teacher")).status_code == 403

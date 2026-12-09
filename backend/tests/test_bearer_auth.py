"""Bearer authentication and cookie control-plane checks on disposable PG schemas."""
from concurrent.futures import ThreadPoolExecutor
import re
import secrets

import pytest

from app.accounts.service import hash_token
from app.media.router import router as media_router
from app.live.router import router as live_router
from test_accounts_learning import env, headers, NOW, ORIGIN, PASSWORD
from test_interviews_live import config, live_task


def cookie_headers(env, role="student", **extra):
    return {"Origin": ORIGIN, "Cookie": env.cookies[role], **extra}


def refresh(env, role="student", **extra):
    return env.client.post("/api/account/refresh", headers=cookie_headers(env, role, **extra))


def access_headers(token):
    return {"Authorization": "Bearer " + token, "Origin": ORIGIN}


def test_cookie_parent_bootstraps_without_authenticating_json(env):
    for path in ("/api/account/me", "/api/learning", "/api/account/users"):
        response = env.client.get(path, headers=cookie_headers(env, "admin"))
        assert response.status_code == 401, (path, response.text)
        assert "error" in response.json()
        assert response.headers["vary"] == "Authorization, Cookie"
    assert env.client.get("/api/account/lab-access", headers=cookie_headers(env)).status_code == 204
    result = refresh(env)
    assert result.status_code == 200 and result.json()["user"] == env.users["student"]
    assert env.client.get("/api/account/me", headers=access_headers(result.json()["accessToken"])).json()["user"] == env.users["student"]


@pytest.mark.parametrize("authorization", [None, "", "Bearer", "Basic value", "Bearer " + "g" * 43,
    "Bearer al_access_short", "Bearer al_access_" + "g" * 43 + "=", "Bearer al_access_" + "g" * 44,
    "Bearer al_access_" + "g" * 43 + ", Bearer al_access_" + "x" * 43, "Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature"])
def test_bad_authorization_never_uses_valid_cookie(env, authorization):
    supplied = cookie_headers(env)
    if authorization is not None:
        supplied["Authorization"] = authorization
    response = env.client.get("/api/account/me", headers=supplied)
    assert response.status_code == 401 and set(response.json()) == {"error"}
    if authorization is not None:
        assert env.client.get("/api/account/lab-access", headers=supplied).status_code == 401


def test_duplicate_authorization_is_rejected_even_with_cookie_and_valid_access(env):
    response = env.client.get("/api/account/me", headers=[("Cookie", env.cookies["student"]),
        ("Authorization", "Bearer " + env.tokens["student"]), ("Authorization", "Bearer " + env.tokens["teacher"])])
    assert response.status_code == 401
    response = env.client.get("/api/account/lab-access", headers=[("Cookie", env.cookies["student"]),
        ("Authorization", "Bearer " + env.tokens["student"]), ("Authorization", "Bearer " + env.tokens["student"])])
    assert response.status_code == 401


def test_access_dto_hash_only_and_refresh_does_not_rotate_or_slide_parent(env):
    with env.db.connect() as db:
        parent_before = db.all("SELECT * FROM account_sessions ORDER BY token_hash")
        users_before = db.all("SELECT * FROM account_users ORDER BY id")
    result = refresh(env)
    assert result.status_code == 200 and "set-cookie" not in result.headers
    value = result.json()
    assert set(value) == {"user", "accessToken", "tokenType", "expiresIn", "expiresAt"}
    assert re.fullmatch(r"al_access_[A-Za-z0-9_-]{43}", value["accessToken"])
    assert value["tokenType"] == "Bearer" and value["expiresIn"] == 900 and value["expiresAt"] == NOW + 900000
    with env.db.connect() as db:
        assert db.all("SELECT * FROM account_sessions ORDER BY token_hash") == parent_before
        assert db.all("SELECT * FROM account_users ORDER BY id") == users_before
        row = db.first("SELECT * FROM account_access_tokens WHERE token_hash=%s", (hash_token(value["accessToken"]),))
        assert row["created_at"] == NOW and row["expires_at"] == NOW + 900000
        assert row["parent_session_hash"] == hash_token(env.cookies["student"].split("=", 1)[1])
        assert set(row) == {"token_hash", "parent_session_hash", "created_at", "expires_at"}
        assert all(value["accessToken"] not in str(item) for item in db.all("SELECT * FROM account_access_tokens"))


@pytest.mark.parametrize("endpoint", ["refresh", "logout", "login", "register"])
def test_cookie_control_plane_requires_one_exact_origin(env, endpoint):
    for bad in ({}, {"Origin": "http://evil.invalid"}, {"Origin": ORIGIN, "Sec-Fetch-Site": "cross-site"}):
        response = env.client.post("/api/account/" + endpoint, json={}, headers={"Cookie": env.cookies["student"], **bad})
        assert response.status_code == 403
    response = env.client.post("/api/account/" + endpoint, json={}, headers=[("Cookie", env.cookies["student"]), ("Origin", ORIGIN), ("Origin", ORIGIN)])
    assert response.status_code == 403
    assert env.client.get("/api/account/me", headers=headers(env, "student")).status_code == 200


def test_refresh_needs_cookie_and_rejects_duplicate_cookie_but_can_replace_expired_access(env):
    assert env.client.post("/api/account/refresh", headers=headers(env, None, Authorization="Bearer " + env.tokens["student"])).status_code == 401
    duplicate = [("Origin", ORIGIN), ("Cookie", env.cookies["student"]), ("Cookie", env.cookies["teacher"])]
    assert env.client.post("/api/account/refresh", headers=duplicate).status_code == 401
    assert refresh(env, Cookie=env.cookies["student"] + "; " + env.cookies["teacher"]).status_code == 401
    assert refresh(env, Authorization="Bearer al_access_" + "x" * 43).status_code == 200


def test_exact_access_expiry_cookie_recovery_and_absolute_parent_expiry(env):
    env.app.state.clock = lambda: NOW + 899999
    assert env.client.get("/api/account/me", headers=headers(env, "student")).status_code == 200
    env.app.state.clock = lambda: NOW + 900000
    assert env.client.get("/api/account/me", headers=headers(env, "student")).status_code == 401
    assert env.client.get("/api/account/lab-access", headers=cookie_headers(env)).status_code == 204
    renewed = refresh(env)
    assert renewed.status_code == 200
    token = renewed.json()["accessToken"]
    assert env.client.get("/api/account/me", headers=access_headers(token)).status_code == 200
    env.app.state.clock = lambda: NOW + 1000000
    assert env.client.get("/api/account/me", headers=access_headers(token)).status_code == 401
    assert refresh(env).status_code == 401
    assert env.client.get("/api/account/lab-access", headers=cookie_headers(env)).status_code == 401


def test_logout_cascades_all_access_for_parent_but_preserves_other_sessions(env):
    issued = [refresh(env).json()["accessToken"] for _ in range(3)]
    result = env.client.post("/api/account/logout", headers=cookie_headers(env))
    assert result.status_code == 200 and "Max-Age=0" in result.headers["set-cookie"]
    for token in [env.tokens["student"], *issued]:
        assert env.client.get("/api/account/me", headers=access_headers(token)).status_code == 401
    assert refresh(env).status_code == 401
    assert env.client.get("/api/account/me", headers=headers(env, "teacher")).status_code == 200
    with env.db.connect() as db:
        assert db.first("SELECT COUNT(*) AS n FROM account_access_tokens WHERE parent_session_hash=%s", (hash_token(env.cookies["student"].split("=", 1)[1]),))["n"] == 0


def test_login_returns_access_and_revokes_previous_parent_access(env):
    extra = refresh(env).json()["accessToken"]
    response = env.client.post("/api/account/login", json={"email": "student@qa.local", "password": PASSWORD}, headers=cookie_headers(env))
    assert response.status_code == 200
    assert response.json()["expiresIn"] == 900 and response.json()["tokenType"] == "Bearer"
    assert env.client.get("/api/account/me", headers=access_headers(response.json()["accessToken"])).status_code == 200
    for token in (env.tokens["student"], extra):
        assert env.client.get("/api/account/me", headers=access_headers(token)).status_code == 401
    assert env.client.post("/api/account/refresh", headers=cookie_headers(env)).status_code == 401


def test_version_change_and_fresh_role_reads_invalidate_without_cache(env):
    assert env.client.get("/api/account/users", headers=headers(env, "admin")).status_code == 200
    with env.db.connect() as db:
        db.run("UPDATE account_users SET role='student' WHERE id=%s", (env.users["admin"]["id"],))
    assert env.client.get("/api/account/users", headers=headers(env, "admin")).status_code == 403
    with env.db.connect() as db:
        db.run("UPDATE account_users SET auth_version=auth_version+1 WHERE id=%s", (env.users["teacher"]["id"],))
    assert env.client.get("/api/account/me", headers=headers(env, "teacher")).status_code == 401
    assert refresh(env, "teacher").status_code == 401


def test_concurrent_tab_refresh_keeps_parent_and_bounded_active_access(env):
    parent = hash_token(env.cookies["student"].split("=", 1)[1])
    with env.db.connect() as db:
        before = db.first("SELECT * FROM account_sessions WHERE token_hash=%s", (parent,))
    with ThreadPoolExecutor(max_workers=8) as pool:
        responses = list(pool.map(lambda _: refresh(env), range(48)))
    assert all(item.status_code == 200 for item in responses)
    issued = [item.json()["accessToken"] for item in responses]
    assert len(set(issued)) == 48
    with env.db.connect() as db:
        active = db.all("SELECT token_hash FROM account_access_tokens WHERE parent_session_hash=%s AND expires_at>%s", (parent, NOW))
        assert len(active) == 32
        assert db.first("SELECT * FROM account_sessions WHERE token_hash=%s", (parent,)) == before
    accepted = {item["token_hash"] for item in active}
    for token in issued:
        assert env.client.get("/api/account/me", headers=access_headers(token)).status_code == (200 if hash_token(token) in accepted else 401)


def test_expired_cleanup_and_deleted_parent_cannot_authorize(env):
    parent = hash_token(env.cookies["student"].split("=", 1)[1])
    with env.db.connect() as db:
        db.run("UPDATE account_access_tokens SET created_at=%s,expires_at=%s WHERE parent_session_hash=%s", (NOW - 900000, NOW, parent))
    value = refresh(env).json()
    with env.db.connect() as db:
        assert db.first("SELECT COUNT(*) AS n FROM account_access_tokens WHERE parent_session_hash=%s", (parent,))["n"] == 1
        db.run("DELETE FROM account_sessions WHERE token_hash=%s", (parent,))
    assert env.client.get("/api/account/me", headers=access_headers(value["accessToken"])).status_code == 401


def test_only_binary_media_routes_accept_cookie_and_invalid_bearer_has_no_fallback(env):
    env.app.include_router(media_router)
    asset = "00000000-0000-0000-0000-000000000001"
    assert env.client.get("/api/media/lessons/" + asset, headers=cookie_headers(env)).status_code == 401
    for suffix in ("content", "hls/master.m3u8"):
        path = "/api/media/" + asset + "/" + suffix
        assert env.client.get(path).status_code == 401
        assert env.client.get(path, headers=cookie_headers(env)).status_code == 404
        assert env.client.head(path, headers=cookie_headers(env)).status_code == 404
        assert env.client.get(path, headers=cookie_headers(env, Authorization="Bearer al_access_" + "x" * 43)).status_code == 401


@pytest.mark.parametrize("kind", ["interview", "live"])
def test_room_capabilities_cannot_replace_account_bearer_or_use_cookie_for_staff(env, kind):
    env.app.include_router(live_router)
    if kind == "interview":
        create = env.client.post("/api/interviews", json={"config": config()}, headers=headers(env, "teacher"))
        path = "/api/interviews/"
        header = "X-Interview-Access"
    else:
        create = env.client.post("/api/live/rooms", json={"lab": "er", "taskPayload": live_task()}, headers=headers(env, "teacher"))
        path = "/api/live/rooms/"
        header = "X-Live-Access"
    assert create.status_code == 201, create.text
    room = create.json(); path += room["id"]
    assert env.client.get(path, headers=access_headers(room["candidateToken"])).status_code == 200
    assert env.client.get(path, headers=cookie_headers(env, "teacher", Authorization="Bearer " + room["observerToken"])).status_code == 401
    assert env.client.get(path, headers={**headers(env, "teacher"), header: room["observerToken"]}).status_code == 200
    assert env.client.get(path, headers={**headers(env, "student"), header: room["observerToken"]}).status_code == 403
    assert env.client.get(path, headers=cookie_headers(env, "teacher", **{header: room["candidateToken"]})).status_code == 401
    assert env.client.get(path, headers=headers(env, "teacher")).status_code == 401
    assert env.client.get("/api/learning", headers=access_headers(room["candidateToken"])).status_code == 401
    duplicate = [("Authorization", "Bearer " + env.tokens["teacher"]), (header, room["observerToken"]), (header, room["observerToken"])]
    assert env.client.get(path, headers=duplicate).status_code == 401


def test_008_adds_only_access_table_and_preserves_legacy_rows():
    import json
    import os
    from pathlib import Path
    import uuid
    import psycopg
    from psycopg import sql
    url = os.environ.get("ANALYST_TEST_DATABASE_URL") or os.environ.get("TEST_DATABASE_URL")
    assert url, "An explicit test database is required"
    schema = "qa_auth_upgrade_" + uuid.uuid4().hex
    migrations = Path(__file__).resolve().parents[1] / "migrations"
    with psycopg.connect(url, autocommit=True) as db:
        db.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        try:
            db.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
            for path in sorted(migrations.glob("[0-9][0-9][0-9]_*.sql")):
                if path.name.startswith("008_"):
                    continue
                db.execute(path.read_text())
            db.execute("INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES('preserved','preserved@qa.local','Original','unchanged-scrypt-hash','student',13,123,456)")
            db.execute("INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(%s,'preserved',13,123,%s)", ("a" * 64, NOW + 1000000))
            db.execute("INSERT INTO learning_lessons(id,owner_id,title,body,video_url,published,created_at,updated_at) VALUES('lesson','preserved','Existing lesson','Existing contents','',1,123,456)")
            names = [row[0] for row in db.execute("SELECT tablename FROM pg_tables WHERE schemaname=%s ORDER BY tablename", (schema,))]
            def snapshot():
                return {name: sorted(json.dumps(row, sort_keys=True) for row in db.execute(sql.SQL("SELECT row_to_json(t) FROM {} t").format(sql.Identifier(name)))) for name in names}
            before = snapshot()
            db.execute((migrations / "008_account_access_tokens.sql").read_text())
            assert snapshot() == before
            after_names = [row[0] for row in db.execute("SELECT tablename FROM pg_tables WHERE schemaname=%s ORDER BY tablename", (schema,))]
            assert set(after_names) - set(names) == {"account_access_tokens"}
            assert db.execute("SELECT COUNT(*) FROM account_access_tokens").fetchone()[0] == 0
        finally:
            db.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


def test_native_content_and_hls_cookie_requests_recheck_lesson_and_parent(env):
    """Storage is a boundary fake; all auth and lesson ACL use real PostgreSQL."""
    from types import SimpleNamespace
    import uuid
    class ReadStore:
        settings = SimpleNamespace(enabled=True, relay_token="test-relay")
        def head(self, key, *, quarantine, version):
            return {"size": 100, "version": version}
        def internal_redirect(self, *args, **kwargs):
            return "/_media/test-resource"
    env.app.state.media_store = ReadStore()
    env.app.include_router(media_router)
    lesson, asset, generation = str(uuid.uuid4()), str(uuid.uuid4()), uuid.uuid4().hex
    with env.db.connect() as db:
        db.run("INSERT INTO learning_lessons(id,owner_id,title,body,video_url,published,created_at,updated_at) VALUES(%s,%s,'Test','Content','',1,%s,%s)", (lesson, env.users["teacher"]["id"], NOW, NOW))
        db.run("INSERT INTO media_assets(id,lesson_id,owner_id,name,kind,mime_type,expected_size,status,upload_key,object_key,object_version,verified_size,sha256,scan_status,hls_generation,created_at,updated_at,expires_at) VALUES(%s,%s,%s,'test.mp4','video','video/mp4',100,'ready',%s,%s,'pinned-version',100,%s,'clean',%s,%s,%s,%s)", (asset, lesson, env.users["teacher"]["id"], 'upload/'+asset, 'verified/'+asset, 'a'*64, generation, NOW, NOW, NOW+1000000))
        for path, mime in (("master.m3u8","application/vnd.apple.mpegurl"),("v360/index.m3u8","application/vnd.apple.mpegurl"),("v360/seg000000.ts","video/mp2t")):
            db.run("INSERT INTO media_renditions(asset_id,generation,path,mime_type,object_key,object_version,size,sha256) VALUES(%s,%s,%s,%s,%s,'rendition-version',100,%s)", (asset,generation,path,mime,'hls/'+asset+'/'+path,'b'*64))
    paths = ["/api/media/"+asset+"/content", "/api/media/"+asset+"/hls/master.m3u8",
        "/api/media/"+asset+"/hls/"+generation+"/v360/index.m3u8", "/api/media/"+asset+"/hls/"+generation+"/v360/seg000000.ts"]
    supplied = cookie_headers(env, **{"X-Analyst-Media-Relay":"test-relay"})
    for path in paths:
        for method in ("GET","HEAD"):
            result = env.client.request(method,path,headers=supplied)
            assert result.status_code == 200 and result.headers["x-accel-redirect"] == "/_media/test-resource"
    with env.db.connect() as db:
        db.run("UPDATE learning_lessons SET published=0 WHERE id=%s", (lesson,))
    for path in paths:
        assert env.client.get(path,headers=supplied).status_code == 404
    with env.db.connect() as db:
        db.run("UPDATE learning_lessons SET published=1 WHERE id=%s", (lesson,))
        db.run("DELETE FROM account_sessions WHERE user_id=%s", (env.users["student"]["id"],))
    for path in paths:
        result = env.client.get(path,headers=supplied)
        assert result.status_code == 401 and "x-accel-redirect" not in result.headers

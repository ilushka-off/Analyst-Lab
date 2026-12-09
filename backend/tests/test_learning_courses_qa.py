"""Independent AL-002 authorization and preservation checks on real PostgreSQL.

Every case creates and drops a random schema in an explicitly supplied test
database. Existing application rows and storage objects are never changed.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import os
from pathlib import Path
import secrets
from types import SimpleNamespace
import uuid

from fastapi import FastAPI
from fastapi.testclient import TestClient
import psycopg
from psycopg import sql
from psycopg.rows import dict_row
import pytest

from app.accounts.router import router as accounts_router
from app.accounts.service import hash_token
from app.core.catalog import initialize_catalog
from app.core.config import Settings
from app.core.database import Database
from app.core.http import APIError, reply
from app.interviews.router import router as interviews_router
from app.learning.router import router as learning_router
from app.main import RequestBoundary
from app.media.router import router as media_router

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
def courses_qa():
    url = os.environ.get("ANALYST_TEST_DATABASE_URL") or os.environ.get("TEST_DATABASE_URL")
    if not url:
        pytest.fail("AL-002 QA requires explicit ANALYST_TEST_DATABASE_URL; production DATABASE_URL is never a fallback")
    schema = "qa_al002_" + uuid.uuid4().hex
    with psycopg.connect(url, autocommit=True) as conn:
        conn.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        conn.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
        for migration in sorted((ROOT / "migrations").glob("[0-9][0-9][0-9]_*.sql")):
            conn.execute(migration.read_text())
    db = IsolatedDatabase(url, schema)
    settings = Settings(database_url=url, redis_url=os.environ.get("REDIS_URL", "redis://127.0.0.1:56379/0"),
                        public_origin=ORIGIN, redis_prefix="analyst:qa:" + schema + ":")
    app = FastAPI()
    app.state.settings, app.state.database, app.state.clock = settings, db, lambda: NOW
    catalog = initialize_catalog(settings)
    app.state.catalog = catalog
    app.add_middleware(RequestBoundary, settings=settings)

    @app.exception_handler(APIError)
    async def api_error(_request, error):
        return reply({"error": error.message, **error.details}, error.status)

    for router in (accounts_router, learning_router, interviews_router, media_router):
        app.include_router(router)
    users, cookies = {}, {}
    with db.connect() as handle:
        for name, role in (("student", "student"), ("student2", "student"), ("teacher", "teacher"),
                           ("other_teacher", "teacher"), ("admin", "admin")):
            user_id, token = str(uuid.uuid4()), secrets.token_urlsafe(32)
            users[name] = {"id": user_id, "email": name + "@al002-qa.local", "name": name, "role": role}
            cookies[name] = "analyst_session=" + token
            handle.run("INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(%s,%s,%s,'unused-in-session-QA',%s,0,%s,%s)",
                       (user_id, users[name]["email"], name, role, NOW, NOW))
            handle.run("INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(%s,%s,0,%s,%s)",
                       (hash_token(token), user_id, NOW, NOW + 3600000))
    try:
        with TestClient(app, base_url=ORIGIN) as client:
            tokens = {name: client.post("/api/account/refresh", headers={"Origin": ORIGIN, "Cookie": cookie}).json()["accessToken"] for name, cookie in cookies.items()}
            yield SimpleNamespace(client=client, db=db, users=users, cookies=cookies, tokens=tokens, app=app, schema=schema)
    finally:
        catalog.close()
        with psycopg.connect(url, autocommit=True) as conn:
            conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


def headers(env, role=None, **extra):
    return {"Origin": ORIGIN, **({"Cookie": env.cookies[role], "Authorization": "Bearer " + env.tokens[role]} if role else {}), **extra}


def request(env, method, path, value=None, role="teacher", status=200):
    response = env.client.request(method, "/api/learning" + path, json=value, headers=headers(env, role))
    assert response.status_code == status, (method, path, response.status_code, response.text)
    return response.json()


def create_course(env, *, role="teacher", **extra):
    return request(env, "POST", "/courses", {"title": "PostgreSQL course", "description": "Course notes", "published": True, **extra}, role, 201)["course"]


def create_group(env, *, role="teacher", **extra):
    return request(env, "POST", "/groups", {"name": "Evening group", "description": "Group notes", **extra}, role, 201)["group"]


def create_topic(env, course, *, role="teacher", **extra):
    return request(env, "POST", "/topics", {"courseId": course["id"], "title": "Transactions", "position": 0, **extra}, role, 201)["topic"]


def lesson_value(*, topic=None, published=True):
    return {"title": "Isolation lesson", "body": "Original lesson body", "videoUrl": "", "published": published,
            **({"topicId": topic["id"]} if topic else {}),
            "homework": [{"title": "Work " + str(i), "description": "Original statement", "lab": "debug", "domainId": "bookstore", "level": "middle", "minutes": 7, "exerciseId": "debug-bookstore-middle"} for i in range(2)]}


def create_lesson(env, *, topic=None, role="teacher", published=True):
    return request(env, "POST", "/lessons", lesson_value(topic=topic, published=published), role, 201)["lesson"]


def relation(env, group, kind, target=None, *, active=True, role="teacher", **extra):
    path = "/groups/" + group["id"] + "/" + kind
    value = {"active": active, **extra}
    if kind == "members":
        value["email"] = env.users[target or "student"]["email"]
    else:
        path += "/" + target
    return request(env, "PUT", path, value, role)["group"]


def setup_course(env, *, member="student", assignment=True):
    course = create_course(env)
    topic = create_topic(env, course)
    lesson = create_lesson(env, topic=topic)
    group = create_group(env)
    relation(env, group, "members", member)
    relation(env, group, "enrollments", course["id"])
    if assignment:
        for homework in lesson["homework"]:
            relation(env, group, "assignments", homework["id"])
    return SimpleNamespace(course=course, topic=topic, lesson=lesson, group=group)


def start(env, homework, *, role="student"):
    return env.client.post("/api/learning/homework/" + homework["id"] + "/start", json={}, headers=headers(env, role))


def edit_entity(env, kind, entity, **changes):
    fields = {"courses": ("title", "description", "published", "archived"),
              "topics": ("courseId", "title", "position"),
              "groups": ("name", "description", "archived")}[kind]
    value = {key: entity[key] for key in fields if key in entity}
    value.update(expectedUpdatedAt=entity["updatedAt"], **changes)
    return request(env, "PUT", "/" + kind + "/" + entity["id"], value)[kind[:-1]]


def visible(env, role="student"):
    return request(env, "GET", "", role=role)


@pytest.mark.parametrize("kind,payload", [
    ("courses", {"title": "x", "description": "", "published": True}),
    ("groups", {"name": "x", "description": ""}),
    ("topics", {"courseId": str(uuid.uuid4()), "title": "x", "position": 0}),
])
def test_anonymous_and_student_cannot_write_staff_entities(courses_qa, kind, payload):
    env = courses_qa
    for role, status in ((None, 401), ("student", 403)):
        response = env.client.post("/api/learning/" + kind, json=payload, headers=headers(env, role))
        assert response.status_code == status


def test_group_scoped_visibility_and_student_dto_redacts_roster_and_private_data(courses_qa):
    env, graph = courses_qa, setup_course(courses_qa)
    relation(env, graph.group, "members", "student2")
    student = visible(env)
    assert {item["id"] for item in student["courses"]} == {graph.course["id"]}
    assert {item["id"] for item in student["topics"]} == {graph.topic["id"]}
    assert {item["id"] for item in student["lessons"]} == {graph.lesson["id"]}
    assert student["groups"][0]["members"] == []
    encoded = json.dumps(student)
    assert env.users["student2"]["email"] not in encoded and env.users["student2"]["id"] not in encoded
    assert env.users["teacher"]["email"] not in encoded
    for private in ("password_hash", "auth_version", "rubrics", "assessment", "materials"):
        assert private not in encoded
    relation(env, graph.group, "members", "student2", active=False)
    outsider = visible(env, "student2")
    assert not outsider["courses"] and not outsider["topics"] and not outsider["groups"]
    assert not outsider["lessons"]
    own = visible(env, "teacher")
    assert own["groups"][0]["members"]
    assert not visible(env, "other_teacher")["courses"]
    assert graph.course["id"] in {item["id"] for item in visible(env, "admin")["courses"]}


def test_cross_owner_topic_lesson_enrollment_assignment_and_edits_are_denied(courses_qa):
    env, graph = courses_qa, setup_course(courses_qa)
    foreign_course = create_course(env, role="other_teacher")
    foreign_topic = create_topic(env, foreign_course, role="other_teacher")
    foreign_lesson = create_lesson(env, topic=foreign_topic, role="other_teacher")
    foreign_group = create_group(env, role="other_teacher")
    attempts = [
        ("POST", "/topics", {"courseId": foreign_course["id"], "title": "Hijack", "position": 1}),
        ("POST", "/lessons", lesson_value(topic=foreign_topic)),
        ("PUT", "/groups/" + graph.group["id"] + "/enrollments/" + foreign_course["id"], {"active": True}),
        ("PUT", "/groups/" + graph.group["id"] + "/assignments/" + foreign_lesson["homework"][0]["id"], {"active": True}),
        ("PUT", "/groups/" + foreign_group["id"] + "/members", {"email": env.users["student"]["email"], "active": True}),
        ("PUT", "/courses/" + foreign_course["id"], {"title": "Hijack", "description": "", "published": True, "expectedUpdatedAt": foreign_course["updatedAt"]}),
    ]
    for method, path, payload in attempts:
        response = env.client.request(method, "/api/learning" + path, json=payload, headers=headers(env, "teacher"))
        assert response.status_code in {403, 404}, (method, path, response.status_code, response.text)
    # Admin may administer all owners, but cannot create inconsistent cross-owner links.
    admin_cross = env.client.put("/api/learning/groups/" + graph.group["id"] + "/enrollments/" + foreign_course["id"], json={"active": True}, headers=headers(env, "admin"))
    assert admin_cross.status_code in {400, 403, 409}


def test_enrollment_allows_materials_but_explicit_assignment_gates_new_runs(courses_qa):
    env, graph = courses_qa, setup_course(courses_qa, assignment=False)
    homework = graph.lesson["homework"][0]
    assert graph.lesson["id"] in {item["id"] for item in visible(env)["lessons"]}
    assert start(env, homework).status_code in {403, 404}
    relation(env, graph.group, "assignments", homework["id"])
    assert start(env, homework).status_code == 201
    assert start(env, homework, role="student2").status_code in {403, 404}


@pytest.mark.parametrize("gate", ["member", "enrollment", "assignment", "course_draft", "course_archived", "group_archived", "lesson_draft"])
def test_revocation_blocks_new_starts_preserves_exact_started_work_and_discovery(courses_qa, gate):
    env, graph = courses_qa, setup_course(courses_qa)
    started = start(env, graph.lesson["homework"][0])
    assert started.status_code == 201, started.text
    run_id = started.json()["id"]
    path = "/api/interviews/" + run_id
    for revision, action, extra in ((0, "start", {}), (1, "save", {"artifact": {"source": "SELECT 'saved answer';"}}), (2, "checkpoint", {})):
        result = env.client.put(path, json={"action": action, "revision": revision, "stageId": "work", "mutationId": str(uuid.uuid4()), **extra}, headers=headers(env, "student"))
        assert result.status_code == 200, result.text
    with env.db.connect() as db:
        before = db.first("SELECT * FROM interview_sessions WHERE id=%s", (run_id,))
        history_before = db.all("SELECT * FROM interview_history WHERE session_id=%s ORDER BY id", (run_id,))
    if gate == "member":
        relation(env, graph.group, "members", active=False)
    elif gate in {"enrollment", "assignment"}:
        relation(env, graph.group, gate + "s", graph.course["id"] if gate == "enrollment" else graph.lesson["homework"][1]["id"], active=False)
        # Revoke the started homework assignment too to verify resume exception.
        if gate == "assignment":
            relation(env, graph.group, "assignments", graph.lesson["homework"][0]["id"], active=False)
    elif gate.startswith("course_"):
        edit_entity(env, "courses", graph.course, **({"published": False} if gate == "course_draft" else {"archived": True}))
    elif gate == "group_archived":
        group = visible(env, "teacher")["groups"][0]
        edit_entity(env, "groups", group, archived=True)
    else:
        changed = {**graph.lesson, "expectedUpdatedAt": graph.lesson["updatedAt"], "published": False}
        request(env, "PUT", "/lessons/" + graph.lesson["id"], changed)
    denied = start(env, graph.lesson["homework"][1])
    assert denied.status_code in {403, 404}, (gate, denied.text)
    resumed = start(env, graph.lesson["homework"][0])
    assert resumed.status_code == 200 and resumed.json()["id"] == run_id
    loaded = env.client.get(path, headers=headers(env, "student"))
    assert loaded.status_code == 200
    assert loaded.json()["state"]["stages"]["work"]["artifact"] == {"source": "SELECT 'saved answer';"}
    assert not {"rubrics", "materials", "assessment"} & loaded.json().keys()
    assert run_id in {item["id"] for item in visible(env)["homeworkRuns"]}
    with env.db.connect() as db:
        assert db.first("SELECT * FROM interview_sessions WHERE id=%s", (run_id,)) == before
        assert db.all("SELECT * FROM interview_history WHERE session_id=%s ORDER BY id", (run_id,)) == history_before


def test_same_homework_in_two_groups_concurrent_start_is_one_unchanged_run(courses_qa):
    env, graph = courses_qa, setup_course(courses_qa)
    second = create_group(env, name="Second group")
    relation(env, second, "members")
    relation(env, second, "enrollments", graph.course["id"])
    relation(env, second, "assignments", graph.lesson["homework"][0]["id"])
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: start(env, graph.lesson["homework"][0]), range(2)))
    assert sorted(result.status_code for result in results) == [200, 201]
    assert len({result.json()["id"] for result in results}) == 1
    with env.db.connect() as db:
        row = db.first("SELECT * FROM interview_sessions WHERE id=%s", (results[0].json()["id"],))
    relation(env, graph.group, "members", active=False)
    assert start(env, graph.lesson["homework"][0]).json()["id"] == row["id"]
    with env.db.connect() as db:
        assert db.first("SELECT * FROM interview_sessions WHERE id=%s", (row["id"],)) == row


def test_legacy_standalone_published_lessons_keep_access_and_snapshots(courses_qa):
    env = courses_qa
    lesson = create_lesson(env)
    assert lesson["id"] in {item["id"] for item in visible(env)["lessons"]}
    result = start(env, lesson["homework"][0])
    assert result.status_code == 201, result.text
    with env.db.connect() as db:
        before = db.first("SELECT * FROM interview_sessions WHERE id=%s", (result.json()["id"],))
    graph = setup_course(env)
    relation(env, graph.group, "members", active=False)
    assert start(env, lesson["homework"][0]).json()["id"] == before["id"]
    with env.db.connect() as db:
        assert db.first("SELECT * FROM interview_sessions WHERE id=%s", (before["id"],)) == before


def test_current_roles_gate_membership_and_starts_without_trusting_old_session(courses_qa):
    env, graph = courses_qa, setup_course(courses_qa)
    for target in ("teacher", "admin"):
        response = env.client.put("/api/learning/groups/" + graph.group["id"] + "/members", json={"email": env.users[target]["email"], "active": True}, headers=headers(env, "teacher"))
        assert response.status_code in {400, 403, 409}
    with env.db.connect() as db:
        db.run("UPDATE account_users SET role='teacher' WHERE id=%s", (env.users["student"]["id"],))
    assert start(env, graph.lesson["homework"][0]).status_code == 403
    assert not visible(env)["courses"], "promoted member must not retain student-only course access"
    with env.db.connect() as db:
        db.run("UPDATE account_users SET role='student' WHERE id=%s", (env.users["teacher"]["id"],))
    response = env.client.put("/api/learning/groups/" + graph.group["id"] + "/members", json={"email": env.users["student2"]["email"], "active": True}, headers=headers(env, "teacher"))
    assert response.status_code == 403


@pytest.mark.parametrize("origin,site", [(None, None), ("https://evil.invalid", None), (ORIGIN, "cross-site")])
def test_new_writes_require_same_origin(courses_qa, origin, site):
    env = courses_qa
    supplied = {"Cookie": env.cookies["teacher"], "Authorization": "Bearer " + env.tokens["teacher"]}
    if origin is not None:
        supplied["Origin"] = origin
    if site is not None:
        supplied["Sec-Fetch-Site"] = site
    response = env.client.post("/api/learning/courses", json={"title": "CSRF", "description": "", "published": True}, headers=supplied)
    assert response.status_code == 403
    assert not visible(env, "teacher")["courses"]


def test_entity_versions_and_relation_idempotency_reject_stale_changed_intent(courses_qa):
    env = courses_qa
    course, group = create_course(env), create_group(env)
    updated = edit_entity(env, "courses", course, title="Updated")
    assert updated["updatedAt"] > course["updatedAt"]
    stale = env.client.put("/api/learning/courses/" + course["id"], json={"title": "Overwrite", "description": "", "published": True, "expectedUpdatedAt": course["updatedAt"]}, headers=headers(env, "teacher"))
    assert stale.status_code == 409
    active = relation(env, group, "members", expectedUpdatedAt=group["updatedAt"])
    duplicate = relation(env, group, "members", expectedUpdatedAt=group["updatedAt"])
    assert duplicate["updatedAt"] == active["updatedAt"]
    rejected = env.client.put("/api/learning/groups/" + group["id"] + "/members", json={"email": env.users["student"]["email"], "active": False, "expectedUpdatedAt": group["updatedAt"]}, headers=headers(env, "teacher"))
    assert rejected.status_code == 409
    assert len([item for item in duplicate["members"] if item["userId"] == env.users["student"]["id"]]) == 1


@pytest.mark.parametrize("field,value", [("published", 1), ("published", "true"), ("title", ""), ("title", "x" * 161), ("archived", 1), ("ownerId", str(uuid.uuid4()))])
def test_course_input_rejects_bad_types_limits_and_owner_injection(courses_qa, field, value):
    env = courses_qa
    response = env.client.post("/api/learning/courses", json={"title": "Valid", "description": "", "published": True, field: value}, headers=headers(env, "teacher"))
    assert response.status_code == 400, response.text


def test_sql_payload_is_literal_and_malformed_identifiers_do_not_mutate_tables(courses_qa):
    env = courses_qa
    payload = "x'); DROP TABLE account_users; --"
    course = create_course(env, title=payload)
    assert course["title"] == payload
    group = create_group(env)
    for path in ("/courses/'%20OR%201=1--", "/groups/" + group["id"] + "/enrollments/'%20OR%201=1--"):
        response = env.client.put("/api/learning" + path, json={"active": True}, headers=headers(env, "teacher"))
        assert response.status_code in {400, 404}
    with env.db.connect() as db:
        assert db.first("SELECT COUNT(*) AS n FROM account_users")["n"] == 5
    assert {item["id"] for item in visible(env, "teacher")["courses"]} == {course["id"]}


@pytest.mark.parametrize("position", [True, -1, 100001, 1.5, "1", None])
def test_topic_order_is_strict_bounded_integer(courses_qa, position):
    env = courses_qa
    course = create_course(env)
    response = env.client.post("/api/learning/topics", json={"courseId": course["id"], "title": "Invalid order", "position": position}, headers=headers(env, "teacher"))
    assert response.status_code == 400
    assert not visible(env, "teacher")["topics"]


@pytest.mark.parametrize("active", [True, 1, "true", None])
def test_membership_requires_real_student_and_boolean_activation(courses_qa, active):
    env = courses_qa
    group = create_group(env)
    response = env.client.put("/api/learning/groups/" + group["id"] + "/members", json={"email": "missing@al002-qa.local", "active": active}, headers=headers(env, "teacher"))
    assert response.status_code in {400, 404}
    assert not visible(env, "teacher")["groups"][0]["members"]
    with env.db.connect() as db:
        assert db.first("SELECT COUNT(*) AS n FROM account_users")["n"] == 5


def test_concurrent_course_edits_have_one_winner_and_one_stale_conflict(courses_qa):
    env = courses_qa
    course = create_course(env)
    def update(title):
        return env.client.put("/api/learning/courses/" + course["id"], json={"title": title, "description": "", "published": True, "expectedUpdatedAt": course["updatedAt"]}, headers=headers(env, "teacher"))
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(update, ["First edit", "Second edit"]))
    assert sorted(response.status_code for response in responses) == [200, 409]
    current = visible(env, "teacher")["courses"][0]
    assert current["title"] in {"First edit", "Second edit"}


def test_soft_removal_does_not_delete_homework_and_started_removal_is_conflict(courses_qa):
    env, graph = courses_qa, setup_course(courses_qa)
    started = start(env, graph.lesson["homework"][0])
    assert started.status_code == 201
    first, removed = graph.lesson["homework"]
    update = {**graph.lesson, "expectedUpdatedAt": graph.lesson["updatedAt"], "homework": [first]}
    changed = request(env, "PUT", "/lessons/" + graph.lesson["id"], update)["lesson"]
    with env.db.connect() as db:
        row = db.first("SELECT * FROM learning_homework WHERE id=%s", (removed["id"],))
        assert row and row["archived"] == 1
    assert removed["id"] not in {item["id"] for item in changed["homework"]}
    assert start(env, removed).status_code in {403, 404}
    rejected = env.client.put("/api/learning/lessons/" + graph.lesson["id"], json={**update, "expectedUpdatedAt": changed["updatedAt"], "homework": []}, headers=headers(env, "teacher"))
    assert rejected.status_code == 409
    assert start(env, first).json()["id"] == started.json()["id"]


def test_moving_lesson_requires_fresh_enrollment_and_explicit_assignment_in_new_course(courses_qa):
    env, graph = courses_qa, setup_course(courses_qa)
    original = start(env, graph.lesson["homework"][0])
    assert original.status_code == 201
    new_course = create_course(env, title="Second course")
    new_topic = create_topic(env, new_course)
    changed = request(env, "PUT", "/lessons/" + graph.lesson["id"], {**graph.lesson, "expectedUpdatedAt": graph.lesson["updatedAt"], "topicId": new_topic["id"]})["lesson"]
    assert changed["topicId"] == new_topic["id"]
    assert start(env, graph.lesson["homework"][0]).json()["id"] == original.json()["id"]
    assert start(env, graph.lesson["homework"][1]).status_code in {403, 404}
    relation(env, graph.group, "enrollments", new_course["id"])
    assert start(env, graph.lesson["homework"][1]).status_code in {403, 404}, "old pinned assignment must not silently follow a topic move"
    relation(env, graph.group, "assignments", graph.lesson["homework"][1]["id"])
    assert start(env, graph.lesson["homework"][1]).status_code == 201
    # Moving an entire topic is deliberately not allowed.
    rejected = env.client.put("/api/learning/topics/" + graph.topic["id"], json={"title": graph.topic["title"], "position": 0, "courseId": new_course["id"], "expectedUpdatedAt": graph.topic["updatedAt"]}, headers=headers(env, "teacher"))
    assert rejected.status_code == 409


@pytest.mark.parametrize("kind", ["course", "membership"])
def test_role_revocation_between_input_validation_and_write_cannot_commit(courses_qa, monkeypatch, kind):
    import app.services.learning_structure as module
    env = courses_qa
    group = create_group(env) if kind == "membership" else None
    function = "normalize_email" if kind == "membership" else "text"
    original = getattr(module, function)
    revoked = False
    def revoke(*args, **kwargs):
        nonlocal revoked
        parsed = original(*args, **kwargs)
        if not revoked:
            revoked = True
            with env.db.connect() as db:
                db.run("UPDATE account_users SET role='student',auth_version=auth_version+1 WHERE id=%s", (env.users["teacher"]["id"],))
        return parsed
    monkeypatch.setattr(module, function, revoke)
    path = "/api/learning/courses" if kind == "course" else "/api/learning/groups/" + group["id"] + "/members"
    value = {"title": "Revoked write", "description": "", "published": True} if kind == "course" else {"email": env.users["student"]["email"], "active": True}
    response = env.client.request("POST" if kind == "course" else "PUT", path, json=value, headers=headers(env, "teacher"))
    assert response.status_code in {401, 403}
    with env.db.connect() as db:
        assert db.first("SELECT COUNT(*) AS n FROM learning_courses")["n"] == 0
        assert db.first("SELECT COUNT(*) AS n FROM learning_group_members")["n"] == 0


def test_admin_role_change_revokes_membership_and_does_not_restore_it_implicitly(courses_qa):
    env, graph = courses_qa, setup_course(courses_qa)
    target = env.users["student"]["id"]
    response = env.client.patch("/api/account/users/" + target, json={"role": "teacher"}, headers=headers(env, "admin"))
    assert response.status_code == 200
    assert env.client.get("/api/learning", headers=headers(env, "student")).status_code == 401
    with env.db.connect() as db:
        assert db.first("SELECT active FROM learning_group_members WHERE group_id=%s AND user_id=%s", (graph.group["id"], target))["active"] == 0
    response = env.client.patch("/api/account/users/" + target, json={"role": "student"}, headers=headers(env, "admin"))
    assert response.status_code == 200
    token = secrets.token_urlsafe(32)
    with env.db.connect() as db:
        version = db.first("SELECT auth_version FROM account_users WHERE id=%s", (target,))["auth_version"]
        db.run("INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(%s,%s,%s,%s,%s)", (hash_token(token), target, version, NOW, NOW + 1000000))
    env.cookies["student"] = "analyst_session=" + token
    env.tokens["student"] = env.client.post("/api/account/refresh", headers={"Origin": ORIGIN, "Cookie": env.cookies["student"]}).json()["accessToken"]
    assert not visible(env)["courses"]
    assert start(env, graph.lesson["homework"][0]).status_code in {403, 404}


def test_004_migration_preserves_existing_columns_rows_snapshots_and_history():
    url = os.environ.get("ANALYST_TEST_DATABASE_URL") or os.environ.get("TEST_DATABASE_URL")
    if not url:
        pytest.fail("Additive migration QA requires explicit test database")
    schema = "qa_al002_migration_" + uuid.uuid4().hex
    tables = ("account_users", "account_sessions", "learning_lessons", "learning_homework", "interview_sessions", "interview_history", "media_assets", "media_renditions")
    with psycopg.connect(url, autocommit=True, row_factory=dict_row) as conn:
        conn.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        try:
            conn.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
            for migration in sorted((ROOT / "migrations").glob("00[123]_*.sql")):
                conn.execute(migration.read_text())
            teacher, student, lesson, homework, run, history, asset = (str(uuid.uuid4()) for _ in range(7))
            for user, role in ((teacher, "teacher"), (student, "student")):
                conn.execute("INSERT INTO account_users(id,email,name,password_hash,role,created_at,updated_at) VALUES(%s,%s,%s,'legacy-hash',%s,%s,%s)", (user, role + "@migration-qa.local", role, role, NOW, NOW))
            conn.execute("INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(%s,%s,0,%s,%s)", ("a" * 64, student, NOW, NOW + 1000000))
            conn.execute("INSERT INTO learning_lessons(id,owner_id,title,body,published,created_at,updated_at,last_mutation_id) VALUES(%s,%s,'Legacy lesson','Старые материалы',1,%s,%s,'legacy-mutation')", (lesson, teacher, NOW, NOW))
            conn.execute("INSERT INTO learning_homework(id,lesson_id,title,description,lab,domain_id,level,minutes,position,created_at,updated_at) VALUES(%s,%s,'Legacy work','Исходное условие','debug','bookstore','middle',7,0,%s,%s)", (homework, lesson, NOW, NOW))
            config = '{"title":"Original snapshot","stages":[{"minutes":7,"description":"Старое условие"}]}'
            state = '{"stages":{"work":{"artifact":{"source":"SELECT 42;"},"deadlineAt":1796467620000,"attempt":2}},"notes":"Заметки"}'
            conn.execute("INSERT INTO interview_sessions(id,config_json,state_json,candidate_hash,observer_hash,revision,created_at,expires_at,report_expires_at,updated_at,owner_user_id,teacher_user_id,homework_id) VALUES(%s,%s,%s,%s,%s,9,%s,%s,%s,%s,%s,%s,%s)", (run, config, state, "b" * 64, "c" * 64, NOW, NOW + 1000000, NOW + 2000000, NOW, student, teacher, homework))
            conn.execute("INSERT INTO interview_history(id,session_id,stage_id,attempt,reason,snapshot_json,created_at,expires_at) VALUES(%s,%s,'work',2,'checkpoint',%s,%s,%s)", (history, run, state, NOW, NOW + 2000000))
            conn.execute("INSERT INTO media_assets(id,lesson_id,owner_id,name,kind,mime_type,expected_size,status,upload_key,object_key,object_version,verified_size,sha256,scan_status,created_at,updated_at,expires_at) VALUES(%s,%s,%s,'legacy.txt','document','text/plain',10,'ready',%s,%s,'immutable-version',10,%s,'clean',%s,%s,%s)", (asset, lesson, teacher, "uploads/" + asset, "media/" + asset, "d" * 64, NOW, NOW, NOW))
            columns = {}
            before = {}
            for table in tables:
                columns[table] = [row["column_name"] for row in conn.execute("SELECT column_name FROM information_schema.columns WHERE table_schema=%s AND table_name=%s ORDER BY ordinal_position", (schema, table)).fetchall()]
                before[table] = conn.execute(sql.SQL("SELECT {} FROM {} ORDER BY 1").format(sql.SQL(",").join(map(sql.Identifier, columns[table])), sql.Identifier(table))).fetchall()
            conn.execute((ROOT / "migrations/004_learning_courses.sql").read_text())
            for table in tables:
                after = conn.execute(sql.SQL("SELECT {} FROM {} ORDER BY 1").format(sql.SQL(",").join(map(sql.Identifier, columns[table])), sql.Identifier(table))).fetchall()
                assert after == before[table], table
            assert conn.execute("SELECT topic_id FROM learning_lessons WHERE id=%s", (lesson,)).fetchone()["topic_id"] is None
            assert conn.execute("SELECT archived FROM learning_homework WHERE id=%s", (homework,)).fetchone()["archived"] == 0
            assert conn.execute("SELECT COUNT(*) AS n FROM learning_courses").fetchone()["n"] == 0
        finally:
            conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


@pytest.fixture
def enrolled_media(courses_qa):
    """Use previously verified bytes read-only; never upload or delete an object."""
    from app.media.config import MediaSettings
    from app.media.storage import S3MediaStore

    env, graph = courses_qa, setup_course(courses_qa)
    source_url = os.environ.get("ANALYST_MEDIA_QA_SOURCE_DATABASE_URL")
    if not source_url:
        pytest.fail("Media ACL QA requires an explicit read-only metadata source DSN")
    settings = MediaSettings.from_env()
    if not settings.enabled:
        pytest.fail("Media ACL QA requires real configured storage")
    with psycopg.connect(source_url, autocommit=False, row_factory=dict_row) as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        source = conn.execute("SELECT * FROM media_assets WHERE status='ready' AND scan_status='clean' AND deleted_at IS NULL AND hls_generation IS NOT NULL ORDER BY created_at LIMIT 1").fetchone()
        assert source, "A pre-existing clean pinned HLS asset is required; this suite never bypasses AV"
        renditions = conn.execute("SELECT * FROM media_renditions WHERE asset_id=%s AND generation=%s ORDER BY path", (source["id"], source["hls_generation"])).fetchall()
        conn.rollback()
    asset_id = str(uuid.uuid4())
    original_id = source["id"]
    source.update(id=asset_id, lesson_id=graph.lesson["id"], owner_id=env.users["teacher"]["id"], upload_key="qa-reference/" + asset_id)
    with env.db.connect() as db:
        columns = list(source)
        db.execute(sql.SQL("INSERT INTO media_assets ({}) VALUES ({})").format(sql.SQL(",").join(map(sql.Identifier, columns)), sql.SQL(",").join(sql.Placeholder() for _ in columns)), tuple(source.values()))
        for row in renditions:
            row["asset_id"] = asset_id
            columns = list(row)
            db.execute(sql.SQL("INSERT INTO media_renditions ({}) VALUES ({})").format(sql.SQL(",").join(map(sql.Identifier, columns)), sql.SQL(",").join(sql.Placeholder() for _ in columns)), tuple(row.values()))
    store = S3MediaStore(settings)
    env.app.state.media_store = store
    paths = ["/api/media/lessons/" + graph.lesson["id"], "/api/media/" + asset_id + "/content"]
    for relative in ("master.m3u8", "v360/index.m3u8", "v360/seg000000.ts"):
        # Rendition heights vary; select the actual stored variant and segment.
        chosen = next((row["path"] for row in renditions if row["path"] == relative), None)
        if not chosen and relative.endswith("index.m3u8"):
            chosen = next((row["path"] for row in renditions if row["path"].endswith("/index.m3u8")), None)
        if not chosen and relative.endswith(".ts"):
            chosen = next((row["path"] for row in renditions if row["path"].endswith(".ts")), None)
        assert chosen, "Pinned asset must have master, variant, and segment metadata"
        paths.append("/api/media/" + asset_id + "/hls/" + ("" if chosen == "master.m3u8" else source["hls_generation"] + "/") + chosen)
    try:
        yield SimpleNamespace(env=env, graph=graph, paths=paths, relay=settings.relay_token, source_id=original_id)
    finally:
        # Only the random database schema is dropped by courses_qa. Source
        # objects, versions, rendition prefixes and final rows remain untouched.
        store.close()


def media_request(media, path, *, role="student", method="GET", range_=False):
    return media.env.client.request(method, path, headers=headers(media.env, role,
        **{"X-Analyst-Media-Relay": media.relay}, **({"Range": "bytes=0-9"} if range_ else {})))


@pytest.mark.parametrize("gate", ["member", "enrollment", "course_draft", "course_archived", "group_archived", "lesson_draft", "role", "session"])
def test_real_pinned_media_every_path_rechecks_enrollment_on_next_request(enrolled_media, gate):
    media = enrolled_media
    env, graph = media.env, media.graph
    for path in media.paths:
        assert media_request(media, path).status_code == 200
        assert media_request(media, path, role=None).status_code == 401
        assert media_request(media, path, role="student2").status_code in {403, 404}
        if "/lessons/" not in path:
            for method, range_ in (("GET", True), ("HEAD", False), ("HEAD", True)):
                allowed = media_request(media, path, method=method, range_=range_)
                assert allowed.status_code == 200 and "x-accel-redirect" in allowed.headers
                assert allowed.headers["cache-control"] == "private, no-store"
    if gate == "member":
        relation(env, graph.group, "members", active=False)
    elif gate == "enrollment":
        relation(env, graph.group, "enrollments", graph.course["id"], active=False)
    elif gate.startswith("course_"):
        edit_entity(env, "courses", graph.course, **({"published": False} if gate == "course_draft" else {"archived": True}))
    elif gate == "group_archived":
        edit_entity(env, "groups", visible(env, "teacher")["groups"][0], archived=True)
    elif gate == "lesson_draft":
        request(env, "PUT", "/lessons/" + graph.lesson["id"], {**graph.lesson, "expectedUpdatedAt": graph.lesson["updatedAt"], "published": False})
    else:
        with env.db.connect() as db:
            if gate == "role":
                db.run("UPDATE account_users SET role='teacher' WHERE id=%s", (env.users["student"]["id"],))
            else:
                db.run("DELETE FROM account_sessions WHERE user_id=%s", (env.users["student"]["id"],))
    for path in media.paths:
        methods = [("GET", False)] if "/lessons/" in path else [("GET", False), ("GET", True), ("HEAD", False), ("HEAD", True)]
        for method, range_ in methods:
            denied = media_request(media, path, method=method, range_=range_)
            assert denied.status_code in {401, 403, 404}, (gate, path, method, range_, denied.status_code)
            assert "x-accel-redirect" not in denied.headers
            assert "X-Amz" not in denied.text
        assert media_request(media, path, role="teacher").status_code == 200


def test_legacy_standalone_media_still_available_after_unrelated_group_revocation(enrolled_media):
    media = enrolled_media
    env, graph = media.env, media.graph
    # Explicitly detach only this QA lesson. The old public-lesson contract then
    # applies independently of group/enrollment/assignment activation.
    request(env, "PUT", "/lessons/" + graph.lesson["id"], {**graph.lesson, "topicId": None, "expectedUpdatedAt": graph.lesson["updatedAt"]})
    relation(env, graph.group, "members", active=False)
    for path in media.paths:
        assert media_request(media, path).status_code == 200
        assert media_request(media, path, role="student2").status_code == 200

"""Real PostgreSQL curation, stale-client admissions and progress preservation."""
from concurrent.futures import ThreadPoolExecutor

import pytest

from app.api.v1.labs import router as labs_router
from app.api.v1.live import router as live_router
from app.api.v1.customer import router as customer_router
from app.core.http import APIError
from app.services.lab_visibility import ensure_selections_visible
from test_accounts_learning import env, headers, lesson_payload
from test_interviews_live import cap, change, config, create, live_task


@pytest.fixture
def curated(env):
    for router in (labs_router, live_router, customer_router):
        env.app.include_router(router)
    return env


def path(lab="debug", exercise="debug-bookstore-middle"):
    return f"/api/labs/{lab}/exercises/{exercise}/visibility"


def toggle(env, hidden=True, version=0, lab="debug", exercise="debug-bookstore-middle", **extra):
    return env.client.patch(path(lab, exercise), json={"domainId": "bookstore", "hidden": hidden, "expectedVersion": version, **extra}, headers=headers(env, "admin"))


def test_admin_only_strict_origin_payload_and_fresh_role(curated):
    env = curated
    body = {"domainId": "bookstore", "hidden": True, "expectedVersion": 0}
    assert env.client.patch(path(), json=body, headers=headers(env)).status_code == 401
    for role in ("student", "teacher"):
        assert env.client.patch(path(), json=body, headers=headers(env, role)).status_code == 403
        assert env.client.get("/api/labs/debug/exercises?includeHidden=1", headers=headers(env, role)).status_code == 403
    assert env.client.patch(path(), json=body, headers={**headers(env, "admin"), "Origin": "https://evil.invalid"}).status_code == 403
    assert env.client.patch(path(), json=body, headers={"Cookie": env.cookies["admin"]}).status_code == 403
    for changes in ({"hidden": "false"}, {"expectedVersion": True}, {"expectedVersion": -1}, {"expectedVersion": 9007199254740991}, {"domainId": "bookstore' OR 1=1--"}, {"extra": "ignored?"}):
        assert env.client.patch(path(), json={**body, **changes}, headers=headers(env, "admin")).status_code == 400
    assert env.client.patch(path(), content="{}", headers={**headers(env, "admin"), "Content-Type": "text/plain"}).status_code == 415
    with env.db.connect() as db:
        db.run("UPDATE account_users SET role='teacher' WHERE id=%s", (env.users["admin"]["id"],))
    assert env.client.patch(path(), json=body, headers=headers(env, "admin")).status_code == 403
    with env.db.connect() as db:
        assert db.first("SELECT count(*) AS n FROM lab_exercise_visibility")["n"] == 0


def test_catalogue_hide_restore_is_immediate_and_private(curated):
    env = curated
    uri = "/api/labs/debug/exercises?domain=bookstore&grade=middle"
    assert len(env.client.get(uri, headers=headers(env, "student")).json()["exercises"]) == 1
    initial = env.client.get(uri + "&includeHidden=1", headers=headers(env, "admin")).json()["exercises"][0]
    assert (initial["hidden"], initial["visibilityVersion"], initial["visibilityUpdatedAt"]) == (False, 0, None)
    changed = toggle(env)
    assert changed.status_code == 200 and changed.json()["visibilityVersion"] == 1
    for role in ("student", "teacher", "admin"):
        assert env.client.get(uri, headers=headers(env, role)).json()["exercises"] == []
        assert env.client.get("/api/labs/debug/exercises/debug-bookstore-middle?domain=bookstore", headers=headers(env, role)).status_code == 404
    admin = env.client.get(uri + "&includeHidden=1", headers=headers(env, "admin"))
    assert admin.status_code == 200 and admin.json()["exercises"][0]["hidden"] is True
    assert not {"rubrics", "assessment", "materials", "expectedAnswer", "updatedBy"} & admin.json()["exercises"][0].keys()
    assert admin.headers["cache-control"] == "private, no-store"
    assert toggle(env, version=0).status_code == 409
    assert toggle(env, version=1).json()["visibilityVersion"] == 1, "idempotent no-op"
    assert toggle(env, hidden=False, version=1).json()["visibilityVersion"] == 2
    assert len(env.client.get(uri, headers=headers(env, "student")).json()["exercises"]) == 1
    with env.db.connect() as db:
        assert db.first("SELECT count(*) AS n FROM lab_exercise_visibility")["n"] == 1


def test_admin_revoked_during_validation_cannot_commit_visibility(curated, monkeypatch):
    import app.services.labs as module
    original = module.read_json
    def demote(request, **kwargs):
        value = original(request, **kwargs)
        with curated.db.connect() as db:
            db.run("UPDATE account_users SET role='teacher',auth_version=auth_version+1 WHERE id=%s", (curated.users["admin"]["id"],))
        return value
    monkeypatch.setattr(module, "read_json", demote)
    assert toggle(curated).status_code == 401
    with curated.db.connect() as db:
        assert db.first("SELECT count(*) AS n FROM lab_exercise_visibility")["n"] == 0


def test_grade_alias_and_domain_lab_composite_keys(curated):
    env = curated
    hidden = toggle(env, lab="sql", exercise="middle")
    assert hidden.status_code == 200 and hidden.json()["exerciseId"] == "order-totals"
    assert "order-totals" not in {x["id"] for x in env.client.get("/api/labs/sql/exercises?domain=bookstore", headers=headers(env, "student")).json()["exercises"]}
    assert env.client.get("/api/labs/sql/exercises?domain=booking", headers=headers(env, "student")).json()["exercises"]
    assert env.client.get("/api/labs/api/exercises?domain=bookstore", headers=headers(env, "student")).json()["exercises"]
    assert toggle(env, hidden=False, version=1, lab="sql", exercise="order-totals").json()["visibilityVersion"] == 2


def test_concurrent_admin_compare_and_set_has_one_winner(curated):
    assert toggle(curated).status_code == 200
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: toggle(curated, hidden=False, version=1).status_code, range(2)))
    assert sorted(results) == [200, 409]


def test_practice_hidden_direct_default_alias_denied_existing_work_preserved(curated):
    env = curated
    request = {"lab": "debug", "domainId": "bookstore", "level": "middle"}
    original = env.client.post("/api/learning/practice", json=request, headers=headers(env, "student"))
    assert original.status_code == 201
    assert toggle(env).status_code == 200
    resumed = env.client.post("/api/learning/practice", json=request, headers=headers(env, "student"))
    assert resumed.status_code == 200 and resumed.json()["id"] == original.json()["id"]
    assert env.client.get("/api/interviews/" + original.json()["id"], headers=headers(env, "student")).status_code == 200
    assert toggle(env, lab="sql", exercise="middle").status_code == 200
    for extra in ({}, {"exerciseId": "middle"}, {"exerciseId": "order-totals"}):
        response = env.client.post("/api/learning/practice", json={"lab": "sql", "domainId": "bookstore", "level": "middle", **extra}, headers=headers(env, "student"))
        assert response.status_code == 409 and response.json()["code"] == "EXERCISE_HIDDEN"


def test_new_interview_and_changed_choice_denied_but_existing_snapshot_works(curated):
    env = curated
    room = create(env)
    assert toggle(env).status_code == 200
    assert env.client.post("/api/interviews", json={"config": config()}, headers=headers(env, "teacher")).status_code == 409
    assert env.client.get("/api/interviews/" + room["id"], headers=cap(env, room)).status_code == 200
    assert change(env, room, "choose", 0, choices={"one": "debug-bookstore-middle"}).status_code == 200
    assert change(env, room, "choose", 1, choices={"one": "debug-bookstore-junior"}).status_code == 200
    denied = change(env, room, "choose", 2, choices={"one": "debug-bookstore-middle"})
    assert denied.status_code == 409 and denied.json()["code"] == "EXERCISE_HIDDEN"
    assert change(env, room, "start", 2, stageId="one").status_code == 200


def test_existing_homework_edit_and_start_survive_hide_new_reference_denied(curated):
    env = curated
    created = env.client.post("/api/learning/lessons", json=lesson_payload(), headers=headers(env, "teacher"))
    assert created.status_code == 201
    lesson = created.json()["lesson"]
    assert toggle(env).status_code == 200
    assert env.client.post("/api/learning/lessons", json=lesson_payload(), headers=headers(env, "teacher")).status_code == 409
    update = {**lesson_payload(), "expectedUpdatedAt": lesson["updatedAt"], "title": "Сохранение существующего урока", "homework": lesson["homework"]}
    saved = env.client.put("/api/learning/lessons/" + lesson["id"], json=update, headers=headers(env, "teacher"))
    assert saved.status_code == 200, saved.text
    started = env.client.post("/api/learning/homework/" + lesson["homework"][0]["id"] + "/start", json={}, headers=headers(env, "student"))
    assert started.status_code == 201
    with env.db.connect() as db:
        state = db.first("SELECT config_json FROM interview_sessions WHERE id=%s", (started.json()["id"],))
        assert "debug-bookstore-middle" in state["config_json"]


@pytest.mark.parametrize("lab,exercise", [("er", "middle"), ("sql", "middle"), ("api", "middle")])
def test_legacy_live_new_catalogue_reference_cannot_bypass_hide(curated, lab, exercise):
    env = curated
    assert toggle(env, lab=lab, exercise=exercise).status_code == 200
    payload = live_task(lab)
    payload["task"]["exerciseId"] = exercise
    denied = env.client.post("/api/live/rooms", json={"lab": lab, "taskPayload": payload}, headers=headers(env, "teacher"))
    assert denied.status_code == 409 and denied.json()["code"] == "EXERCISE_HIDDEN"


def test_direct_customer_hidden_task_rejected_before_model_call(curated):
    assert toggle(curated, lab="customer", exercise="customer-bookstore-middle").status_code == 200
    response = curated.client.post("/api/labs/customer/conversation", json={"domainId": "bookstore", "exerciseId": "customer-bookstore-middle", "message": "Кто пользователь?"}, headers=headers(curated, "student"))
    assert response.status_code == 409 and response.json()["code"] == "EXERCISE_HIDDEN"


def test_visibility_barrier_serializes_new_admission_against_admin_hide(curated):
    # Hold a real admission transaction. Admin hide must wait until it commits;
    # after hide commits no later new admission can cross the barrier.
    from threading import Event
    entered, release = Event(), Event()
    def admission():
        with curated.db.connect() as db, db.transaction():
            ensure_selections_visible(db, [("debug", "bookstore", "debug-bookstore-middle")])
            entered.set()
            assert release.wait(5)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(admission)
        assert entered.wait(5)
        second = pool.submit(toggle, curated)
        try:
            from concurrent.futures import TimeoutError
            with pytest.raises(TimeoutError):
                second.result(timeout=0.15)
        finally:
            release.set()
        first.result(timeout=5)
        assert second.result(timeout=5).status_code == 200
    with curated.db.connect() as db, db.transaction(), pytest.raises(APIError) as rejected:
        ensure_selections_visible(db, [("debug", "bookstore", "debug-bookstore-middle")])
    assert rejected.value.status == 409

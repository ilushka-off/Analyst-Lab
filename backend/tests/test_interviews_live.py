"""Real PostgreSQL protocol regressions for interview and legacy live APIs."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import copy
import hashlib
import json
from pathlib import Path
import uuid

import pytest

from app.core.http import APIError
from app.interviews.domain import canonical_json, normalize_interview_config, mutation_signature
from app.interviews.service import create_account_interview
from app.live.router import router as live_router
from app.live.service import normalize_state, normalize_task
from test_accounts_learning import env, headers, NOW, ORIGIN


@pytest.fixture
def rooms(env):
    env.app.include_router(live_router)
    return env


def config(lab="debug", minutes=1, **overrides):
    return {"title": "Проверка интервью", "domainId": "bookstore", "allowDomainChoice": True, "allowTaskChoice": True,
            "stages": [{"id": "one", "lab": lab, "title": "Задание", "description": "Опишите решение", "level": "middle", "minutes": minutes, "exerciseId": f"{lab}-bookstore-middle"}], **overrides}


def create(env, value=None, role="teacher"):
    response = env.client.post("/api/interviews", json={"config": value or config(), "ttlSeconds": 3600}, headers=headers(env, role))
    assert response.status_code == 201, response.text
    return response.json()


def cap(env, room, role="candidate", cookie=None):
    if cookie:
        name = "X-Live-Access" if "lab" in room else "X-Interview-Access"
        return headers(env, cookie, **{name: room[role + "Token"]})
    return headers(env, Authorization="Bearer " + room[role + "Token"])


def change(env, room, action, revision, role="candidate", cookie=None, **fields):
    payload = {"action": action, "revision": revision, "mutationId": str(uuid.uuid4()), **fields}
    return env.client.put("/api/interviews/" + room["id"], json=payload, headers=cap(env, room, role, cookie))


def test_normalized_catalog_covers_every_lab_domain_grade(rooms):
    data = json.loads((Path(__file__).resolve().parents[1] / "data/catalog.json").read_text())
    seen = 0
    for pair, exercises in data["exercisesByLabDomain"].items():
        lab, domain = pair.split(":")
        for exercise in exercises:
            normalized = normalize_interview_config({"domainId": domain, "stages": [{**exercise, "id": "one", "lab": lab, "exerciseId": exercise["id"], "level": "junior"}]})
            assert normalized["stages"][0]["level"] == exercise["level"]
            seen += 1
    assert seen == data["counts"]["exercises"] == 388


def test_canonical_json_keeps_legacy_number_thresholds_and_index_order():
    value = {"z": -0.0, "x": 1e-6, "y": 1e-7, "big": 1e20, "huge": 1e21, "2": "two", "10": "ten", "a": [True, None, 1.0]}
    expected = '{"2":"two","10":"ten","a":[true,null,1],"big":100000000000000000000,"huge":1e+21,"x":0.000001,"y":1e-7,"z":0}'
    assert canonical_json(value) == expected
    assert mutation_signature(value) == hashlib.sha256(expected.encode()).hexdigest()


@pytest.mark.parametrize("value", [True, {}, [], "1", 0, 181, 1.5])
def test_minutes_validation_does_not_accept_boolean_or_unbounded_values(value):
    candidate = config()
    candidate["stages"][0]["minutes"] = value
    with pytest.raises(APIError) as error:
        normalize_interview_config(candidate)
    assert error.value.status == 400


def test_collection_roles_hashes_and_candidate_private_data(rooms):
    env = rooms
    assert env.client.post("/api/interviews", json={"config": config()}, headers=headers(env)).status_code == 401
    assert env.client.post("/api/interviews", json={"config": config(), "role": "admin"}, headers=headers(env, "student")).status_code == 403
    created = create(env)
    assert created["rubrics"]["one"] and created["materials"]["one"]
    assert env.client.get("/api/interviews/" + created["id"], headers=cap(env, created, "observer")).status_code == 401
    assert env.client.get("/api/interviews/" + created["id"], headers=cap(env, created, "observer", "student")).status_code == 403
    observed = env.client.get("/api/interviews/" + created["id"], headers=cap(env, created, "observer", "teacher"))
    assert observed.status_code == 200 and observed.json()["rubrics"]["one"]
    candidate = env.client.get("/api/interviews/" + created["id"], headers=cap(env, created))
    assert candidate.status_code == 200 and not {"assessment", "rubrics", "materials"} & candidate.json().keys()
    assert candidate.headers["cache-control"] == "private, no-store"
    with env.db.connect() as db:
        stored = db.first("SELECT candidate_hash,observer_hash FROM interview_sessions WHERE id=%s", (created["id"],))
        assert stored["candidate_hash"] != created["candidateToken"] and len(stored["candidate_hash"]) == 64
    assert create(env, role="admin")["role"] == "observer"


def test_cas_idempotency_partial_poll_and_presence(rooms):
    env, created = rooms, create(rooms)
    path = "/api/interviews/" + created["id"]
    payload = {"action": "start", "stageId": "one", "revision": 0, "mutationId": str(uuid.uuid4())}
    start = env.client.put(path, json=payload, headers=cap(env, created))
    assert start.status_code == 200 and start.json()["revision"] == 1
    duplicate = env.client.put(path, json=payload, headers=cap(env, created))
    assert duplicate.status_code == 200 and duplicate.json()["duplicate"] is True
    assert env.client.put(path, json={**payload, "extra": "different"}, headers=cap(env, created)).status_code == 409
    conflict = change(env, created, "current-stage", 0, stageId="one")
    assert conflict.status_code == 409 and conflict.json()["revision"] == 1 and "state" in conflict.json()
    partial = env.client.get(path + "?since=1", headers=cap(env, created)).json()
    assert "state" not in partial and "history" not in partial and partial["revision"] == 1
    presence = env.client.post(path + "/presence", json={}, headers=cap(env, created))
    assert presence.status_code == 200 and presence.json()["presence"]["candidateAt"] == NOW
    assert env.client.get(path, headers=cap(env, created)).json()["revision"] == 1


def test_expired_save_locked_late_finish_keeps_last_accepted_answer(rooms):
    env, created = rooms, create(rooms)
    assert change(env, created, "start", 0, stageId="one").status_code == 200
    env.app.state.clock = lambda: NOW + 59000
    save = change(env, created, "save", 1, stageId="one", artifact={"source": "принято"}, expectedStageVersion=1)
    assert save.status_code == 200
    env.app.state.clock = lambda: NOW + 60000
    late = change(env, created, "save", 2, stageId="one", artifact={"source": "поздно"})
    assert late.status_code == 423 and late.json()["code"] == "STAGE_TIME_EXPIRED"
    finish = change(env, created, "finish", 2, stageId="one", artifact={"source": "поздно"})
    assert finish.status_code == 200 and finish.json()["state"]["stages"]["one"]["artifact"] == {"source": "принято"}


def test_staff_can_set_then_extend_time_and_candidate_cannot(rooms):
    env, created = rooms, create(rooms)
    assert change(env, created, "set-time", 0, stageId="one", minutes=2).status_code == 403
    assert change(env, created, "set-time", 0, "observer", "teacher", stageId="one", minutes=2).status_code == 200
    assert change(env, created, "start", 1, stageId="one").status_code == 200
    env.app.state.clock = lambda: NOW + 120000
    extended = change(env, created, "extend-time", 2, "observer", "teacher", stageId="one", minutes=3)
    assert extended.status_code == 200
    stage = extended.json()["state"]["stages"]["one"]
    assert stage["deadlineAt"] == NOW + 300000 and len(stage["timeGrants"]) == 1
    assert change(env, created, "save", 3, stageId="one", artifact={"source": "после продления"}).status_code == 200


def test_account_work_ignores_invitation_expiry_and_stays_untimed(rooms):
    env = rooms
    created = env.client.post("/api/learning/practice", json={"lab": "debug", "domainId": "bookstore", "level": "middle"}, headers=headers(env, "student"))
    assert created.status_code == 201, created.text
    path = "/api/interviews/" + created.json()["id"]
    env.app.state.clock = lambda: NOW + 500000
    loaded = env.client.get(path, headers=headers(env, "student"))
    assert loaded.status_code == 200 and loaded.json()["expiresAt"] is None and loaded.json()["accountBound"] is True
    assert loaded.json()["accountUserId"] == env.users["student"]["id"]
    assert loaded.json()["config"]["stages"][0]["untimed"] is True
    assert env.client.get(path, headers=headers(env, "teacher")).status_code == 403
    admin = env.client.get(path, headers=headers(env, "admin"))
    assert admin.status_code == 200 and admin.json()["accountUserId"] == env.users["admin"]["id"]
    started = env.client.put(path, json={"action": "start", "stageId": "work", "revision": 0, "mutationId": str(uuid.uuid4())}, headers=headers(env, "student"))
    assert started.status_code == 200 and started.json()["state"]["stages"]["work"]["deadlineAt"] is None
    # Creating an invitation performs cleanup; it must not remove this owned run.
    create(env)
    assert env.client.get(path, headers=headers(env, "student")).status_code == 200


def test_history_tie_order_and_bound_are_preserved(rooms):
    env, created = rooms, create(rooms)
    result = change(env, created, "start", 0, stageId="one")
    assert result.status_code == 200
    last_id = None
    for revision in range(1, 104):
        result = change(env, created, "checkpoint", revision, stageId="one")
        assert result.status_code == 200, result.text
        last_id = result.json()["history"][0]["id"]
    assert len(result.json()["history"]) == 100
    with env.db.connect() as db:
        rows = db.all("SELECT id,history_order FROM interview_history WHERE session_id=%s ORDER BY created_at DESC,history_order DESC", (created["id"],))
        assert len(rows) == 100 and rows[0]["id"] == last_id
    entry = env.client.get("/api/interviews/" + created["id"] + "/history/" + last_id, headers=cap(env, created))
    assert entry.status_code == 200 and entry.json()["snapshot"]["stage"]["attempt"] == 1


def test_two_writes_with_same_revision_do_not_lose_one_silently(rooms):
    env, created = rooms, create(rooms)
    assert change(env, created, "start", 0, stageId="one").status_code == 200
    def save(source):
        return change(env, created, "save", 1, stageId="one", artifact={"source": source}).status_code
    with ThreadPoolExecutor(max_workers=2) as pool:
        statuses = list(pool.map(save, ["первый", "второй"]))
    assert sorted(statuses) == [200, 409]
    loaded = env.client.get("/api/interviews/" + created["id"], headers=cap(env, created)).json()
    assert loaded["revision"] == 2 and loaded["state"]["stages"]["one"]["artifact"]["source"] in {"первый", "второй"}


def test_creation_revocation_between_input_and_write_cannot_issue_tokens(rooms, monkeypatch):
    env = rooms
    import app.interviews.service as module
    original = module.read_json
    def revoke(request, **options):
        value = original(request, **options)
        with env.db.connect() as db:
            db.run("UPDATE account_users SET role='student',auth_version=auth_version+1 WHERE id=%s", (env.users["teacher"]["id"],))
        return value
    monkeypatch.setattr(module, "read_json", revoke)
    response = env.client.post("/api/interviews", json={"config": config()}, headers=headers(env, "teacher"))
    assert response.status_code in {401, 403}
    with env.db.connect() as db:
        assert db.first("SELECT COUNT(*) AS n FROM interview_sessions")["n"] == 0
        assert db.first("SELECT COUNT(*) AS n FROM live_room_limits")["n"] == 0


def test_choose_removes_old_grade_and_is_unavailable_after_start(rooms):
    env, created = rooms, create(rooms)
    assessed = change(env, created, "assessment", 0, "observer", "teacher", assessment={"stages": {"one": {"scores": {"facts": 3}, "notes": "старое задание"}}})
    assert assessed.status_code == 200
    chosen = change(env, created, "choose", 1, choices={"one": "debug-bookstore-senior"})
    assert chosen.status_code == 200 and chosen.json()["config"]["stages"][0]["level"] == "senior"
    observer = env.client.get("/api/interviews/" + created["id"], headers=cap(env, created, "observer", "teacher")).json()
    assert "one" not in observer["assessment"]["stages"]
    assert change(env, created, "start", 2, stageId="one").status_code == 200
    assert change(env, created, "choose", 3, choices={"one": "debug-bookstore-junior"}).status_code == 409


def live_task(lab="er"):
    task = {"id": "initial", "title": "Книги", "description": "Спроектируйте решение", "domainId": "bookstore"}
    task["duration" if lab == "er" else "minutes"] = 20
    if lab == "sql":
        return {"version": 1, "kind": "sql-task", "dataset": "bookstore-v1", "dialect": "postgres", "task": task}
    return {"version": 1, "kind": "task" if lab == "er" else "api-task", "task": task}


def live_create(env, lab="er"):
    response = env.client.post("/api/live/rooms", json={"lab": lab, "taskPayload": live_task(lab)}, headers=headers(env, "teacher"))
    assert response.status_code == 201, response.text
    return response.json()


def live_state(room, **answer):
    lab = room["lab"]
    defaults = {"notes": "", "startedAt": NOW, "finishedAt": None}
    if lab == "er":
        defaults.update(code="Table books { id int [pk] }", positions={})
    elif lab == "sql":
        defaults.update(sql="SELECT 1;")
    else:
        defaults.update(source="openapi: 3.1.0", format="yaml")
    return {"snapshot": {**room["taskPayload"], "kind": {"er": "answer", "sql": "sql-answer", "api": "api-answer"}[lab], "answer": {**defaults, **answer}}, "extra": None}


@pytest.mark.parametrize("lab", ["er", "sql", "api"])
def test_legacy_live_roundtrip_roles_duplicate_and_conflict(rooms, lab):
    env, room = rooms, live_create(rooms, lab)
    path = "/api/live/rooms/" + room["id"]
    candidate = cap(env, room)
    assert env.client.get(path, headers=cap(env, room, "observer")).status_code == 401
    assert env.client.get(path, headers=cap(env, room, "observer", "student")).status_code == 403
    assert env.client.get(path, headers=cap(env, room, "observer", "teacher")).status_code == 200
    payload = {"baseRevision": 0, "mutationId": str(uuid.uuid4()), "state": live_state(room)}
    result = env.client.put(path, json=payload, headers=candidate)
    assert result.status_code == 200 and result.json()["revision"] == 1
    assert env.client.put(path, json=payload, headers=candidate).json()["revision"] == 1
    conflict = env.client.put(path, json={**payload, "mutationId": str(uuid.uuid4())}, headers=candidate)
    assert conflict.status_code == 409 and conflict.json()["state"]["snapshot"]["kind"] == payload["state"]["snapshot"]["kind"]
    assert env.client.put(path, json={**payload, "baseRevision": 1}, headers=cap(env, room, "observer", "teacher")).status_code == 403
    assert "state" not in env.client.get(path + "?since=1", headers=candidate).json()


def test_legacy_sql_unicode_answer_above_650kb_is_preserved(rooms):
    env, room = rooms, live_create(rooms, "sql")
    state = live_state(room, sql="漢" * 100000, notes="語" * 4000)
    state["extra"] = {"lastRun": {"kind": "query", "status": "success", "sql": "語" * 100000,
        "error": "漢" * 6000, "results": [{"columns": ["text"], "values": [["漢" * 2000] for _ in range(8)], "rowCount": 8, "truncated": False}]}}
    body = {"baseRevision": 0, "mutationId": str(uuid.uuid4()), "state": state}
    encoded = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
    assert 650000 < len(encoded) < 1050000
    saved = env.client.put("/api/live/rooms/" + room["id"], content=encoded, headers={**cap(env, room), "Content-Type": "application/json"})
    assert saved.status_code == 200, saved.text
    observed = env.client.get("/api/live/rooms/" + room["id"], headers=cap(env, room, "observer", "teacher"))
    assert observed.status_code == 200 and observed.json()["state"] == normalize_state("sql", state, room["taskPayload"])


def test_legacy_state_cannot_change_assigned_dialect_or_task(rooms):
    env, room = rooms, live_create(rooms, "sql")
    state = live_state(room)
    state["snapshot"]["dialect"] = "sqlite"
    response = env.client.put("/api/live/rooms/" + room["id"], json={"baseRevision": 0, "mutationId": str(uuid.uuid4()), "state": state}, headers=cap(env, room))
    assert response.status_code == 400
    assert env.client.get("/api/live/rooms/" + room["id"], headers=cap(env, room)).json()["revision"] == 0


def test_expired_invitation_retention_cleanup_commits_but_owned_runs_survive(rooms):
    env, interview, live = rooms, create(rooms), live_create(rooms)
    assert change(env, interview, "start", 0, stageId="one").status_code == 200
    with env.db.connect() as db:
        db.run("UPDATE interview_sessions SET expires_at=%s,report_expires_at=%s WHERE id=%s", (NOW, NOW, interview["id"]))
        db.run("UPDATE live_rooms SET expires_at=%s WHERE id=%s", (NOW, live["id"]))
    response = env.client.get("/api/interviews/" + interview["id"], headers=cap(env, interview, "observer", "teacher"))
    assert response.status_code == 410
    assert env.client.get("/api/live/rooms/" + live["id"], headers=cap(env, live)).status_code == 410
    with env.db.connect() as db:
        assert db.first("SELECT id FROM interview_sessions WHERE id=%s", (interview["id"],)) is None
        assert not db.all("SELECT id FROM interview_history WHERE session_id=%s", (interview["id"],))
        assert db.first("SELECT id FROM live_rooms WHERE id=%s", (live["id"],)) is None

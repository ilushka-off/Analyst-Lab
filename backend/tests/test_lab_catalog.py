"""Lab catalogue isolation, current authorization and persisted P2 work contracts."""
from __future__ import annotations

import copy
import json
from pathlib import Path
import uuid

import pytest

from app.api.v1.labs import router as labs_router
from app.core.config import Settings
from app.storages.catalog import Catalog
from test_accounts_learning import env, headers, NOW
from test_interviews_live import create, config, cap


@pytest.fixture
def labs(env):
    env.app.include_router(labs_router)
    return env


def test_catalog_requires_current_login_and_only_returns_requested_lab(labs):
    path = "/api/labs/debug/exercises?domain=bookstore&grade=middle"
    assert labs.client.get(path).status_code == 401
    for role in ("student", "teacher", "admin"):
        response = labs.client.get(path, headers=headers(labs, role))
        assert response.status_code == 200
        data = response.json()
        assert set(data) == {"lab", "domainId", "grade", "fingerprint", "exercises"}
        assert (data["lab"], data["domainId"], data["grade"]) == ("debug", "bookstore", "middle")
        assert data["exercises"]
        assert all((item["lab"], item["domainId"], item["level"]) == ("debug", "bookstore", "middle") for item in data["exercises"])
        assert response.headers["cache-control"] == "private, no-store"
        assert response.headers["vary"] == "Authorization, Cookie"
    with labs.db.connect() as db:
        db.run("UPDATE account_sessions SET expires_at=%s WHERE user_id=%s", (NOW, labs.users["student"]["id"]))
    assert labs.client.get(path, headers=headers(labs, "student")).status_code == 401, "cached catalogue must not cache authorization"


def test_catalog_errors_and_read_only_origin_contract(labs):
    client, auth = labs.client, headers(labs, "student")
    assert client.get("/api/labs/missing/exercises").status_code == 401
    assert client.get("/api/labs/missing/exercises", headers=auth).status_code == 404
    assert client.get("/api/labs/debug/exercises?domain=missing", headers=auth).status_code == 400
    assert client.get("/api/labs/debug/exercises?grade=expert", headers=auth).status_code == 400
    assert client.get("/api/labs/sql/exercises/debug-bookstore-middle?domain=bookstore", headers=auth).status_code == 404
    assert client.get("/api/labs/debug/exercises/debug-bookstore-middle?domain=booking", headers=auth).status_code == 404
    assert client.post("/api/labs/debug/exercises", json={}, headers={**auth, "Origin": "https://evil.invalid"}).status_code == 403
    assert client.post("/api/labs/debug/exercises", json={}, headers=auth).status_code == 405


def test_public_dto_drops_closed_fields_even_from_catalogue_materials(labs):
    exercise = labs.catalog.data["exercisesByLabDomain"]["debug:bookstore"][0]
    exercise.update(assessment={"secret": "closed"}, rubrics={"secret": "closed"}, materials={"secret": "closed"}, expectedAnswer="closed")
    exercise["caseMaterials"][0]["assessorNotes"] = "closed"
    response = labs.client.get("/api/labs/debug/exercises/" + exercise["id"] + "?domain=bookstore", headers=headers(labs, "student"))
    assert response.status_code == 200
    serialized = response.text
    assert "closed" not in serialized
    assert not {"assessment", "rubrics", "materials", "expectedAnswer"} & response.json()["exercise"].keys()
    assert "assessorNotes" not in response.json()["exercise"]["caseMaterials"][0]


def test_invitation_catalogue_reuses_room_permissions_and_domain_lock(labs):
    room = create(labs, config(allowDomainChoice=False))
    path = "/api/labs/debug/exercises?room=" + room["id"]
    response = labs.client.get(path, headers=cap(labs, room))
    assert response.status_code == 200
    assert response.json()["domainId"] == "bookstore"
    assert all(item["domainId"] == "bookstore" for item in response.json()["exercises"])
    assert not {"assessment", "rubrics", "materials"} & response.json().keys()
    assert labs.client.get(path + "&domain=booking", headers=cap(labs, room)).status_code == 403
    assert labs.client.get(path.replace("/debug/", "/sql/"), headers=cap(labs, room)).status_code == 403
    assert labs.client.get(path, headers=cap(labs, room, "observer")).status_code == 401
    assert labs.client.get(path, headers=cap(labs, room, "observer", "teacher")).status_code == 200
    assert labs.client.get("/api/labs/debug/exercises", headers=cap(labs, room)).status_code == 401
    assert labs.client.get(path, headers={"Authorization": "Bearer " + "x" * 43}).status_code == 403


class MemoryRedis:
    def __init__(self):
        self.values = {}

    def get(self, name):
        return self.values.get(name)

    def set(self, name, value, ex):
        self.values[name] = value


def test_public_cache_scopes_lab_filters_and_invalidates_changed_catalogue(tmp_path):
    source = Path(__file__).resolve().parents[1] / "data/catalog.json"
    target = tmp_path / "catalog.json"
    target.write_bytes(source.read_bytes())
    settings = Settings(database_url="postgresql://unused@localhost/test", redis_url="redis://localhost:1/0", catalog_path=target)
    first = Catalog(settings)
    first.redis.close()
    cache = MemoryRedis()
    first.redis = cache
    a = first.public_exercises("debug", "bookstore", "middle")
    a[0]["title"] = "mutated caller"
    assert first.public_exercises("debug", "bookstore", "middle")[0]["title"] != "mutated caller"
    b = first.public_exercises("debug", "booking", "middle")
    c = first.public_exercises("sql", "bookstore", "middle")
    assert all(item["domainId"] == "booking" for item in b)
    assert all(item["lab"] == "sql" for item in c)
    assert len(cache.values) == 3
    data = json.loads(target.read_text())
    data["exercisesByLabDomain"]["debug:bookstore"][0]["title"] = "new catalogue"
    target.write_text(json.dumps(data))
    second = Catalog(settings)
    second.redis.close()
    second.redis = cache
    assert second.fingerprint != first.fingerprint and second.prefix != first.prefix
    assert second.public_exercises("debug", "bookstore")[0]["title"] == "new catalogue"
    assert all(key.startswith((first.prefix, second.prefix)) for key in cache.values)


P2_ARTIFACTS = {
    "customer": {"source": "Подтверждённые требования", "notes": "Проверить допущения", "data": {"customer": {"scenarioId": "customer-bookstore-middle", "turns": [{"id": "turn-1", "question": "Кто подтверждает заказ?", "topicId": "approval", "answer": "Оператор"}], "confirmedFactIds": ["approval"]}}},
    "observability": {"source": "Гипотеза ссылается на L1 и T1", "notes": "Корреляция подтверждена", "data": {"findings": ["trace-104"], "nfr": "p95 < 500 ms"}},
    "data-flow": {"source": "@startuml\n[API] --> [Orders]\n@enduml", "notes": "Схема проверена", "data": {"diagramFormat": "plantuml", "flowSchema": '{"nodes":[{"id":"orders"}],"edges":[]}' }},
}


def test_p2_catalogue_preserves_every_domain_grade_and_private_assessment():
    data = json.loads((Path(__file__).resolve().parents[1] / "data/catalog.json").read_text())
    assert data["counts"] == {"modules": 17, "domains": 5, "grades": 4, "exercises": 368, "assessments": 1472}
    for lab in P2_ARTIFACTS:
        for domain in data["domains"]:
            exercises = data["exercisesByLabDomain"][lab + ":" + domain["id"]]
            assert len(exercises) == 4
            assert {item["level"] for item in exercises} == {"junior", "middle", "middle_plus", "senior"}
            for item in exercises:
                assert item["lab"] == lab and item["domainId"] == domain["id"]
                for grade in data["grades"]:
                    assessment = data["assessments"][":".join((lab, domain["id"], item["id"], grade["id"]))]
                    assert assessment["rubric"]["lab"] == lab
                    assert len(assessment["rubric"]["criteria"]) >= 4
                    assert assessment["materials"]["hints"]


@pytest.mark.parametrize("lab", list(P2_ARTIFACTS))
def test_p2_account_practice_persists_actual_artifact_and_keeps_authorization(labs, lab):
    request = {"lab": lab, "domainId": "bookstore", "level": "middle"}
    created = labs.client.post("/api/learning/practice", json=request, headers=headers(labs, "student"))
    assert created.status_code == 201, created.text
    path = "/api/interviews/" + created.json()["id"]
    assert labs.client.post("/api/learning/practice", json=request, headers=headers(labs, "student")).json()["id"] == created.json()["id"]
    artifact = copy.deepcopy(P2_ARTIFACTS[lab])
    artifact.update(startedAt=NOW, finishedAt=None)
    def mutate(action, revision, **fields):
        return labs.client.put(path, json={"action": action, "stageId": "work", "revision": revision, "mutationId": str(uuid.uuid4()), **fields}, headers=headers(labs, "student"))
    assert mutate("start", 0).status_code == 200
    assert mutate("save", 1, artifact=artifact).status_code == 200
    denied = labs.client.put(path, json={"action": "save", "stageId": "work", "revision": 2, "mutationId": str(uuid.uuid4()), "artifact": {"source": "rejected"}}, headers={**headers(labs, "student"), "Origin": "https://evil.invalid"})
    assert denied.status_code == 403
    assert mutate("finish", 2, artifact=artifact).status_code == 200
    reopened = labs.client.get(path, headers=headers(labs, "student"))
    assert reopened.status_code == 200
    assert reopened.json()["state"]["stages"]["work"]["artifact"] == artifact
    assert not {"assessment", "rubrics", "materials"} & reopened.json().keys()
    assert labs.client.get(path, headers=headers(labs, "teacher")).status_code == 403
    with labs.db.connect() as db:
        stored = db.first("SELECT state_json FROM interview_sessions WHERE id=%s", (created.json()["id"],))
        assert json.loads(stored["state_json"])["stages"]["work"]["artifact"] == artifact

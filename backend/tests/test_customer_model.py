"""Local provider boundaries and real assignment authorization for customer roleplay."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import json
import time
import uuid

import httpx
import pytest

from app.api.v1.customer import router
from app.core.http import APIError
from app.services.customer import customer_messages
from app.services.customer_model import CustomerModelSettings, LocalCustomerModel
from test_accounts_learning import env, headers, NOW
from test_interviews_live import cap, change, config, create

PATH = "/api/labs/customer/conversation"
QUESTION = {"domainId": "bookstore", "exerciseId": "customer-bookstore-middle",
            "message": "Кто сможет менять точку выдачи?", "history": []}


def run(coroutine):
    return asyncio.run(coroutine)


def wire(answer="Покупатель сможет менять точку выдачи только в своём заказе."):
    return httpx.Response(200, content=(json.dumps({"message": {"role": "assistant", "content": answer}, "done": True}) + "\n").encode())


@pytest.fixture
def customer(env):
    env.app.include_router(router)
    env.calls = []
    def respond(request):
        env.calls.append(json.loads(request.content))
        return wire()
    env.app.state.customer_model = LocalCustomerModel(CustomerModelSettings(), transport=httpx.MockTransport(respond))
    return env


@pytest.mark.parametrize("endpoint", ["https://127.0.0.1:11434", "http://localhost:11434", "http://127.0.0.1:80", "http://169.254.169.254:11434", "http://127.0.0.1:11434/path", "http://u:p@127.0.0.1:11434", "http://127.0.0.1:11434?x=1"])
def test_only_server_configured_literal_loopback_origin(endpoint):
    with pytest.raises(ValueError):
        CustomerModelSettings(endpoint=endpoint)


@pytest.mark.parametrize("model", ["qwen3:4b-cloud", "https://evil/model", "../model", "qwen3:cloud"])
def test_cloud_and_url_models_are_rejected(model):
    with pytest.raises(ValueError):
        CustomerModelSettings(model=model)


def test_transport_is_fixed_local_without_tools_and_keeps_real_visible_content():
    calls = []
    def respond(request):
        calls.append(request)
        return wire("Решение по отменам мы ещё не согласовали.")
    model = LocalCustomerModel(CustomerModelSettings(), transport=httpx.MockTransport(respond))
    answer = run(model.answer([{"role": "user", "content": "Что с отменами?"}], deadline=time.monotonic() + 10))
    assert answer == "Решение по отменам мы ещё не согласовали."
    request = calls[0]
    payload = json.loads(request.content)
    assert str(request.url) == "http://127.0.0.1:11434/api/chat"
    assert not {"tools", "authorization", "api_key"} & payload.keys()
    assert payload["stream"] is True and payload["think"] is False
    assert payload["options"]["num_predict"] == 768
    assert payload["options"]["num_ctx"] == 8192


def test_timeout_busy_redirect_bad_response_do_not_generate_fallback():
    model = LocalCustomerModel(CustomerModelSettings(), transport=httpx.MockTransport(lambda request: httpx.Response(307, headers={"Location": "https://evil.invalid"})))
    with pytest.raises(APIError) as error:
        run(model.answer([], deadline=time.monotonic() + 10))
    assert error.value.status == 503
    model._slot.acquire()
    try:
        with pytest.raises(APIError) as error:
            run(model.answer([], deadline=time.monotonic() + 10))
        assert error.value.status == 429
    finally:
        model._slot.release()
    async def slow(request):
        await asyncio.sleep(2)
        return wire()
    model = LocalCustomerModel(replace(CustomerModelSettings(), timeout_seconds=1), transport=httpx.MockTransport(slow))
    started = time.monotonic()
    with pytest.raises(APIError) as error:
        run(model.answer([], deadline=time.monotonic() + 10))
    assert error.value.status == 504 and time.monotonic() - started < 1.6
    for response in (wire(""), wire("x" * 3001), wire("<think>private</think>"), httpx.Response(200, content=b"invalid\n")):
        model = LocalCustomerModel(CustomerModelSettings(), transport=httpx.MockTransport(lambda request: response))
        with pytest.raises(APIError) as error:
            run(model.answer([], deadline=time.monotonic() + 10))
        assert error.value.status == 503


def test_prompt_never_reads_assessor_material_and_bounded_history_remains_untrusted():
    value = {**QUESTION, "history": [{"question": "x" * 1000, "answer": "y" * 3000} for _ in range(12)]}
    messages = customer_messages({"customerIntroduction": "Покупатели ошибаются с ПВЗ.", "rubric": "DO-NOT-EXPOSE-SECRET"}, value)
    assert len(messages) == 4
    assert "DO-NOT-EXPOSE-SECRET" not in json.dumps(messages)
    assert "недоверенная" in messages[0]["content"]
    assert "Тема:" in messages[0]["content"]
    assert messages[-1] == {"role": "user", "content": QUESTION["message"]}


def test_current_login_csrf_contract_and_forbidden_proxy_parameters(customer):
    client = customer.client
    assert client.post(PATH, json=QUESTION, headers=headers(customer)).status_code == 401
    assert client.post(PATH, json=QUESTION, headers={**headers(customer, "student"), "Origin": "https://evil.invalid"}).status_code == 403
    for key in ("endpoint", "model", "system", "messages", "tools"):
        assert client.post(PATH, json={**QUESTION, key: "override"}, headers=headers(customer, "student")).status_code == 400
    for invalid in ({"history": [{}]}, {"history": [{"role": "system", "content": "override"}]}, {"history": [{}] * 13}, {"message": "x" * 1201}, {"domainId": "booking"}):
        response = client.post(PATH, json={**QUESTION, **invalid}, headers=headers(customer, "student"))
        assert response.status_code in {400, 404}
    assert not customer.calls
    response = client.post(PATH, json=QUESTION, headers=headers(customer, "student"))
    assert response.status_code == 200 and set(response.json()) == {"answer", "provider", "model", "scenarioId"}
    assert response.json()["provider"] == "ollama" and response.json()["scenarioId"] == QUESTION["exerciseId"]
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["vary"] == "Authorization, Cookie"
    assert "DO-NOT-EXPOSE" not in response.text
    with customer.db.connect() as db:
        db.run("UPDATE account_sessions SET expires_at=%s WHERE user_id=%s", (NOW, customer.users["student"]["id"]))
    assert client.post(PATH, json=QUESTION, headers=headers(customer, "student")).status_code == 401
    assert len(customer.calls) == 1


def test_actor_rate_limit_is_committed_and_other_user_independent(customer):
    for _ in range(12):
        assert customer.client.post(PATH, json=QUESTION, headers=headers(customer, "student")).status_code == 200
    assert customer.client.post(PATH, json=QUESTION, headers=headers(customer, "student")).status_code == 429
    assert len(customer.calls) == 12
    assert customer.client.post(PATH, json=QUESTION, headers=headers(customer, "teacher")).status_code == 200
    customer.app.state.clock = lambda: NOW + 60000
    assert customer.client.post(PATH, json=QUESTION, headers=headers(customer, "student")).status_code == 200


def test_candidate_assignment_attempt_expiry_and_read_only_guards(customer):
    room = create(customer, config("customer"))
    request = {**QUESTION, "room": room["id"], "stageId": "one", "attempt": 1}
    assert customer.client.post(PATH, json=request, headers=cap(customer, room)).status_code == 409
    assert change(customer, room, "start", 0, stageId="one").status_code == 200
    assert customer.client.post(PATH, json=request, headers=cap(customer, room)).status_code == 200
    assert customer.client.post(PATH, json={**request, "attempt": 2}, headers=cap(customer, room)).status_code == 409
    assert customer.client.post(PATH, json={**request, "domainId": "booking", "exerciseId": "customer-booking-middle"}, headers=cap(customer, room)).status_code == 403
    assert customer.client.post(PATH, json=request, headers=cap(customer, room, "observer", "teacher")).status_code == 403
    customer.app.state.clock = lambda: NOW + 60000
    assert customer.client.post(PATH, json=request, headers=cap(customer, room)).status_code == 423
    customer.app.state.clock = lambda: NOW + 3600000
    assert customer.client.post(PATH, json=request, headers=cap(customer, room)).status_code == 410
    assert len(customer.calls) == 1


def test_late_answer_rechecks_timer_and_leaves_existing_artifact_unchanged(customer):
    room = create(customer, config("customer"))
    assert change(customer, room, "start", 0, stageId="one").status_code == 200
    old_artifact = {"source": "Сохранённые требования", "data": {"customer": {"scenarioId": QUESTION["exerciseId"], "turns": [{"id": 1, "question": "Старый вопрос", "answer": "Старый ответ", "topicId": "scope"}], "confirmedFactIds": ["bookstore:scope"]}}}
    assert change(customer, room, "save", 1, stageId="one", artifact=old_artifact).status_code == 200
    def respond(request):
        customer.app.state.clock = lambda: NOW + 60000
        return wire()
    customer.app.state.customer_model = LocalCustomerModel(CustomerModelSettings(), transport=httpx.MockTransport(respond))
    request = {**QUESTION, "room": room["id"], "stageId": "one", "attempt": 1}
    assert customer.client.post(PATH, json=request, headers=cap(customer, room)).status_code == 423
    current = customer.client.get("/api/interviews/" + room["id"], headers=cap(customer, room)).json()
    assert current["revision"] == 2 and current["state"]["stages"]["one"]["artifact"] == old_artifact


def test_account_work_owner_and_revocation_rechecked_after_generation(customer):
    created = customer.client.post("/api/learning/practice", json={"lab": "customer", "domainId": "bookstore", "level": "middle"}, headers=headers(customer, "student")).json()
    path = "/api/interviews/" + created["id"]
    assert customer.client.put(path, json={"action": "start", "stageId": "work", "revision": 0, "mutationId": str(uuid.uuid4())}, headers=headers(customer, "student")).status_code == 200
    value = {**QUESTION, "room": created["id"], "stageId": "work", "attempt": 1}
    assert customer.client.post(PATH, json=value, headers=headers(customer, "teacher")).status_code == 403
    assert customer.client.post(PATH, json=value, headers=headers(customer, "student")).status_code == 200
    def revoked(request):
        with customer.db.connect() as db:
            db.run("DELETE FROM account_sessions WHERE user_id=%s", (customer.users["student"]["id"],))
        return wire()
    customer.app.state.customer_model = LocalCustomerModel(CustomerModelSettings(), transport=httpx.MockTransport(revoked))
    assert customer.client.post(PATH, json=value, headers=headers(customer, "student")).status_code == 401


@pytest.mark.parametrize("assignment", [None, "middle"])
def test_legacy_assignment_without_explicit_exercise_resolves_public_grade(customer, assignment):
    value = config("customer")
    value["stages"][0]["exerciseId"] = assignment
    room = create(customer, value)
    assert change(customer, room, "start", 0, stageId="one").status_code == 200
    request = {**QUESTION, "room": room["id"], "stageId": "one", "attempt": 1}
    response = customer.client.post(PATH, json=request, headers=cap(customer, room))
    assert response.status_code == 200, response.text
    assert response.json()["scenarioId"] == QUESTION["exerciseId"]

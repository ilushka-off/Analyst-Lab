"""Reduced-pilot policy and real database compatibility boundaries."""
from dataclasses import replace
from types import SimpleNamespace
import asyncio
import pytest
from app.core.config import Settings
from app.core.deployment import account_policy, ensure_config_enabled, ensure_lab_enabled
from app.core.http import APIError
from app.services.customer import CustomerConversationService
from app.api.v1.labs import router as labs_router
from test_accounts_learning import env, headers
from test_interviews_live import config, create, cap


def settings(**overrides):
    return Settings(database_url="postgresql://test:test@localhost/test", redis_url="redis://localhost:9/0", **overrides)


def pilot(env):
    env.app.state.settings = replace(env.app.state.settings, deployment_profile="pilot", registration_enabled=False)
    env.app.include_router(labs_router)
    return env


def test_full_account_policy_shape_is_unchanged():
    assert account_policy(settings()) == {"registrationEnabled": True}
    assert account_policy(settings(registration_enabled=False)) == {"registrationEnabled": False}


@pytest.mark.parametrize("overrides", [{"deployment_profile": "invalid"}, {"deployment_profile": "pilot"}, {"deployment_profile": "pilot", "registration_enabled": False, "public_origin": "https://example.com"}, {"deployment_profile": "pilot", "registration_enabled": False, "public_origin": "http://192.0.2.1:8180"}])
def test_pilot_rejects_open_registration_unknown_profiles_and_public_origins(overrides):
    with pytest.raises(ValueError): settings(**overrides)


def test_pilot_policy_is_explicit_and_never_opens_customer_model_network():
    policy = settings(deployment_profile="pilot", registration_enabled=False)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(settings=policy)))
    assert account_policy(policy) == {"registrationEnabled": False, "deploymentProfile": "pilot", "capabilities": {"customer": False, "media": False}}
    with pytest.raises(APIError) as raised:
        asyncio.run(CustomerConversationService().handle(request))
    assert raised.value.status == 503 and raised.value.details["code"] == "FEATURE_DISABLED"
    ensure_lab_enabled(request, "broker")
    with pytest.raises(APIError): ensure_config_enabled(request, {"stages": [{"lab": "sql"}, {"lab": "customer"}]})


def test_pilot_config_customer_catalogue_and_new_creation(env):
    p = pilot(env)
    assert p.client.get("/api/account/config").json() == account_policy(p.app.state.settings)
    auth = headers(p, "student")
    customer = p.client.get("/api/labs/customer/exercises?domain=bookstore", headers=auth)
    assert customer.status_code == 503 and customer.json()["code"] == "FEATURE_DISABLED"
    assert p.client.get("/api/labs/broker/exercises?domain=bookstore", headers=auth).status_code == 200
    response = p.client.post("/api/learning/practice", json={"lab": "customer", "domainId": "bookstore", "level": "middle"}, headers=auth)
    assert response.status_code == 503 and response.json()["code"] == "FEATURE_DISABLED"
    response = p.client.post("/api/interviews", json={"config": config("customer")}, headers=headers(p, "teacher"))
    assert response.status_code == 503 and response.json()["code"] == "FEATURE_DISABLED"
    created = p.client.post("/api/learning/practice", json={"lab": "broker", "domainId": "bookstore", "level": "middle"}, headers=auth)
    assert created.status_code == 201
    assert p.client.get("/api/interviews/" + created.json()["id"], headers=auth).status_code == 200


def test_pilot_preserves_existing_customer_work_and_room_catalogue(env):
    invitation = create(env, config("customer"))
    payload = {"lab": "customer", "domainId": "bookstore", "level": "middle"}
    old = env.client.post("/api/learning/practice", json=payload, headers=headers(env, "student"))
    assert old.status_code == 201
    p = pilot(env)
    assert p.client.get("/api/interviews/" + old.json()["id"], headers=headers(p, "student")).status_code == 200
    reopened = p.client.post("/api/learning/practice", json=payload, headers=headers(p, "student"))
    assert reopened.status_code == 200 and reopened.json()["id"] == old.json()["id"]
    assert p.client.get("/api/interviews/" + invitation["id"], headers=cap(p, invitation)).status_code == 200
    assert p.client.get("/api/labs/customer/exercises?room=" + invitation["id"], headers=cap(p, invitation)).status_code == 200


@pytest.mark.parametrize("value", ["1", "true", "yes", ""])
def test_pilot_media_contradiction_is_refused_before_any_resource_is_opened(monkeypatch, value):
    import app.main as main
    monkeypatch.setenv("MEDIA_ENABLED", value)
    touched = []
    monkeypatch.setattr(main, "DatabasePool", lambda *a, **k: touched.append("database"))
    with pytest.raises(ValueError, match="MEDIA_ENABLED=0"):
        main.create_app(settings(deployment_profile="pilot", registration_enabled=False))
    assert touched == []


def test_legacy_live_api_also_refuses_new_customer_room(env):
    from app.live.router import router as live_router
    p = pilot(env); p.app.include_router(live_router)
    result = p.client.post("/api/live/rooms", json={"lab": "customer", "taskPayload": {}}, headers=headers(p, "teacher"))
    assert result.status_code == 503 and result.json()["code"] == "FEATURE_DISABLED"

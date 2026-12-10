"""Public reduced deployment: origin/cookie boundary and existing account data."""
from dataclasses import replace
from types import SimpleNamespace
import asyncio

import pytest
from app.api.v1.labs import router as labs_router
from app.core.config import Settings
from app.core.deployment import account_policy, ensure_config_enabled
from app.core.http import APIError
from app.services.customer import CustomerConversationService
from test_accounts_learning import env, headers, PASSWORD
from test_interviews_live import config, create, cap

ORIGIN = "https://analyst-lab.ru"


def settings(**overrides):
    return Settings(database_url="postgresql://test:test@localhost/test", redis_url="redis://localhost:9/0",
                    deployment_profile="public", registration_enabled=False, public_origin=ORIGIN, **overrides)


def public(env):
    env.app.state.settings = replace(env.app.state.settings, deployment_profile="public",
                                     registration_enabled=False, public_origin=ORIGIN)
    env.client.base_url = ORIGIN
    env.app.include_router(labs_router)
    return env


def auth(env, role=None):
    return {**headers(env, role), "Origin": ORIGIN}


@pytest.mark.parametrize("origin", [
    "https://analyst-lab.ru", "https://analyst-lab.ru/", "https://analyst-lab.test:18443",
    "https://xn--e1afmkfd.xn--p1ai",
])
def test_public_accepts_canonical_https_dns_origin(origin):
    policy = Settings(database_url="postgresql://test:test@localhost/test", redis_url="redis://localhost:9/0",
                      deployment_profile="public", registration_enabled=False, public_origin=origin)
    assert policy.public_origin == origin.rstrip("/")
    assert account_policy(policy) == {"registrationEnabled": False, "deploymentProfile": "public",
                                     "capabilities": {"customer": False, "media": False, "plantuml": False, "xlsx": False}}


@pytest.mark.parametrize("origin", [
    "http://analyst-lab.ru", "https://127.0.0.1", "https://[::1]", "https://localhost",
    "https://stage.localhost", "https://app.local", "https://app.internal", "https://app.invalid",
    "https://ANALYST-LAB.RU", "https://analyst-lab.ru.", "https://analyst-lab.ru:443",
    "https://analyst-lab.ru:0", "https://analyst-lab.ru:65536", "https://analyst-lab.ru:bad",
    "https://analyst-lab.ru:018443", "https://analyst-lab.ru/path", "https://analyst-lab.ru?x=1",
    "https://analyst-lab.ru#fragment", "https://user@analyst-lab.ru", "https://analyst_lab.ru",
    "https://-analyst.ru", "https://analyst-.ru", "https://analyst..ru", "https://аналитик.рф",
    " https://analyst-lab.ru", "https://analyst-lab.ru\n", "https://" + "a" * 64 + ".ru",
])
def test_public_refuses_noncanonical_insecure_or_non_dns_origins(origin):
    with pytest.raises(ValueError):
        Settings(database_url="postgresql://test:test@localhost/test", redis_url="redis://localhost:9/0",
                 deployment_profile="public", registration_enabled=False, public_origin=origin)


def test_public_refuses_open_registration():
    with pytest.raises(ValueError, match="REGISTRATION_ENABLED=0"):
        Settings(database_url="postgresql://test:test@localhost/test", redis_url="redis://localhost:9/0",
                 deployment_profile="public", registration_enabled=True, public_origin=ORIGIN)


@pytest.mark.parametrize("value", ["1", "true", "yes", ""])
def test_public_refuses_media_before_opening_resources(monkeypatch, value):
    import app.main as main
    monkeypatch.setenv("MEDIA_ENABLED", value)
    touched = []
    monkeypatch.setattr(main, "DatabasePool", lambda *a, **k: touched.append("database"))
    with pytest.raises(ValueError, match="MEDIA_ENABLED=0"):
        main.create_app(settings())
    assert touched == []


def test_public_refuses_customer_before_any_model_network():
    policy = settings()
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(settings=policy)))
    with pytest.raises(APIError) as raised:
        asyncio.run(CustomerConversationService().handle(request))
    assert raised.value.status == 503 and raised.value.details["code"] == "FEATURE_DISABLED"
    with pytest.raises(APIError):
        ensure_config_enabled(request, {"stages": [{"lab": "broker"}, {"lab": "customer"}]})


def test_public_login_uses_secure_cookie_and_preserves_existing_account_and_work(env):
    with env.db.connect() as db:
        before = db.first("SELECT password_hash FROM account_users WHERE id=%s", (env.users["student"]["id"],))["password_hash"]
    p = public(env)
    assert p.client.get("/api/account/config").json() == account_policy(p.app.state.settings)
    payload = {"email": "student@qa.local", "password": PASSWORD}
    for origin in ["http://localhost:8080", "http://analyst-lab.ru", "https://other.invalid"]:
        assert p.client.post("/api/account/login", json=payload, headers={"Origin": origin}).status_code == 403
    response = p.client.post("/api/account/login", json=payload, headers={"Origin": ORIGIN})
    assert response.status_code == 200 and response.json()["user"] == env.users["student"]
    cookie = response.headers["set-cookie"]
    assert "; Secure" in cookie and "; HttpOnly" in cookie and "; SameSite=Lax" in cookie and "; Path=/" in cookie
    assert "Domain=" not in cookie
    refreshed = p.client.post("/api/account/refresh", headers={"Origin": ORIGIN})
    assert refreshed.status_code == 200
    authenticated = {"Origin": ORIGIN, "Authorization": "Bearer " + refreshed.json()["accessToken"]}
    assert p.client.get("/api/account/me", headers=authenticated).json()["user"] == env.users["student"]
    task = {"lab": "broker", "domainId": "bookstore", "level": "middle"}
    created = p.client.post("/api/learning/practice", json=task, headers=authenticated)
    assert created.status_code == 201
    assert p.client.post("/api/learning/practice", json=task, headers=authenticated).json()["id"] == created.json()["id"]
    with env.db.connect() as db:
        assert db.first("SELECT password_hash FROM account_users WHERE id=%s", (env.users["student"]["id"],))["password_hash"] == before


def test_public_keeps_registration_and_customer_closed_and_broker_open(env):
    p = public(env)
    registration = p.client.post("/api/account/register", json={}, headers={"Origin": ORIGIN})
    assert registration.status_code == 403 and registration.json()["code"] == "REGISTRATION_DISABLED"
    assert p.client.get("/api/labs/broker/exercises?domain=bookstore", headers=auth(p, "student")).status_code == 200
    response = p.client.get("/api/labs/customer/exercises?domain=bookstore", headers=auth(p, "student"))
    assert response.status_code == 503 and response.json()["code"] == "FEATURE_DISABLED"
    response = p.client.post("/api/interviews", json={"config": config("customer")}, headers=auth(p, "teacher"))
    assert response.status_code == 503 and response.json()["code"] == "FEATURE_DISABLED"
    from app.live.router import router as live_router
    p.app.include_router(live_router)
    response = p.client.post("/api/live/rooms", json={"lab": "customer", "taskPayload": {}}, headers=auth(p, "teacher"))
    assert response.status_code == 503 and response.json()["code"] == "FEATURE_DISABLED"


def test_public_preserves_customer_documents_created_before_profile_change(env):
    invitation = create(env, config("customer"))
    payload = {"lab": "customer", "domainId": "bookstore", "level": "middle"}
    previous = env.client.post("/api/learning/practice", json=payload, headers=headers(env, "student"))
    assert previous.status_code == 201
    p = public(env)
    assert p.client.get("/api/interviews/" + previous.json()["id"], headers=auth(p, "student")).status_code == 200
    reopened = p.client.post("/api/learning/practice", json=payload, headers=auth(p, "student"))
    assert reopened.status_code == 200 and reopened.json()["id"] == previous.json()["id"]
    assert p.client.get("/api/interviews/" + invitation["id"], headers={**cap(p, invitation), "Origin": ORIGIN}).status_code == 200
    assert p.client.get("/api/labs/customer/exercises?room=" + invitation["id"], headers={**cap(p, invitation), "Origin": ORIGIN}).status_code == 200


@pytest.mark.parametrize("profile,registration,media,registration_env", [
    ("full", False, "0", "0"), ("full", True, "0", "0"),
    ("pilot", False, "1", "0"), ("public", False, "1", "0"),
    ("pilot", False, "0", "1"), ("public", False, "0", "1"),
])
def test_reduced_image_cannot_enable_full_profile_registration_or_media(monkeypatch, profile, registration, media, registration_env):
    import app.main as main
    monkeypatch.setenv("ANALYST_REDUCED_IMAGE", "1")
    monkeypatch.setenv("REGISTRATION_ENABLED", registration_env)
    monkeypatch.setenv("MEDIA_ENABLED", media)
    touched = []
    monkeypatch.setattr(main, "DatabasePool", lambda *a, **k: touched.append("database"))
    policy = Settings(database_url="postgresql://test:test@localhost/test", redis_url="redis://localhost:9/0",
                      deployment_profile=profile, registration_enabled=registration,
                      public_origin=ORIGIN if profile == "public" else "http://localhost:8080")
    with pytest.raises(ValueError):
        main.create_app(policy)
    assert touched == []


@pytest.mark.parametrize("profile", ["pilot", "public"])
def test_reduced_image_accepts_only_consistent_reduced_policy(monkeypatch, profile):
    from app.core.deployment import validate_runtime_profile
    monkeypatch.setenv("ANALYST_REDUCED_IMAGE", "1")
    monkeypatch.setenv("REGISTRATION_ENABLED", "0")
    monkeypatch.setenv("MEDIA_ENABLED", "0")
    policy = Settings(database_url="postgresql://test:test@localhost/test", redis_url="redis://localhost:9/0",
                      deployment_profile=profile, registration_enabled=False,
                      public_origin=ORIGIN if profile == "public" else "http://localhost:8080")
    validate_runtime_profile(policy)


@pytest.mark.parametrize("value", ["", "yes", "true", "2"])
def test_unknown_reduced_image_marker_is_refused(monkeypatch, value):
    from app.core.deployment import validate_runtime_profile
    monkeypatch.setenv("ANALYST_REDUCED_IMAGE", value)
    with pytest.raises(ValueError, match="ANALYST_REDUCED_IMAGE"):
        validate_runtime_profile(settings())


@pytest.mark.parametrize("profile", ["full", "pilot"])
def test_public_image_cannot_fall_back_to_another_profile(monkeypatch, profile):
    from app.core.deployment import validate_runtime_profile
    monkeypatch.setenv("ANALYST_PUBLIC_IMAGE", "1")
    policy = Settings(database_url="postgresql://test:test@localhost/test", redis_url="redis://localhost:9/0",
                      deployment_profile=profile, registration_enabled=False, public_origin="http://localhost:8080")
    with pytest.raises(ValueError, match="ANALYST_DEPLOYMENT_PROFILE=public"):
        validate_runtime_profile(policy)

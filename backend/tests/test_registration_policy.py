"""Closed-stage registration must not affect existing identities or progress."""
from dataclasses import replace

import pytest

from app.core.config import Settings
from test_accounts_learning import env, headers, PASSWORD


def test_registration_env_defaults_compatible_and_rejects_ambiguous_values(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "postgresql://unused.invalid/unused")
    monkeypatch.setenv("REDIS_URL", "redis://unused")
    monkeypatch.delenv("REGISTRATION_ENABLED", raising=False)
    assert Settings.from_env().registration_enabled is True
    monkeypatch.setenv("REGISTRATION_ENABLED", "0")
    assert Settings.from_env().registration_enabled is False
    monkeypatch.setenv("REGISTRATION_ENABLED", "1")
    assert Settings.from_env().registration_enabled is True
    for value in ("", "true", "false", "no", " 0", "2"):
        monkeypatch.setenv("REGISTRATION_ENABLED", value)
        with pytest.raises(ValueError, match="REGISTRATION_ENABLED"):
            Settings.from_env()


def identities(env):
    with env.db.connect() as db:
        return [dict(row) for row in db.all("SELECT * FROM account_users ORDER BY id")]


def test_closed_stage_refuses_direct_registration_before_any_account_write(env):
    env.app.state.settings = replace(env.app.state.settings, registration_enabled=False)
    before = identities(env)
    with env.db.connect() as db:
        sessions = db.first("SELECT count(*) AS n FROM account_sessions")["n"]
    body = {"email": "new@qa.local", "name": "New student", "password": PASSWORD}
    response = env.client.post("/api/account/register", json=body, headers=headers(env))
    assert response.status_code == 403
    assert response.json()["code"] == "REGISTRATION_DISABLED"
    assert "www-authenticate" not in response.headers
    assert "set-cookie" not in response.headers
    assert response.headers["cache-control"] == "private, no-store"
    assert identities(env) == before
    with env.db.connect() as db:
        assert db.first("SELECT count(*) AS n FROM account_sessions")["n"] == sessions
        assert db.first("SELECT count(*) AS n FROM account_rate_limits")["n"] == 0
    # The policy is also enforced for otherwise invalid bodies; no password job runs.
    assert env.client.post("/api/account/register", json={}, headers=headers(env)).status_code == 403


def test_closed_stage_keeps_existing_login_roles_and_saved_work_access(env):
    env.app.state.settings = replace(env.app.state.settings, registration_enabled=False)
    before = identities(env)
    for role in ("student", "teacher", "admin"):
        response = env.client.post("/api/account/login", json={"email": env.users[role]["email"], "password": PASSWORD}, headers=headers(env))
        assert response.status_code == 200
        assert response.json()["user"] == env.users[role]
        access = response.json()["accessToken"]
        auth = {"Authorization": "Bearer " + access}
        assert env.client.get("/api/account/me", headers=auth).json()["user"] == env.users[role]
        assert env.client.get("/api/learning", headers=auth).status_code == 200
    assert identities(env) == before


@pytest.mark.parametrize("enabled", [False, True])
def test_public_registration_capability_is_minimal_and_never_cached(env, enabled):
    env.app.state.settings = replace(env.app.state.settings, registration_enabled=enabled)
    response = env.client.get("/api/account/config")
    assert response.status_code == 200
    assert response.json() == {"registrationEnabled": enabled}
    assert response.headers["cache-control"] == "private, no-store"
    assert "set-cookie" not in response.headers


def test_open_localhost_registration_retains_existing_contract(env):
    assert env.app.state.settings.registration_enabled is True
    response = env.client.post("/api/account/register", json={"email": "local@qa.local", "name": "Local student", "password": PASSWORD}, headers=headers(env))
    assert response.status_code == 201
    assert response.json()["user"]["role"] == "student"
    auth = {"Authorization": "Bearer " + response.json()["accessToken"]}
    assert env.client.get("/api/account/me", headers=auth).status_code == 200

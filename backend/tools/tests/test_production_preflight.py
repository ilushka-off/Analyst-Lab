"""Offline production checks never deploy, inherit credentials or certify delivery."""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess

import pytest

SPEC = importlib.util.spec_from_file_location("production_preflight", Path(__file__).resolve().parents[1] / "production_preflight.py")
preflight = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(preflight)


@pytest.fixture
def settings():
    return {
        "ANALYST_ENV": "production", "PUBLIC_ORIGIN": "https://lab.acme.net", "REGISTRATION_ENABLED": "0",
        "TRUST_PROXY": "10.40.0.2,10.40.0.3", "DATABASE_URL": "postgresql://analyst_app:qa-only-long-passphrase-not-real@db.corp.internal/analyst?sslmode=verify-full",
        "REDIS_URL": "rediss://analyst_app:qa-only-long-passphrase-not-real@redis.corp.internal:6380/0", "DB_POOL_MIN": "1", "DB_POOL_MAX": "10",
        "MEDIA_ENABLED": "1", "S3_ENDPOINT_INTERNAL": "https://objects.acme.net", "S3_UPLOAD_ENDPOINT_PUBLIC": "https://objects.acme.net",
        "S3_REGION": "us-east-1", "S3_ACCESS_KEY_ID": "qa-access-id", "S3_SECRET_ACCESS_KEY": "qa-only-storage-secret-never-a-real-key-1234",
        "MEDIA_RELAY_TOKEN": "q" * 43, "S3_BUCKET_QUARANTINE": "acme-quarantine", "S3_BUCKET_MEDIA": "acme-media",
        "PRODUCTION_S3_MANAGED": "1", "PRODUCTION_S3_VERSIONING": "1", "PRODUCTION_S3_PUBLIC_ACCESS_BLOCK": "1",
        "BACKUP_DESTINATION": "s3://acme-independent-backups/analyst/", "BACKUP_FAILURE_DOMAIN": "independent-account",
        "BACKUP_SCOPE": "postgresql,s3-versions,private-config", "BACKUP_ENCRYPTION": "age",
        "BACKUP_AGE_RECIPIENT": "age1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0savhh7m",
        "BACKUP_INTERVAL_MINUTES": "60", "BACKUP_RETENTION_DAYS": "30", "BACKUP_RPO_MINUTES": "60", "BACKUP_RTO_MINUTES": "240",
        "BACKUP_RESTORE_DRILL_DAYS": "30", "GRAFANA_ORIGIN": "https://grafana.acme.net", "GRAFANA_CONTACT_POINT_UID": "ops-primary",
        "GRAFANA_CONTACT_SECRET_FILE": "/run/secrets/grafana-contact.json", "AV_WARNING_AGE_SECONDS": "259200",
        "MEDIA_AV_MAX_DB_AGE_SECONDS": "604800", "AV_OBSERVATION_MAX_AGE_SECONDS": "300",
    }


def codes(issues):
    return {(item["key"], item["code"]) for item in issues}


def accepted_gates(root):
    gates = []
    for identifier in sorted(preflight.GATE_IDS):
        proof = root / (identifier + ".json")
        proof.write_text(json.dumps({"accepted": True, "gateId": identifier}))
        gates.append({"id": identifier, "status": "closed", "requiredForExternalProduction": True,
                      "evidence": [{"path": proof.name, "sha256": hashlib.sha256(proof.read_bytes()).hexdigest()}]})
    return {"schemaVersion": 1, "gates": gates}


def test_complete_configuration_is_valid_but_does_not_assert_runtime(settings):
    assert set(settings) == preflight.KEYS
    assert preflight.validate_settings(settings) == []


@pytest.mark.parametrize("value", ["http://lab.acme.net", "https://localhost", "https://127.0.0.1", "https://10.2.3.4",
                                    "https://stage.localhost", "https://lab.example.com", "https://lab.invalid", "https://lab.local",
                                    "https://user:password@lab.acme.net", "https://lab.acme.net/path", "https://lab.acme.net?x=y",
                                    "https://lab.acme.net:broken", "https://[malformed"])
def test_external_origin_refuses_loopback_placeholder_and_insecure_urls(settings, value):
    settings["PUBLIC_ORIGIN"] = value
    assert ("PUBLIC_ORIGIN", "HTTPS_PUBLIC_ORIGIN_REQUIRED") in codes(preflight.validate_settings(settings))


@pytest.mark.parametrize("value", ["", "loopback", "0.0.0.0", "::", "10.0.0.0/8", "proxy.acme.net", "10.0.0.2,10.0.0.2"])
def test_proxies_must_be_exact_addresses(settings, value):
    settings["TRUST_PROXY"] = value
    assert ("TRUST_PROXY", "EXACT_PROXY_IPS_REQUIRED") in codes(preflight.validate_settings(settings))


@pytest.mark.parametrize("value", ["127.0.0.1", "::1", "127.0.0.1,::1"])
def test_exact_loopback_proxy_supports_same_host_production_edge(settings, value):
    settings["TRUST_PROXY"] = value
    assert preflight.validate_settings(settings) == []


@pytest.mark.parametrize("key,value,code", [
    ("REGISTRATION_ENABLED", "1", "REQUIRED_POLICY_VALUE"),
    ("ANALYST_ENV", "stage", "REQUIRED_POLICY_VALUE"),
    ("DATABASE_URL", "postgresql://analyst_app:short@db.corp.internal/analyst?sslmode=verify-full", "POSTGRES_RUNTIME_ROLE_AND_VERIFY_FULL_REQUIRED"),
    ("DATABASE_URL", "postgresql://analyst_app:long-qa-passphrase-abcdef@db.corp.internal/analyst?sslmode=require", "POSTGRES_RUNTIME_ROLE_AND_VERIFY_FULL_REQUIRED"),
    ("DATABASE_URL", "postgresql://postgres:long-qa-passphrase-abcdef@db.corp.internal/analyst?sslmode=verify-full", "POSTGRES_RUNTIME_ROLE_AND_VERIFY_FULL_REQUIRED"),
    ("DATABASE_URL", "postgresql://analyst_app:long-qa-passphrase-abcdef@db.corp.internal/analyst?sslmode=disable&sslmode=verify-full", "POSTGRES_RUNTIME_ROLE_AND_VERIFY_FULL_REQUIRED"),
    ("REDIS_URL", "redis://analyst_app:long-qa-passphrase-abcdef@redis.corp.internal/0", "REDIS_TLS_VERIFICATION_AND_ACL_USER_REQUIRED"),
    ("REDIS_URL", "rediss://default:long-qa-passphrase-abcdef@redis.corp.internal/0", "REDIS_TLS_VERIFICATION_AND_ACL_USER_REQUIRED"),
    ("REDIS_URL", "rediss://analyst_app:long-qa-passphrase-abcdef@redis.corp.internal/0?ssl_cert_reqs=none", "REDIS_TLS_VERIFICATION_AND_ACL_USER_REQUIRED"),
    ("REDIS_URL", "rediss://analyst_app:long-qa-passphrase-abcdef@redis.corp.internal/0?ssl_check_hostname=false", "REDIS_TLS_VERIFICATION_AND_ACL_USER_REQUIRED"),
    ("BACKUP_DESTINATION", "s3://acme-media/backup/", "INDEPENDENT_BUCKET_AND_PREFIX_REQUIRED"),
    ("BACKUP_DESTINATION", "s3://user:password@acme-backups/backup/", "INDEPENDENT_BUCKET_AND_PREFIX_REQUIRED"),
    ("BACKUP_SCOPE", "postgresql", "PG_OBJECT_VERSIONS_AND_PRIVATE_CONFIG_REQUIRED"),
    ("BACKUP_ENCRYPTION", "none", "REQUIRED_POLICY_VALUE"),
    ("BACKUP_INTERVAL_MINUTES", "61", "INTERVAL_EXCEEDS_RPO"),
    ("BACKUP_RESTORE_DRILL_DAYS", "31", "DRILL_EXCEEDS_RETENTION"),
    ("BACKUP_RPO_MINUTES", "50000", "RETENTION_MUST_COVER_TWO_RPO_WINDOWS"),
    ("MEDIA_AV_MAX_DB_AGE_SECONDS", "604801", "MAXIMUM_SEVEN_DAY_AV_POLICY_REQUIRED"),
    ("AV_WARNING_AGE_SECONDS", "604800", "WARNING_MUST_PRECEDE_STALE_CUTOFF"),
    ("DB_POOL_MAX", "101", "POOL_LIMITS_INVALID"),
    ("GRAFANA_CONTACT_SECRET_FILE", "../private-contact", "ABSOLUTE_SECRET_REFERENCE_REQUIRED"),
])
def test_sensitive_policy_boundaries_fail_closed(settings, key, value, code):
    settings[key] = value
    assert code in {item["code"] for item in preflight.validate_settings(settings)}


@pytest.mark.parametrize("parameter", ["user=postgres", "u%73er=postgres", "password=short", "host=localhost", "hostaddr=127.0.0.1", "port=5433",
                                          "dbname=postgres", "service=privileged", "servicefile=/private/service", "passfile=/private/pgpass"])
def test_postgres_query_cannot_override_the_validated_authority(settings, parameter):
    settings["DATABASE_URL"] += "&" + parameter
    assert ("DATABASE_URL", "POSTGRES_RUNTIME_ROLE_AND_VERIFY_FULL_REQUIRED") in codes(preflight.validate_settings(settings))


@pytest.mark.parametrize("key,username", [("DATABASE_URL", "%70ostgres"), ("DATABASE_URL", "analyst%5fowner"),
                                           ("REDIS_URL", "%64efault"), ("REDIS_URL", "%61dmin")])
def test_reserved_roles_are_checked_after_url_decoding(settings, key, username):
    settings[key] = settings[key].replace("analyst_app:", username + ":", 1)
    assert any(item["key"] == key and item["code"] in {
        "POSTGRES_RUNTIME_ROLE_AND_VERIFY_FULL_REQUIRED", "REDIS_TLS_VERIFICATION_AND_ACL_USER_REQUIRED"
    } for item in preflight.validate_settings(settings))


def test_age_recipient_checksum_is_verified(settings):
    recipient = settings["BACKUP_AGE_RECIPIENT"]
    assert preflight.age_recipient(recipient)
    assert not preflight.age_recipient(recipient[:-1] + "q")
    assert not preflight.age_recipient(recipient.upper())


def test_parser_never_expands_shell_or_process_environment(monkeypatch):
    monkeypatch.setenv("PUBLIC_ORIGIN", "https://lab.acme.net")
    values, issues = preflight.parse_settings('PUBLIC_ORIGIN=${PUBLIC_ORIGIN}\nREGISTRATION_ENABLED=0\nREGISTRATION_ENABLED=1\nSECRET_CANARY=do-not-echo\n')
    assert values["PUBLIC_ORIGIN"] == "${PUBLIC_ORIGIN}"
    assert values["REGISTRATION_ENABLED"] == "0"
    assert ("REGISTRATION_ENABLED", "DUPLICATE_KEY") in codes(issues)
    assert "SECRET_CANARY" not in json.dumps(issues)
    assert any(item["code"] == "MISSING_OR_PLACEHOLDER" for item in preflight.validate_settings(values))


def test_parser_rejects_embedded_control_characters_and_bad_quotes():
    values, issues = preflight.parse_settings('PUBLIC_ORIGIN=https://lab.\tacme.net\nS3_REGION="unclosed\n')
    assert values == {}
    assert {item["code"] for item in issues} == {"CONTROL_CHARACTERS_REFUSED", "UNBALANCED_QUOTES"}


def test_open_and_missing_release_gates_cannot_be_bypassed_by_ready_flag(tmp_path):
    document = {"schemaVersion": 1, "productionReady": True, "gates": [
        {"id": identifier, "status": "open", "requiredForExternalProduction": True} for identifier in sorted(preflight.GATE_IDS)]}
    assert len(preflight.validate_gates(document, tmp_path)) == 3
    assert preflight.validate_gates({"schemaVersion": 1, "gates": []}, tmp_path)


def test_closed_gates_require_matching_hash_and_exact_acceptance_tag(tmp_path):
    document = accepted_gates(tmp_path)
    assert preflight.validate_gates(document, tmp_path) == []
    first = document["gates"][0]
    (tmp_path / first["evidence"][0]["path"]).write_text('{"accepted":false}')
    assert preflight.validate_gates(document, tmp_path) == [{"key": first["id"], "code": "ACCEPTED_HASHED_EVIDENCE_REQUIRED"}]


@pytest.mark.parametrize("proof_value", [{"accepted": False, "gateId": "storage-support"},
                                         {"accepted": True, "gateId": "different-gate"}])
def test_valid_hash_cannot_replace_exact_acceptance_tag(tmp_path, proof_value):
    document = accepted_gates(tmp_path)
    item = document["gates"][0]["evidence"][0]
    proof = tmp_path / item["path"]
    proof.write_text(json.dumps(proof_value))
    item["sha256"] = hashlib.sha256(proof.read_bytes()).hexdigest()
    assert preflight.validate_gates(document, tmp_path)


@pytest.mark.parametrize("document", [None, [], {"schemaVersion": True, "gates": []},
                                       {"schemaVersion": 1, "gates": [{"id": []}]}])
def test_malformed_gate_document_is_a_closed_result(tmp_path, document):
    assert preflight.validate_gates(document, tmp_path)


@pytest.mark.parametrize("path", ["../outside.json", ".local/private.json", ".env", "secrets/private.json", "/absolute.json"])
def test_gate_proof_cannot_read_private_or_escaping_paths(tmp_path, path):
    document = accepted_gates(tmp_path)
    document["gates"][0]["evidence"][0]["path"] = path
    assert preflight.validate_gates(document, tmp_path)


def test_gate_proof_symlink_is_refused(tmp_path):
    document = accepted_gates(tmp_path)
    item = document["gates"][0]["evidence"][0]
    proof = tmp_path / item["path"]
    target = tmp_path / "other.json"
    proof.rename(target)
    proof.symlink_to(target)
    assert preflight.validate_gates(document, tmp_path)


def test_non_regular_gate_evidence_is_refused_without_waiting_for_a_writer(tmp_path):
    document = accepted_gates(tmp_path)
    item = document["gates"][0]["evidence"][0]
    proof = tmp_path / item["path"]
    proof.unlink()
    os.mkfifo(proof)
    assert preflight.validate_gates(document, tmp_path) == [
        {"key": document["gates"][0]["id"], "code": "ACCEPTED_HASHED_EVIDENCE_REQUIRED"}]


@pytest.mark.parametrize("kind", ["fifo", "oversized"])
def test_cli_refuses_non_regular_or_oversized_gate_document(settings, tmp_path, capsys, kind):
    env = tmp_path / "private.env"
    env.write_text("\n".join(key + "=" + value for key, value in settings.items()))
    env.chmod(0o600)
    gates = tmp_path / "gates.json"
    if kind == "fifo":
        os.mkfifo(gates)
    else:
        gates.write_bytes(b"x" * (1024 * 1024 + 1))
    assert preflight.main(["--env-file", str(env), "--gates-file", str(gates)]) == 1
    assert json.loads(capsys.readouterr().out)["issues"] == [
        {"key": "dependency-gates", "code": "GATE_DOCUMENT_UNREADABLE"}]


@pytest.mark.parametrize("target", ["gate-document", "gate-proof"])
def test_nested_json_is_a_closed_result_without_a_traceback(settings, tmp_path, capsys, monkeypatch, target):
    env = tmp_path / "private.env"
    env.write_text("\n".join(key + "=" + value for key, value in settings.items()))
    env.chmod(0o600)
    document = accepted_gates(tmp_path)
    gates = tmp_path / "gates.json"
    nested = b"[" * 2000 + b'"never-echo-nested-canary"' + b"]" * 2000
    if target == "gate-document":
        gates.write_bytes(nested)
    else:
        item = document["gates"][0]["evidence"][0]
        (tmp_path / item["path"]).write_bytes(nested)
        item["sha256"] = hashlib.sha256(nested).hexdigest()
        gates.write_text(json.dumps(document))
    monkeypatch.setattr(preflight, "ROOT", tmp_path)
    assert preflight.main(["--env-file", str(env), "--gates-file", str(gates)]) == 1
    report = capsys.readouterr().out
    assert "never-echo-nested-canary" not in report and "Traceback" not in report
    assert len(json.loads(report)["issues"]) == 1


def observation(now, age=86400):
    fmt = lambda value: datetime.fromtimestamp(value, timezone.utc).isoformat()
    return {"schemaVersion": 1, "observedAtUTC": fmt(now), "databaseCreatedAtUTC": fmt(now-age),
            "databaseVersion": 28205, "scannerAvailable": True}


@pytest.mark.parametrize("age,expected", [(86400, None), (259200, "DATABASE_AGE_WARNING"), (604801, "DATABASE_STALE"), (-3601, "DATABASE_TIMESTAMP_IN_FUTURE")])
def test_offline_av_age_boundaries(settings, age, expected):
    now = 1800000000
    found = preflight.validate_av_observation(observation(now, age), settings, now=now)
    assert ({item["code"] for item in found} == {expected}) if expected else not found


def test_stale_observation_does_not_certify_current_scanner(settings):
    now = 1800000000
    assert preflight.validate_av_observation(observation(now-301), settings, now=now) == [
        {"key": "av-observation", "code": "OBSERVATION_STALE_OR_FUTURE"}]
    value = observation(now)
    value["scannerAvailable"] = False
    assert preflight.validate_av_observation(value, settings, now=now) == [
        {"key": "av-observation", "code": "SCANNER_UNAVAILABLE"}]


def test_cli_has_no_network_or_write_and_never_echoes_secrets(settings, monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(socket, "create_connection", lambda *_a, **_kw: pytest.fail("network is forbidden"))
    monkeypatch.setattr(subprocess, "run", lambda *_a, **_kw: pytest.fail("subprocess is forbidden"))
    monkeypatch.setattr(preflight, "ROOT", tmp_path)
    env = tmp_path / "production.env"
    env.write_text("\n".join(key + "=" + value for key, value in settings.items()))
    env.chmod(0o600)
    gates = tmp_path / "gates.json"
    gates.write_text(json.dumps(accepted_gates(tmp_path)))
    before = {path.name: path.read_bytes() for path in tmp_path.iterdir()}
    assert preflight.main(["--env-file", str(env), "--gates-file", str(gates)]) == 0
    output = capsys.readouterr().out
    report = json.loads(output)
    assert report["status"] == "CONFIGURATION_CHECKS_PASSED"
    assert not report["productionReady"] and not report["networkChecksPerformed"] and not report["runtimeChanged"]
    for key in ("DATABASE_URL", "REDIS_URL", "S3_SECRET_ACCESS_KEY", "MEDIA_RELAY_TOKEN"):
        assert settings[key] not in output
    assert before == {path.name: path.read_bytes() for path in tmp_path.iterdir()}


@pytest.mark.parametrize("unsafe", ["permissions", "symlink", "oversized"])
def test_cli_refuses_unsafe_input_without_raw_exception_or_content(tmp_path, capsys, unsafe):
    env = tmp_path / "private.env"
    env.write_text("SECRET_CANARY=never-print-this")
    env.chmod(0o600)
    if unsafe == "permissions":
        env.chmod(0o644)
    elif unsafe == "symlink":
        target = tmp_path / "actual.env"; env.rename(target); env.symlink_to(target)
    else:
        env.write_text("x" * 65537)
    assert preflight.main(["--env-file", str(env), "--gates-file", str(tmp_path / "absent.json")]) == 1
    report = capsys.readouterr().out
    assert "PRIVATE_REGULAR_INPUT_REQUIRED" in report
    assert "SECRET_CANARY" not in report and "never-print-this" not in report and str(env) not in report

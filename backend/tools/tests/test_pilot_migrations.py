"""Verified-backup admission and writer fencing for in-place pilot upgrades."""
import json
import sys

import pytest
from test_pilot import pilot, prepared, backup_fixture


AVAILABLE = [("001_initial", "a" * 64, "CREATE TABLE sample(id integer);"),
             ("010_interviewer_role", "b" * 64, "ALTER TABLE sample ADD COLUMN role text;")]
ROWS = [["001_initial", "a" * 64]]


def verified_backup(data):
    name, path, metadata = backup_fixture(data)
    proof_name = name[:-7] + "-restore-abcdef01.json"
    pilot.private_write(path.parent / proof_name, {"kind": "analyst-pilot-restore", "source": name,
        "installationId": data["installationId"], "status": "verified", "qaDatabaseRemoved": True,
        "liveDatabaseModified": False})
    metadata.update(restoreVerified=True, restoreProof=proof_name)
    pilot.private_write(path.with_suffix(".json"), metadata, replace=True)
    return name, path, metadata


@pytest.fixture
def upgrade(prepared, monkeypatch):
    data, values = prepared
    name, path, metadata = verified_backup(data)
    calls = []; queries = []; stopped = False
    def resources(*_args):
        return {service: {"State": {"Status": "exited" if stopped and service in {"api", "nginx"} else "running"}}
                for service in pilot.SERVICES}
    def run(args, _values, **kwargs):
        nonlocal stopped
        calls.append(args)
        if "stop" in args:
            stopped = True
        return b""
    def sql(_data, _values, source, database="analyst"):
        queries.append(source)
        return json.dumps(ROWS).encode() if source.startswith("SELECT json_agg") else b""
    monkeypatch.setattr(pilot, "own_resources", resources)
    monkeypatch.setattr(pilot, "run", run)
    monkeypatch.setattr(pilot, "sql", sql)
    monkeypatch.setattr(pilot, "migration_sources", lambda: AVAILABLE)
    monkeypatch.setattr(pilot, "snapshot", lambda *_args: metadata["snapshot"])
    return data, values, name, path, metadata, calls, queries


def test_upgrade_only_applies_missing_migration_and_leaves_existing_writers_stopped(upgrade, capsys):
    data, values, name, _path, _metadata, calls, queries = upgrade
    pilot.migrate(data, values, name)
    assert len(calls) == 1 and calls[0][-5:] == ["stop", "--timeout", "30", "nginx", "api"]
    transaction = queries[-1]
    assert transaction.startswith("BEGIN;") and transaction.endswith("COMMIT;")
    assert "pg_advisory_xact_lock(hashtextextended('analyst-lab-migration:public',0))" in transaction
    assert transaction.index("Existing migration history changed") < transaction.index("ALTER TABLE sample")
    assert "CREATE TABLE sample" not in transaction
    assert "INSERT INTO schema_migrations" in transaction and "010_interviewer_role" in transaction
    result = json.loads(capsys.readouterr().out)
    assert result["migrated"] == ["010_interviewer_role"] and result["writersRemainStopped"] is True
    assert result["databaseImageChanged"] is False


def test_current_database_is_a_read_only_no_op_without_backup(upgrade, monkeypatch, capsys):
    data, values, _name, _path, _metadata, calls, _queries = upgrade
    monkeypatch.setattr(pilot, "migration_sources", lambda: AVAILABLE[:1])
    pilot.migrate(data, values, None)
    assert calls == []
    assert json.loads(capsys.readouterr().out)["alreadyCurrent"] is True


def test_different_ledger_is_refused_before_writer_changes(upgrade, monkeypatch):
    data, values, name, _path, _metadata, calls, _queries = upgrade
    monkeypatch.setattr(pilot, "sql", lambda *_args, **_kwargs: b'[["001_initial","wrong"]]')
    with pytest.raises(RuntimeError, match="migration history differs"):
        pilot.migrate(data, values, name)
    assert calls == []


@pytest.mark.parametrize("mutation", ["unverified", "foreign", "hash", "proof", "path"])
def test_unverified_or_foreign_backup_prevents_stopping_services(upgrade, mutation):
    data, values, name, path, metadata, calls, queries = upgrade
    if mutation == "unverified": metadata["restoreVerified"] = False
    if mutation == "foreign": metadata["installationId"] = "foreign"
    if mutation == "hash": metadata["sha256"] = "0" * 64
    if mutation == "path": metadata["restoreProof"] = "../../foreign.json"
    if mutation == "proof":
        proof_path = path.parent / metadata["restoreProof"]
        proof = json.loads(pilot.private_read(proof_path)); proof["qaDatabaseRemoved"] = False
        pilot.private_write(proof_path, proof, replace=True)
    pilot.private_write(path.with_suffix(".json"), metadata, replace=True)
    with pytest.raises(RuntimeError):
        pilot.migrate(data, values, name)
    assert calls == [] and len(queries) == 1


def test_stale_backup_fences_writers_but_does_not_apply_sql(upgrade, monkeypatch):
    data, values, name, _path, _metadata, calls, queries = upgrade
    monkeypatch.setattr(pilot, "snapshot", lambda *_args: {"tables": {"changed": True}})
    with pytest.raises(RuntimeError, match="changed after the verified backup"):
        pilot.migrate(data, values, name)
    assert len(calls) == 1 and "stop" in calls[0]
    assert len(queries) == 1


def test_failed_migration_never_resumes_old_application(upgrade, monkeypatch):
    data, values, name, _path, _metadata, calls, _queries = upgrade
    def sql(_data, _values, source):
        if source.startswith("SELECT json_agg"):
            return json.dumps(ROWS).encode()
        raise RuntimeError("DDL rejected")
    monkeypatch.setattr(pilot, "sql", sql)
    with pytest.raises(RuntimeError, match="DDL rejected"):
        pilot.migrate(data, values, name)
    assert len(calls) == 1 and "stop" in calls[0]


def test_interviewer_operator_action_uses_same_interactive_account_path(prepared, monkeypatch):
    data, _values = prepared; created = []
    monkeypatch.setattr(sys, "argv", ["pilot.py", "interviewer"])
    monkeypatch.setattr(pilot, "docker_preflight", lambda *_args: {})
    monkeypatch.setattr(pilot, "own_resources", lambda *_args: {})
    monkeypatch.setattr(pilot, "create_account", lambda observed, values, role: created.append((observed, role)))
    pilot.main()
    assert created == [(data, "interviewer")]
    assert "'interviewer'" in pilot.ACCOUNT_SCRIPT


def test_migration_symlink_is_refused_before_reading_source(prepared):
    data, _values = prepared
    folder = pilot.ROOT / "backend/migrations"; folder.mkdir(parents=True)
    (folder / "010_interviewer_role.sql").symlink_to(pilot.directory() / "compose.env")
    with pytest.raises(RuntimeError, match="Unsafe migration source"):
        pilot.migration_sources()

"""Private pilot lifecycle checks; no Docker, database or network calls."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

SPEC = importlib.util.spec_from_file_location("pilot_under_test", Path(__file__).resolve().parents[1] / "pilot.py")
pilot = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pilot)


@pytest.fixture
def prepared(tmp_path, monkeypatch):
    monkeypatch.setattr(pilot, "ROOT", tmp_path)
    data = pilot.prepare()
    _, values = pilot.load()
    return data, values


def test_prepare_is_private_idempotent_and_does_not_replace_credentials(prepared):
    data, values = prepared
    before = (pilot.directory() / "compose.env").read_bytes()
    assert pilot.prepare() == data
    assert (pilot.directory() / "compose.env").read_bytes() == before
    assert pilot.directory().stat().st_mode & 0o777 == 0o700
    assert all((pilot.directory() / name).stat().st_mode & 0o777 == 0o600 for name in ["manifest.json", "compose.env"])
    assert len({values[key] for key in pilot.SECRETS}) == 4
    assert all(len(values[key]) == 43 for key in pilot.SECRETS)
    assert pilot.compose(data)[-1].endswith("configs/pilot/compose.yml")


@pytest.mark.parametrize("port", [22, 80, 443, 1023, 65536, True])
def test_prepare_refuses_nonprivate_port_ranges_before_writing(tmp_path, monkeypatch, port):
    monkeypatch.setattr(pilot, "ROOT", tmp_path)
    with pytest.raises(RuntimeError):
        pilot.prepare(port=port)
    assert not (tmp_path / ".local").exists()


@pytest.mark.parametrize("prefix", ["10.0.0", "172.15.20", "172.32.0", "172.29.256", "172.29.1.0/24", "172.29.1;bad"])
def test_network_prefix_is_a_bounded_private_subnet(prefix):
    with pytest.raises((RuntimeError, ValueError)):
        pilot.validate_prefix(prefix)


def test_existing_settings_cannot_be_silently_reconfigured(prepared):
    with pytest.raises(RuntimeError, match="different settings"):
        pilot.prepare(port=18180)


def test_foreign_checkout_and_public_secret_modes_are_refused(prepared):
    data, _ = prepared
    file = pilot.directory() / "manifest.json"
    data["root"] = "/another/checkout"
    pilot.private_write(file, data, replace=True)
    with pytest.raises(RuntimeError, match="another installation"):
        pilot.load()
    data["root"] = str(pilot.ROOT)
    pilot.private_write(file, data, replace=True)
    (pilot.directory() / "compose.env").chmod(0o644)
    with pytest.raises(RuntimeError, match="Unsafe private"):
        pilot.load()


def test_symlink_private_parent_is_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(pilot, "ROOT", tmp_path)
    target = tmp_path / "other"; target.mkdir()
    (tmp_path / ".local").symlink_to(target, target_is_directory=True)
    with pytest.raises(RuntimeError, match="symlink"):
        pilot.prepare()
    assert not list(target.iterdir())


def test_partial_state_is_not_replaced(tmp_path, monkeypatch):
    monkeypatch.setattr(pilot, "ROOT", tmp_path)
    (tmp_path / ".local/pilot").mkdir(mode=0o700, parents=True)
    (pilot.directory() / "compose.env").write_text("original incomplete state")
    with pytest.raises(RuntimeError, match="Partial"):
        pilot.prepare()
    assert (pilot.directory() / "compose.env").read_text() == "original incomplete state"


def test_unknown_or_interpolated_private_environment_is_refused(prepared):
    path = pilot.directory() / "compose.env"
    with path.open("a") as stream:
        stream.write("PILOT_PORT=${POISON}\n")
    with pytest.raises(RuntimeError, match="malformed"):
        pilot.load()


def test_compose_cannot_inherit_caller_policy_or_password_values(monkeypatch):
    monkeypatch.setenv("PILOT_PORT", "443")
    monkeypatch.setenv("POSTGRES_PASSWORD", "private-canary")
    monkeypatch.setenv("COMPOSE_FILE", "/foreign/compose.yml")
    monkeypatch.setenv("DOCKER_CONTEXT", "owned-test-context")
    result = pilot.process_environment()
    assert not {"PILOT_PORT", "POSTGRES_PASSWORD", "COMPOSE_FILE"} & result.keys()
    assert result["DOCKER_CONTEXT"] == "owned-test-context"
    assert result["COMPOSE_PARALLEL_LIMIT"] == "1"


def config(data):
    return {"services": {name: {"environment": {}, "ports": []} for name in pilot.SERVICES}}


def valid_config(data):
    document = config(data)
    document["services"]["nginx"]["ports"] = [{"host_ip": "127.0.0.1", "published": str(data["port"]), "target": 8080}]
    document["services"]["api"]["environment"] = {"MEDIA_ENABLED": "0", "ANALYST_DEPLOYMENT_PROFILE": "pilot",
        "REGISTRATION_ENABLED": "0", "PUBLIC_ORIGIN": "http://localhost:" + str(data["port"])}
    return document


def fake_docker(monkeypatch, data, document=None, version="28.1.0"):
    calls = []
    def run(args, values, **kwargs):
        calls.append(args)
        if args[:2] == ["docker", "version"]:
            return version.encode()
        if "--format" in args and "config" in args:
            return json.dumps(document or valid_config(data)).encode()
        return b""
    monkeypatch.setattr(pilot, "run", run)
    return calls


def test_docker_older_than_loopback_fix_is_refused(prepared, monkeypatch):
    data, values = prepared
    calls = fake_docker(monkeypatch, data, version="27.5.1")
    with pytest.raises(RuntimeError, match="28"):
        pilot.docker_preflight(data, values)
    assert len(calls) == 1


@pytest.mark.parametrize("mutation", ["public", "database", "media", "registration", "profile", "heavy", "privileged"])
def test_preflight_refuses_public_bindings_and_profile_expansion(prepared, monkeypatch, mutation):
    data, values = prepared; document = valid_config(data)
    if mutation == "public":document["services"]["nginx"]["ports"][0]["host_ip"] = "0.0.0.0"
    if mutation == "database":document["services"]["postgres"]["ports"] = [{"host_ip": "127.0.0.1", "published": "5432", "target": 5432}]
    if mutation == "media":document["services"]["api"]["environment"]["MEDIA_ENABLED"] = "1"
    if mutation == "registration":document["services"]["api"]["environment"]["REGISTRATION_ENABLED"] = "1"
    if mutation == "profile":document["services"]["api"]["environment"]["ANALYST_DEPLOYMENT_PROFILE"] = "full"
    if mutation == "heavy":document["services"]["clamav"] = {}
    if mutation == "privileged":document["services"]["api"]["privileged"] = True
    fake_docker(monkeypatch, data, document)
    with pytest.raises(RuntimeError):
        pilot.docker_preflight(data, values)


def test_current_private_config_is_accepted(prepared, monkeypatch):
    data, values = prepared
    fake_docker(monkeypatch, data)
    assert pilot.docker_preflight(data, values) == valid_config(data)


def test_foreign_container_labels_refuse_all_actions(prepared, monkeypatch):
    data, values = prepared
    def run(args, _values, **kwargs):
        if args[:2] == ["docker", "ps"]:return b"exact-owned-container-id\n"
        return json.dumps([{"Config": {"Labels": {"com.docker.compose.project": data["project"],
                                                  "org.analyst.pilot.installation": "foreign"}}}]).encode()
    monkeypatch.setattr(pilot, "run", run)
    with pytest.raises(RuntimeError, match="another pilot"):
        pilot.own_resources(data, values)


def test_overlapping_foreign_network_is_refused(prepared, monkeypatch):
    data, values = prepared
    calls = []
    def run(args, _values, **kwargs):
        calls.append(args)
        if "ls" in args:return b"existing\n"
        return json.dumps([{"Labels": {}, "IPAM": {"Config": [{"Subnet": "172.29.0.0/16"}]}}]).encode()
    monkeypatch.setattr(pilot, "run", run)
    with pytest.raises(RuntimeError, match="overlaps"):
        pilot.network_preflight(data, values)
    assert all("create" not in call and "rm" not in call for call in calls)


def test_diagnostics_redact_credentials_and_connection_urls(prepared, monkeypatch):
    _, values = prepared
    def execute(args, **kwargs):
        return subprocess.CompletedProcess(args, 1, b"", (values["POSTGRES_PASSWORD"] + " postgresql://owner:other-private-pass@db/analyst").encode())
    monkeypatch.setattr(subprocess, "run", execute)
    with pytest.raises(RuntimeError):
        pilot.run(["docker", "test"], values)
    diagnostic = pilot.private_read(pilot.directory() / "last-error.log").decode()
    assert values["POSTGRES_PASSWORD"] not in diagnostic and "other-private-pass" not in diagnostic
    assert "redacted" in diagnostic


def test_password_mismatch_does_not_start_a_database_operation(prepared, monkeypatch):
    data, values = prepared
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    supplied = iter(["qa@example.test", "QA Student"])
    monkeypatch.setattr("builtins.input", lambda _: next(supplied))
    passwords = iter(["first-private-password", "different-private-password"])
    monkeypatch.setattr(pilot.getpass, "getpass", lambda _: next(passwords))
    monkeypatch.setattr(pilot, "run", lambda *_args, **_kwargs: pytest.fail("No Docker call expected"))
    with pytest.raises(RuntimeError, match="differ"):
        pilot.create_account(data, values, "student")


def test_account_password_is_stdin_only_and_not_persisted(prepared, monkeypatch, capsys):
    data, values = prepared
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    supplied = iter(["qa@example.test", "QA Student"])
    monkeypatch.setattr("builtins.input", lambda _: next(supplied))
    password = "private-student-password-canary"
    monkeypatch.setattr(pilot.getpass, "getpass", lambda _: password)
    def execute(args, _values, **kwargs):
        assert password not in json.dumps(args)
        assert json.loads(kwargs["input"])["password"] == password
        return b'{"created":true,"role":"student"}'
    monkeypatch.setattr(pilot, "run", execute)
    pilot.create_account(data, values, "student")
    assert password not in capsys.readouterr().out
    assert all(password.encode() not in path.read_bytes() for path in pilot.directory().iterdir())


def backup_fixture(data):
    dest = pilot.safe_directory(pilot.directory() / "backups", create=True)
    name = "pilot-20261210T120000Z-1234abcd.pgdump"
    path = dest / name; pilot.private_write(path, b"test-only-backup")
    metadata = {"format": 1, "kind": "analyst-pilot-backup", "project": data["project"],
        "installationId": data["installationId"], "rootSha256": pilot.root_hash(), "filename": name,
        "bytes": path.stat().st_size, "sha256": pilot.file_hash(path), "snapshot": {"tables": {"account_users": {"rows": 3, "sha256": "expected"}}, "sequences": {}, "structure": {}}}
    pilot.private_write(path.with_suffix(".json"), metadata)
    return name, path, metadata


@pytest.mark.parametrize("name", ["analyst", "../../foreign.pgdump", "/tmp/private.pgdump", "qa_pilot_restore_123"])
def test_restore_never_accepts_arbitrary_paths_or_live_database_names(prepared, name):
    data, values = prepared
    with pytest.raises(RuntimeError, match="filename"):
        pilot.verify_backup(data, values, name)


def test_corrupt_backup_is_refused_before_any_database_call(prepared, monkeypatch):
    data, values = prepared; name, path, _ = backup_fixture(data)
    path.write_bytes(b"corrupt")
    monkeypatch.setattr(pilot, "sql", lambda *_args, **_kwargs: pytest.fail("No SQL expected"))
    with pytest.raises(RuntimeError, match="checksum"):
        pilot.verify_backup(data, values, name)


@pytest.mark.parametrize("restore_fails", [False, True])
def test_restore_only_creates_and_drops_its_new_qa_database(prepared, monkeypatch, restore_fails):
    data, values = prepared; name, _, metadata = backup_fixture(data)
    calls = []
    def sql(_data, _values, source, database="analyst"):
        calls.append((source, database))
        return b"0\n"
    monkeypatch.setattr(pilot, "sql", sql)
    monkeypatch.setattr(pilot, "own_resources", lambda *_args: {})
    monkeypatch.setattr(pilot, "snapshot", lambda *_args: metadata["snapshot"])
    def run(args, _values, **kwargs):
        assert "--no-owner" in args and "--exit-on-error" in args
        assert kwargs["stdin"].read() == b"test-only-backup"
        if restore_fails:raise RuntimeError("Restore failed")
        return b""
    monkeypatch.setattr(pilot, "run", run)
    if restore_fails:
        with pytest.raises(RuntimeError, match="Restore failed"):
            pilot.verify_backup(data, values, name)
    else:
        pilot.verify_backup(data, values, name)
    ddl = [source for source, _ in calls if source.startswith(("CREATE", "DROP"))]
    assert len(ddl) == 2 and '"qa_pilot_restore_' in ddl[0] and '"qa_pilot_restore_' in ddl[1]
    assert all(database == "postgres" for _, database in calls)
    assert not any('DROP DATABASE "analyst"' in source for source, _ in calls)


def test_snapshot_covers_sequences_and_schema_permissions_before_restore_acceptance(prepared, monkeypatch):
    data, values = prepared; queries = []
    expected = {"tables": {"account_users": {"rows": 1, "sha256": "hash"}}, "sequences": {"history_order": {"lastValue": 17, "isCalled": True}}, "structure": {}}
    def sql(_data, _values, query, database="analyst"):
        queries.append(query)
        if "FROM pg_tables" in query:return b'["account_users"]'
        if "SELECT count(*) FROM" in query:return b'{"account_users":1}'
        if "FROM pg_sequences" in query:return b'["history_order"]'
        return json.dumps(expected).encode()
    monkeypatch.setattr(pilot, "sql", sql)
    assert pilot.snapshot(data, values) == expected
    query = queries[-1]
    for token in ["last_value", "is_called", "pg_get_triggerdef", "pg_get_constraintdef", "pg_indexes", "relacl", "nspacl", "identity_generation", "sha256"]:
        assert token in query


def test_backup_restores_only_previously_running_services(prepared, monkeypatch):
    data, values = prepared; calls = []; waits = []; stopped = False
    def resources(*_args):
        return {name: {"State": {"Status": "exited" if name == "nginx" or (name == "api" and stopped) else "running"}} for name in pilot.SERVICES}
    monkeypatch.setattr(pilot, "own_resources", resources)
    monkeypatch.setattr(pilot, "snapshot", lambda *_args: {"tables": {"account_users": {"rows": 0}}, "sequences": {}, "structure": {}})
    monkeypatch.setattr(pilot, "wait_ready", lambda *_args, **kwargs: waits.append(kwargs["services"]))
    def run(args, _values, **kwargs):
        nonlocal stopped
        calls.append(args)
        if "stop" in args:stopped = True
        if "start" in args:stopped = False
        if "pg_dump" in args:kwargs["stdout"].write(b"test-dump")
        return b""
    monkeypatch.setattr(pilot, "run", run)
    pilot.backup(data, values)
    assert waits == [["api"]]
    assert [call[-1] for call in calls if "start" in call] == ["api"]
    assert not any("start" in call and "nginx" in call for call in calls)


def test_build_revision_marks_dirty_source_instead_of_claiming_head(prepared, monkeypatch):
    _, values = prepared
    monkeypatch.setattr(pilot, "run", lambda args, _values: b"a" * 40 if "rev-parse" in args else b" M source.py\n")
    assert pilot.build_revision(values) == "working-tree"
    monkeypatch.setattr(pilot, "run", lambda args, _values: b"a" * 40 if "rev-parse" in args else b"")
    assert pilot.build_revision(values) == "a" * 40


def test_status_is_available_while_a_mutating_operation_holds_the_lock(prepared, monkeypatch):
    data, values = prepared
    monkeypatch.setattr(sys, "argv", ["pilot.py", "status"])
    monkeypatch.setattr(pilot, "docker_preflight", lambda *_args: {})
    monkeypatch.setattr(pilot, "status", lambda *_args: None)
    monkeypatch.setattr(pilot, "control_lock", lambda: pytest.fail("Read-only status must not take mutation lock"))
    pilot.main()


def test_control_lock_contention_has_a_fixed_operator_message(prepared):
    with pilot.control_lock():
        with pytest.raises(RuntimeError, match="Another pilot operation"):
            with pilot.control_lock():
                pytest.fail("Contended operation cannot enter")

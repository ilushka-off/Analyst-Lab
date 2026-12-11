"""Public transition preserves the existing pilot identity and only starts reviewed images."""
import json
from types import SimpleNamespace
import subprocess
import sys

import pytest
from test_pilot import pilot, prepared, valid_config, fake_docker


def network(data):
    return {"Name": data["project"] + "_frontplane", "Driver": "bridge", "Labels": pilot.expected_labels(data),
            "IPAM": {"Config": [{"Subnet": "172.30.0.0/16", "Gateway": "172.30.0.1"}]}}


@pytest.fixture
def configured(prepared, monkeypatch):
    data, values = prepared
    calls = []
    monkeypatch.setattr(pilot, "own_resources", lambda *_args: {})
    def run(args, _values, **kwargs):
        calls.append(args)
        assert args == ["docker", "network", "inspect", data["project"] + "_frontplane"]
        return json.dumps([network(data)]).encode()
    monkeypatch.setattr(pilot, "run", run)
    monkeypatch.setitem(sys.modules, "public_release", SimpleNamespace(host_config=lambda item: "server { # " + item["publicOrigin"] + "\n}\n"))
    original_manifest = pilot.private_read(pilot.directory() / "manifest.json")
    original_env = pilot.private_read(pilot.directory() / "compose.env")
    public = pilot.configure_public(data, values, pilot.PUBLIC_ORIGIN)
    loaded, new_values = pilot.load()
    assert loaded == public
    return SimpleNamespace(data=public, values=new_values, private=data, original_manifest=original_manifest,
                           original_env=original_env, calls=calls)


def public_config(data, values):
    document = valid_config(data)
    document["services"]["api"]["environment"].update(ANALYST_DEPLOYMENT_PROFILE="public", PUBLIC_ORIGIN=pilot.PUBLIC_ORIGIN,
        DATABASE_URL="postgresql://analyst_app:" + values["POSTGRES_APP_PASSWORD"] + "@postgres:5432/analyst?gssencmode=disable&client_encoding=UTF8")
    document["services"]["postgres"]["environment"] = {"LC_ALL": "C.UTF-8"}
    document["services"]["postgres"]["build"] = {"dockerfile": "configs/docker/postgres-public.Dockerfile"}
    document["services"]["postgres"]["command"] = ["postgres", "-c", "jit=off"]
    for name in ["postgres", "api", "nginx"]:
        document["services"][name]["image"] = data["project"] + ":public-" + name
    document["services"]["api"]["build"] = {"dockerfile": "configs/docker/backend-reduced.Dockerfile", "target": "public", "args": {"ANALYST_BUILD_PROFILE": "public"}}
    document["services"]["nginx"]["build"] = {"args": {"ANALYST_BUILD_PROFILE": "public", "EDGE_PROXY_IP": data["edgeProxyIp"]}}
    return document


def test_public_transition_preserves_identity_original_env_and_compose_path(configured):
    p = configured
    for key in ["kind", "format", "root", "uid", "project", "installationId", "port", "networkPrefix", "envFile", "createdAt"]:
        assert p.data[key] == p.private[key]
    assert pilot.private_read(pilot.directory() / "compose.env") == p.original_env
    assert len(p.original_env.splitlines()) == len(pilot.ENV_KEYS) == 9
    assert pilot.private_read(pilot.directory() / "manifest.before-public.json") == p.original_manifest
    assert pilot.compose(p.data) == pilot.compose(p.private)
    for name in ["manifest.before-public.json", "manifest.json", "compose.env", "analyst-lab-https.conf"]:
        assert (pilot.directory() / name).stat().st_mode & 0o777 == 0o600
    assert set(p.values) == pilot.ENV_KEYS | pilot.RUNTIME_ENV_KEYS
    assert all(p.values[key] == "public" for key in ["PILOT_DEPLOYMENT_PROFILE", "PILOT_BUILD_PROFILE", "PILOT_BACKEND_TARGET"])
    assert p.values["PILOT_IMAGE_PREFIX"] == "public-"
    assert p.values["PILOT_EDGE_PROXY_IP"] == "172.30.0.1"
    assert p.values["PILOT_POSTGRES_DOCKERFILE"] == "configs/docker/postgres-public.Dockerfile"
    assert all(not set(call) & {"up", "start", "stop", "build", "rm", "down"} for call in p.calls)


def test_public_configuration_is_idempotent_and_never_replaces_first_private_backup(configured):
    p = configured
    before = pilot.private_read(pilot.directory() / "manifest.json")
    assert pilot.configure_public(p.data, p.values, pilot.PUBLIC_ORIGIN) == p.data
    assert pilot.private_read(pilot.directory() / "manifest.json") == before
    assert pilot.private_read(pilot.directory() / "manifest.before-public.json") == p.original_manifest
    assert pilot.prepare() == p.data
    assert pilot.private_read(pilot.directory() / "compose.env") == p.original_env


def test_private_configuration_restores_original_metadata_without_docker_or_secret_changes(configured, monkeypatch):
    p = configured
    monkeypatch.setattr(pilot, "run", lambda *_args, **_kwargs: pytest.fail("Private metadata rollback must not need Docker"))
    assert pilot.configure_private(p.data, p.values) == p.private
    loaded, values = pilot.load()
    assert loaded == p.private
    assert pilot.private_read(pilot.directory() / "manifest.json") == p.original_manifest
    assert pilot.private_read(pilot.directory() / "compose.env") == p.original_env
    assert values["PILOT_DEPLOYMENT_PROFILE"] == "pilot" and values["PILOT_IMAGE_PREFIX"] == ""
    assert values["PILOT_BUILD_PROFILE"] == "full" and values["PILOT_BACKEND_TARGET"] == "reduced"
    assert values["PILOT_POSTGRES_DOCKERFILE"] == "configs/docker/postgres.Dockerfile"
    assert pilot.private_read(pilot.directory() / "manifest.before-public.json") == p.original_manifest


@pytest.mark.parametrize("origin", ["http://analyst-lab.ru", "https://analyst-lab.ru/", "https://analyst-lab.ru:443", "https://other.ru", "https://analyst-lab.test:18443", "https://user@analyst-lab.ru"])
def test_cli_requires_exact_operator_domain_before_docker_or_metadata_changes(prepared, monkeypatch, origin):
    data, values = prepared
    before = pilot.private_read(pilot.directory() / "manifest.json")
    monkeypatch.setattr(pilot, "own_resources", lambda *_args: pytest.fail("No Docker expected"))
    with pytest.raises(RuntimeError, match="Public origin"):
        pilot.configure_public(data, values, origin)
    assert pilot.private_read(pilot.directory() / "manifest.json") == before
    assert not (pilot.directory() / "manifest.before-public.json").exists()


@pytest.mark.parametrize("mutation", ["foreign-label", "foreign-project", "wrong-name", "host-driver", "no-gateway", "two-gateways", "outside-subnet", "public-ip", "ipv6-only"])
def test_public_gateway_must_be_exact_owned_private_bridge(prepared, monkeypatch, mutation):
    data, values = prepared; document = network(data)
    if mutation == "foreign-label": document["Labels"]["org.analyst.pilot.installation"] = "foreign"
    if mutation == "foreign-project": document["Labels"]["com.docker.compose.project"] = "foreign"
    if mutation == "wrong-name": document["Name"] = "foreign_frontplane"
    if mutation == "host-driver": document["Driver"] = "host"
    if mutation == "no-gateway": document["IPAM"]["Config"][0].pop("Gateway")
    if mutation == "two-gateways": document["IPAM"]["Config"].append({"Subnet": "172.31.0.0/16", "Gateway": "172.31.0.1"})
    if mutation == "outside-subnet": document["IPAM"]["Config"][0]["Gateway"] = "172.31.0.1"
    if mutation == "public-ip": document["IPAM"]["Config"] = [{"Subnet": "8.8.8.0/24", "Gateway": "8.8.8.1"}]
    if mutation == "ipv6-only": document["IPAM"]["Config"] = [{"Subnet": "fd00::/64", "Gateway": "fd00::1"}]
    monkeypatch.setattr(pilot, "run", lambda *_args, **_kwargs: json.dumps([document]).encode())
    with pytest.raises((RuntimeError, ValueError)):
        pilot.public_gateway(data, values)


@pytest.mark.parametrize("change", [{"deploymentProfile": "full"}, {"publicOrigin": "http://analyst-lab.ru"}, {"publicOrigin": "https://other.ru"}, {"edgeProxyIp": "0.0.0.0/0"}, {"edgeProxyIp": "8.8.8.8"}, {"edgeProxyIp": "172.30.0.01"}, {"deploymentProfile": "pilot"}])
def test_public_metadata_is_validated_when_loading_existing_installation(configured, change):
    pilot.private_write(pilot.directory() / "manifest.json", {**configured.data, **change}, replace=True)
    with pytest.raises((RuntimeError, ValueError)):
        pilot.load()


def test_original_private_backup_cannot_be_a_foreign_installation(configured):
    p = configured
    original = json.loads(p.original_manifest)
    original["installationId"] = "foreign"
    pilot.private_write(pilot.directory() / "manifest.before-public.json", original, replace=True)
    before = pilot.private_read(pilot.directory() / "manifest.json")
    with pytest.raises(RuntimeError, match="Original private manifest identity"):
        pilot.configure_public(p.data, p.values, pilot.PUBLIC_ORIGIN)
    assert pilot.private_read(pilot.directory() / "manifest.json") == before


def test_caller_cannot_override_public_interpolation_or_inject_new_environment(configured, monkeypatch):
    p = configured
    for key in pilot.RUNTIME_ENV_KEYS:
        monkeypatch.setenv(key, "caller-canary")
    monkeypatch.setenv("PUBLIC_ORIGIN", "https://evil.invalid")
    monkeypatch.setenv("ANALYST_BUILD_PROFILE", "full")
    monkeypatch.setenv("COMPOSE_FILE", "/foreign.yml")
    observed = {}
    def subprocess_run(args, **kwargs):
        observed.update(kwargs["env"])
        return subprocess.CompletedProcess(args, 0, b"ok", b"")
    monkeypatch.setattr(pilot.subprocess, "run", subprocess_run)
    # configured fixture replaces run for its network lookup; restore the real wrapper.
    from test_pilot import SPEC
    import importlib.util
    real_module = importlib.util.module_from_spec(SPEC)
    SPEC.loader.exec_module(real_module)
    monkeypatch.setattr(real_module, "ROOT", pilot.ROOT)
    assert real_module.run(["docker", "test"], p.values) == b"ok"
    assert all(observed[key] == p.values[key] for key in pilot.RUNTIME_ENV_KEYS)
    assert not {"PUBLIC_ORIGIN", "ANALYST_BUILD_PROFILE", "COMPOSE_FILE"} & observed.keys()
    assert not pilot.SECRETS & observed.keys()
    assert "caller-canary" not in observed.values()


@pytest.mark.parametrize("mutation", ["private-tag", "postgres-recipe", "backend-recipe", "backend-target", "backend-profile", "frontend-profile", "edge", "origin", "public-bind"])
def test_public_preflight_refuses_wrong_images_build_targets_or_proxy_boundary(configured, monkeypatch, mutation):
    p = configured; document = public_config(p.data, p.values)
    if mutation == "postgres-recipe": document["services"]["postgres"]["build"]["dockerfile"] = "configs/docker/postgres.Dockerfile"
    if mutation == "private-tag": document["services"]["postgres"]["image"] = p.data["project"] + ":postgres"
    if mutation == "backend-recipe": document["services"]["api"]["build"]["dockerfile"] = "configs/docker/backend.Dockerfile"
    if mutation == "backend-target": document["services"]["api"]["build"]["target"] = "reduced"
    if mutation == "backend-profile": document["services"]["api"]["build"]["args"]["ANALYST_BUILD_PROFILE"] = "full"
    if mutation == "frontend-profile": document["services"]["nginx"]["build"]["args"]["ANALYST_BUILD_PROFILE"] = "full"
    if mutation == "edge": document["services"]["nginx"]["build"]["args"]["EDGE_PROXY_IP"] = "0.0.0.0/0"
    if mutation == "origin": document["services"]["api"]["environment"]["PUBLIC_ORIGIN"] = "http://localhost:8180"
    if mutation == "public-bind": document["services"]["nginx"]["ports"][0]["host_ip"] = "0.0.0.0"
    fake_docker(monkeypatch, p.data, document)
    with pytest.raises(RuntimeError):
        pilot.docker_preflight(p.data, p.values)


def test_public_preflight_accepts_exact_reviewed_build_contract(configured, monkeypatch):
    p = configured; document = public_config(p.data, p.values)
    fake_docker(monkeypatch, p.data, document)
    assert pilot.docker_preflight(p.data, p.values) == document


def test_public_start_requires_unchanged_gateway_and_release_proof(configured, monkeypatch):
    p = configured; calls = []
    monkeypatch.setattr(pilot, "public_database_check", lambda *_args: None)
    monkeypatch.setattr(pilot, "public_gateway", lambda *_args: p.data["edgeProxyIp"])
    def accepted(root, data, values, *, runner, command):
        calls.append((root, data, values, runner, command))
    monkeypatch.setitem(sys.modules, "public_release", SimpleNamespace(check_release=accepted))
    pilot.start_release_check(p.data, p.values)
    assert len(calls) == 1 and calls[0][0] == pilot.ROOT and calls[0][1] == p.data
    assert calls[0][4] == pilot.compose(p.data)
    monkeypatch.setattr(pilot, "public_gateway", lambda *_args: "172.31.0.1")
    with pytest.raises(RuntimeError, match="gateway changed"):
        pilot.start_release_check(p.data, p.values)
    assert len(calls) == 1


def test_failed_public_release_proof_prevents_all_service_changes(configured, monkeypatch):
    p = configured; mutations = []
    monkeypatch.setattr(sys, "argv", ["pilot.py", "start"])
    monkeypatch.setattr(pilot, "docker_preflight", lambda *_args: {})
    monkeypatch.setattr(pilot, "network_preflight", lambda *_args: None)
    monkeypatch.setattr(pilot, "public_gateway", lambda *_args: p.data["edgeProxyIp"])
    def refused(*_args, **_kwargs):
        raise RuntimeError("Dependency gate is open")
    monkeypatch.setitem(sys.modules, "public_release", SimpleNamespace(check_release=refused))
    monkeypatch.setattr(pilot, "run", lambda args, *_args, **_kwargs: mutations.append(args))
    with pytest.raises(RuntimeError, match="Dependency gate is open"):
        pilot.main()
    assert mutations == []


@pytest.mark.parametrize("action", ["status", "logs", "stop", "build", "backup", "verify-backup", "student"])
def test_operational_commands_do_not_require_release_closure(configured, monkeypatch, action):
    p = configured
    monkeypatch.setattr(sys, "argv", ["pilot.py", action])
    monkeypatch.setattr(pilot, "docker_preflight", lambda *_args: {})
    monkeypatch.setattr(pilot, "network_preflight", lambda *_args: None)
    monkeypatch.setattr(pilot, "status", lambda *_args: None)
    monkeypatch.setattr(pilot, "backup", lambda *_args: None)
    monkeypatch.setattr(pilot, "verify_backup", lambda *_args: None)
    monkeypatch.setattr(pilot, "create_account", lambda *_args: None)
    monkeypatch.setattr(pilot, "build_revision", lambda *_args: "a" * 40)
    monkeypatch.setattr(pilot.shutil, "disk_usage", lambda *_args: SimpleNamespace(free=10 * 1024**3))
    monkeypatch.setattr(pilot, "run", lambda *_args, **_kwargs: b"")
    monkeypatch.setattr(pilot, "start_release_check", lambda *_args: pytest.fail("Only public start checks release gates"))
    pilot.main()


def test_public_status_reports_configuration_without_claiming_tls(configured, monkeypatch, capsys):
    monkeypatch.setattr(pilot, "own_resources", lambda *_args: {})
    pilot.status(configured.data, configured.values)
    result = json.loads(capsys.readouterr().out)
    assert result["configuredProfile"] == "public" and result["configuredOrigin"] == pilot.PUBLIC_ORIGIN
    assert result["url"] == pilot.PUBLIC_ORIGIN + "/learning"
    assert "TLS not checked" in result["access"]
    assert result["services"] == {}


@pytest.mark.parametrize("mutation", ["gss", "encoding", "dsn-options", "dsn-host", "environment-selector", "locale", "jit-on", "jit-override", "jit-missing"])
def test_public_database_boundary_cannot_be_reconfigured_by_selectors(configured, monkeypatch, mutation):
    p = configured; document = public_config(p.data, p.values)
    api = document["services"]["api"]["environment"]
    postgres = document["services"]["postgres"]
    if mutation == "gss": api["DATABASE_URL"] = api["DATABASE_URL"].replace("gssencmode=disable", "gssencmode=prefer")
    if mutation == "encoding": api["DATABASE_URL"] = api["DATABASE_URL"].replace("client_encoding=UTF8", "client_encoding=LATIN1")
    if mutation == "dsn-options": api["DATABASE_URL"] += "&options=-cclient_encoding=LATIN1"
    if mutation == "dsn-host": api["DATABASE_URL"] = api["DATABASE_URL"].replace("@postgres:", "@other-host:")
    if mutation == "environment-selector": api["PGOPTIONS"] = "-c client_encoding=LATIN1"
    if mutation == "locale": postgres["environment"]["LC_ALL"] = "en_US.UTF-8"
    if mutation == "jit-on": postgres["command"][-1] = "jit=on"
    if mutation == "jit-override": postgres["command"] += ["--jit=on"]
    if mutation == "jit-missing": postgres["command"] = ["postgres"]
    fake_docker(monkeypatch, p.data, document)
    with pytest.raises(RuntimeError):
        pilot.docker_preflight(p.data, p.values)


def test_public_database_check_is_read_only_on_running_owned_database(configured, monkeypatch):
    p = configured; inventory = {'ordinary': 'metadata'}; calls = []
    monkeypatch.setattr(pilot, 'own_resources', lambda *_args: {'postgres': {'State': {'Status': 'running'}}})
    monkeypatch.setitem(sys.modules, 'public_database', SimpleNamespace(COMPATIBILITY_SQL='SELECT ordinary_metadata',
        validate_inventory=lambda root, value: calls.append((root, value))))
    monkeypatch.setattr(pilot, 'sql', lambda data, values, query: json.dumps(inventory).encode())
    monkeypatch.setattr(pilot, 'run', lambda *_args, **_kwargs: pytest.fail('A healthy database needs no service changes'))
    pilot.public_database_check(p.data, p.values)
    proof = json.loads(pilot.private_read(pilot.directory() / 'public-database-compatibility.json'))
    assert proof['accepted'] is True and proof['inventory'] == inventory
    assert proof['installationId'] == p.data['installationId'] and calls == [(pilot.ROOT, inventory)]
    assert (pilot.directory() / 'public-database-compatibility.json').stat().st_mode & 0o777 == 0o600


def test_stopped_database_resumes_its_existing_container_with_writers_fenced(configured, monkeypatch):
    p = configured; calls = []
    monkeypatch.setattr(pilot, 'own_resources', lambda *_args: {
        name: {'State': {'Status': 'exited' if name == 'postgres' else 'running'}} for name in ['postgres', 'api', 'nginx']})
    monkeypatch.setitem(sys.modules, 'public_database', SimpleNamespace(COMPATIBILITY_SQL='SELECT ordinary_metadata', validate_inventory=lambda *_args: None))
    monkeypatch.setattr(pilot, 'sql', lambda *_args: b'{}')
    monkeypatch.setattr(pilot, 'run', lambda args, *_args, **_kwargs: calls.append(args))
    monkeypatch.setattr(pilot, 'wait_ready', lambda data, values, **kwargs: calls.append(kwargs))
    pilot.public_database_check(p.data, p.values)
    assert calls == [pilot.compose(p.data) + ['stop', '--timeout', '30', 'nginx', 'api'],
                     pilot.compose(p.data) + ['start', 'postgres'], {'services': ['postgres']}]


def test_unsupported_running_database_cannot_trigger_public_up(configured, monkeypatch):
    p = configured; calls = []
    monkeypatch.setattr(pilot, 'own_resources', lambda *_args: {'postgres': {'State': {'Status': 'running'}}})
    def refused(*_args): raise RuntimeError('Existing database uses ICU')
    monkeypatch.setitem(sys.modules, 'public_database', SimpleNamespace(COMPATIBILITY_SQL='SELECT ordinary_metadata', validate_inventory=refused))
    monkeypatch.setattr(pilot, 'sql', lambda *_args: b'{}')
    monkeypatch.setattr(pilot, 'run', lambda args, *_args, **_kwargs: calls.append(args))
    with pytest.raises(RuntimeError, match='uses ICU'): pilot.public_database_check(p.data, p.values)
    assert calls == []
    assert not (pilot.directory() / 'public-database-compatibility.json').exists()

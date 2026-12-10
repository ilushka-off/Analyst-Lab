"""Public release evidence and exact-image admission; no real Docker or service data."""
import ast
import hashlib
import importlib.util
import json
from pathlib import Path
import stat

import pytest

SPEC = importlib.util.spec_from_file_location("public_release_under_test", Path(__file__).resolve().parents[1] / "public_release.py")
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)
sha = lambda value: hashlib.sha256(value).hexdigest()
PACKAGE_INVENTORY = b"package\t1.0\tarm64\n"
SOURCE_REVISION = "a" * 40
SOURCE_LOCK_PATH = "configs/dependencies/postgres-public/sources.lock.json"
SOURCE_LOCK_RAW = (release.SOURCE_ROOT / SOURCE_LOCK_PATH).read_bytes()
SOURCE_LOCK = json.loads(SOURCE_LOCK_RAW)
PG_ELFS = [{"path": "/usr/lib/postgresql/18/bin/" + name, "sha256": "e" * 64, "needed": ["libc.so.6"]}
           for name in ["postgres","psql","pg_dump","pg_restore","initdb","pg_ctl","pg_isready"]]
CPP_AUDIT = {"accepted": True, "nativeCppFiles": [], "libstdcppConsumers": [], "cppSymbolFiles": []}
CPP_RAW = json.dumps(CPP_AUDIT).encode()


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value))


@pytest.fixture
def accepted(tmp_path):
    for relative in set().union(*release.GATE_SOURCES.values()):
        path = tmp_path / relative; path.parent.mkdir(parents=True, exist_ok=True); path.write_text("source: " + relative)
    (tmp_path / SOURCE_LOCK_PATH).write_bytes(SOURCE_LOCK_RAW)
    gates = []
    for identifier, sources in release.GATE_SOURCES.items():
        relative = "docs/evidence/" + identifier + ".json"
        proof = {"schemaVersion": 1, "gateId": identifier, "scope": release.SCOPE, "accepted": True,
                 "sourceSha256": {name: sha((tmp_path / name).read_bytes()) for name in sources}}
        if identifier == "public-native-runtime":
            proof["acceptedPackageInventories"] = {"linux/arm64": {name: sha(PACKAGE_INVENTORY) for name in release.SERVICES}}
            proof["acceptedPostgresELFInventories"] = {"linux/arm64": release.postgres_elf_fingerprint(PG_ELFS)}
        write_json(tmp_path / relative, proof)
        gates.append({"id": identifier, "status": "closed", "requiredForExternalProduction": True,
                      "evidence": [{"path": relative, "sha256": sha((tmp_path / relative).read_bytes())}]})
    write_json(tmp_path / "configs/public/dependency-gates.json", {"schemaVersion": 1, "scope": release.SCOPE, "gates": gates})
    (tmp_path / ".local/pilot").mkdir(mode=0o700, parents=True)
    data = {"deploymentProfile": "public", "publicOrigin": release.ORIGIN, "port": 18180}
    return tmp_path, data


def change_proof(root, identifier, change):
    path = root / "configs/public/dependency-gates.json"
    document = json.loads(path.read_text())
    gate = next(item for item in document["gates"] if item["id"] == identifier)
    target = root / gate["evidence"][0]["path"]
    proof = json.loads(target.read_text()); change(proof); write_json(target, proof)
    gate["evidence"][0]["sha256"] = sha(target.read_bytes()); write_json(path, document)


class Docker:
    def __init__(self):
        self.calls = []
        self.git_revision = (SOURCE_REVISION + "\n").encode()
        self.git_status = b""
        self.git_error = None
        self.config = {"services": {name: {"image": "owned:" + name} for name in sorted(release.SERVICES)}}
        self.config["services"]["api"]["environment"] = {"ANALYST_DEPLOYMENT_PROFILE": "public", "PUBLIC_ORIGIN": release.ORIGIN, "MEDIA_ENABLED": "0", "REGISTRATION_ENABLED": "0"}
        self.rows = [{"Id": "sha256:" + str(index + 1) * 64, "Os": "linux", "Architecture": "arm64", "Config": {"Env": [], "Labels": {}}} for index, name in enumerate(sorted(release.SERVICES))]
        self.rows[0]["Config"]["Env"] = ["ANALYST_PUBLIC_IMAGE=1", "ANALYST_REDUCED_IMAGE=1"]
        self.rows[1]["Config"]["Labels"] = {"org.analyst.image.profile": "public"}
        for name, row in zip(sorted(release.SERVICES), self.rows):
            if name != "redis": row["Config"]["Labels"]["org.opencontainers.image.revision"] = SOURCE_REVISION
        self.rows[2]["Config"]["Env"] = ["ANALYST_PUBLIC_POSTGRES=1"]
        self.inventories = {row["Id"]: PACKAGE_INVENTORY for row in self.rows}
        self.probes = [
            {"accepted": True, "scope": "public-api-excluded-xml-consumers", "xmlConsumersAbsent": True,
             "nativeCpp": {**CPP_AUDIT, "ordinarySmoke": {"protobufImplementation": "python", "libgccRetained": True}}},
            {"accepted": True, "scope": "public-ingress-excluded-xml-and-layout", "xmlConsumersAbsent": True, "forbiddenAssetsAbsent": True},
            {"buildVerified": True, "kind": "analyst-public-postgres-source-build", "version": "18.7",
             "sourceRevision": SOURCE_REVISION, "architecture": "arm64", "sourceLockSHA256": sha(SOURCE_LOCK_RAW),
             "source": SOURCE_LOCK["source"], "compiledPostgresELF": PG_ELFS, "nativeCppAuditSHA256": sha(CPP_RAW)},
        ]

    def __call__(self, command, values, **kwargs):
        self.calls.append((command, kwargs))
        if command[:2] == ["git", "-C"]:
            if self.git_error: raise self.git_error
            if command[3:] == ["rev-parse", "--verify", "HEAD"]: return self.git_revision
            assert command[3:] == ["status", "--porcelain", "--untracked-files=all"]
            return self.git_status
        if command[:1] == ["compose-test"]:
            return json.dumps(self.config).encode()
        if command[:3] == ["docker", "image", "inspect"]:
            return json.dumps(self.rows).encode()
        assert command[:2] == ["docker", "run"]
        entrypoint = command[command.index("--entrypoint") + 1]
        if entrypoint == "/usr/bin/sha256sum":
            return ''.join(row['sha256']+'  '+row['path']+'\n' for row in PG_ELFS).encode()
        if entrypoint == "/bin/cat": return CPP_RAW
        if entrypoint in {"/usr/bin/dpkg-query", "/sbin/apk"}:
            return self.inventories[command[command.index("--entrypoint") + 2]]
        return json.dumps(self.probes.pop(0)).encode()


def admit(root, data, docker):
    release.check_release(root, data, {"private-canary": "must-not-appear"}, runner=docker, command=["compose-test"])


def test_closed_source_bound_gates_and_exact_images_write_only_private_attestation(accepted):
    root, data = accepted; docker = Docker()
    admit(root, data, docker)
    report = root / ".local/pilot/public-release-images.json"
    assert stat.S_IMODE(report.stat().st_mode) == 0o600
    value = json.loads(report.read_text())
    assert value["scope"] == release.SCOPE and value["accepted"] is True
    assert value["sourceRevision"] == SOURCE_REVISION
    assert all(value["images"][name]["sourceRevision"] == SOURCE_REVISION for name in {"api", "nginx", "postgres"})
    assert "sourceRevision" not in value["images"]["redis"]
    assert set(value["images"]) == release.SERVICES
    assert {row["architecture"] for row in value["images"].values()} == {"arm64"}
    assert "must-not-appear" not in report.read_text()
    assert docker.calls[0][0][:3] == ["git", "-C", str(root.resolve())]
    for command, options in [item for item in docker.calls if item[0][:2] == ["docker", "run"]]:
        assert command[command.index("--network") + 1] == "none"
        assert "--read-only" in command and "--cap-drop" in command
        assert command[command.index("--memory") + 1] == "128m"
        assert "--volume" not in command and "--mount" not in command and "--env-file" not in command
        assert "com.docker.compose.project=" in command and "com.docker.compose.service=" in command
        assert "must-not-appear" not in " ".join(command)
        assert options["timeout"] in {30, 60}


@pytest.mark.parametrize("mutation", ["open", "missing", "duplicate", "unknown", "empty-evidence", "unrequired"])
def test_unknown_open_or_incomplete_gates_fail_before_any_docker_call(accepted, mutation):
    root, data = accepted; docker = Docker(); path = root / "configs/public/dependency-gates.json"; document = json.loads(path.read_text())
    if mutation == "open": document["gates"][1]["status"] = "open"
    if mutation == "missing": document["gates"].pop()
    if mutation == "duplicate": document["gates"].append(document["gates"][0])
    if mutation == "unknown": document["gates"][0]["id"] = "accepted-everything"
    if mutation == "empty-evidence": document["gates"][0]["evidence"] = []
    if mutation == "unrequired": document["gates"][0]["requiredForExternalProduction"] = False
    write_json(path, document)
    with pytest.raises(RuntimeError): admit(root, data, docker)
    assert not docker.calls


@pytest.mark.parametrize("field,value", [("accepted", False), ("gateId", "embedded-layout"), ("scope", "external-production"), ("sourceSha256", {})])
def test_a_valid_proof_hash_does_not_override_wrong_acceptance_scope_or_sources(accepted, field, value):
    root, data = accepted; docker = Docker()
    change_proof(root, "public-diagram-exclusion", lambda proof: proof.update({field: value}))
    with pytest.raises(RuntimeError): admit(root, data, docker)
    assert not docker.calls


def test_a_recipe_edit_invalidates_previously_accepted_source_evidence(accepted):
    root, data = accepted; docker = Docker()
    (root / "frontend/build.mjs").write_text("changed build policy")
    with pytest.raises(RuntimeError, match="stale"): admit(root, data, docker)
    assert not docker.calls


def test_stale_evidence_hash_is_refused(accepted):
    root, data = accepted; docker = Docker()
    (root / "docs/evidence/public-diagram-exclusion.json").write_text("{}")
    with pytest.raises(RuntimeError, match="Stale"): admit(root, data, docker)
    assert not docker.calls


@pytest.mark.parametrize("relative", [".local/secret.json", "../outside.json", "/etc/passwd"])
def test_private_or_escaping_proof_paths_are_refused(accepted, relative):
    root, data = accepted; docker = Docker(); path = root / "configs/public/dependency-gates.json"; document = json.loads(path.read_text())
    document["gates"][0]["evidence"][0]["path"] = relative; write_json(path, document)
    with pytest.raises(RuntimeError): admit(root, data, docker)
    assert not docker.calls


def test_symlink_evidence_and_symlink_source_are_refused(accepted):
    root, data = accepted; docker = Docker()
    source = root / "frontend/build.mjs"; original = source.read_bytes(); source.unlink()
    other = root / "other-build.mjs"; other.write_bytes(original); source.symlink_to(other)
    with pytest.raises(RuntimeError, match="symlink"): admit(root, data, docker)
    assert not docker.calls


@pytest.mark.parametrize("service", ["api", "nginx"])
def test_full_or_wrongly_marked_images_are_refused_before_probes(accepted, service):
    root, data = accepted; docker = Docker()
    row = docker.rows[sorted(release.SERVICES).index(service)]
    row["Config"]["Env"] = []; row["Config"]["Labels"] = {}
    with pytest.raises(RuntimeError, match="marker"): admit(root, data, docker)
    assert len(docker.calls) == 4


def test_wrong_runtime_capabilities_fail_before_image_inspection(accepted):
    root, data = accepted; docker = Docker(); docker.config["services"]["api"]["environment"]["MEDIA_ENABLED"] = "1"
    with pytest.raises(RuntimeError, match="capabilities"): admit(root, data, docker)
    assert len(docker.calls) == 3


def test_failed_exact_image_exclusion_does_not_write_acceptance(accepted):
    root, data = accepted; docker = Docker(); docker.probes[0]["xmlConsumersAbsent"] = False
    with pytest.raises(RuntimeError, match="exclusion"): admit(root, data, docker)
    assert not (root / ".local/pilot/public-release-images.json").exists()


def test_public_evidence_json_cannot_hide_duplicate_keys():
    with pytest.raises(RuntimeError, match="Duplicate"):
        release.strict_json('{"accepted":false,"accepted":true}')


@pytest.mark.parametrize("origin", ["http://analyst-lab.ru", "https://analyst-lab.ru.evil.example", "https://analyst-lab.ru/;include /tmp/x", "https://user:pass@analyst-lab.ru", "https://analyst-lab.ru\nserver{}"])
def test_host_config_refuses_noncanonical_or_injected_origins(origin):
    with pytest.raises(RuntimeError): release.host_config({"deploymentProfile": "public", "publicOrigin": origin, "port": 18180})


@pytest.mark.parametrize("port", [True, 80, 443, 65536, "18180; bad"])
def test_host_config_refuses_unsafe_upstream_ports(port):
    with pytest.raises(RuntimeError): release.host_config({"deploymentProfile": "public", "publicOrigin": release.ORIGIN, "port": port})


def test_host_config_uses_fixed_https_origin_cleans_forwarded_headers_and_preserves_acme():
    config = release.host_config({"deploymentProfile": "public", "publicOrigin": release.ORIGIN, "port": 18180})
    assert "proxy_pass http://127.0.0.1:18180;" in config
    assert "ssl_protocols TLSv1.2 TLSv1.3;" in config
    assert "return 308 https://analyst-lab.ru$request_uri;" in config
    assert "proxy_set_header Host analyst-lab.ru;" in config
    assert "proxy_set_header X-Forwarded-For $remote_addr;" in config
    assert "proxy_set_header X-Forwarded-Proto https;" in config
    assert 'proxy_set_header Forwarded "";' in config
    assert config.count("root /var/www/letsencrypt;") == 2
    assert "$http_host" not in config and "$proxy_add_x_forwarded_for" not in config
    assert "/etc/letsencrypt/live/analyst-lab.ru/fullchain.pem" in config


def test_image_probe_matches_the_generated_public_build_capability_bytes():
    for node in ast.parse(release.NGINX_PROBE).body:
        if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name) and node.targets[0].id == "expected":
            assert ast.literal_eval(node.value) == release.PUBLIC_CAPABILITY
            break
    else: raise AssertionError("Missing public image capability check")


def test_native_package_inventory_fingerprint_uses_the_canonical_sorted_nonempty_lines():
    assert release.package_fingerprint(b" beta 2 arm64 \n\nalpha\t1\tarm64\n") == sha(b"alpha\t1\tarm64\nbeta 2 arm64\n")
    with pytest.raises(RuntimeError): release.package_fingerprint(b"")


def test_an_unreviewed_platform_fails_closed_instead_of_reusing_other_architecture_acceptance(accepted):
    root, data = accepted; docker = Docker()
    for row in docker.rows: row["Architecture"] = "amd64"
    with pytest.raises(RuntimeError, match="linux/amd64"): admit(root, data, docker)
    assert len(docker.calls) == 4


def test_new_mutable_tag_package_bytes_do_not_reuse_an_old_review(accepted):
    root, data = accepted; docker = Docker()
    docker.inventories[docker.rows[0]["Id"]] = b"package\t9.9\tarm64\n"
    with pytest.raises(RuntimeError, match="differs from accepted"): admit(root, data, docker)
    assert not (root / ".local/pilot/public-release-images.json").exists()


def test_closed_native_gate_requires_nonempty_accepted_package_inventory_coverage(accepted):
    root, data = accepted; docker = Docker()
    change_proof(root, "public-native-runtime", lambda proof: proof.pop("acceptedPackageInventories"))
    with pytest.raises(RuntimeError, match="inventories are missing"): admit(root, data, docker)
    assert not docker.calls


def test_native_gate_source_coverage_includes_every_current_handler_and_operator_boundary():
    root = Path(__file__).resolve().parents[3]
    required = release.required_gate_sources(root, "public-native-runtime")
    assert {path.relative_to(root).as_posix() for path in (root / "backend/app").rglob("*.py")} <= required
    assert {"backend/tools/serve.py", "backend/pyproject.toml", "backend/uv.lock", "backend/tools/pilot.py",
            "backend/tools/public_release.py", "configs/nginx/render.mjs", "configs/redis/entrypoint.sh"} <= required


def test_new_api_handler_requires_new_evidence_even_after_module_import(accepted):
    root, data = accepted
    added = root / "backend/app/api/v1/new_route.py"
    added.parent.mkdir(parents=True, exist_ok=True)
    added.write_text("# new handler, not in the accepted source inventory\n")
    assert "backend/app/api/v1/new_route.py" in release.required_gate_sources(root, "public-native-runtime")
    with pytest.raises(RuntimeError, match="omits required sources"):
        release.validate_gates(root)


@pytest.mark.parametrize("service", ["api", "nginx", "postgres"])
@pytest.mark.parametrize("revision", [None, "b" * 40, "working-tree", "a" * 39, "A" * 40])
def test_stale_missing_or_nonexact_custom_image_revision_fails_before_probes(accepted, service, revision):
    root, data = accepted; docker = Docker()
    labels = docker.rows[sorted(release.SERVICES).index(service)]["Config"]["Labels"]
    if revision is None: labels.pop("org.opencontainers.image.revision")
    else: labels["org.opencontainers.image.revision"] = revision
    with pytest.raises(RuntimeError, match="source revision differs"): admit(root, data, docker)
    assert not any(command[:2] == ["docker", "run"] for command, _ in docker.calls)
    assert not (root / ".local/pilot/public-release-images.json").exists()


@pytest.mark.parametrize("status", [b" M backend/app/main.py\n", b"M  backend/app/main.py\n", b"?? new_handler.py\n"])
def test_dirty_checkout_fails_before_any_docker_command(accepted, status):
    root, data = accepted; docker = Docker(); docker.git_status = status
    with pytest.raises(RuntimeError, match="clean Git checkout"): admit(root, data, docker)
    assert all(command[:1] == ["git"] for command, _ in docker.calls)
    assert not (root / ".local/pilot/public-release-images.json").exists()


@pytest.mark.parametrize("revision", [b"working-tree\n", b"a" * 39, b"A" * 40, b"a" * 40 + b"\nother", b"\xff"])
def test_unverifiable_current_revision_fails_before_any_docker_command(accepted, revision):
    root, data = accepted; docker = Docker(); docker.git_revision = revision
    with pytest.raises(RuntimeError, match="exact Git source revision"): admit(root, data, docker)
    assert all(command[:1] == ["git"] for command, _ in docker.calls)


def test_failed_git_query_fails_closed_before_any_docker_command(accepted):
    root, data = accepted; docker = Docker(); docker.git_error = RuntimeError("Git source unavailable")
    with pytest.raises(RuntimeError, match="Git source unavailable"): admit(root, data, docker)
    assert all(command[:1] == ["git"] for command, _ in docker.calls)


def test_immutable_upstream_redis_revision_is_exempt_from_project_revision(accepted):
    root, data = accepted; docker = Docker()
    docker.rows[sorted(release.SERVICES).index("redis")]["Config"]["Labels"] = {"org.opencontainers.image.revision": "upstream-vendor-revision"}
    admit(root, data, docker)
    assert json.loads((root / ".local/pilot/public-release-images.json").read_text())["accepted"] is True


def test_new_migration_requires_new_source_bound_runtime_review(accepted):
    root, _ = accepted
    (root / "backend/migrations/999_new.sql").write_text("SELECT 1;\n")
    with pytest.raises(RuntimeError, match="omits required sources"):
        release.validate_gates(root)


def test_absent_postgres_binary_acceptance_cannot_reuse_only_package_versions(accepted):
    root, data = accepted; docker = Docker()
    change_proof(root, "public-native-runtime", lambda proof: proof.pop("acceptedPostgresELFInventories"))
    with pytest.raises(RuntimeError, match="PostgreSQL ELF inventories are missing"): admit(root, data, docker)
    assert docker.calls == []


def test_changed_compiled_postgres_bytes_fail_before_acceptance(accepted):
    root, data = accepted; docker = Docker()
    original = docker.__call__
    def run(command, values, **kwargs):
        if command[:2] == ['docker', 'run'] and '/usr/bin/sha256sum' in command:
            return ''.join('f'*64+'  '+row['path']+'\n' for row in PG_ELFS).encode()
        return original(command, values, **kwargs)
    with pytest.raises(RuntimeError, match='Runtime PostgreSQL ELF bytes differ'):
        release.check_release(root, data, {}, runner=run, command=['compose-test'])
    assert not (root/'.local/pilot/public-release-images.json').exists()


def test_public_api_full_audit_runs_as_root_only_inside_bare_offline_probe(accepted):
    root, data = accepted; docker = Docker(); admit(root,data,docker)
    probes = [command for command,_ in docker.calls if command[:2] == ['docker','run'] and release.API_PROBE in command]
    assert len(probes)==1 and probes[0][probes[0].index('--user')+1]=='0:0'
    assert '--read-only' in probes[0] and probes[0][probes[0].index('--network')+1]=='none'
    assert '--mount' not in probes[0] and '--volume' not in probes[0] and '--env-file' not in probes[0]

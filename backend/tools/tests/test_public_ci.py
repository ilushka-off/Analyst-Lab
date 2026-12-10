"""CI artifact sanitation and exact ownership checks do not need Docker."""
import importlib.util
import json
from pathlib import Path

import pytest

SPEC = importlib.util.spec_from_file_location("public_ci_under_test", Path(__file__).resolve().parents[3] / "scripts/qa/public-ci.py")
ci = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ci)


def test_public_ci_redacts_synthetic_passwords_tokens_and_connection_urls():
    raw = 'password=private-canary token=access-canary postgresql://owner:password@db/analyst redis://cache:other@redis/0'
    result = ci.scrub(raw, {"private-canary", "access-canary"})
    assert "private-canary" not in result and "access-canary" not in result
    assert "password@db" not in result and "other@redis" not in result
    assert result.count("redacted") == 4


@pytest.mark.parametrize("role", ["api", "nginx"])
def test_ci_requires_actual_native_xml_exclusion_not_only_image_labels(role):
    clean = '"expatAvailable": false, "elementTreeExtensionAvailable": false, "publicImage": "1", "reducedImage": "1"\nNATIVE_XML_FILES_BEGIN\nNATIVE_XML_FILES_END\n'
    ci.check_inventory(role, clean)
    with pytest.raises(RuntimeError):
        ci.check_inventory(role, clean.replace("NATIVE_XML_FILES_BEGIN\n", "NATIVE_XML_FILES_BEGIN\n/usr/lib/libexpat.so\n"))
    with pytest.raises(RuntimeError):
        ci.check_inventory(role, clean.replace('"expatAvailable": false', '"expatAvailable": true'))
    if role == "api":
        with pytest.raises(RuntimeError):
            ci.check_inventory(role, clean + "MEDIA_PROGRAM_PRESENT=ffmpeg\n")


def test_ci_requires_vendor_backport_inventory_for_postgres():
    ci.check_inventory("postgres", "libxml2 2.9.14+analyst1\nNATIVE_XML_FILES_BEGIN\n/usr/lib/libxml2.so.2\nNATIVE_XML_FILES_END")
    with pytest.raises(RuntimeError):
        ci.check_inventory("postgres", "libxml2 2.9.14\nNATIVE_XML_FILES_BEGIN\n/usr/lib/libxml2.so.2\nNATIVE_XML_FILES_END")


def test_cleanup_refuses_foreign_labels_before_removing_anything(tmp_path, monkeypatch):
    ci.save(tmp_path, {"scope": "public-profile-native-ci", "owner": "public-ci-012345abcdef"})
    calls = []
    def run(args, **kwargs):
        calls.append(args)
        return b"012345abcdef\n"
    monkeypatch.setattr(ci, "run", run)
    monkeypatch.setattr(ci, "inspect", lambda *_args: {"Config": {"Labels": {ci.OWNER_LABEL: "foreign"}}})
    with pytest.raises(RuntimeError, match="ownership"):
        ci.cleanup(tmp_path)
    assert not any("rm" in args for args in calls)
    assert calls[0][-2:] == ["--filter", "label=" + ci.OWNER_LABEL + "=public-ci-012345abcdef"]


def test_successful_cleanup_is_limited_to_one_random_owner(tmp_path, monkeypatch):
    owner = "public-ci-012345abcdef"
    ci.save(tmp_path, {"scope": "public-profile-native-ci", "owner": owner})
    calls = []
    def run(args, **kwargs):
        calls.append(args)
        return b"012345abcdef\n" if "--quiet" in args else b""
    monkeypatch.setattr(ci, "run", run)
    monkeypatch.setattr(ci, "inspect", lambda kind, _: {"Config": {"Labels": {ci.OWNER_LABEL: owner}}} if kind == "container" else {"Labels": {ci.OWNER_LABEL: owner}})
    ci.cleanup(tmp_path)
    assert json.loads((tmp_path / "public-ci.json").read_text())["cleaned"] is True
    assert [args for args in calls if "rm" in args] == [
        ["docker", "container", "rm", "--force", "--volumes", "012345abcdef"],
        ["docker", "network", "rm", "012345abcdef"],
    ]
    assert not any("prune" in args for args in calls)


def test_cleanup_refuses_unrelated_or_malformed_registry(tmp_path):
    for value in [{"scope": "foreign", "owner": "public-ci-012345abcdef"}, {"scope": "public-profile-native-ci", "owner": "production"}]:
        ci.save(tmp_path, value)
        with pytest.raises(RuntimeError):
            ci.cleanup(tmp_path)


def test_native_ci_execution_refuses_non_ci_environment_before_docker(monkeypatch):
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    monkeypatch.setattr(ci, "run", lambda *_args, **_kwargs: pytest.fail("No Docker expected"))
    with pytest.raises(RuntimeError, match="GitHub Actions"):
        ci.verify_ci_environment("amd64")


def test_pinned_tool_download_rejects_changed_bytes_before_use(tmp_path, monkeypatch):
    import hashlib
    import io
    monkeypatch.setattr(ci.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(b"ordinary-tool-bytes"))
    destination = tmp_path / "tool.tar.gz"
    with pytest.raises(RuntimeError, match="checksum"):
        ci.download_verified("https://example.invalid/tool.tar.gz", destination, "0" * 64)
    assert destination.read_bytes() == b"ordinary-tool-bytes"
    accepted = tmp_path / "accepted.tar.gz"
    ci.download_verified("https://example.invalid/tool.tar.gz", accepted, hashlib.sha256(b"ordinary-tool-bytes").hexdigest())
    assert accepted.read_bytes() == b"ordinary-tool-bytes"


def test_pinned_tool_download_is_bounded(tmp_path, monkeypatch):
    import hashlib
    import io
    monkeypatch.setattr(ci.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(b"ordinary-tool-bytes"))
    with pytest.raises(RuntimeError, match="bound"):
        ci.download_verified("https://example.invalid/tool.tar.gz", tmp_path / "tool.tar.gz", hashlib.sha256(b"ordinary-tool-bytes").hexdigest(), limit=4)


def test_startup_diagnostics_are_owned_and_strip_credentials(tmp_path, monkeypatch):
    import subprocess
    owner = "public-ci-012345abcdef"
    def run(args, **kwargs):
        if args[:3] == ["docker", "container", "inspect"]:
            if args[-1] != owner + "-postgres":
                return subprocess.CompletedProcess(args, 1, b"", b"not present")
            value = [{"Config": {"Labels": {ci.OWNER_LABEL: owner}, "Env": ["PASSWORD=must-not-be-exported"]},
                      "State": {"Status": "exited", "ExitCode": 1, "OOMKilled": False, "Error": ""}}]
            return subprocess.CompletedProcess(args, 0, json.dumps(value).encode(), b"")
        assert args[:2] == ["docker", "logs"]
        return subprocess.CompletedProcess(args, 0, b"ordinary startup\n", b"secret-canary postgresql://owner:other@db/analyst")
    monkeypatch.setattr(ci.subprocess, "run", run)
    assert ci.startup_diagnostics(tmp_path, owner, {"secret-canary"}) == ["postgres-startup.log"]
    content = (tmp_path / "postgres-startup.log").read_text()
    assert "ordinary startup" in content and '"ExitCode": 1' in content
    assert "secret-canary" not in content and "other@db" not in content and "must-not-be-exported" not in content


@pytest.mark.parametrize("startup_error", [ConnectionResetError, ConnectionAbortedError])
def test_api_readiness_retries_transient_startup_socket_failures(monkeypatch, startup_error):
    attempts = []
    def request(base, path):
        attempts.append((base, path))
        if len(attempts) == 1:
            raise startup_error("listener is still starting")
        return b"ok", {}, 200
    monkeypatch.setattr(ci, "request", request)
    monkeypatch.setattr(ci.time, "sleep", lambda _: None)
    ci.wait_api("http://127.0.0.1:12345")
    assert attempts == [("http://127.0.0.1:12345", "/healthz")] * 2


def test_api_readiness_socket_failure_still_expires_at_deadline(monkeypatch):
    clock = iter([0, 0, 121])
    monkeypatch.setattr(ci.time, "monotonic", lambda: next(clock))
    monkeypatch.setattr(ci.time, "sleep", lambda _: None)
    def request(*_args):
        raise ConnectionResetError("listener never became ready")
    monkeypatch.setattr(ci, "request", request)
    with pytest.raises(RuntimeError, match="failed readiness"):
        ci.wait_api("http://127.0.0.1:12345")



def test_api_restart_rereads_ephemeral_loopback_publication(monkeypatch):
    owner = "public-ci-012345abcdef"
    calls = []
    def inspect(kind, identity):
        assert (kind, identity) == ("container", "owned-api")
        current_port = "54322" if calls else "54321"
        return {"Config": {"Labels": {ci.OWNER_LABEL: owner}},
                "NetworkSettings": {"Ports": {"3001/tcp": [{"HostIp": "127.0.0.1", "HostPort": current_port}]}}}
    monkeypatch.setattr(ci, "inspect", inspect)
    monkeypatch.setattr(ci, "run", lambda args: calls.append(args))
    ready = []
    monkeypatch.setattr(ci, "wait_api", ready.append)
    assert ci.restart_api("owned-api", owner) == "http://127.0.0.1:54322"
    assert calls == [["docker", "restart", "--time", "15", "owned-api"]]
    assert ready == ["http://127.0.0.1:54322"]


def test_api_restart_refuses_foreign_container_before_restart(monkeypatch):
    monkeypatch.setattr(ci, "inspect", lambda *_args: {"Config": {"Labels": {ci.OWNER_LABEL: "foreign"}}})
    monkeypatch.setattr(ci, "run", lambda *_args: pytest.fail("Foreign container must not be restarted"))
    monkeypatch.setattr(ci, "wait_api", lambda *_args: pytest.fail("Foreign container must not be contacted"))
    with pytest.raises(RuntimeError, match="ownership"):
        ci.restart_api("foreign-api", "public-ci-012345abcdef")


@pytest.mark.parametrize("implementation,version", [("CPython", "3.14.10"), ("PyPy", "3.14.11")])
def test_native_ci_requires_exact_host_cpython_before_docker(monkeypatch, implementation, version):
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setattr(ci.sys, "platform", "linux")
    monkeypatch.setattr(ci.platform, "python_implementation", lambda: implementation)
    monkeypatch.setattr(ci.platform, "python_version", lambda: version)
    monkeypatch.setattr(ci, "run", lambda *_args, **_kwargs: pytest.fail("No Docker expected for a different interpreter"))
    with pytest.raises(RuntimeError, match="exact setup-python CPython 3.14.11"):
        ci.verify_ci_environment("amd64")


@pytest.mark.parametrize("role", ["api", "postgres", "nginx"])
@pytest.mark.parametrize("image_revision", [None, "2" * 40])
def test_custom_ci_image_requires_exact_requested_source_revision(monkeypatch, role, image_revision):
    value = {"Id": "sha256:" + "a" * 64, "Os": "linux", "Architecture": "amd64",
             "Config": {"Labels": {"org.opencontainers.image.revision": image_revision}}}
    monkeypatch.setattr(ci, "inspect", lambda *_args: value)
    with pytest.raises(RuntimeError, match="source revision differs"):
        ci.image_metadata(role, "owned-image", "amd64", "1" * 40)
    value["Config"]["Labels"]["org.opencontainers.image.revision"] = "1" * 40
    assert ci.image_metadata(role, "owned-image", "amd64", "1" * 40)["sourceRevision"] == "1" * 40


def test_vendor_redis_image_does_not_claim_project_source_revision(monkeypatch):
    value = {"Id": "sha256:" + "a" * 64, "Os": "linux", "Architecture": "amd64", "Config": {"Labels": {}}}
    monkeypatch.setattr(ci, "inspect", lambda *_args: value)
    assert ci.image_metadata("redis", "pinned-vendor-image", "amd64", "1" * 40)["sourceRevision"] is None

"""Native CI smoke for the reduced public images, using only new synthetic data.

No release gate is closed here. Application ports bind to loopback, all Docker
resources carry one random owner label, and cleanup verifies that label. Only
sanitized inventories and test results are written to the public artifact folder.
"""
from __future__ import annotations

import argparse
import base64
import datetime
import hashlib
import importlib.util
import json
import os
import platform
from pathlib import Path
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request
import uuid
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
OWNER_LABEL = "org.analyst.public-ci.owner"
UV_IMAGE = "ghcr.io/astral-sh/uv:0.13.13@sha256:b22461f453ec935bce4a4c3f81f6a0b108868936a28d19ba268187a561bb27af"
PYTHON_VERSION = "3.14.11"
SYFT_VERSION = "1.57.2"
SYFT_ARCHIVES = {
    "amd64": "ad92bd3ec1b94a3df01d4d0aec199afa9c42b72e86da436ff5f837914d32706b",
    "arm64": "8efe605309c98798e1ee0cffdcf8c05ca26819b4cd44c0b03650f1e963e9bdb6",
}
GOSU_LICENSE_URL = "https://raw.githubusercontent.com/tianon/gosu/1.20/LICENSE"
GOSU_LICENSE_SHA256 = "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"
ORIGIN = "https://analyst-lab.ru"
IMAGE_ID = re.compile(r"sha256:[a-f0-9]{64}\Z")
RESOURCE_ID = re.compile(r"[a-f0-9]{12,64}\Z")


def require(value, message):
    if not value:
        raise RuntimeError(message)


def module(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


def scrub(raw, private_values):
    text = raw.decode(errors="replace") if isinstance(raw, bytes) else str(raw)
    for value in sorted(private_values, key=len, reverse=True):
        if value:
            text = text.replace(value, "[redacted]")
    return re.sub(r"(?:postgres(?:ql)?|redis)://[^\s'\"<>]+", "[redacted connection]", text)


def run(args, *, timeout=120, env=None, input=None, log=None, private_values=()):
    result = subprocess.run(args, cwd=ROOT, env=env, input=input, capture_output=True, timeout=timeout)
    if log is not None:
        Path(log).write_text(scrub(result.stdout + result.stderr, private_values))
    if result.returncode:
        raise RuntimeError("CI command failed: " + " ".join(map(str, args[:3])) + "\n" + scrub(result.stderr[-4000:], private_values))
    return result.stdout


def inspect(kind, value):
    rows = json.loads(run(["docker", kind, "inspect", value]))
    require(isinstance(rows, list) and len(rows) == 1, "Expected one exact Docker resource")
    return rows[0]


def save(output, proof):
    temporary = output / "public-ci.next.json"
    temporary.write_text(json.dumps(proof, ensure_ascii=False, indent=2) + "\n")
    temporary.replace(output / "public-ci.json")


def cleanup(output):
    path = output / "public-ci.json"
    if not path.is_file():
        return
    proof = json.loads(path.read_text())
    owner = proof.get("owner", "")
    require(re.fullmatch(r"public-ci-[a-f0-9]{12}", owner), "CI cleanup owner differs")
    require(proof.get("scope") == "public-profile-native-ci", "CI cleanup scope differs")
    # The exact random label also covers a resource created immediately before a
    # cancelled process could save its ID. No unrelated project is enumerated.
    for kind, command in [("container", ["docker", "ps", "--all", "--quiet"]),
                          ("network", ["docker", "network", "ls", "--quiet"])]:
        identities = run(command + ["--filter", "label=" + OWNER_LABEL + "=" + owner]).decode().split()
        for identity in identities:
            require(RESOURCE_ID.fullmatch(identity), "Invalid cleanup resource ID")
            value = inspect(kind, identity)
            labels = value.get("Config", {}).get("Labels", {}) if kind == "container" else value.get("Labels", {})
            require(labels.get(OWNER_LABEL) == owner, "CI cleanup ownership changed")
            run(["docker", "container", "rm", "--force", "--volumes", identity] if kind == "container"
                else ["docker", "network", "rm", identity])
    proof["cleaned"] = True
    save(output, proof)


def startup_diagnostics(output, owner, private_values):
    collected = []
    for role in ["postgres", "redis", "api", "ingress"]:
        name = owner + "-" + role
        result = subprocess.run(["docker", "container", "inspect", name], capture_output=True, timeout=15)
        if result.returncode:
            continue
        rows = json.loads(result.stdout)
        require(len(rows) == 1 and rows[0].get("Config", {}).get("Labels", {}).get(OWNER_LABEL) == owner,
                "Startup diagnostic ownership differs")
        logs = subprocess.run(["docker", "logs", "--tail", "120", name], capture_output=True, timeout=15)
        state = rows[0].get("State", {})
        summary = {key: state.get(key) for key in ["Status", "OOMKilled", "ExitCode", "Error"]}
        path = output / (role + "-startup.log")
        path.write_text(scrub(json.dumps(summary).encode() + b"\n" + logs.stdout + logs.stderr, private_values))
        collected.append(path.name)
    return collected


def image_metadata(role, tag, expected_arch, expected_revision):
    value = inspect("image", tag)
    require(IMAGE_ID.fullmatch(value.get("Id", "")) and value.get("Os") == "linux"
            and value.get("Architecture") == expected_arch, "Native image architecture or identity differs: " + role)
    revision = (value.get("Config", {}).get("Labels") or {}).get("org.opencontainers.image.revision")
    if role in {"api", "postgres", "nginx"}:
        require(re.fullmatch(r"[a-f0-9]{40}", expected_revision) and revision == expected_revision,
                "Custom image source revision differs: " + role)
    return {"imageId": value["Id"], "architecture": value["Architecture"], "repoDigests": value.get("RepoDigests", []),
            "sourceRevision": revision}


def check_inventory(role, text):
    require("NATIVE_XML_FILES_BEGIN" in text and "NATIVE_XML_FILES_END" in text, "Incomplete native XML inventory")
    files = text.split("NATIVE_XML_FILES_BEGIN", 1)[1].split("NATIVE_XML_FILES_END", 1)[0].strip()
    if role in {"api", "nginx"}:
        require(not files and '"expatAvailable": false' in text and '"elementTreeExtensionAvailable": false' in text,
                "Public native XML parser exclusion failed: " + role)
    if role == "api":
        require("MEDIA_PROGRAM_PRESENT=" not in text and '"publicImage": "1"' in text and '"reducedImage": "1"' in text,
                "Public API image unexpectedly contains media programs or wrong capability markers")
    if role == "postgres":
        require("analyst1" in text and "libxml2" in files, "Patched PostgreSQL parser evidence missing")


def container_args(owner, name, *, network="none", memory="128m", user=None):
    result = ["docker", "create", "--name", owner + "-" + name, "--label", OWNER_LABEL + "=" + owner,
              "--pull=never", "--network", network, "--read-only", "--cap-drop=ALL",
              "--security-opt=no-new-privileges", "--memory=" + memory, "--memory-swap=" + memory,
              "--cpus=1", "--pids-limit=128", "--tmpfs", "/tmp:rw,noexec,nosuid,size=32m,mode=1777"]
    if user:
        result += ["--user", user]
    return result


def port(container, target):
    value = inspect("container", container)
    bindings = value["NetworkSettings"]["Ports"][str(target) + "/tcp"]
    require(len(bindings) == 1 and bindings[0]["HostIp"] == "127.0.0.1", "CI service must publish only on loopback")
    return int(bindings[0]["HostPort"])


def request(base, path, *, headers=None, value=None, expected=200):
    body = json.dumps(value, ensure_ascii=False).encode() if value is not None else None
    supplied = {**(headers or {})}
    if body is not None:
        supplied.update({"Content-Type": "application/json", "Origin": ORIGIN})
    req = urllib.request.Request(base + path, data=body, headers=supplied)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        response = opener.open(req, timeout=10)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        content, status, returned_headers = response.read(), response.status, response.headers
    require(status in (expected if isinstance(expected, set) else {expected}), "Unexpected API status for " + path + ": " + str(status))
    return content, returned_headers, status


def wait_api(base):
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        try:
            request(base, "/healthz")
            return
        except (RuntimeError, urllib.error.URLError, TimeoutError, ConnectionError):
            time.sleep(1)
    raise RuntimeError("Owned API failed readiness")


def restart_api(api, owner):
    require(inspect("container", api)["Config"]["Labels"].get(OWNER_LABEL) == owner, "API restart ownership differs")
    run(["docker", "restart", "--time", "15", api])
    # Docker can allocate a new host port for an ephemeral publication on
    # restart. Re-read it while preserving the loopback-only publication guard.
    base = "http://127.0.0.1:" + str(port(api, 3001))
    wait_api(base)
    return base


def test_api(base, api, private_values, owner):
    pilot = module("ci_pilot", "backend/tools/pilot.py")
    config = json.loads(request(base, "/api/account/config")[0])
    require(config == {"registrationEnabled": False, "deploymentProfile": "public",
                       "capabilities": {"customer": False, "media": False, "plantuml": False, "xlsx": False}}, "Public API capability contract differs")
    identities = {}
    for role in ["admin", "student"]:
        password = secrets.token_urlsafe(32)
        private_values.add(password)
        email = role + "@public-ci.invalid"
        payload = {"role": role, "email": email, "name": "CI " + role, "password": password}
        run(["docker", "exec", "-i", api, "/app/backend/.venv/bin/python", "-c", pilot.ACCOUNT_SCRIPT],
            input=json.dumps(payload).encode(), private_values=private_values)
        content, response_headers, _ = request(base, "/api/account/login", value={"email": email, "password": password})
        body = json.loads(content)
        cookie = response_headers["Set-Cookie"]
        require("; Secure" in cookie and "; HttpOnly" in cookie and "Domain=" not in cookie, "Public session cookie differs")
        private_values.update([body["accessToken"], cookie.split(";", 1)[0].split("=", 1)[1]])
        identities[role] = {"Cookie": cookie.split(";", 1)[0], "Authorization": "Bearer " + body["accessToken"], "Origin": ORIGIN}
    admin, student = identities["admin"], identities["student"]
    for kind in ["json", "csv"]:
        content, _, _ = request(base, "/api/catalog/imports/template?format=" + kind, headers=admin)
        wrapper = {"format": kind, "fileName": "template." + kind, "content": base64.b64encode(content).decode()}
        preview = json.loads(request(base, "/api/catalog/imports/validate", headers=admin, value=wrapper)[0])
        require(preview["valid"] is True, "Ordinary import preview failed: " + kind)
        published = json.loads(request(base, "/api/catalog/imports", headers=admin, value=wrapper, expected={200, 201})[0])
        require(published["package"]["packageHash"] == preview["packageHash"], "Published import differs: " + kind)
        request(base, "/api/catalog/imports/template?format=" + kind, headers=student, expected=403)
    request(base, "/api/catalog/imports/template?format=xlsx", headers=admin, expected=503)
    refused = json.loads(request(base, "/api/catalog/imports/validate", headers=admin,
                                value={"format": "xlsx", "content": "ordinary-input"}, expected=503)[0])
    require(refused.get("code") == "FEATURE_DISABLED" and refused.get("feature") == "xlsx", "XLSX must be refused before XML parsing")
    request(base, "/api/labs/customer/exercises?domain=bookstore", headers=student, expected=503)
    request(base, "/api/account/register", value={}, expected=403)
    created = json.loads(request(base, "/api/learning/practice", headers=student,
                                 value={"lab": "broker", "domainId": "bookstore", "level": "middle"}, expected=201)[0])
    base = restart_api(api, owner)
    request(base, "/api/interviews/" + created["id"], headers=student)
    return {"loginSecureCookies": True, "jsonCsvPublish": True, "studentImportDenied": True,
            "xlsxGuardBeforeParser": True, "customerAndRegistrationDisabled": True, "accountAndPracticeAfterRestart": True}


def install_uv(owner, workspace):
    run(["docker", "pull", UV_IMAGE], timeout=180)
    identity = run(["docker", "create", "--name", owner + "-uv", "--label", OWNER_LABEL + "=" + owner,
                    "--pull=never", UV_IMAGE, "/uv", "--version"]).decode().strip()
    destination = workspace / "uv"
    run(["docker", "cp", identity + ":/uv", str(destination)])
    destination.chmod(0o700)
    require(run([str(destination), "--version"]).decode().strip().split()[:2] == ["uv", "0.13.13"], "Pinned uv version differs")
    require(inspect("container", identity)["Config"]["Labels"].get(OWNER_LABEL) == owner, "Tool container ownership differs")
    run(["docker", "rm", identity])
    return destination


def download_verified(url, destination, expected_sha256, *, limit=100 * 1024**2):
    digest = hashlib.sha256()
    count = 0
    with urllib.request.urlopen(url, timeout=60) as response, destination.open("xb") as stream:
        while block := response.read(1024 * 1024):
            count += len(block)
            require(count <= limit, "Pinned tool download exceeds its bound")
            digest.update(block); stream.write(block)
    require(digest.hexdigest() == expected_sha256, "Pinned tool/source checksum differs")


def install_syft(architecture, workspace):
    archive_name = "syft_" + SYFT_VERSION + "_linux_" + architecture + ".tar.gz"
    url = "https://github.com/anchore/syft/releases/download/v" + SYFT_VERSION + "/" + archive_name
    archive = workspace / archive_name
    download_verified(url, archive, SYFT_ARCHIVES[architecture])
    binary = workspace / "syft"
    with tarfile.open(archive, "r:gz") as bundle:
        matches = [item for item in bundle.getmembers() if item.name.lstrip("./") == "syft"]
        require(len(matches) == 1 and matches[0].isfile() and 0 < matches[0].size <= 100 * 1024**2,
                "Pinned Syft archive layout differs")
        binary.write_bytes(bundle.extractfile(matches[0]).read())
    binary.chmod(0o700)
    version = run([str(binary), "version"]).decode()
    require(SYFT_VERSION in version, "Pinned Syft version differs")
    return binary, {"name": "syft", "version": SYFT_VERSION, "archiveURL": url,
                    "archiveSHA256": SYFT_ARCHIVES[architecture], "binarySHA256": hashlib.sha256(binary.read_bytes()).hexdigest(),
                    "checksumSource": "https://github.com/anchore/syft/releases/download/v1.57.2/syft_1.57.2_checksums.txt"}


def read_image(image, owner, entrypoint, args, *, postgres=False):
    command = ["docker", "run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
               "--security-opt=no-new-privileges", "--memory=128m", "--cpus=1", "--pids-limit=64",
               "--label", OWNER_LABEL + "=" + owner, "--tmpfs", "/tmp:rw,noexec,nosuid,size=1m,mode=1777"]
    if postgres:
        command += ["--tmpfs", "/var/lib/postgresql:rw,noexec,nosuid,size=1m,mode=1777"]
    return run(command + ["--entrypoint", entrypoint, image, *args], timeout=60)


def collect_portable_evidence(output, workspace, proof, owner):
    syft, tool = install_syft(proof["architecture"], workspace)
    proof["sbomTool"] = tool
    accepted_shape = {}
    for role, meta in proof["images"].items():
        image = meta["imageId"]
        sbom_path = output / "images" / (role + "-sbom.spdx.json")
        run([str(syft), "scan", "docker:" + image, "--output", "spdx-json=" + str(sbom_path)],
            timeout=300, env={**os.environ, "SYFT_CHECK_FOR_APP_UPDATE": "false"})
        sbom = json.loads(sbom_path.read_text())
        require(str(sbom.get("spdxVersion", "")).startswith("SPDX-2.") and sbom.get("packages"), "Incomplete SPDX SBOM")
        meta["sbomSHA256"] = hashlib.sha256(sbom_path.read_bytes()).hexdigest()
        entrypoint, args = ("/usr/bin/dpkg-query", ["-W", "-f=${binary:Package}\t${Version}\t${Architecture}\n"]) if role in {"api", "postgres"} else ("/sbin/apk", ["--no-network", "info", "-v"])
        raw = read_image(image, owner, entrypoint, args, postgres=role == "postgres")
        require(len(raw) <= 512 * 1024, "Package inventory exceeds its bound")
        lines = sorted(line.strip() for line in raw.decode().splitlines() if line.strip())
        require(lines and all(len(line) <= 1024 for line in lines), "Invalid package inventory")
        package_path = output / "images" / (role + "-packages.txt")
        package_path.write_text("\n".join(lines) + "\n")
        meta["packageInventorySha256"] = hashlib.sha256(package_path.read_bytes()).hexdigest()
        accepted_shape[role] = meta["packageInventorySha256"]
    proof["packageInventories"] = {"linux/" + proof["architecture"]: accepted_shape}
    image = proof["images"]["postgres"]["imageId"]
    binary = read_image(image, owner, "/bin/cat", ["/usr/local/bin/gosu"], postgres=True)
    require(binary.startswith(b"\x7fELF") and len(binary) <= 16 * 1024**2, "Unexpected gosu binary")
    version = read_image(image, owner, "/usr/local/bin/gosu", ["--version"], postgres=True).decode().strip()
    require(version.startswith("1.20"), "gosu license/source pin needs review for this image")
    gosu = output / "images" / ("postgres-gosu-" + proof["architecture"])
    gosu.write_bytes(binary)
    license_path = output / "images" / "postgres-gosu-LICENSE.txt"
    download_verified(GOSU_LICENSE_URL, license_path, GOSU_LICENSE_SHA256, limit=64 * 1024)
    proof["gosu"] = {"version": version, "imageId": image, "path": "/usr/local/bin/gosu",
                     "binarySHA256": hashlib.sha256(binary).hexdigest(), "license": "Apache-2.0",
                     "licenseURL": GOSU_LICENSE_URL, "licenseSHA256": GOSU_LICENSE_SHA256}
    save(output, proof)


def verify_ci_environment(architecture):
    require(os.environ.get("GITHUB_ACTIONS") == "true" and sys.platform == "linux",
            "This CI runner requires a native Linux GitHub Actions job")
    require(platform.python_implementation() == "CPython" and platform.python_version() == PYTHON_VERSION,
            "CI requires the exact setup-python CPython " + PYTHON_VERSION + " interpreter")
    native = {"x86_64": "amd64", "aarch64": "arm64"}.get(platform.machine())
    require(native == architecture, "CI must use the requested native architecture, not emulation")
    configured_host = os.environ.get("DOCKER_HOST", "")
    require(not configured_host or configured_host.startswith("unix://"), "CI cannot target a remote Docker daemon")
    contexts = json.loads(run(["docker", "context", "inspect"]))
    require(len(contexts) == 1 and contexts[0].get("Endpoints", {}).get("docker", {}).get("Host", "").startswith("unix://"),
            "CI requires a local Docker socket")


def execute(output, architecture, revision):
    verify_ci_environment(architecture)
    require(re.fullmatch(r"[a-f0-9]{40}", revision), "An exact source commit is required")
    require(not output.exists() and not output.is_symlink(), "Use a fresh CI artifact directory")
    require(shutil.disk_usage(ROOT).free >= 8 * 1024**3, "At least 8 GiB free disk is required")
    output.mkdir(mode=0o700, parents=True)
    (output / "images").mkdir()
    owner = "public-ci-" + uuid.uuid4().hex[:12]
    workspace = Path(os.environ.get("RUNNER_TEMP", "/tmp")) / owner
    workspace.mkdir(mode=0o700)
    owner_password, app_password, redis_password, relay_token = [secrets.token_urlsafe(32) for _ in range(4)]
    private_values = {owner_password, app_password, redis_password, relay_token}
    proof = {"schemaVersion": 1, "scope": "public-profile-native-ci", "owner": owner,
             "sourceRevision": revision, "architecture": architecture, "passed": False, "releaseAccepted": False,
             "hostInterpreter": {"implementation": "CPython", "version": platform.python_version(), "architecture": architecture},
             "startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(), "images": {},
             "limitations": ["No production gate is closed by this CI smoke.",
                             "No application image is published and no VPS is contacted.",
                             "Only synthetic data and a new owned ephemeral database are used.",
                             "This workflow does not perform advisory triage or residual-risk acceptance."]}
    save(output, proof)
    tags = {role: owner + ":" + role for role in ["api", "postgres", "nginx"]}
    redis_image = json.loads((ROOT / "configs/pilot/compose.yml").read_text())["services"]["redis"]["image"]
    try:
        for role, recipe, extra in [
            ("postgres", "configs/docker/postgres.Dockerfile", []),
            ("api", "configs/docker/backend-reduced.Dockerfile", ["--target", "public", "--build-arg", "ANALYST_BUILD_PROFILE=public"]),
            ("nginx", "configs/docker/frontend.Dockerfile", ["--build-arg", "ANALYST_BUILD_PROFILE=public", "--build-arg", "EDGE_PROXY_IP=172.30.0.1", "--build-arg", "S3_ENDPOINT_INTERNAL=http://127.0.0.1:9", "--build-arg", "API_UPSTREAM=127.0.0.1:3001"]),
        ]:
            print(json.dumps({"step": "build", "role": role}), flush=True)
            run(["docker", "build", "--file", recipe, "--tag", tags[role], "--build-arg", "SOURCE_REVISION=" + revision, *extra, "."],
                timeout=1800, log=output / ("build-" + role + ".log"), private_values=private_values)
        run(["docker", "pull", redis_image], timeout=180)
        tags["redis"] = redis_image
        inventory = module("ci_image_inventory", "scripts/qa/public-images.py")
        for role, tag in tags.items():
            proof["images"][role] = image_metadata(role, tag, architecture, revision)
            meta = inspect("image", proof["images"][role]["imageId"])
            raw = inventory.runtime_inventory(meta, role, owner)
            text = scrub(raw, private_values)
            check_inventory(role, text)
            path = output / "images" / (role + "-runtime.txt")
            path.write_text(text)
            proof["images"][role]["runtimeSHA256"] = hashlib.sha256(path.read_bytes()).hexdigest()
            save(output, proof)
        collect_portable_evidence(output, workspace, proof, owner)
        image_ids = {role: entry["imageId"] for role, entry in proof["images"].items()}
        asset_script = '''import hashlib,json,pathlib
root=pathlib.Path('/srv/analyst/frontend/dist')
manifest_path=root/'asset-manifest.json'; manifest=json.loads(manifest_path.read_text())
assert manifest['profile']=='public' and manifest['capabilities']['plantuml'] is False
assert not list(root.rglob('plantuml-worker.js')) and not list(root.rglob('vendor/plantuml'))
graphs=[p for p in (root/'assets').iterdir() if p.is_dir()]
assert graphs
for graph in graphs:
    assert 'plantuml: false' in (graph/'build-capabilities.js').read_text()
print(json.dumps({'buildId':manifest['buildId'],'graphs':len(graphs),'plantumlExcluded':True,'manifestSHA256':hashlib.sha256(manifest_path.read_bytes()).hexdigest()}))
'''
        asset_proof = run(["docker", "run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--memory=128m", "--pids-limit=32", "--label", OWNER_LABEL + "=" + owner,
                           "--entrypoint", "python3", proof["images"]["nginx"]["imageId"], "-c", asset_script])
        proof["browserArtifact"] = json.loads(asset_proof)
        # Execute the actual unprivileged ingress binary/templates on each native
        # architecture, without a network or access to the application database.
        nginx_args = container_args(owner, "nginx-smoke", memory="128m")
        nginx_args += ["--tmpfs", "/srv/analyst/nginx/runtime:rw,noexec,nosuid,size=32m,uid=101,gid=101,mode=0700",
                       "--env", "MEDIA_RELAY_TOKEN", image_ids["nginx"]]
        nginx = run(nginx_args, env={**os.environ, "MEDIA_RELAY_TOKEN": relay_token}, private_values=private_values).decode().strip()
        run(["docker", "start", nginx])
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            ready = subprocess.run(["docker", "exec", nginx, "wget", "-q", "-O", "-", "http://127.0.0.1:8080/healthz"], capture_output=True, timeout=5)
            if ready.returncode == 0 and ready.stdout.strip() == b"ok":
                break
            require(inspect("container", nginx)["State"]["Running"], "CI unprivileged nginx exited")
            time.sleep(1)
        else:
            raise RuntimeError("CI unprivileged nginx failed readiness")
        run(["docker", "stop", "--time", "10", nginx])
        proof["nginxUnprivilegedRuntimeHealthy"] = True
        network_id = run(["docker", "network", "create", "--label", OWNER_LABEL + "=" + owner, owner]).decode().strip()
        require(inspect("network", network_id)["Labels"].get(OWNER_LABEL) == owner, "CI network ownership differs")
        environment = {**os.environ, "POSTGRES_PASSWORD": owner_password, "POSTGRES_APP_PASSWORD": app_password}
        pg_args = container_args(owner, "postgres", network=owner, memory="768m")
        pg_args += ["--network-alias", "postgres", "--publish", "127.0.0.1::5432", "--cap-add=CHOWN", "--cap-add=DAC_OVERRIDE", "--cap-add=FOWNER", "--cap-add=SETGID", "--cap-add=SETUID",
                    "--tmpfs", "/var/lib/postgresql:rw,noexec,nosuid,size=768m,mode=0755", "--tmpfs", "/var/run/postgresql:rw,noexec,nosuid,size=8m,mode=0777",
                    "--env", "POSTGRES_PASSWORD", "--env", "POSTGRES_APP_PASSWORD", "--env", "LC_ALL=C.UTF-8", "--env", "POSTGRES_USER=analyst_owner", "--env", "POSTGRES_DB=analyst", "--env", "PGDATA=/var/lib/postgresql/18/docker",
                    "--mount", "type=bind,source=" + str(ROOT / "configs/postgres/01-init.sh") + ",target=/docker-entrypoint-initdb.d/01-analyst.sh,readonly",
                    "--mount", "type=bind,source=" + str(ROOT / "backend/migrations") + ",target=/opt/analyst/migrations,readonly", tags["postgres"],
                    "postgres", "-c", "shared_buffers=32MB", "-c", "max_connections=30", "-c", "max_wal_size=64MB", "-c", "min_wal_size=32MB", "-c", "jit=off"]
        postgres = run(pg_args, env=environment, private_values=private_values).decode().strip()
        run(["docker", "start", postgres])
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            ready = subprocess.run(["docker", "exec", postgres, "pg_isready", "-h", "127.0.0.1", "-U", "analyst_owner", "-d", "analyst"], capture_output=True, timeout=5)
            if ready.returncode == 0:
                break
            require(inspect("container", postgres)["State"]["Running"], "CI PostgreSQL exited")
            time.sleep(1)
        else:
            raise RuntimeError("CI PostgreSQL failed readiness")
        # The mount root is traversable; initdb still protects the actual
        # PGDATA directory as postgres-owned 0700 after dropping privileges.
        data_mode = run(["docker", "exec", postgres, "stat", "-c", "%u:%a", "/var/lib/postgresql/18/docker"]).decode().strip()
        pg_uid = run(["docker", "exec", postgres, "id", "-u", "postgres"]).decode().strip()
        require(data_mode == pg_uid + ":700", "CI PostgreSQL data-directory ownership or mode differs")
        proof["postgresDataDirectory"] = {"mode": "0700", "owner": "postgres"}
        pg_port = port(postgres, 5432)
        parser_provenance = json.loads(run(["docker", "exec", postgres, "cat", "/usr/share/analyst-parser/provenance.json"]))
        require(parser_provenance.get("accepted") is True and parser_provenance.get("sourceRevision") == revision
                and parser_provenance.get("architecture") == architecture and parser_provenance.get("suite") == "bookworm",
                "PostgreSQL parser provenance differs from the native source build")
        parser_path = output / "postgres-parser-provenance.json"
        parser_path.write_text(json.dumps(parser_provenance, indent=2) + "\n")
        proof["postgresParserProvenanceSHA256"] = hashlib.sha256(parser_path.read_bytes()).hexdigest()
        xml = run(["docker", "exec", postgres, "psql", "-X", "-qAt", "-U", "analyst_owner", "-d", "analyst", "-c", "SELECT XMLSERIALIZE(CONTENT XMLPARSE(CONTENT '<root>Обычный XML</root>') AS TEXT);"]).decode().strip()
        require(xml == "<root>Обычный XML</root>", "Ordinary PostgreSQL XML roundtrip failed")
        proof["postgresOrdinaryXml"] = True
        redis_args = container_args(owner, "redis", network=owner, user="redis")
        redis_args += ["--network-alias", "redis", "--tmpfs", "/data:rw,noexec,nosuid,size=8m,mode=1777", "--env", "REDIS_PASSWORD",
                       "--mount", "type=bind,source=" + str(ROOT / "configs/redis/entrypoint.sh") + ",target=/qa/entrypoint.sh,readonly", "--entrypoint", "/bin/sh", image_ids["redis"], "/qa/entrypoint.sh"]
        redis = run(redis_args, env={**os.environ, "REDIS_PASSWORD": redis_password}, private_values=private_values).decode().strip()
        run(["docker", "start", redis])
        api_env = {**os.environ, "DATABASE_URL": "postgresql://analyst_app:" + app_password + "@postgres:5432/analyst?gssencmode=disable&client_encoding=UTF8",
                   "REDIS_URL": "redis://analyst_cache:" + redis_password + "@redis:6379/0",
                   "MEDIA_RELAY_TOKEN": relay_token}
        api_args = container_args(owner, "api", network=owner, memory="768m")
        api_args += ["--publish", "127.0.0.1::3001", "--env", "DATABASE_URL", "--env", "REDIS_URL", "--env", "MEDIA_RELAY_TOKEN", "--env", "PUBLIC_ORIGIN=" + ORIGIN,
                     "--env", "ANALYST_DEPLOYMENT_PROFILE=public", "--env", "MEDIA_ENABLED=0", "--env", "REGISTRATION_ENABLED=0", "--env", "ANALYST_TELEMETRY_ENABLED=0", image_ids["api"]]
        api = run(api_args, env=api_env, private_values=private_values).decode().strip()
        run(["docker", "start", api])
        base = "http://127.0.0.1:" + str(port(api, 3001))
        wait_api(base)
        proof["application"] = test_api(base, api, private_values, owner)
        uv = install_uv(owner, workspace)
        run([str(uv), "sync", "--project", "backend", "--frozen", "--python", sys.executable, "--no-python-downloads"], timeout=300,
            log=output / "host-environment.log", private_values=private_values)
        db_url = "postgresql://analyst_owner:" + owner_password + "@127.0.0.1:" + str(pg_port) + "/analyst"
        private_values.add(db_url)
        raw_junit = workspace / "tests.xml"
        test_env = {**os.environ, "ANALYST_TEST_DATABASE_URL": db_url, "PYTHONPATH": str(ROOT / "backend"), "PYTHONDONTWRITEBYTECODE": "1"}
        tests = ["backend/tests/test_public_runtime.py", "backend/tests/test_pilot_runtime.py", "backend/tests/test_public_uploads.py", "backend/tests/test_catalog_imports.py", "backend/tests/test_catalog_uploads.py",
                 "backend/tools/tests/test_pilot.py", "backend/tools/tests/test_public_cli.py", "backend/tools/tests/test_public_release.py", "backend/tools/tests/test_public_image_inventory.py", "backend/tools/tests/test_public_ci.py"]
        try:
            run([str(uv), "run", "--project", "backend", "--frozen", "--no-sync", "python", "-m", "pytest", "-p", "no:cacheprovider", "-c", "backend/pytest.ini", *tests, "--junitxml", str(raw_junit)],
                timeout=600, env=test_env, log=output / "tests.log", private_values=private_values)
        finally:
            if raw_junit.exists():
                (output / "tests.xml").write_text(scrub(raw_junit.read_bytes(), private_values))
        tree = ET.parse(output / "tests.xml")
        suites = list(tree.getroot().iter("testsuite"))
        require(suites and all(int(s.attrib.get(key, "0")) == 0 for s in suites for key in ["failures", "errors", "skipped"]), "Host runtime/operator regression is incomplete")
        proof["hostTests"] = {"passed": sum(int(s.attrib["tests"]) for s in suites), "failures": 0, "errors": 0, "skipped": 0, "privateXlsxPreserved": True}
        proof["passed"] = True
    except BaseException:
        try:
            proof["startupDiagnostics"] = startup_diagnostics(output, owner, private_values)
        except Exception as diagnostic_error:
            proof["diagnosticCollectionError"] = type(diagnostic_error).__name__
        raise
    finally:
        proof["finishedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        save(output, proof)
        cleanup(output)
    print(json.dumps({"passed": proof["passed"], "releaseAccepted": False, "architecture": architecture, "output": str(output)}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["run", "cleanup"])
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--architecture", choices=["amd64", "arm64"])
    parser.add_argument("--revision")
    parser.add_argument("--execute", action="store_true")
    args = parser.parse_args()
    require(args.execute, "Explicit --execute is required for CI Docker operations")
    if args.action == "cleanup":
        cleanup(args.output.resolve())
    else:
        require(args.architecture and args.revision, "Run requires architecture and exact revision")
        signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
        execute(args.output.resolve(), args.architecture, args.revision)


if __name__ == "__main__":
    main()

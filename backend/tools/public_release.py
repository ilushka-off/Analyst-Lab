"""Fail-closed admission and host nginx configuration for the reduced public VPS.

This never closes the full-production dependency gates or deploys host files.
Exact-image probes run offline without application secrets or data volumes.
"""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import uuid

SCOPE = "analyst-public-v1"
ORIGIN = "https://analyst-lab.ru"
SERVICES = {"postgres", "redis", "api", "nginx"}
SOURCE_ROOT = Path(__file__).resolve().parents[2]
BACKEND_APPLICATION_SOURCES = {path.relative_to(SOURCE_ROOT).as_posix() for path in (SOURCE_ROOT / "backend/app").rglob("*.py")}
GATE_SOURCES = {
    "public-storage-exclusion": {
        "configs/pilot/compose.yml", "backend/app/core/config.py", "backend/app/core/deployment.py",
    },
    "public-native-runtime": {
        "configs/pilot/compose.yml", "configs/docker/backend-reduced.Dockerfile",
        "configs/docker/postgres.Dockerfile", "configs/docker/frontend.Dockerfile",
        "configs/dependencies/libxml2/sources.lock.json", "configs/dependencies/libxml2/bootstrap.sh",
        "backend/tools/serve.py", "backend/pyproject.toml", "backend/uv.lock", "backend/tools/pilot.py",
        "backend/tools/public_release.py", "configs/nginx/render.mjs", "configs/redis/entrypoint.sh",
    } | BACKEND_APPLICATION_SOURCES,
    "public-diagram-exclusion": {
        "configs/pilot/compose.yml", "configs/docker/frontend.Dockerfile", "frontend/build.mjs",
        "frontend/src/build-capabilities.js", "frontend/src/plantuml-renderer.js",
    },
}
HEX = re.compile(r"[a-f0-9]{64}\Z")
IMAGE_ID = re.compile(r"sha256:[a-f0-9]{64}\Z")
GIT_REVISION = re.compile(r"[a-f0-9]{40}\Z")
PUBLIC_CAPABILITY = b'/** Generated deployment build capabilities. */\nexport const BUILD_CAPABILITIES = Object.freeze({ profile: "public", plantuml: false });\n'


def require(value, message):
    if not value:
        raise RuntimeError(message)


def strict_json(raw):
    def pairs(items):
        value = {}
        for key, item in items:
            require(key not in value, "Duplicate release-document key")
            value[key] = item
        return value
    try:
        return json.loads(raw, object_pairs_hook=pairs)
    except (ValueError, TypeError, UnicodeError) as error:
        raise RuntimeError("Invalid release JSON") from error


def public_bytes(root, relative, *, limit=1024 * 1024):
    require(isinstance(relative, str) and relative and "\\" not in relative, "Invalid release evidence path")
    name = Path(relative)
    require(not name.is_absolute() and not any(part in {"..", ".local", ".git", ".aws", ".env"} for part in name.parts),
            "Private or escaping release evidence path")
    root = Path(root).resolve()
    target = root / name
    current = target
    while current != root:
        require(not current.is_symlink(), "Release evidence cannot use symlinks")
        current = current.parent
    require(target.resolve().is_relative_to(root), "Release evidence escaped the checkout")
    try:
        descriptor = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, "rb") as stream:
            info = os.fstat(stream.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_size <= limit, "Unsafe release evidence file")
            raw = stream.read(limit + 1)
            require(len(raw) <= limit, "Release evidence exceeds limit")
            return raw
    except OSError as error:
        raise RuntimeError("Release evidence is missing or unreadable") from error


def required_gate_sources(root, identifier):
    sources = set(GATE_SOURCES[identifier])
    if identifier == "public-native-runtime":
        app = Path(root) / "backend/app"
        require(not app.is_symlink() and not any(path.is_symlink() for path in app.rglob("*")),
                "Public backend source tree cannot use symlinks")
        # Include files added after module import too, so a newly introduced API
        # handler cannot inherit acceptance from an older source inventory.
        sources.update(path.relative_to(root).as_posix() for path in app.rglob("*.py"))
    return sources


def validate_gates(root):
    document = strict_json(public_bytes(root, "configs/public/dependency-gates.json"))
    require(isinstance(document, dict) and document.get("schemaVersion") == 1 and document.get("scope") == SCOPE
            and isinstance(document.get("gates"), list), "Invalid public release-gate document")
    seen = set()
    native_inventories = {}
    for gate in document["gates"]:
        require(isinstance(gate, dict) and isinstance(gate.get("id"), str) and gate.get("id") in GATE_SOURCES and gate["id"] not in seen,
                "Unknown or duplicate public release gate")
        identifier = gate["id"]
        seen.add(identifier)
        require(gate.get("status") == "closed" and gate.get("requiredForExternalProduction") is True,
                "Public release gate remains open: " + identifier)
        evidence = gate.get("evidence")
        require(isinstance(evidence, list) and evidence, "Public release gate has no accepted evidence: " + identifier)
        covered = set()
        for item in evidence:
            require(isinstance(item, dict) and isinstance(item.get("sha256"), str) and HEX.fullmatch(item["sha256"]),
                    "Invalid public release evidence reference")
            raw = public_bytes(root, item.get("path"))
            require(hashlib.sha256(raw).hexdigest() == item["sha256"], "Stale public release evidence hash")
            proof = strict_json(raw)
            require(isinstance(proof, dict) and proof.get("schemaVersion") == 1 and proof.get("accepted") is True
                    and proof.get("gateId") == identifier and proof.get("scope") == SCOPE,
                    "Public release evidence scope or acceptance differs")
            sources = proof.get("sourceSha256")
            require(isinstance(sources, dict) and sources, "Public release evidence is not bound to source bytes")
            for source, expected in sources.items():
                require(isinstance(expected, str) and HEX.fullmatch(expected), "Invalid release source hash")
                actual = hashlib.sha256(public_bytes(root, source, limit=16 * 1024 * 1024)).hexdigest()
                require(actual == expected, "Public release evidence is stale for current source")
                covered.add(source)
            if identifier == "public-native-runtime" and "acceptedPackageInventories" in proof:
                inventories = proof["acceptedPackageInventories"]
                require(isinstance(inventories, dict) and inventories, "Native package-inventory acceptance is empty")
                for platform, roles in inventories.items():
                    require(platform in {"linux/arm64", "linux/amd64"} and isinstance(roles, dict) and set(roles) == SERVICES,
                            "Native package-inventory platform or role coverage differs")
                    require(all(isinstance(value, str) and HEX.fullmatch(value) for value in roles.values()),
                            "Invalid accepted native package-inventory hash")
                    require(platform not in native_inventories or native_inventories[platform] == roles,
                            "Conflicting native package-inventory acceptances")
                    native_inventories[platform] = roles
        require(required_gate_sources(root, identifier) <= covered, "Public release evidence omits required sources: " + identifier)
    require(seen == set(GATE_SOURCES), "Required public release gates are missing")
    require(native_inventories, "Accepted exact native package inventories are missing")
    return native_inventories


def public_settings(data):
    require(isinstance(data, dict) and data.get("deploymentProfile") == "public" and data.get("publicOrigin") == ORIGIN,
            "Public release requires the canonical analyst-lab.ru HTTPS origin")
    port = data.get("port")
    require(type(port) is int and 1024 <= port <= 65535, "Invalid public loopback upstream port")
    return port


def host_config(data):
    port = public_settings(data)
    return f'''# Generated Analyst Lab public edge; install after issuing the certificate.
server {{
    listen 80;
    listen [::]:80;
    server_name analyst-lab.ru;
    server_tokens off;
    location ^~ /.well-known/acme-challenge/ {{
        root /var/www/letsencrypt;
        default_type text/plain;
        try_files $uri =404;
    }}
    location / {{ return 308 https://analyst-lab.ru$request_uri; }}
}}
server {{
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name analyst-lab.ru;
    server_tokens off;
    ssl_certificate /etc/letsencrypt/live/analyst-lab.ru/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/analyst-lab.ru/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_session_cache shared:AnalystLabTLS:1m;
    ssl_session_timeout 1d;
    ssl_session_tickets off;
    add_header Strict-Transport-Security "max-age=86400" always;
    client_max_body_size 1100k;
    location ^~ /.well-known/acme-challenge/ {{
        root /var/www/letsencrypt;
        default_type text/plain;
        try_files $uri =404;
    }}
    location / {{
        proxy_pass http://127.0.0.1:{port};
        proxy_http_version 1.1;
        proxy_set_header Host analyst-lab.ru;
        proxy_set_header X-Forwarded-Host analyst-lab.ru;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header Forwarded "";
        proxy_set_header CF-Connecting-IP "";
        proxy_set_header True-Client-IP "";
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_read_timeout 60s;
    }}
}}
'''


XML_ABSENCE_PROBE = r'''import importlib.util,json,os,pathlib
for name in ('pyexpat','_elementtree','_sqlite3'):
    assert importlib.util.find_spec(name) is None, name
    try:
        __import__(name)
    except ImportError:
        pass
    else:
        raise AssertionError(name)
for base in ('/usr/lib','/usr/local/lib','/app/backend/.venv'):
    for directory,dirs,files in os.walk(base):
        for name in files:
            assert not ((name.startswith(('libexpat','libsqlite3')) and ('.so' in name or name.endswith('.a'))) or (name.startswith(('pyexpat','_sqlite3')) and '.so' in name)), 'excluded native consumer remains'
assert not pathlib.Path('/usr/bin/ffmpeg').exists() and not pathlib.Path('/usr/bin/ffprobe').exists()
'''
API_PROBE = XML_ABSENCE_PROBE + r'''
assert os.environ.get('ANALYST_PUBLIC_IMAGE') == '1'
assert os.environ.get('ANALYST_REDUCED_IMAGE') == '1'
for name in ('pip','ensurepip'):
    assert importlib.util.find_spec(name) is None, name
assert not pathlib.Path('/usr/local/bin/uv').exists()
assert not any(pathlib.Path('/usr/local/bin').glob('pip*'))
for base in ('/usr/lib','/usr/local/lib','/app/backend/.venv'):
    assert not any(pathlib.Path(base).glob('**/libxml2*.so*'))
print(json.dumps({'accepted':True,'scope':'public-api-excluded-xml-consumers','xmlConsumersAbsent':True}))
'''
NGINX_PROBE = XML_ABSENCE_PROBE + r'''
root=pathlib.Path('/srv/analyst/frontend/dist')
manifest=json.loads((root/'asset-manifest.json').read_text())
assert manifest.get('profile') == 'public' and manifest.get('capabilities',{}).get('plantuml') is False
assert manifest.get('assetPrefix') == '/assets/'+manifest.get('buildId','')
expected=b'/** Generated deployment build capabilities. */\nexport const BUILD_CAPABILITIES = Object.freeze({ profile: "public", plantuml: false });\n'
assert (root/'build-capabilities.js').read_bytes() == expected
count=0
for p in root.rglob('*'):
    assert not p.is_symlink(), 'public artifact symlink'
    relative=p.relative_to(root).as_posix()
    assert relative != 'plantuml-worker.js' and not relative.endswith('/plantuml-worker.js')
    assert relative != 'vendor/plantuml' and not relative.startswith('vendor/plantuml/') and '/vendor/plantuml/' not in '/'+relative
    if p.is_file(): count+=1
for graph in (root/'assets').iterdir():
    assert graph.is_dir() and len(graph.name)==24 and all(c in '0123456789abcdef' for c in graph.name)
    assert (graph/'build-capabilities.js').read_bytes() == expected
import hashlib
for item in manifest['files']:
    relative=pathlib.PurePosixPath(item['path'])
    assert not relative.is_absolute() and '..' not in relative.parts
    p=root/str(relative)
    assert p.stat().st_size==item['bytes']
    assert hashlib.sha256(p.read_bytes()).hexdigest()==item['sha256']
print(json.dumps({'accepted':True,'scope':'public-ingress-excluded-xml-and-layout','xmlConsumersAbsent':True,'forbiddenAssetsAbsent':True,'buildId':manifest['buildId'],'files':count,'manifestSha256':hashlib.sha256((root/'asset-manifest.json').read_bytes()).hexdigest()}))
'''
PG_PROBE = "dpkg-query -W -f='${Version}\\n' libxml2 | grep -Eq '\\+analyst1$'; test -r /usr/share/analyst-parser/provenance.json; exec /usr/local/bin/analyst-xml-probe"


def probe_command(image, entrypoint, args, *, postgres=False):
    command = ["docker", "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges:true", "--memory", "128m", "--pids-limit", "32", "--cpus", "0.25",
            "--env", "PYTHONDONTWRITEBYTECODE=1",
            "--label", "com.docker.compose.project=", "--label", "com.docker.compose.service="]
    if postgres:
        command += ["--tmpfs", "/var/lib/postgresql:rw,noexec,nosuid,size=1m,mode=1777"]
    return command + ["--entrypoint", entrypoint, image, *args]


def package_fingerprint(raw):
    require(isinstance(raw, (str, bytes)), "Invalid native package inventory")
    require(len(raw) <= 512 * 1024, "Native package inventory exceeds limit")
    if isinstance(raw, bytes):
        try: raw = raw.decode("utf-8")
        except UnicodeError as error: raise RuntimeError("Invalid native package inventory encoding") from error
    lines = sorted(line.strip() for line in raw.splitlines() if line.strip())
    require(lines and len(lines) <= 10000 and all(len(line) <= 1024 and all(ord(char) >= 32 or char == "\t" for char in line) for line in lines),
            "Invalid or empty native package inventory")
    return hashlib.sha256(("\n".join(lines) + "\n").encode("utf-8")).hexdigest()


def clean_source_revision(root, values, runner):
    prefix = ["git", "-C", str(Path(root).resolve())]
    raw = runner([*prefix, "rev-parse", "--verify", "HEAD"], values, timeout=10)
    require(isinstance(raw, bytes), "Public release requires an exact Git source revision")
    try:
        revision = raw.decode("ascii").strip()
    except UnicodeError as error:
        raise RuntimeError("Public release requires an exact Git source revision") from error
    require(GIT_REVISION.fullmatch(revision), "Public release requires an exact Git source revision")
    dirty = runner([*prefix, "status", "--porcelain", "--untracked-files=all"], values, timeout=10)
    require(dirty == b"", "Public release requires a clean Git checkout")
    return revision


def image_env(row):
    result = {}
    entries = row.get("Config", {}).get("Env", [])
    require(isinstance(entries, list), "Invalid public image environment")
    for item in entries:
        require(isinstance(item, str), "Invalid public image environment")
        key, separator, value = item.partition("=")
        require(separator and key not in result, "Ambiguous public image environment")
        result[key] = value
    return result


def record_images(root, report):
    directory = Path(root) / ".local/pilot"
    require(not directory.is_symlink() and not directory.parent.is_symlink(), "Unsafe private public-release directory")
    try:
        info = directory.stat()
    except OSError as error:
        raise RuntimeError("Private pilot directory is unavailable") from error
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and info.st_mode & 0o077 == 0,
            "Private pilot directory must be owned and mode0700")
    target = directory / "public-release-images.json"
    require(not target.is_symlink(), "Unsafe private public-release report")
    temporary = directory / ("public-release-images." + uuid.uuid4().hex + ".tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(descriptor, "w") as stream:
            json.dump(report, stream, indent=2); stream.write("\n"); stream.flush(); os.fsync(stream.fileno())
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)


def check_release(root, data, values, *, runner=None, command=None):
    public_settings(data)
    accepted_inventories = validate_gates(root)
    if runner is None or command is None:
        from pilot import run, compose
        runner = runner or run
        command = command or compose(data)
    revision = clean_source_revision(root, values, runner)
    config = strict_json(runner([*command, "config", "--format", "json"], values))
    require(isinstance(config, dict) and isinstance(config.get("services"), dict) and set(config["services"]) == SERVICES,
            "Public service inventory differs")
    services = config["services"]
    api = services["api"].get("environment", {})
    require(api.get("ANALYST_DEPLOYMENT_PROFILE") == "public" and api.get("PUBLIC_ORIGIN") == ORIGIN
            and str(api.get("MEDIA_ENABLED")) == "0" and str(api.get("REGISTRATION_ENABLED")) == "0",
            "Public runtime capabilities differ")
    images = []
    for name in sorted(SERVICES):
        image = services[name].get("image")
        require(isinstance(image, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.:/@-]{0,255}", image), "Invalid public image reference")
        images.append(image)
    rows = strict_json(runner(["docker", "image", "inspect", *images], values))
    require(isinstance(rows, list) and len(rows) == len(images), "Public images are not built or inventory differs")
    inventory = {}
    for name, tag, row in zip(sorted(SERVICES), images, rows):
        require(isinstance(row, dict) and IMAGE_ID.fullmatch(str(row.get("Id", ""))) and row.get("Os") == "linux"
                and row.get("Architecture") in {"amd64", "arm64"} and isinstance(row.get("Config"), dict), "Invalid immutable public image identity")
        inventory[name] = {"tag": tag, "imageId": row["Id"], "os": row["Os"], "architecture": row["Architecture"]}
        if name == "api":
            env = image_env(row)
            require(env.get("ANALYST_PUBLIC_IMAGE") == "1" and env.get("ANALYST_REDUCED_IMAGE") == "1",
                    "Public API image marker is missing")
        if name == "nginx":
            require(isinstance(row["Config"].get("Labels"), dict) and row["Config"]["Labels"].get("org.analyst.image.profile") == "public",
                    "Public ingress image marker is missing")
        if name != "redis":
            labels = row["Config"].get("Labels")
            require(isinstance(labels, dict) and labels.get("org.opencontainers.image.revision") == revision,
                    "Public custom image source revision differs: " + name)
            inventory[name]["sourceRevision"] = revision
    for name in sorted(SERVICES):
        platform = inventory[name]["os"] + "/" + inventory[name]["architecture"]
        require(platform in accepted_inventories, "Native package inventory has not been accepted for " + platform)
        if name in {"api", "postgres"}:
            entrypoint, args = "/usr/bin/dpkg-query", ["-W", "-f=${binary:Package}\t${Version}\t${Architecture}\n"]
        else:
            entrypoint, args = "/sbin/apk", ["--no-network", "info", "-v"]
        actual = package_fingerprint(runner(probe_command(inventory[name]["imageId"], entrypoint, args, postgres=name == "postgres"), values, timeout=30))
        require(actual == accepted_inventories[platform][name], "Native package inventory differs from accepted review for " + name)
        inventory[name]["packageInventorySha256"] = actual
    probes = {}
    for name, entrypoint, args in [
        ("api", "/app/backend/.venv/bin/python", ["-c", API_PROBE]),
        ("nginx", "/usr/bin/python3", ["-c", NGINX_PROBE]),
        ("postgres", "/bin/sh", ["-ec", PG_PROBE]),
    ]:
        proof = strict_json(runner(probe_command(inventory[name]["imageId"], entrypoint, args, postgres=name == "postgres"), values, timeout=30))
        require(isinstance(proof, dict) and proof.get("accepted") is True, "Exact public image probe failed")
        if name == "api":
            require(proof.get("scope") == "public-api-excluded-xml-consumers" and proof.get("xmlConsumersAbsent") is True,
                    "Public API exclusion proof differs")
        if name == "nginx":
            require(proof.get("scope") == "public-ingress-excluded-xml-and-layout" and proof.get("xmlConsumersAbsent") is True
                    and proof.get("forbiddenAssetsAbsent") is True, "Public ingress exclusion proof differs")
        if name == "postgres":
            require(type(proof.get("ordinaryXmlCases")) is int and proof["ordinaryXmlCases"] > 0
                    and proof.get("externalResources") is False and isinstance(proof.get("runtimeVersion"), str)
                    and isinstance(proof.get("compiledHeaderVersion"), str), "Patched PostgreSQL XML consumer proof differs")
        probes[name] = proof
    record_images(root, {"schemaVersion": 1, "scope": SCOPE, "accepted": True, "sourceRevision": revision,
                        "observedAt": datetime.now(timezone.utc).isoformat(), "images": inventory, "probes": probes,
                        "limitations": "Offline exact-image admission probes, not a new advisory scan, cross-architecture runtime test, VPS rollout, or backup acceptance."})

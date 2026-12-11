"""Manage one reduced Analyst Lab installation; retain its identity, credentials and data."""
from __future__ import annotations

import argparse
import contextlib
import datetime
import fcntl
import getpass
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parents[2]
SERVICES = {"postgres", "redis", "api", "nginx"}
SECRETS = {"POSTGRES_PASSWORD", "POSTGRES_APP_PASSWORD", "REDIS_PASSWORD", "MEDIA_RELAY_TOKEN"}
ENV_KEYS = SECRETS | {"PILOT_PROJECT", "PILOT_PORT", "PILOT_INSTALLATION_ID", "PILOT_ROOT_SHA256", "PILOT_NETWORK_PREFIX"}
RUNTIME_ENV_KEYS = {"PILOT_DEPLOYMENT_PROFILE", "PILOT_PUBLIC_ORIGIN", "PILOT_EDGE_PROXY_IP",
                    "PILOT_IMAGE_PREFIX", "PILOT_BUILD_PROFILE", "PILOT_BACKEND_TARGET", "PILOT_POSTGRES_DOCKERFILE"}
PUBLIC_ORIGIN = "https://analyst-lab.ru"
PUBLIC_FIELDS = {"deploymentProfile", "publicOrigin", "edgeProxyIp"}
IDENTIFIER = re.compile(r"[a-z_][a-z0-9_]{0,62}\Z")
BACKUP_NAME = re.compile(r"pilot-\d{8}T\d{6}Z-[a-f0-9]{8}\.pgdump\Z")


def require(value, message):
    if not value:
        raise RuntimeError(message)


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def root_hash():
    return hashlib.sha256(str(ROOT).encode()).hexdigest()


def directory():
    return ROOT / ".local/pilot"


def safe_directory(path, *, create=False):
    path = Path(path)
    require(not path.is_symlink(), "Private directory cannot be a symlink")
    if create:
        path.mkdir(mode=0o700, exist_ok=True)
    info = path.stat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and info.st_mode & 0o077 == 0,
            "Private directory must be owned by this user with mode 0700")
    return path


def private_stream(path, *, limit=1024 * 1024):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    stream = os.fdopen(fd, "rb")
    try:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_mode & 0o077 == 0
                and info.st_size <= limit, "Unsafe private file")
        return stream
    except Exception:
        stream.close()
        raise


def private_read(path, *, limit=1024 * 1024):
    with private_stream(path, limit=limit) as stream:
        value = stream.read(limit + 1)
        require(len(value) <= limit, "Private file exceeds limit")
        return value


def private_write(path, value, *, replace=False):
    path = Path(path)
    require(not path.is_symlink(), "Private file cannot be a symlink")
    raw = value if isinstance(value, bytes) else (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()
    temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp") if replace else path
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(raw); stream.flush(); os.fsync(stream.fileno())
    if replace:
        os.replace(temporary, path)


def validate_port(port):
    require(type(port) is int and 1024 <= port <= 65535, "Choose an unprivileged pilot port")
    return port


def validate_prefix(prefix):
    require(isinstance(prefix, str) and re.fullmatch(r"172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}", prefix),
            "Pilot network must be a private 172.16–31.x /24 prefix")
    return ipaddress.IPv4Network(prefix + ".0/24")


def prepare(*, port=8180, prefix="172.29.96"):
    validate_port(port); validate_prefix(prefix)
    parent = ROOT / ".local"
    require(not parent.is_symlink(), "Private parent cannot be a symlink")
    parent.mkdir(mode=0o700, exist_ok=True)
    dest = safe_directory(directory(), create=True)
    if (dest / "manifest.json").exists():
        data, _ = load()
        require(data["port"] == port and data["networkPrefix"] == prefix,
                "Existing pilot uses different settings; credentials and data were not changed")
        return data
    require(not any(dest.iterdir()), "Partial pilot setup exists; restore its metadata instead of replacing secrets")
    identity = str(uuid.uuid4())
    values = {key: secrets.token_urlsafe(32) for key in SECRETS}
    values.update(PILOT_PROJECT="analyst-pilot-" + uuid.UUID(identity).hex[:12], PILOT_PORT=str(port),
                  PILOT_INSTALLATION_ID=identity, PILOT_ROOT_SHA256=root_hash(), PILOT_NETWORK_PREFIX=prefix)
    data = {"format": 1, "kind": "analyst-ssh-pilot", "root": str(ROOT), "uid": os.getuid(),
            "installationId": identity, "project": values["PILOT_PROJECT"], "port": port,
            "networkPrefix": prefix, "envFile": str(dest / "compose.env"),
            "createdAt": datetime.datetime.now(datetime.timezone.utc).isoformat()}
    private_write(dest / "compose.env", "".join(key + "=" + values[key] + "\n" for key in sorted(values)).encode())
    private_write(dest / "manifest.json", data)
    return data


def runtime_values(data):
    profile = data.get("deploymentProfile", "pilot")
    require(profile in {"pilot", "public"}, "Unknown configured deployment profile")
    if profile == "public":
        require(data.get("publicOrigin") == PUBLIC_ORIGIN, "Public origin must be https://analyst-lab.ru")
        address = ipaddress.ip_address(data.get("edgeProxyIp", ""))
        require(isinstance(address, ipaddress.IPv4Address) and any(address in network for network in
                [ipaddress.ip_network("10.0.0.0/8"), ipaddress.ip_network("172.16.0.0/12"), ipaddress.ip_network("192.168.0.0/16")]),
                "Public edge proxy must be an exact private IPv4 gateway")
        require(str(address) == data["edgeProxyIp"], "Public edge proxy address must be canonical")
        return {"PILOT_DEPLOYMENT_PROFILE": "public", "PILOT_PUBLIC_ORIGIN": PUBLIC_ORIGIN,
                "PILOT_EDGE_PROXY_IP": str(address), "PILOT_IMAGE_PREFIX": "public-",
                "PILOT_BUILD_PROFILE": "public", "PILOT_BACKEND_TARGET": "public",
                "PILOT_POSTGRES_DOCKERFILE": "configs/docker/postgres-public.Dockerfile"}
    require(not {"publicOrigin", "edgeProxyIp"} & data.keys(), "Private metadata contains public proxy settings")
    return {"PILOT_DEPLOYMENT_PROFILE": "pilot", "PILOT_PUBLIC_ORIGIN": "http://localhost:" + str(data["port"]),
            "PILOT_EDGE_PROXY_IP": "", "PILOT_IMAGE_PREFIX": "", "PILOT_BUILD_PROFILE": "full",
            "PILOT_BACKEND_TARGET": "reduced", "PILOT_POSTGRES_DOCKERFILE": "configs/docker/postgres.Dockerfile"}


def load():
    dest = safe_directory(directory())
    require(not (ROOT / ".local").is_symlink(), "Private parent cannot be a symlink")
    data = json.loads(private_read(dest / "manifest.json"))
    require(data.get("format") == 1 and data.get("kind") == "analyst-ssh-pilot"
            and data.get("root") == str(ROOT) and data.get("uid") == os.getuid()
            and data.get("envFile") == str(dest / "compose.env"), "Pilot metadata belongs to another installation")
    identity = str(uuid.UUID(data.get("installationId", "")))
    require(identity == data["installationId"] and data.get("project") == "analyst-pilot-" + uuid.UUID(identity).hex[:12],
            "Pilot identity differs")
    validate_port(data.get("port")); validate_prefix(data.get("networkPrefix"))
    values = {}
    for line in private_read(dest / "compose.env", limit=16384).decode().splitlines():
        key, separator, value = line.partition("=")
        require(separator and key in ENV_KEYS and key not in values and not re.search(r"[\s'\"$`\\]", value),
                "Pilot environment is malformed")
        values[key] = value
    require(set(values) == ENV_KEYS, "Pilot environment is incomplete")
    expected = {"PILOT_PROJECT": data["project"], "PILOT_PORT": str(data["port"]), "PILOT_INSTALLATION_ID": identity,
                "PILOT_ROOT_SHA256": root_hash(), "PILOT_NETWORK_PREFIX": data["networkPrefix"]}
    require(all(values[key] == value for key, value in expected.items()), "Pilot configuration identity differs")
    require(all(re.fullmatch(r"[A-Za-z0-9_-]{43}", values[key]) for key in SECRETS), "Pilot secret format differs")
    require(len({values[key] for key in SECRETS}) == len(SECRETS), "Pilot credentials must differ")
    values.update(runtime_values(data))
    return data, values


def process_environment(values=None):
    # Secrets/identity come from the original private file; policy interpolation
    # comes only from validated metadata. Caller Compose variables never win.
    allowed = {"PATH", "HOME", "TMPDIR", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH",
               "DOCKER_CONFIG", "XDG_RUNTIME_DIR", "SSH_AUTH_SOCK", "SystemRoot"}
    return {**{key: value for key, value in os.environ.items() if key in allowed}, "COMPOSE_PARALLEL_LIMIT": "1",
            **{key: value for key, value in (values or {}).items() if key in RUNTIME_ENV_KEYS}}


def redact(value, values):
    text = value.decode(errors="replace") if isinstance(value, bytes) else str(value)
    for key in SECRETS:
        text = text.replace(values[key], "[redacted]")
    return re.sub(r"(?:postgres(?:ql)?|redis)://[^\s]+", "[redacted connection]", text)


def run(args, values, *, input=None, stdin=None, timeout=60, stdout=None):
    result = subprocess.run(args, cwd=ROOT, env=process_environment(values), input=input,
                            stdin=stdin, stdout=stdout or subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if result.returncode:
        diagnostic = redact((result.stderr or b"")[-60000:], values)
        private_write(directory() / "last-error.log", diagnostic.encode(), replace=True)
        raise RuntimeError("Pilot command failed; private diagnostic: .local/pilot/last-error.log")
    return result.stdout or b""


def compose(data):
    return ["docker", "compose", "--project-name", data["project"], "--env-file", data["envFile"],
            "--file", str(ROOT / "configs/pilot/compose.yml")]


def docker_preflight(data, values):
    version = run(["docker", "version", "--format", "{{.Server.Version}}"], values).decode().strip()
    match = re.match(r"(\d+)\.", version)
    require(match and int(match[1]) >= 28, "Docker Engine 28+ is required for loopback-only port publishing")
    run(["docker", "compose", "version"], values)
    config = json.loads(run(compose(data) + ["config", "--format", "json"], values))
    require(set(config.get("services", {})) == SERVICES, "Pilot service inventory differs")
    for name, service in config["services"].items():
        require(not service.get("privileged") and service.get("network_mode") != "host", "Unexpected service privileges")
        for port in service.get("ports", []):
            require(name == "nginx" and port.get("host_ip") == "127.0.0.1"
                    and str(port.get("published")) == str(data["port"]) and port.get("target") == 8080,
                    "Only the private loopback web port may be published")
    require(len(config["services"]["nginx"].get("ports", [])) == 1, "Private web binding missing")
    expected_runtime = runtime_values(data)
    require(all(values.get(key) == value for key, value in expected_runtime.items()), "Configured runtime interpolation differs")
    api = config["services"]["api"]["environment"]
    require(str(api.get("MEDIA_ENABLED")) == "0" and api.get("ANALYST_DEPLOYMENT_PROFILE") == expected_runtime["PILOT_DEPLOYMENT_PROFILE"]
            and str(api.get("REGISTRATION_ENABLED")) == "0" and api.get("PUBLIC_ORIGIN") == expected_runtime["PILOT_PUBLIC_ORIGIN"],
            "Reduced runtime policy differs")
    if data.get("deploymentProfile") == "public":
        expected_database = ("postgresql://analyst_app:" + values["POSTGRES_APP_PASSWORD"]
                             + "@postgres:5432/analyst?gssencmode=disable&client_encoding=UTF8")
        require(api.get("DATABASE_URL") == expected_database and not any(key.startswith("PG") for key in api),
                "Public database connection selectors differ")
        postgres = config["services"]["postgres"]
        require(postgres.get("environment", {}).get("LC_ALL") == "C.UTF-8", "Public PostgreSQL locale differs")
        require(postgres.get("build", {}).get("dockerfile") == "configs/docker/postgres-public.Dockerfile",
                "Public PostgreSQL build recipe differs")
        command = postgres.get("command", [])
        require(isinstance(command, list) and all(isinstance(item, str) for item in command),
                "Public PostgreSQL command differs")
        jit = [match[1].strip() for item in command if (match := re.fullmatch(r"\s*(?:(?:--|-c)\s*)?jit\s*=\s*(.*?)\s*", item, re.I))]
        require(jit == ["off"], "Public PostgreSQL requires one fixed jit=off setting")
        for name in ["postgres", "api", "nginx"]:
            require(config["services"][name].get("image") == data["project"] + ":public-" + name,
                    "Public image must not overwrite private image tags")
        backend_build = config["services"]["api"].get("build", {})
        frontend_build = config["services"]["nginx"].get("build", {})
        require(backend_build.get("dockerfile") == "configs/docker/backend-reduced.Dockerfile"
                and backend_build.get("target") == "public"
                and backend_build.get("args", {}).get("ANALYST_BUILD_PROFILE") == "public",
                "Public backend build target differs")
        require(frontend_build.get("args", {}).get("ANALYST_BUILD_PROFILE") == "public"
                and frontend_build.get("args", {}).get("EDGE_PROXY_IP") == data["edgeProxyIp"],
                "Public frontend profile or trusted edge proxy differs")
    return config


def expected_labels(data):
    return {"org.analyst.pilot.installation": data["installationId"], "org.analyst.pilot.root-sha256": root_hash(),
            "com.docker.compose.project": data["project"]}


def own_resources(data, values):
    expected = expected_labels(data)
    containers = {}
    commands = [("container", ["docker", "ps", "--all", "--quiet"]),
                ("network", ["docker", "network", "ls", "--quiet"]), ("volume", ["docker", "volume", "ls", "--quiet"])]
    for kind, args in commands:
        ids = run(args + ["--filter", "label=com.docker.compose.project=" + data["project"]], values).decode().split()
        if not ids:
            continue
        rows = json.loads(run(["docker", kind, "inspect", *ids], values))
        for row in rows:
            labels = row.get("Config", {}).get("Labels", {}) if kind == "container" else row.get("Labels", {})
            require(all(labels.get(key) == value for key, value in expected.items()), "Resource belongs to another pilot")
            if kind == "container":
                service = labels.get("com.docker.compose.service")
                require(service in SERVICES and service not in containers
                        and labels.get("com.docker.compose.project.config_files") == str(ROOT / "configs/pilot/compose.yml"),
                        "Container service or checkout differs")
                containers[service] = row
    return containers


def network_preflight(data, values):
    wanted = validate_prefix(data["networkPrefix"])
    ids = run(["docker", "network", "ls", "--quiet"], values).decode().split()
    if not ids:
        return
    for row in json.loads(run(["docker", "network", "inspect", *ids], values)):
        labels = row.get("Labels") or {}
        owned = all(labels.get(key) == value for key, value in expected_labels(data).items())
        for config in row.get("IPAM", {}).get("Config", []) or []:
            if not config.get("Subnet"):
                continue
            existing = ipaddress.ip_network(config["Subnet"], strict=False)
            require(existing.version != 4 or not wanted.overlaps(existing) or owned,
                    "Pilot subnet overlaps another Docker network; prepare a different private prefix")


def public_gateway(data, values):
    name = data["project"] + "_frontplane"
    rows = json.loads(run(["docker", "network", "inspect", name], values))
    require(isinstance(rows, list) and len(rows) == 1, "Expected one owned frontplane network")
    network = rows[0]
    require(network.get("Name") == name and network.get("Driver") == "bridge"
            and all((network.get("Labels") or {}).get(key) == value for key, value in expected_labels(data).items()),
            "Frontplane network belongs to another installation")
    gateways = []
    for item in network.get("IPAM", {}).get("Config", []) or []:
        subnet, gateway = item.get("Subnet"), item.get("Gateway")
        if not subnet or not gateway:
            continue
        subnet, gateway = ipaddress.ip_network(subnet, strict=False), ipaddress.ip_address(gateway)
        if subnet.version == 4:
            require(isinstance(gateway, ipaddress.IPv4Address) and gateway in subnet
                    and gateway not in {subnet.network_address, subnet.broadcast_address}, "Invalid frontplane gateway")
            gateways.append(str(gateway))
    require(len(gateways) == 1, "Expected one exact IPv4 frontplane gateway")
    # Reuse the same canonical/private address checks as persisted metadata.
    runtime_values({**data, "deploymentProfile": "public", "publicOrigin": PUBLIC_ORIGIN, "edgeProxyIp": gateways[0]})
    return gateways[0]


def configure_public(data, values, origin):
    require(origin == PUBLIC_ORIGIN, "Public origin must be https://analyst-lab.ru")
    own_resources(data, values)
    gateway = public_gateway(data, values)
    configured = {**data, "deploymentProfile": "public", "publicOrigin": origin, "edgeProxyIp": gateway}
    runtime_values(configured)
    from public_release import host_config
    host_bytes = host_config(configured).encode()
    original_path = directory() / "manifest.before-public.json"
    if original_path.exists() or original_path.is_symlink():
        original = json.loads(private_read(original_path))
        require(all(original.get(key) == data.get(key) for key in ["format", "kind", "root", "uid", "installationId", "project", "port", "networkPrefix", "envFile"])
                and original.get("deploymentProfile", "pilot") == "pilot"
                and not {"publicOrigin", "edgeProxyIp"} & original.keys(), "Original private manifest identity differs")
    else:
        require(data.get("deploymentProfile", "pilot") == "pilot", "Original private manifest backup is missing")
        private_write(original_path, private_read(directory() / "manifest.json"))
    private_write(directory() / "analyst-lab-https.conf", host_bytes, replace=True)
    if configured != data:
        private_write(directory() / "manifest.json", configured, replace=True)
    return configured


def configure_private(data, values):
    configured = {key: value for key, value in data.items() if key not in PUBLIC_FIELDS}
    runtime_values(configured)
    if configured != data:
        private_write(directory() / "manifest.json", configured, replace=True)
    return configured


def start_release_check(data, values):
    if data.get("deploymentProfile") != "public":
        return
    require(public_gateway(data, values) == data["edgeProxyIp"],
            "Frontplane gateway changed; run configure-public before starting")
    from public_release import check_release
    check_release(ROOT, data, values, runner=run, command=compose(data))
    public_database_check(data, values)


def public_database_check(data, values):
    from public_database import COMPATIBILITY_SQL, validate_inventory
    rows = own_resources(data, values)
    require("postgres" in rows, "Initialize the private PostgreSQL installation before the public transition")
    if rows["postgres"]["State"]["Status"] != "running":
        writers = [name for name in ["nginx", "api"] if name in rows and rows[name]["State"]["Status"] == "running"]
        if writers:
            run(compose(data) + ["stop", "--timeout", "30", *writers], values, timeout=90)
        # Resume the already-owned database container, preserving its original
        # image and PGDATA. App writers stay fenced until compatibility passes.
        run(compose(data) + ["start", "postgres"], values, timeout=90)
        wait_ready(data, values, services=["postgres"])
    inventory = json.loads(sql(data, values, COMPATIBILITY_SQL))
    validate_inventory(ROOT, inventory)
    private_write(directory() / "public-database-compatibility.json",
                  {"schemaVersion": 1, "installationId": data["installationId"],
                   "project": data["project"], "checkedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                   "accepted": True, "scope": "public-postgresql-existing-database", "inventory": inventory}, replace=True)


def wait_ready(data, values, *, timeout=180, services=SERVICES):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rows = own_resources(data, values)
        if set(services) <= rows.keys() and all(rows[name]["State"]["Status"] == "running"
                and rows[name]["State"].get("Health", {}).get("Status") == "healthy" for name in services):
            return rows
        require(not any(rows[name]["State"]["Status"] in {"dead", "exited"} for name in set(services) & rows.keys()),
                "A pilot service exited; inspect pilot status/logs")
        time.sleep(1)
    raise RuntimeError("Pilot readiness deadline exceeded; data and credentials were retained")


@contextlib.contextmanager
def control_lock():
    fd = os.open(directory() / "control.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_mode & 0o077 == 0,
                "Unsafe pilot control lock")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("Another pilot operation is running; status and logs remain available") from None
        yield
    finally:
        os.close(fd)


ACCOUNT_SCRIPT = r'''import json,os,sys,time,uuid
import psycopg
from app.accounts.service import hash_password,normalize_email,normalize_name
p=json.loads(sys.stdin.read(8193));assert p['role'] in ['admin','teacher','student','interviewer']
email=normalize_email(p['email']);name=normalize_name(p['name']);hashed=hash_password(p['password']);p.pop('password')
identity=str(uuid.uuid4());now=int(time.time()*1000)
with psycopg.connect(os.environ['DATABASE_URL']) as db:
 db.execute('SELECT pg_advisory_xact_lock(619293001)')
 if db.execute('SELECT 1 FROM account_users WHERE email=%s',(email,)).fetchone():raise SystemExit('Account already exists; unchanged')
 db.execute("INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,0,%s,%s)",(identity,email,name,hashed,p['role'],now,now))
print(json.dumps({'created':True,'id':identity,'role':p['role']}))
'''


def create_account(data, values, role):
    require(sys.stdin.isatty(), "Account creation requires an interactive terminal")
    payload = {"role": role, "email": input("Email: ").strip(), "name": input("Name: ").strip()}
    password = getpass.getpass("New account password: ")
    require(password == getpass.getpass("Repeat password: "), "Passwords differ; account was not created")
    payload["password"] = password
    require(len(json.dumps(payload).encode()) <= 8192, "Account input too large")
    try:
        result = json.loads(run(compose(data) + ["exec", "-T", "api", "/app/backend/.venv/bin/python", "-c", ACCOUNT_SCRIPT],
                                values, input=json.dumps(payload).encode()))
    finally:
        payload.pop("password", None); del password
    print(json.dumps(result))


def sql(data, values, source, database="analyst"):
    require(IDENTIFIER.fullmatch(database), "Invalid database identifier")
    return run(compose(data) + ["exec", "-T", "postgres", "psql", "-X", "-qAt", "--set", "ON_ERROR_STOP=1",
                               "-U", "analyst_owner", "-d", database], values, input=source.encode())


def snapshot(data, values, database="analyst"):
    names = json.loads(sql(data, values, "SELECT COALESCE(jsonb_agg(tablename ORDER BY tablename),'[]'::jsonb) FROM pg_tables WHERE schemaname='public';", database))
    require(1 <= len(names) <= 80 and all(IDENTIFIER.fullmatch(name) for name in names), "Unexpected pilot table inventory")
    counts = json.loads(sql(data, values, "SELECT jsonb_build_object(" + ",".join("'" + name + "',(SELECT count(*) FROM public.\"" + name + '\")' for name in names) + ");", database))
    require(all(count <= 100000 for count in counts.values()), "Pilot snapshot table exceeds bounded scope")
    fields = []
    for name in names:
        row_hash = "encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex')"
        digest = "encode(sha256(convert_to(COALESCE(string_agg(" + row_hash + ",'' ORDER BY " + row_hash + "),''),'UTF8')),'hex')"
        fields.append("'" + name + "',(SELECT jsonb_build_object('rows',count(*),'sha256'," + digest + ') FROM public."' + name + '" t)')
    sequences = json.loads(sql(data, values, "SELECT COALESCE(jsonb_agg(sequencename ORDER BY sequencename),'[]'::jsonb) FROM pg_sequences WHERE schemaname='public';", database))
    require(len(sequences) <= 80 and all(IDENTIFIER.fullmatch(name) for name in sequences), "Unexpected pilot sequence inventory")
    sequence_fields = ["'" + name + "',(SELECT jsonb_build_object('lastValue',last_value,'isCalled',is_called) FROM public.\"" + name + '\")' for name in sequences]
    structure = """jsonb_build_object(
      'columns',(SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY c.table_name,c.ordinal_position),'[]'::jsonb)
                 FROM (SELECT table_name,column_name,ordinal_position,data_type,is_nullable,column_default,is_identity,identity_generation
                       FROM information_schema.columns WHERE table_schema='public') c),
      'constraints',(SELECT COALESCE(jsonb_agg(jsonb_build_object('table',cl.relname,'name',c.conname,'definition',pg_get_constraintdef(c.oid,true)) ORDER BY cl.relname,c.conname),'[]'::jsonb)
                     FROM pg_constraint c JOIN pg_class cl ON cl.oid=c.conrelid JOIN pg_namespace n ON n.oid=cl.relnamespace WHERE n.nspname='public'),
      'indexes',(SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.tablename,i.indexname),'[]'::jsonb)
                 FROM (SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public') i),
      'triggers',(SELECT COALESCE(jsonb_agg(jsonb_build_object('table',c.relname,'name',t.tgname,'enabled',t.tgenabled,'definition',pg_get_triggerdef(t.oid,true)) ORDER BY c.relname,t.tgname),'[]'::jsonb)
                  FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal),
      'relationACL',(SELECT COALESCE(jsonb_agg(jsonb_build_object('name',c.relname,'owner',pg_get_userbyid(c.relowner),'acl',c.relacl) ORDER BY c.relname),'[]'::jsonb)
                     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','S','v','m')),
      'schemaACL',(SELECT jsonb_build_object('owner',pg_get_userbyid(nspowner),'acl',nspacl) FROM pg_namespace WHERE nspname='public'))"""
    source = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout=60000; SELECT jsonb_build_object('tables',jsonb_build_object(" + ",".join(fields) + "),'sequences',jsonb_build_object(" + ",".join(sequence_fields) + "),'structure'," + structure + "); COMMIT;"
    result = json.loads(sql(data, values, source, database))
    require(all(row["rows"] <= 100000 for row in result['tables'].values()), "Pilot snapshot table exceeds bounded scope")
    return result


def backup(data, values):
    before = own_resources(data, values)
    require("postgres" in before and before["postgres"]["State"]["Status"] == "running", "Pilot PostgreSQL is not running")
    dest = safe_directory(directory() / "backups", create=True)
    name = "pilot-" + stamp() + "-" + uuid.uuid4().hex[:8] + ".pgdump"
    path = dest / name
    running = [service for service in ["nginx", "api"] if service in before and before[service]["State"]["Status"] == "running"]
    try:
        if running:
            run(compose(data) + ["stop", "--timeout", "30", *running], values, timeout=90)
        rows = own_resources(data, values)
        require(all(rows[s]["State"]["Status"] == "exited" for s in running), "Pilot writers were not fenced")
        tables = snapshot(data, values)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as stream:
            run(compose(data) + ["exec", "-T", "postgres", "pg_dump", "-U", "analyst_owner", "--format=custom", "analyst"],
                values, timeout=240, stdout=stream)
            stream.flush(); os.fsync(stream.fileno())
        require(path.stat().st_size > 0 and snapshot(data, values) == tables, "Pilot data changed during backup")
        with private_stream(path, limit=1024**3) as stream:
            run(compose(data) + ["exec", "-T", "postgres", "pg_restore", "--list"], values, stdin=stream, timeout=120)
        metadata = {"format": 1, "kind": "analyst-pilot-backup", "project": data["project"], "installationId": data["installationId"],
                    "rootSha256": root_hash(), "filename": name, "bytes": path.stat().st_size,
                    "sha256": file_hash(path), "snapshot": tables, "createdAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                    "verificationScope": "public table data, sequences, columns, constraints, indexes, triggers and relation/schema ACL; cluster roles/configuration excluded",
                    "encrypted": False, "offHost": False, "restoreVerified": False}
        private_write(path.with_suffix(".json"), metadata)
    finally:
        if running:
            own_resources(data, values)
            run(compose(data) + ["start", *reversed(running)], values, timeout=90)
            wait_ready(data, values, services=running)
    print(json.dumps({"backup": str(path), "metadata": str(path.with_suffix(".json")), "offHost": False,
                      "next": "verify-backup --backup " + name}))


def file_hash(path):
    digest = hashlib.sha256()
    with private_stream(path, limit=1024**3) as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_backup(data, values, name):
    require(BACKUP_NAME.fullmatch(name or ""), "Choose an exact pilot backup filename")
    dest = safe_directory(directory() / "backups")
    path = dest / name
    metadata = json.loads(private_read(path.with_suffix(".json")))
    require(metadata.get("format") == 1 and metadata.get("kind") == "analyst-pilot-backup"
            and metadata.get("project") == data["project"] and metadata.get("installationId") == data["installationId"]
            and metadata.get("rootSha256") == root_hash() and metadata.get("filename") == name,
            "Backup belongs to another pilot")
    require(path.stat().st_size == metadata["bytes"] and file_hash(path) == metadata["sha256"], "Backup checksum differs")
    database = "qa_pilot_restore_" + uuid.uuid4().hex[:20]
    require(sql(data, values, "SELECT count(*) FROM pg_database WHERE datname='" + database + "';", "postgres").strip() == b"0",
            "QA restore database already exists")
    proof_path = dest / (name[:-7] + "-restore-" + uuid.uuid4().hex[:8] + ".json")
    proof = {"kind": "analyst-pilot-restore", "source": name, "qaDatabase": database, "status": "planned",
             "liveDatabaseModified": False, "installationId": data["installationId"]}
    private_write(proof_path, proof)
    created = False
    try:
        sql(data, values, 'CREATE DATABASE "' + database + '" TEMPLATE template0;', "postgres")
        created = True
        proof["status"] = "restoring"; private_write(proof_path, proof, replace=True)
        with private_stream(path, limit=1024**3) as stream:
            run(compose(data) + ["exec", "-T", "postgres", "pg_restore", "--exit-on-error", "--no-owner", "-U", "analyst_owner", "-d", database],
                values, stdin=stream, timeout=240)
        require(snapshot(data, values, database) == metadata["snapshot"], "Restored data, structure or permissions differ")
        proof["status"] = "verified"
    finally:
        if created:
            own_resources(data, values)
            require(sql(data, values, "SELECT count(*) FROM pg_stat_activity WHERE datname='" + database + "';", "postgres").strip() == b"0",
                    "QA restore still has active connections; exact database retained")
            sql(data, values, 'DROP DATABASE "' + database + '";', "postgres")
            proof["qaDatabaseRemoved"] = True
        private_write(proof_path, proof, replace=True)
    metadata["restoreVerified"] = True; metadata["restoreProof"] = proof_path.name
    private_write(path.with_suffix(".json"), metadata, replace=True)
    print(json.dumps({"restoreVerified": True, "qaDatabaseRemoved": True, "liveDatabaseModified": False, "proof": str(proof_path)}))


def migration_sources():
    """Return reviewed checkout migrations without importing application dependencies."""
    folder = ROOT / "backend/migrations"
    require(not folder.is_symlink() and folder.is_dir(), "Migration sources are unavailable")
    paths = sorted(folder.glob("*.sql"))
    require(1 <= len(paths) <= 64, "Unexpected migration inventory")
    available = []
    for path in paths:
        require(not path.is_symlink() and path.is_file() and path.stat().st_size <= 1024**2
                and re.fullmatch(r"[0-9]{3}_[a-z][a-z0-9_]*", path.stem), "Unsafe migration source")
        raw = path.read_bytes()
        available.append((path.stem, hashlib.sha256(raw).hexdigest(), raw.decode("utf-8")))
    return available


def migration_sql(rows, available):
    """Recheck the observed prefix under the same advisory lock as upgrade_db.py."""
    expected = [[version, checksum] for version, checksum, _source in available]
    require(isinstance(rows, list) and rows and rows == expected[:len(rows)],
            "Existing migration history differs; no upgrade applied")
    missing = available[len(rows):]
    if not missing:
        return ""
    # Version/checksum values and the ledger literal come only from bounded,
    # validated source filenames and SHA-256 digests, never operator SQL input.
    recorded = json.dumps(rows, separators=(",", ":"))
    require("'" not in recorded and "$" not in recorded, "Unsafe migration ledger")
    statements = ["BEGIN;", "SET LOCAL lock_timeout='10s';", "SET LOCAL statement_timeout='60s';",
        "SELECT pg_advisory_xact_lock(hashtextextended('analyst-lab-migration:public',0));",
        "SET LOCAL search_path TO public, pg_catalog;",
        "DO $pilot_guard$ BEGIN IF (SELECT jsonb_agg(jsonb_build_array(version,checksum) ORDER BY version) FROM public.schema_migrations) IS DISTINCT FROM '" + recorded + "'::jsonb THEN RAISE EXCEPTION 'Existing migration history changed; no upgrade applied'; END IF; END $pilot_guard$;"]
    for version, checksum, source in missing:
        statements.extend([source, "INSERT INTO schema_migrations(version,checksum,applied_at) VALUES('" + version + "','" + checksum + "',(extract(epoch FROM clock_timestamp()) * 1000)::BIGINT);"])
    statements.append("COMMIT;")
    return "\n".join(statements)


def verified_migration_backup(data, name):
    require(BACKUP_NAME.fullmatch(name or ""), "Migration requires --backup with an exact verified pilot backup filename")
    dest = safe_directory(directory() / "backups")
    path = dest / name
    metadata = json.loads(private_read(path.with_suffix(".json")))
    require(metadata.get("format") == 1 and metadata.get("kind") == "analyst-pilot-backup"
            and metadata.get("project") == data["project"] and metadata.get("installationId") == data["installationId"]
            and metadata.get("rootSha256") == root_hash() and metadata.get("filename") == name,
            "Backup belongs to another pilot")
    require(path.stat().st_size == metadata.get("bytes") and file_hash(path) == metadata.get("sha256"),
            "Backup checksum differs")
    proof_name = metadata.get("restoreProof")
    require(metadata.get("restoreVerified") is True and isinstance(proof_name, str)
            and re.fullmatch(re.escape(name[:-7]) + r"-restore-[a-f0-9]{8}\.json", proof_name),
            "Run verify-backup before applying migrations")
    proof = json.loads(private_read(dest / proof_name))
    require(proof.get("kind") == "analyst-pilot-restore" and proof.get("source") == name
            and proof.get("installationId") == data["installationId"] and proof.get("status") == "verified"
            and proof.get("qaDatabaseRemoved") is True and proof.get("liveDatabaseModified") is False,
            "Backup restore proof is incomplete")
    return metadata


def migrate(data, values, name):
    """Upgrade the existing PG container only; keep writers stopped for the release."""
    before = own_resources(data, values)
    require("postgres" in before and before["postgres"]["State"]["Status"] == "running",
            "Pilot PostgreSQL is not running")
    available = migration_sources()
    rows = json.loads(sql(data, values, "SELECT json_agg(json_build_array(version,checksum) ORDER BY version) FROM public.schema_migrations;"))
    source = migration_sql(rows, available)
    if not source:
        print(json.dumps({"migrated": [], "alreadyCurrent": True, "servicesChanged": False}))
        return
    metadata = verified_migration_backup(data, name)
    running = [service for service in ["nginx", "api"] if service in before and before[service]["State"]["Status"] == "running"]
    if running:
        run(compose(data) + ["stop", "--timeout", "30", *running], values, timeout=90)
    fenced = own_resources(data, values)
    require(all(fenced[service]["State"]["Status"] == "exited" for service in ["nginx", "api"] if service in fenced),
            "Pilot writers were not fenced; migration refused")
    # Writers deliberately stay stopped on success or error. Restart only the
    # checked release, rather than automatically resuming the previous API.
    require(snapshot(data, values) == metadata.get("snapshot"),
            "Pilot data changed after the verified backup; writers remain stopped, create and verify a fresh backup")
    sql(data, values, source)
    print(json.dumps({"migrated": [version for version, _checksum, _source in available[len(rows):]],
                      "writersRemainStopped": True, "databaseImageChanged": False,
                      "next": "Configure, build and start the checked release"}))


def status(data, values):
    rows = own_resources(data, values)
    configured = runtime_values(data)
    print(json.dumps({"project": data["project"], "url": configured["PILOT_PUBLIC_ORIGIN"] + "/learning",
                      "configuredProfile": configured["PILOT_DEPLOYMENT_PROFILE"], "configuredOrigin": configured["PILOT_PUBLIC_ORIGIN"],
                      "access": "Host HTTPS proxy required; TLS not checked" if data.get("deploymentProfile") == "public" else "SSH tunnel only", "services": {name: {"state": row["State"]["Status"],
                      "health": row["State"].get("Health", {}).get("Status")} for name, row in rows.items()}}, indent=2))


def build_revision(values):
    try:
        revision = run(["git", "rev-parse", "HEAD"], values).decode().strip()
        dirty = run(["git", "status", "--porcelain"], values).strip()
        return revision if re.fullmatch(r"[a-f0-9]{40}", revision) and not dirty else "working-tree"
    except (OSError, RuntimeError):
        return "working-tree"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["prepare", "build", "start", "status", "stop", "logs", "admin", "teacher", "student", "interviewer", "backup", "verify-backup", "migrate", "configure-public", "configure-private"])
    parser.add_argument("--port", type=int, default=8180, help="Prepare-only private web port; match the SSH tunnel port")
    parser.add_argument("--network-prefix", default="172.29.96", help="Prepare-only private /24 prefix")
    parser.add_argument("--backup", help="Exact filename for verify-backup or the verified pre-migration backup")
    parser.add_argument("--origin", default=PUBLIC_ORIGIN, help="Public-only canonical HTTPS origin")
    args = parser.parse_args()
    if args.action == "prepare":
        data = prepare(port=args.port, prefix=args.network_prefix)
        runtime = runtime_values(data)
        print(json.dumps({"project": data["project"], "url": runtime["PILOT_PUBLIC_ORIGIN"] + "/learning",
                          "configuredProfile": runtime["PILOT_DEPLOYMENT_PROFILE"],
                          "access": "Host HTTPS proxy required; TLS not checked" if data.get("deploymentProfile") == "public" else "SSH tunnel only"}))
        return
    data, values = load()
    if args.action in {"status", "logs"}:
        docker_preflight(data, values)
        if args.action == "status":
            status(data, values)
        else:
            own_resources(data, values)
            print(redact(run(compose(data) + ["logs", "--no-color", "--tail", "60"], values), values), end="")
        return
    with control_lock():
        # Re-read atomic metadata after acquiring the lock: another operator may
        # have switched profiles while this command was waiting to enter.
        data, values = load()
        if args.action in {"configure-public", "configure-private"}:
            configured = configure_public(data, values, args.origin) if args.action == "configure-public" else configure_private(data, values)
            runtime = runtime_values(configured)
            print(json.dumps({"configuredProfile": runtime["PILOT_DEPLOYMENT_PROFILE"], "configuredOrigin": runtime["PILOT_PUBLIC_ORIGIN"],
                              "servicesChanged": False, "dataChanged": False, "credentialsChanged": False,
                              "hostConfig": str(directory() / "analyst-lab-https.conf") if args.action == "configure-public" else None,
                              "next": "Build and start the configured images; host HTTPS is managed separately"}))
            return
        docker_preflight(data, values)
        own_resources(data, values)
        if args.action in {"build", "start"}:
            network_preflight(data, values)
        command = compose(data)
        if args.action == "build":
            require(shutil.disk_usage(ROOT).free >= 8 * 1024**3, "At least 8 GiB free disk is required for a source build")
            revision = build_revision(values)
            for service in ["postgres", "api", "nginx"]:
                print("Building " + service + " sequentially (source: " + revision + ")", flush=True)
                run(command + ["build", "--build-arg", "SOURCE_REVISION=" + revision, service], values, timeout=1800)
            print("Pilot images built; existing services and data were unchanged")
        elif args.action == "start":
            start_release_check(data, values)
            running = own_resources(data, values)
            if "nginx" not in running or running["nginx"]["State"]["Status"] != "running":
                with socket.socket() as connection:
                    connection.bind(("127.0.0.1", data["port"]))
            run(command + ["up", "--detach", "--no-build", "--pull", "missing"], values, timeout=180)
            wait_ready(data, values)
            status(data, values)
        elif args.action == "stop":
            run(command + ["stop", "--timeout", "30"], values, timeout=90)
            print("Owned pilot stopped; volumes, accounts, credentials and backups retained")
        elif args.action in {"admin", "teacher", "student", "interviewer"}:
            create_account(data, values, args.action)
        elif args.action == "migrate":
            migrate(data, values, args.backup)
        elif args.action == "backup":
            backup(data, values)
        elif args.action == "verify-backup":
            verify_backup(data, values, args.backup)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        raise SystemExit("Pilot operation interrupted; existing data retained") from None
    except Exception as error:
        # Exception messages from Docker/SQL may contain private values. Only our
        # fixed operator errors are displayed; diagnostics are saved redacted.
        message = str(error) if type(error) is RuntimeError else type(error).__name__
        raise SystemExit("Pilot operation refused: " + message) from None

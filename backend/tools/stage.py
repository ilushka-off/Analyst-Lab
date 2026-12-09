"""Own one local TLS stage. Never imports, resets, prunes or touches other profiles."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parents[2]
DIRECTORY = ROOT / ".local/stage/local"
PORTS = {"http": 8083, "app": 8443, "upload": 9443, "grafana": 7300, "minio": 7301}
ORIGINS = {key: "https://" + host + ":" + str(PORTS[key]) for key, host in {
    "app": "stage.localhost", "upload": "upload.stage.localhost",
    "grafana": "grafana.stage.localhost", "minio": "minio.stage.localhost"}.items()}
SECRET_NAMES = ("PG_OWNER_PASSWORD", "PG_APP_PASSWORD", "REDIS_PASSWORD", "MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD", "S3_ACCESS_KEY", "S3_SECRET_KEY", "MEDIA_RELAY_TOKEN", "GRAFANA_ADMIN_PASSWORD")


def private_file(path, data):
    if path.exists() or path.is_symlink(): raise RuntimeError("Private file already exists; no overwrite")
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(data.encode() if isinstance(data, str) else data)
        stream.flush()
        os.fsync(stream.fileno())


def private_json(path, data):
    private_file(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def run(command, *, input=None, quiet=False):
    result = subprocess.run(command, cwd=ROOT, input=input, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True)
    if result.returncode:
        diagnostic = DIRECTORY / "diagnostics"
        diagnostic.mkdir(exist_ok=True, mode=0o700)
        content = (result.stdout + "\n" + result.stderr)[-262144:]
        for name in SECRET_NAMES:
            path = DIRECTORY / "secrets" / name
            if path.is_file(): content = content.replace(path.read_text().strip(), "[redacted]")
        saved = diagnostic / (str(time.time_ns()) + "-" + Path(command[0]).name + ".log")
        private_file(saved, content)
        raise RuntimeError("Stage command failed: " + Path(command[0]).name + " exit " + str(result.returncode) + "; private diagnostic " + str(saved))
    if result.stdout and not quiet: print(result.stdout, end="", flush=True)
    return result.stdout


def cert_info():
    certificate = DIRECTORY / "pki/ca.crt"
    text = run(["openssl", "x509", "-in", str(certificate), "-noout", "-subject", "-issuer", "-dates", "-fingerprint", "-sha256"], quiet=True)
    return {"caCertificate": str(certificate), "caMetadata": text.splitlines(),
            "caSha256": hashlib.sha256(certificate.read_bytes()).hexdigest(),
            "leafCertificate": str(DIRECTORY / "pki/stage.crt"),
            "leafSans": ["stage.localhost", "upload.stage.localhost", "grafana.stage.localhost", "minio.stage.localhost"],
            "systemTrustModified": False,
            "trustMode": "file-only; user declined keychain trust",
            "browserMode": "exact leaf SPKI in a separate private Chrome profile"}


def prepare():
    if (DIRECTORY / "manifest.json").exists(): return load()
    if DIRECTORY.exists() and any(DIRECTORY.iterdir()):
        raise RuntimeError("Partial stage preparation retained; inspect instead of replacing secrets")
    for port in PORTS.values():
        with socket.socket() as connection: connection.bind(("127.0.0.1", port))
    DIRECTORY.mkdir(parents=True, mode=0o700, exist_ok=True)
    DIRECTORY.chmod(0o700)
    secret_directory = DIRECTORY / "secrets"
    secret_directory.mkdir(mode=0o700)
    for name in SECRET_NAMES:
        private_file(secret_directory / name, secrets.token_urlsafe(32))
    identifier = uuid.uuid4().hex
    project = "analyst-stage-" + identifier[:8]
    release = identifier[:12]
    values = {"STAGE_PRIVATE_DIR": str(DIRECTORY), "STAGE_PROJECT": project,
              "STAGE_RELEASE": release, "STAGE_NETWORK_PREFIX": "172.30.96",
              "PUBLIC_ORIGIN": ORIGINS["app"], "S3_UPLOAD_ENDPOINT_PUBLIC": ORIGINS["upload"],
              "STAGE_GRAFANA_ORIGIN": ORIGINS["grafana"], "STAGE_MINIO_ORIGIN": ORIGINS["minio"],
              "STAGE_HTTP_PORT": str(PORTS["http"]), "STAGE_HTTPS_PORT": str(PORTS["app"]),
              "STAGE_UPLOAD_PORT": str(PORTS["upload"]), "STAGE_GRAFANA_PORT": str(PORTS["grafana"]),
              "STAGE_MINIO_PORT": str(PORTS["minio"]),
              "BACKEND_BASE": "analyst-stage-base-backend:" + release,
              "FRONTEND_BASE": "analyst-stage-base-frontend:" + release,
              "MINIO_BASE": "analyst-stage-base-minio:" + release,
              "STORAGE_CLIENT_BASE": "analyst-stage-base-storage-client:" + release}
    locks = json.loads((ROOT / "configs/observability/images.lock.json").read_text())
    values.update({key: locks[name]["image"] for key, name in (("GRAFANA_BASE", "grafana"), ("ALLOY_IMAGE", "alloy"), ("LOKI_IMAGE", "loki"), ("TEMPO_IMAGE", "tempo"))})
    private_file(DIRECTORY / "compose.env", "".join(key + "=" + value + "\n" for key, value in values.items()))
    pki = DIRECTORY / "pki"
    pki.mkdir(mode=0o700)
    private_file(pki / "ca.cnf", "[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n[dn]\nCN=Analyst Lab Local Stage " + identifier[:8] + " CA\n[v3_ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n")
    private_file(pki / "leaf.cnf", "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=stage.localhost\n[v3_leaf]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\nsubjectAltName=DNS:stage.localhost,DNS:upload.stage.localhost,DNS:grafana.stage.localhost,DNS:minio.stage.localhost\n")
    previous_umask = os.umask(0o077)
    try:
        for name in ("ca", "stage"):
            run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", str(pki / (name + ".key"))], quiet=True)
        run(["openssl", "req", "-new", "-x509", "-sha256", "-days", "365", "-key", str(pki / "ca.key"), "-out", str(pki / "ca.crt"), "-config", str(pki / "ca.cnf")], quiet=True)
        run(["openssl", "req", "-new", "-sha256", "-key", str(pki / "stage.key"), "-out", str(pki / "stage.csr"), "-config", str(pki / "leaf.cnf")], quiet=True)
        run(["openssl", "x509", "-req", "-sha256", "-days", "30", "-in", str(pki / "stage.csr"), "-CA", str(pki / "ca.crt"), "-CAkey", str(pki / "ca.key"), "-set_serial", "0x" + secrets.token_hex(16), "-out", str(pki / "stage.crt"), "-extfile", str(pki / "leaf.cnf"), "-extensions", "v3_leaf"], quiet=True)
        run(["openssl", "verify", "-CAfile", str(pki / "ca.crt"), str(pki / "stage.crt")], quiet=True)
    finally: os.umask(previous_umask)
    accounts = {"version": 1, "stageId": identifier, "accounts": [{"id": str(uuid.uuid4()), "email": role + ".stage@analyst.local", "name": name, "role": role, "password": "AL-Stage-" + secrets.token_urlsafe(24)} for role, name in (("admin", "Администратор stage"), ("teacher", "Преподаватель stage"), ("student", "Курсант stage"))]}
    private_json(DIRECTORY / "accounts.json", accounts)
    markdown = "# Приватные учётные записи отдельного stage\n\n" + ORIGINS["app"] + "/learning\n\nТолько три новые роли; курсы, материалы и прогресс из других контуров не копировались.\n\n|Роль|Email|Пароль|\n|---|---|---|\n" + "".join("|" + row["role"] + "|" + row["email"] + "|" + row["password"] + "|\n" for row in accounts["accounts"])
    markdown += "\nGrafana: " + ORIGINS["grafana"] + ", логин stage-admin, пароль в secrets/GRAFANA_ADMIN_PASSWORD.\nMinIO console: " + ORIGINS["minio"] + ", логин/пароль в secrets/MINIO_ROOT_USER и MINIO_ROOT_PASSWORD.\n"
    private_file(DIRECTORY / "credentials.md", markdown)
    data = {"format": 1, "kind": "analyst-isolated-stage", "root": str(ROOT), "uid": os.getuid(),
            "id": identifier, "project": project, "target": "local-mac", "dataSource": "empty-new-stage",
            "origins": ORIGINS, "ports": PORTS, "networkPrefix": values["STAGE_NETWORK_PREFIX"],
            "composeFile": str(ROOT / "configs/stage/compose.yml"), "envFile": str(DIRECTORY / "compose.env"),
            "caCertificate": str(pki / "ca.crt"), "credentialsFile": str(DIRECTORY / "credentials.md"),
            "accountsFile": str(DIRECTORY / "accounts.json"), "modelEnabled": True,
            "createdAt": datetime.now(timezone.utc).isoformat()}
    private_json(DIRECTORY / "manifest.json", data)
    private_json(DIRECTORY / "certificate-info.json", cert_info())
    return data


def load():
    for path in (DIRECTORY / "manifest.json", DIRECTORY / "compose.env", DIRECTORY / "accounts.json", *(DIRECTORY / "secrets" / name for name in SECRET_NAMES)):
        if not path.is_file() or path.is_symlink() or path.stat().st_mode & 0o077:
            raise RuntimeError("Missing or unsafe stage file")
    data = json.loads((DIRECTORY / "manifest.json").read_text())
    if (data.get("kind") != "analyst-isolated-stage" or data.get("root") != str(ROOT)
            or data.get("uid") != os.getuid() or data.get("dataSource") != "empty-new-stage"
            or not re.fullmatch(r"analyst-stage-[0-9a-f]{8}", data.get("project", ""))
            or data.get("composeFile") != str(ROOT / "configs/stage/compose.yml")
            or data.get("envFile") != str(DIRECTORY / "compose.env")):
        raise RuntimeError("Stage identity differs; no service changed")
    return data


def environment():
    return dict(line.split("=", 1) for line in (DIRECTORY / "compose.env").read_text().splitlines() if line)


def base(data):
    return ["docker", "compose", "--parallel", "1", "--project-name", data["project"], "--env-file", data["envFile"], "--file", data["composeFile"]]


def own_resources(data):
    # Image-level Compose labels are inherited by standalone QA restore runs.
    # Select exactly the containers Compose itself would manage, then still
    # reject collisions/foreign config provenance for every selected container.
    ids = run(base(data) + ["ps", "--all", "--quiet"], quiet=True).split()
    if not ids: return
    configured = set(json.loads((ROOT / "configs/stage/compose.yml").read_text())["services"])
    rows = run(["docker", "inspect", "--format", "{{json .Config.Labels}}", *ids], quiet=True)
    for row in rows.splitlines():
        labels = json.loads(row)
        if (labels.get("com.docker.compose.project") != data["project"]
                or labels.get("com.docker.compose.project.working_dir") != str(ROOT / "configs/stage")
                or labels.get("com.docker.compose.project.config_files") != data["composeFile"]
                or labels.get("com.docker.compose.service") not in configured
                or not re.fullmatch(r"[0-9a-f]{64}", labels.get("com.docker.compose.config-hash", ""))
                or not re.fullmatch(r"[1-9][0-9]{0,5}", labels.get("com.docker.compose.container-number", ""))):
            raise RuntimeError("Stage ownership differs; no service changed")


def states(data):
    raw = run(base(data) + ["ps", "--all", "--format", "json"], quiet=True)
    try: rows = json.loads(raw); rows = rows if isinstance(rows, list) else [rows]
    except ValueError: rows = [json.loads(line) for line in raw.splitlines() if line]
    return [{key: row.get(key) for key in ("Service", "State", "Health", "ExitCode")} for row in rows]


def build(data):
    values = environment()
    for target, dockerfile, extra in (
            ("BACKEND_BASE", "configs/docker/backend.Dockerfile", []),
            ("FRONTEND_BASE", "configs/docker/frontend.Dockerfile", ["--build-arg", "API_UPSTREAM=" + values["STAGE_NETWORK_PREFIX"] + ".3:3001", "--build-arg", "S3_ENDPOINT_INTERNAL=http://minio:9000"]),
            ("MINIO_BASE", "configs/storage/Dockerfile", ["--target", "minio"]),
            ("STORAGE_CLIENT_BASE", "configs/storage/Dockerfile", ["--target", "client"])):
        run(["docker", "build", "--quiet", "--tag", values[target], "--file", dockerfile, *extra, "."], quiet=True)
        print("Built " + target, flush=True)
    run(base(data) + ["build", "--quiet"], quiet=True)
    print("Stage images built; existing services unchanged", flush=True)


def accounts(data):
    script = '''import json,sys,time,psycopg,pathlib
from app.services.identity import hash_password,verify_password
bundle=json.load(sys.stdin)
password=pathlib.Path('/run/secrets/PG_APP_PASSWORD').read_text().strip()
dsn='postgresql://analyst_app:'+password+'@postgres:5432/analyst'
with psycopg.connect(dsn) as conn:
 conn.execute('SELECT pg_advisory_xact_lock(619293009)')
 rows=conn.execute('SELECT id,email,role,password_hash FROM account_users ORDER BY id').fetchall()
 if rows:
  expected={a['id']:a for a in bundle['accounts']}
  if len(rows)!=3 or any(r[0] not in expected or r[1]!=expected[r[0]]['email'] or r[2]!=expected[r[0]]['role'] or not verify_password(expected[r[0]]['password'],r[3]) for r in rows):raise RuntimeError('Stage accounts differ; no reset')
 else:
  now=int(time.time()*1000)
  for a in bundle['accounts']:
   conn.execute('INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,0,%s,%s)',(a['id'],a['email'],a['name'],hash_password(a['password']),a['role'],now,now))
print(json.dumps({'accounts':3,'roles':['admin','teacher','student'],'passwordsReset':False,'learningSeeded':False}))
'''
    run(base(data) + ["exec", "-T", "api", "/app/backend/.venv/bin/python", "-c", script], input=(DIRECTORY / "accounts.json").read_text())


def wait_ready(data):
    expected = set(json.loads((ROOT / "configs/stage/compose.yml").read_text())["services"])
    deadline = time.monotonic() + 480
    while time.monotonic() < deadline:
        rows = {row["Service"]: row for row in states(data)}
        good = expected <= rows.keys()
        for name in expected & rows.keys():
            row = rows[name]
            if name in {"storage-init", "init-observe"}: good &= row["State"] == "exited" and row["ExitCode"] == 0
            else: good &= row["State"] == "running" and row.get("Health") in {"", None, "healthy"}
        if good: return
        if any(row["State"] == "exited" and row["ExitCode"] not in (0, None) for row in rows.values()):
            raise RuntimeError("Stage service exited; safe compose logs retained")
        time.sleep(2)
    raise RuntimeError("Stage readiness timeout; data and diagnostics retained")



def browser_tls_preflight(data):
    import hmac
    import ssl
    from urllib.parse import urlsplit
    if data.get("origins") != ORIGINS or data.get("ports") != PORTS:
        raise RuntimeError("Browser origins differ from the four fixed stage origins")
    ca = DIRECTORY / "pki/ca.crt"
    leaf = DIRECTORY / "pki/stage.crt"
    for path in (ca, leaf):
        if path.is_symlink() or not path.is_file() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
            raise RuntimeError("Unsafe stage public certificate file")
    local_der = ssl.PEM_cert_to_DER_cert(leaf.read_text())
    context = ssl.create_default_context(cafile=str(ca))
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    checked = []
    for name in ("app", "upload", "grafana", "minio"):
        origin = urlsplit(ORIGINS[name])
        # Direct loopback connection with the real hostname as SNI: no DNS,
        # system trust modification, HTTP proxy or certificate exception.
        with socket.create_connection(("127.0.0.1", origin.port), timeout=5) as raw:
            with context.wrap_socket(raw, server_hostname=origin.hostname) as secure:
                if not hmac.compare_digest(secure.getpeercert(binary_form=True), local_der):
                    raise RuntimeError("Stage server certificate differs from the pinned local leaf")
        checked.append(name)
    return {"verifiedOrigins": checked, "strictCAHostnameExpiryVerified": True,
            "leafSha256": hashlib.sha256(local_der).hexdigest()}


def browser(data, page):
    import base64
    import stat
    if page not in {"app", "grafana", "minio"}:
        raise RuntimeError("Unknown stage browser page")
    verified = browser_tls_preflight(data)
    leaf = DIRECTORY / "pki/stage.crt"
    public = run(["openssl", "x509", "-in", str(leaf), "-pubkey", "-noout"], quiet=True)
    result = subprocess.run(["openssl", "pkey", "-pubin", "-outform", "DER"], input=public.encode(), capture_output=True)
    if result.returncode: raise RuntimeError("Leaf SPKI could not be calculated")
    pin = base64.b64encode(hashlib.sha256(result.stdout).digest()).decode()
    profile = DIRECTORY / "browser-profile"
    if profile.is_symlink(): raise RuntimeError("Unsafe browser profile")
    profile.mkdir(mode=0o700, exist_ok=True)
    info = profile.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise RuntimeError("Unsafe browser profile owner")
    profile.chmod(0o700)
    executable = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    if not Path(executable).is_file(): raise RuntimeError("Google Chrome is not installed")
    url = ORIGINS[page] + ("/learning" if page == "app" else "/")
    command = [executable, "--user-data-dir=" + str(profile), "--ignore-certificate-errors-spki-list=" + pin,
               "--no-first-run", "--no-default-browser-check", "--new-window", url]
    subprocess.Popen(command, cwd=ROOT, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, start_new_session=True)
    print(json.dumps({"url": url, "profile": str(profile), "certificateMode": "leaf SPKI exception; browser WebPKI is not asserted",
                      "systemTrustModified": False, "globalIgnoreCertificateErrors": False, **verified}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["prepare", "build", "start", "status", "stop", "restart", "accounts", "logs", "cert-info", "browser"])
    parser.add_argument("--service")
    parser.add_argument("--page", choices=["app", "grafana", "minio"], default="app")
    args = parser.parse_args()
    data = prepare() if args.action == "prepare" else load()
    if args.action in {"prepare", "cert-info"}:
        print(json.dumps({"project": data["project"], "origins": data["origins"], "credentialsFile": data["credentialsFile"], **cert_info()}, ensure_ascii=False, indent=2)); return
    if args.action == "browser":
        browser(data, args.page); return
    if args.action == "status":
        print(json.dumps({"project": data["project"], "origins": data["origins"], "services": states(data)}, indent=2)); return
    if args.action == "logs":
        own_resources(data)
        names = set(json.loads((ROOT / "configs/stage/compose.yml").read_text())["services"])
        if args.service and args.service not in names: raise ValueError("Unknown service")
        command = base(data) + ["logs", "--tail", "50", "--follow"] + ([args.service] if args.service else [])
        child = subprocess.Popen(command, cwd=ROOT)
        try: child.wait()
        except KeyboardInterrupt: child.terminate(); child.wait(10)
        return
    lock = os.open(DIRECTORY / "control.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        own_resources(data)
        run(base(data) + ["config", "--quiet"], quiet=True)
        if args.action == "build": build(data)
        elif args.action in {"start", "restart"}:
            if args.action == "restart": run(base(data) + ["stop"], quiet=True)
            run(base(data) + ["up", "--detach"], quiet=True)
            # A network namespace sidecar must join the current API instance.
            run(base(data) + ["up", "--detach", "--no-deps", "--force-recreate", "model-relay"], quiet=True)
            wait_ready(data)
            print("Local TLS stage ready; trust installation was not performed")
        elif args.action == "stop":
            run(base(data) + ["stop"], quiet=True)
            print("Only stage containers stopped; volumes, secrets and other profiles retained")
        elif args.action == "accounts": accounts(data)
    finally: os.close(lock)


if __name__ == "__main__":
    try: main()
    except Exception as error:
        raise SystemExit("Stage refused: " + type(error).__name__ + ": " + str(error)) from None

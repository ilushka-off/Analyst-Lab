"""Explicit, isolated local core Compose lifecycle; never resets or prunes data."""
from __future__ import annotations

import argparse
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import subprocess
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parents[2]


def private_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.is_symlink():
        raise RuntimeError("Private metadata cannot be a symlink")
    temporary = path.with_suffix(path.suffix + ".next")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)
    path.chmod(0o600)


def setup(profile, directory):
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    directory.chmod(0o700)
    if (directory / "manifest.json").exists():
        return load(directory)
    if (directory / "compose.env").exists():
        raise RuntimeError("Partial setup: restore manifest; secrets were not replaced")
    for port in (8180, 8181, 9100, 9101):
        with socket.socket() as connection:
            connection.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            connection.bind(("127.0.0.1", port))
    identifier = uuid.uuid4().hex
    values = {key: secrets.token_urlsafe(32) for key in (
        "POSTGRES_PASSWORD", "POSTGRES_APP_PASSWORD", "REDIS_PASSWORD",
        "MINIO_ROOT_PASSWORD", "S3_SECRET_ACCESS_KEY", "MEDIA_RELAY_TOKEN")}
    values.update(MINIO_ROOT_USER="root-" + secrets.token_urlsafe(18),
                  S3_ACCESS_KEY_ID="app-" + secrets.token_urlsafe(18),
                  PUBLIC_ORIGIN="http://localhost:8180", S3_UPLOAD_ENDPOINT_PUBLIC="http://localhost:9100",
                  MINIO_CONSOLE_URL="http://localhost:9101", CORE_HTTP_PORT="8180",
                  CORE_S3_PORT="9100", CORE_CONSOLE_PORT="9101", CORE_NETWORK_PREFIX="172.29.94")
    env_file = directory / "compose.env"
    fd = os.open(env_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as stream:
        stream.write("".join(key + "=" + value + "\n" for key, value in values.items()))
    result = {"format": 1, "kind": "analyst-isolated-core-compose", "root": str(ROOT),
              "project": "analyst-core-" + profile + "-" + identifier[:8], "id": identifier,
              "uid": os.getuid(), "envFile": str(env_file), "modelEnabled": False,
              "ports": {"http": 8180, "copyApi": 8181, "s3": 9100, "console": 9101},
              "networkPrefix": "172.29.94", "createdAt": datetime.datetime.now(datetime.timezone.utc).isoformat()}
    private_json(directory / "manifest.json", result)
    return result


def load(directory):
    for name in ("manifest.json", "compose.env"):
        path = directory / name
        if not path.is_file() or path.is_symlink() or path.stat().st_mode & 0o077:
            raise RuntimeError("Missing or unsafe private Compose metadata")
    data = json.loads((directory / "manifest.json").read_text())
    if (data.get("root") != str(ROOT) or data.get("uid") != os.getuid()
            or data.get("kind") != "analyst-isolated-core-compose"
            or not re.fullmatch(r"analyst-core-[a-z0-9-]{1,48}", data.get("project", ""))
            or data.get("envFile") != str(directory / "compose.env")):
        raise RuntimeError("Compose metadata belongs to another installation")
    return data


def environment_values(directory):
    return dict(line.split("=", 1) for line in (directory / "compose.env").read_text().splitlines()
                if line and not line.startswith("#"))


def base(data, directory, *, model=None):
    use_model = data.get("modelEnabled", False) if model is None else model
    args = ["docker", "compose", "--project-name", data["project"], "--env-file", data["envFile"],
            "--file", str(ROOT / "configs/compose.yml")]
    if (directory / "copy.override.yaml").exists():
        args += ["--file", str(directory / "copy.override.yaml")]
    if use_model:
        args += ["--file", str(ROOT / "configs/compose.local-model.yml"), "--profile", "local-model"]
    return args


def redact(text, directory):
    for key, value in environment_values(directory).items():
        if re.search(r"PASSWORD|SECRET|TOKEN|KEY", key) and len(value) >= 12:
            text = text.replace(value, "[redacted]")
    return text


def call(args, directory, *, input=None, quiet=False):
    result = subprocess.run(args, cwd=ROOT, input=input, capture_output=True, text=True)
    if result.returncode:
        # Operator output is bounded and credentials are removed before display.
        tail = "\n".join((result.stderr or result.stdout).splitlines()[-12:])
        raise RuntimeError("Compose command failed (" + str(result.returncode) + "): " + redact(tail, directory))
    if result.stdout and not quiet:
        print(redact(result.stdout, directory), end="", flush=True)
    return result.stdout


def own_resources(data, directory):
    raw = call(["docker", "ps", "-a", "--filter", "label=com.docker.compose.project=" + data["project"],
                "--format", "{{.ID}}"], directory, quiet=True)
    if not raw.strip():
        return
    result = call(["docker", "inspect", "--format", "{{json .Config.Labels}}", *raw.split()], directory, quiet=True)
    for line in result.splitlines():
        labels = json.loads(line)
        if (labels.get("com.docker.compose.project") != data["project"]
                or labels.get("com.docker.compose.project.working_dir") != str(ROOT / "configs")):
            raise RuntimeError("Container ownership differs; no service was stopped")



def wait_ready(command, directory, *, model):
    required = {"postgres", "redis", "api", "minio", "clamav", "nginx", "media-worker", "storage-init"}
    if (directory / "copy.override.yaml").exists():required.update({"api-copy", "nginx-copy"})
    if model:required.add("local-model")
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        raw = call(command + ["ps", "--all", "--format", "json"], directory, quiet=True)
        try:
            rows = json.loads(raw);rows = rows if isinstance(rows, list) else [rows]
        except ValueError:rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
        states = {row["Service"]: row for row in rows}
        good = required <= states.keys()
        for name in required & states.keys():
            row = states[name]
            if name == "storage-init":good = good and row.get("State") == "exited" and row.get("ExitCode") == 0
            elif name == "media-worker":good = good and row.get("State") == "running"
            else:good = good and row.get("State") == "running" and row.get("Health") == "healthy"
        if good:return
        time.sleep(1)
    raise RuntimeError("Owned services did not become ready; inspect compose:status/logs; data was retained")


def demo(data, directory):
    path = directory / "demo-credentials.json"
    if path.exists():
        bundle = json.loads(path.read_text())
    else:
        bundle = {"version": 1, "installationId": data["id"],
                  "databaseIdentity": hashlib.sha256(b"postgres:5432/analyst").hexdigest(),
                  "accounts": [{"id": str(uuid.uuid4()), "email": role + ".demo@analyst.local",
                                "name": "Docker " + role, "role": role,
                                "password": "AL-Demo-" + secrets.token_urlsafe(24)}
                               for role in ("admin", "teacher", "student")],
                  "structure": {"courseId": str(uuid.uuid4()), "topicId": str(uuid.uuid4()),
                                "groupId": str(uuid.uuid4()), "lessonId": str(uuid.uuid4()),
                                "homeworkIds": [str(uuid.uuid4()), str(uuid.uuid4())]}}
        # Save before touching DB; a failed seed can reuse the same credentials.
        private_json(path, bundle)
    md = directory / "demo-credentials.md"
    if not md.exists():
        text = "# Приватные роли Docker Compose\n\nhttp://localhost:8180/learning\n\n|Роль|Email|Пароль|\n|---|---|---|\n"
        text += "".join("|" + a["role"] + "|" + a["email"] + "|" + a["password"] + "|\n" for a in bundle["accounts"])
        fd = os.open(md, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as stream:
            stream.write(text)
    script = '''import json,sys,os,pathlib;sys.path.insert(0,"/app/backend/tools")
from seed_demo import seed_demo
bundle=json.load(sys.stdin);data=pathlib.Path("/tmp/analyst-compose-demo");data.mkdir(mode=0o700,exist_ok=True);p=data/"demo-credentials.json"
if not p.exists():p.write_text(json.dumps(bundle));p.chmod(0o600)
result=seed_demo({"database_url":os.environ["DATABASE_URL"],"data_directory":str(data)},{"id":bundle["installationId"]},p)
print(json.dumps(result,ensure_ascii=False))'''
    output = call(base(data, directory) + ["exec", "-T", "api", "/app/backend/.venv/bin/python", "-c", script],
                  directory, input=json.dumps(bundle), quiet=True)
    summary = json.loads(output)
    private_json(directory / "demo-summary.json", summary)
    print(json.dumps({"demoSeeded": True, "alreadySeeded": summary["alreadySeeded"],
                      "credentials": str(md)}, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["setup", "build", "start", "status", "stop", "restart", "logs", "demo"])
    parser.add_argument("--profile", default="uat")
    model_group = parser.add_mutually_exclusive_group()
    model_group.add_argument("--model", dest="model", action="store_true", default=None)
    model_group.add_argument("--no-model", dest="model", action="store_false")
    parser.add_argument("--build", action="store_true")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,23}", args.profile):
        parser.error("Invalid profile name")
    directory = ROOT / ".local/core-compose" / args.profile
    data = setup(args.profile, directory) if args.action == "setup" else load(directory)
    previous_model = bool(data.get("modelEnabled"))
    model = previous_model if args.model is None else args.model
    command = base(data, directory, model=model)
    if args.action == "setup":
        print(json.dumps({"project": data["project"], "envFile": data["envFile"], "url": "http://localhost:8180/learning"}))
        return
    if args.action == "status":
        raw = call(command + ["ps", "--all", "--format", "json"], directory, quiet=True)
        try:
            rows = json.loads(raw)
            rows = rows if isinstance(rows, list) else [rows]
        except ValueError:
            rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
        print(json.dumps({"project": data["project"], "url": "http://localhost:8180/learning",
                          "modelEnabled": model, "credentials": str(directory / "demo-credentials.md"),
                          "services": [{key: row.get(key) for key in ("Service", "State", "Health", "ExitCode")} for row in rows]}, indent=2))
        return
    if args.action == "logs":
        child = subprocess.Popen(command + ["logs", "--tail", "30", "--follow"], cwd=ROOT,
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        try:
            for line in child.stdout:
                print(redact(line, directory), end="", flush=True)
        except KeyboardInterrupt:
            child.terminate()
        finally:
            child.wait(10)
        return
    lock = os.open(directory / "control.lock", os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        own_resources(data, directory)
        call(command + ["config", "--quiet"], directory, quiet=True)
        if args.action == "build" or args.build:
            call(command + ["build"], directory)
        if args.action == "stop":
            call(base(data, directory, model=previous_model) + ["stop"], directory)
            print("Only owned Compose containers stopped; volumes, credentials, data and native services retained")
        elif args.action in {"start", "restart"}:
            if previous_model and not model:
                call(base(data, directory, model=True) + ["stop", "local-model"], directory)
            if args.action == "restart":
                call(base(data, directory, model=previous_model) + ["stop"], directory)
            # Recreate API+sidecar together to avoid a stale network namespace.
            extra = ["--force-recreate"] if args.action == "restart" else []
            call(command + ["up", "-d", *extra], directory)
            if model:
                # Even when up changed API, the bridge must join its current netns.
                call(command + ["up", "-d", "--force-recreate", "--no-deps", "local-model"], directory)
            wait_ready(command, directory, model=model)
            data["modelEnabled"] = model
            private_json(directory / "manifest.json", data)
            print("Core Compose ready: http://localhost:8180/learning; native services unchanged")
        elif args.action == "demo":
            demo(data, directory)
    finally:
        os.close(lock)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        raise SystemExit("Isolated Compose refused: " + type(error).__name__ + ": " + str(error)) from None

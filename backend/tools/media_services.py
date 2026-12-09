"""Private native MinIO lifecycle; API processes receive only a scoped S3 user."""
from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
import subprocess
import time
from urllib.parse import quote, urlsplit
import urllib.request

from local_services import ROOT, persistent_directory, private_json

MEDIA_FILE = ROOT / ".local/media-services.json"
BUCKETS = ("analyst-quarantine", "analyst-media")


def load_media_config(path=MEDIA_FILE, optional=False):
    if not Path(path).exists():
        if optional:
            return None
        raise RuntimeError("Run backend/tools/setup_media.py first")
    return json.loads(Path(path).read_text())


def media_environment(path=MEDIA_FILE):
    value = load_media_config(path, optional=True)
    return value.get("environment", {}) if value else {}


def create_media_config(path=MEDIA_FILE):
    existing = load_media_config(path, optional=True)
    if existing:
        if not existing["environment"].get("MEDIA_RELAY_TOKEN"):
            existing["environment"]["MEDIA_RELAY_TOKEN"] = secrets.token_urlsafe(32)
            private_json(path, existing)
        return existing
    directory = persistent_directory() / "minio"
    admin_file = directory / "admin.json"
    if admin_file.exists() or (directory / "data").exists():
        raise RuntimeError("MinIO data already exists without saved configuration; restore media-services.json")
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    binary = Path(os.environ.get("MINIO_BINARY", str(directory / "bin/minio"))).expanduser().resolve()
    client = Path(os.environ.get("MINIO_CLIENT_BINARY", str(directory / "bin/mc"))).expanduser().resolve()
    if not binary.is_file() or not client.is_file():
        raise RuntimeError("Install the pinned MinIO server and official client before setup")
    port = int(os.environ.get("MINIO_PORT", "9000")); console_port = int(os.environ.get("MINIO_CONSOLE_PORT", "9001"))
    origin = os.environ.get("PUBLIC_ORIGIN", "http://localhost:8080")
    admin = {"access_key": "analyst_root_" + secrets.token_hex(8), "secret_key": secrets.token_urlsafe(36)}
    env = {"MEDIA_ENABLED": "1", "MEDIA_RELAY_TOKEN": secrets.token_urlsafe(32), "S3_ENDPOINT_INTERNAL": f"http://127.0.0.1:{port}",
           "S3_UPLOAD_ENDPOINT_PUBLIC": f"http://127.0.0.1:{port}", "S3_REGION": "us-east-1",
           "S3_ACCESS_KEY_ID": "analyst_media_" + secrets.token_hex(8),
           "S3_SECRET_ACCESS_KEY": secrets.token_urlsafe(36),
           "S3_BUCKET_QUARANTINE": BUCKETS[0], "S3_BUCKET_MEDIA": BUCKETS[1],
           "MEDIA_FFPROBE_BINARY": "/opt/homebrew/bin/ffprobe"}
    config = {"kind": "native", "directory": str(directory), "binary": str(binary), "client": str(client),
              "admin_file": str(admin_file), "environment": env, "console_port": console_port,
              "allowed_origins": [origin]}
    # Never overwrite an existing administrator secret, including a racing setup.
    from local_services import private_text
    private_text(admin_file, json.dumps(admin), replace=False)
    private_json(path, config)
    return config


def ensure_minio(config):
    if config.get("kind") != "native":
        return
    directory = Path(config["directory"])
    admin = json.loads(Path(config["admin_file"]).read_text())
    env = config["environment"]
    endpoint = env["S3_ENDPOINT_INTERNAL"]
    try:
        with urllib.request.urlopen(endpoint + "/minio/health/live", timeout=2) as response:
            ready = response.status == 200
    except Exception:
        ready = False
    if not ready:
        pid_file = directory / "process.json"
        if pid_file.exists():
            pid = json.loads(pid_file.read_text()).get("pid")
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                pass
            else:
                raise RuntimeError("Owned MinIO process exists but is not healthy; inspect its private log")
        data = directory / "data"
        data.mkdir(exist_ok=True, mode=0o700)
        process_env = {**os.environ, "MINIO_ROOT_USER": admin["access_key"], "MINIO_ROOT_PASSWORD": admin["secret_key"],
                       "MINIO_API_CORS_ALLOW_ORIGIN": ",".join(config["allowed_origins"]),
                       "MINIO_REGION_NAME": env["S3_REGION"], "MINIO_BROWSER_REDIRECT_URL": f"http://127.0.0.1:{config.get("console_port", 9001)}"}
        log_file = directory / "minio.log"
        fd = os.open(log_file, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "ab") as log:
            process = subprocess.Popen([config["binary"], "server", str(data), "--address", f"127.0.0.1:{urlsplit(endpoint).port or 9000}",
                                        "--console-address", f"127.0.0.1:{config.get("console_port", 9001)}"], env=process_env,
                                       stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
        private_json(pid_file, {"pid": process.pid})
        for attempt in range(100):
            try:
                with urllib.request.urlopen(endpoint + "/minio/health/live", timeout=.5) as response:
                    if response.status == 200:
                        break
            except Exception:
                pass
            if process.poll() is not None:
                raise RuntimeError("MinIO did not start; inspect its private log")
            if attempt == 99:
                raise RuntimeError("MinIO did not become ready")
            time.sleep(.1)
    # Do not silently attach to an unrelated service occupying the chosen port.
    owner_client(config).list_buckets()


def owner_client(config):
    import boto3
    from botocore.config import Config
    admin = json.loads(Path(config["admin_file"]).read_text())
    return boto3.client("s3", endpoint_url=config["environment"]["S3_ENDPOINT_INTERNAL"],
                        aws_access_key_id=admin["access_key"], aws_secret_access_key=admin["secret_key"],
                        region_name=config["environment"]["S3_REGION"],
                        config=Config(signature_version="s3v4", s3={"addressing_style": "path"},
                                      connect_timeout=3, read_timeout=5, retries={"max_attempts": 1}))


def provision(config):
    ensure_minio(config)
    client = owner_client(config)
    existing = {item["Name"] for item in client.list_buckets()["Buckets"]}
    for bucket in BUCKETS:
        if bucket not in existing:
            client.create_bucket(Bucket=bucket)
        client.delete_bucket_policy(Bucket=bucket)
        client.put_bucket_versioning(Bucket=bucket, VersioningConfiguration={"Status": "Enabled"})
    client.put_bucket_lifecycle_configuration(Bucket=BUCKETS[0],LifecycleConfiguration={"Rules":[{
        "ID":"quarantine-safety-net","Status":"Enabled","Filter":{"Prefix":""},
        "Expiration":{"Days":1},"NoncurrentVersionExpiration":{"NoncurrentDays":1},
        "AbortIncompleteMultipartUpload":{"DaysAfterInitiation":1}}]})
    # Scoped application principal: no bucket administration or MinIO root role.
    policy = {"Version": "2012-10-17", "Statement": [
        {"Effect": "Allow", "Action": ["s3:GetBucketLocation", "s3:ListBucket", "s3:ListBucketVersions"],
         "Resource": ["arn:aws:s3:::" + bucket for bucket in BUCKETS]},
        {"Effect": "Allow", "Action": ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"],
         "Resource": ["arn:aws:s3:::" + bucket + "/*" for bucket in BUCKETS]}]}
    policy_path = Path(config["directory"]) / "application-policy.json"
    private_json(policy_path, policy)
    admin = json.loads(Path(config["admin_file"]).read_text())
    base = config["environment"]["S3_ENDPOINT_INTERNAL"].split("://", 1)
    alias = base[0] + "://" + quote(admin["access_key"], safe="") + ":" + quote(admin["secret_key"], safe="") + "@" + base[1]
    env = {**os.environ, "MC_HOST_analyst": alias, "MC_CONFIG_DIR": str(Path(config["directory"]) / "client-config")}
    # The official client accepts access/secret keys on piped stdin when both
    # positional keys are omitted. Neither key is exposed in the process argv.
    credentials = (config["environment"]["S3_ACCESS_KEY_ID"] + "\n" +
                   config["environment"]["S3_SECRET_ACCESS_KEY"] + "\n").encode("utf-8")
    commands = [
        (["admin", "user", "add", "analyst"], credentials),
        (["admin", "policy", "create", "analyst", "analyst-media", str(policy_path)], None),
        (["admin", "policy", "attach", "analyst", "analyst-media", "--user", config["environment"]["S3_ACCESS_KEY_ID"]], None)]
    for command, supplied_input in commands:
        # mc --json may echo credentials in its success object: capture, never log.
        result = subprocess.run([config["client"], "--json", *command], input=supplied_input,
                                env=env, capture_output=True, timeout=30)
        if result.returncode:
            raise RuntimeError("MinIO application principal setup failed; credentials were not printed")


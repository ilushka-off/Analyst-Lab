"""Stage-only secret bootstrap, permanent uid drop and bounded safe log capture.

No Docker socket or raw application output is exposed to the collector. The
operator and Docker daemon remain trusted; these mounts do not isolate secrets
from an administrator of the host.
"""
from __future__ import annotations

import ctypes
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import pwd
import re
import signal
import subprocess
import sys


ROLE_SECRET_NAMES = {
    "api": ("PG_APP_PASSWORD", "REDIS_PASSWORD", "S3_ACCESS_KEY", "S3_SECRET_KEY", "MEDIA_RELAY_TOKEN"),
    "worker": ("PG_APP_PASSWORD", "S3_ACCESS_KEY", "S3_SECRET_KEY"),
    "postgres": ("PG_OWNER_PASSWORD", "PG_APP_PASSWORD"),
    "redis": ("REDIS_PASSWORD",),
    "minio": ("MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD"),
    "storage-init": ("MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD", "S3_ACCESS_KEY", "S3_SECRET_KEY"),
    "frontend": ("MEDIA_RELAY_TOKEN",),
    "admin": (),
    "grafana": ("GRAFANA_ADMIN_PASSWORD",),
}
ROLE_USERS = {"api": "analyst", "worker": "analyst", "postgres": "postgres", "redis": "redis",
              "minio": "storage", "storage-init": "storage", "frontend": "nginx", "admin": "nginx", "grafana": "grafana"}
SAFE_WORDS = set("api account me login logout register refresh config lab-access users learning lessons homework courses topics groups members enrollments assignments runs practice works review review-queue options submit reviews submissions statistics students labs exercises visibility interviews sessions state history assessment time start reset finish stage live rooms events presence questions customer conversation media assets shell-access upload complete materials content hls retry archive restore telemetry health learning.html interview.html".split())
SERVICES = {"api", "frontend", "worker", "nginx", "postgres", "redis", "minio", "storage-init"}
SAFE_EVENTS = {"service_output", "http_request", "http.request", "http.error", "api.error", "db.SELECT", "db.INSERT", "db.UPDATE", "db.DELETE", "db.QUERY", "browser.navigation", "browser.error", "browser.fetch", "postgres_event", "postgres_duration", "proxy_error", "worker.ready", "worker.retry", "worker.job.started", "worker.job.published", "worker.job.not_published"}
SAFE_METHODS = {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "OTHER"}
SAFE_ERROR_TYPES = {"APIError", "Error", "TimeoutError", "OperationalError", "InterfaceError", "DatabaseError", "IntegrityError", "UniqueViolation", "ForeignKeyViolation", "NotNullViolation", "CheckViolation", "SerializationFailure", "DeadlockDetected", "LockNotAvailable", "QueryCanceled", "InFailedSqlTransaction", "InsufficientPrivilege", "UndefinedTable", "UndefinedColumn", "InvalidTextRepresentation", "ValueError", "TypeError", "ConnectionError", "CancelledError", "BrokenPipeError", "ConnectionResetError", "ReadTimeout", "ConnectTimeout", "PoolTimeout", "PoolClosed", "TooManyConnections", "RuntimeError", "OSError", "LookupError", "KeyError", "StopIteration", "PermissionError", "FileNotFoundError", "ProcessLookupError", "ClientDisconnect", "error", "type_error", "syntax_error", "network", "http", "unknown", "proxy_runtime", "rate_limited", "upstream_timeout", "upstream_connect", "invalid_request", "static_open"}



def read_secret(name):
    path = Path("/run/secrets") / name
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        value = stream.read(8193)
    value = value.rstrip(b"\n")
    if not 16 <= len(value) <= 8192 or not re.fullmatch(rb"[A-Za-z0-9_-]+", value):
        raise ValueError("Invalid mounted secret")
    return value.decode("ascii")


def safe_path(value):
    if not isinstance(value, str):
        return "/:unknown"
    if value in {"/", "/learning", "/interview", "/live", "/healthz", "/sql", "/api", "/lab"}:
        return value
    if not isinstance(value, str) or not value.startswith("/") or len(value) > 1024:
        return "/:unknown"
    if value.startswith("/assets/"): return "/assets/{asset}"
    return "/" + "/".join(piece if piece in SAFE_WORDS else ":id" for piece in value.strip("/").split("/")[:10])


def sanitize(data, service):
    timestamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
    result = {"timestamp": timestamp, "service": service, "env": "stage", "level": "info", "event": "service_output"}
    try:
        value = json.loads(data)
    except (ValueError, UnicodeError):
        value = None
    if isinstance(value, dict):
        if isinstance(value.get("service"), str) and value["service"] in SERVICES: result["service"] = value["service"]
        if str(value.get("level", "")).lower() in {"info", "warn", "error", "debug"}:
            result["level"] = str(value["level"]).lower()
        event = value.get("event")
        if isinstance(event, str) and event in SAFE_EVENTS: result["event"] = event
        method = value.get("method")
        if isinstance(method, str) and method in SAFE_METHODS: result["method"] = method
        error_type = value.get("error_type")
        if isinstance(error_type, str): result["error_type"] = error_type if error_type in SAFE_ERROR_TYPES else "OtherError"
        error_code = value.get("error_code")
        if isinstance(error_code, str) and re.fullmatch(r"[A-Z0-9]{5}", error_code): result["error_code"] = error_code
        for key, size in (("trace_id", 32), ("span_id", 16), ("request_id", 32)):
            item = value.get(key)
            if isinstance(item, str) and re.fullmatch("[0-9a-f]{" + str(size) + "}", item): result[key] = item
        if "path" in value: result["path"] = safe_path(value["path"])
        for key in ("status", "duration_ms"):
            item = value.get(key)
            try: number = float(item)
            except (TypeError, ValueError): continue
            if 0 <= number <= 10 ** 12: result[key] = number if key == "duration_ms" else int(number)
    elif service == "worker":
        text = data.decode("utf-8", errors="replace").rstrip("\r\n")
        if text == "Lesson media worker ready":
            result["event"] = "worker.ready"
        else:
            match = re.fullmatch(r"Media worker retry: ([A-Za-z][A-Za-z0-9_]{0,79})", text)
            if match:
                result.update(event="worker.retry", level="error", error_type=match[1] if match[1] in SAFE_ERROR_TYPES else "OtherError")
    elif service == "postgres":
        # PostgreSQL messages/detail/query/parameters are never retained.
        text = data.decode("utf-8", errors="replace")
        match = re.match(r"^STAGEPG\|[^|]*\|([0-9A-Z]{5})\|([^|]{0,80})\|(DEBUG[1-5]|INFO|NOTICE|WARNING|ERROR|LOG|FATAL|PANIC):\s*(.*)", text)
        result["event"] = "postgres_event"
        if match:
            code, application, level, message = match.groups()
            result["level"] = "error" if level in {"ERROR", "FATAL", "PANIC"} else "warn" if level == "WARNING" else "info"
            if code != "00000": result["error_code"] = code
            duration = re.match(r"duration: ([0-9]+(?:\.[0-9]+)?) ms(?:\s|$)", message)
            if duration: result.update(event="postgres_duration", duration_ms=float(duration[1]))
            trace = re.fullmatch(r"analyst_(?:api|worker) trace=([0-9a-f]{32})", application)
            if trace: result["trace_id"] = trace[1]
    return (json.dumps(result, ensure_ascii=True, separators=(",", ":")) + "\n").encode()


class LogSink:
    def __init__(self, path):
        self.path = Path(path)
        self.handle = self.open()

    def open(self):
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o644)
        os.fchmod(fd, 0o644)
        return os.fdopen(fd, "ab", buffering=0)

    def write(self, data):
        if os.fstat(self.handle.fileno()).st_size + len(data) > 4 * 1024 * 1024:
            self.handle.close()
            for number in (3, 2, 1):
                source = self.path if number == 1 else self.path.with_name(self.path.name + "." + str(number - 1))
                target = self.path.with_name(self.path.name + "." + str(number))
                if source.exists(): os.replace(source, target)
            self.handle = self.open()
        self.handle.write(data)


def capture(command, service):
    sink = LogSink("/var/log/analyst/events.jsonl")
    child = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    stopping = False

    def stop(signum, _frame):
        nonlocal stopping
        stopping = True
        if child.poll() is None: child.send_signal(signum)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        while data := child.stdout.readline(65536):
            if len(data) == 65536 and not data.endswith(b"\n"):
                while data and not data.endswith(b"\n"): data = child.stdout.readline(65536)
                data = b"{}"
            clean = sanitize(data, service)
            try: sink.write(clean)
            except OSError: pass  # A logging outage must not replay application actions.
            sys.stdout.buffer.write(clean)
            sys.stdout.buffer.flush()
    finally:
        child.stdout.close()
        sink.handle.close()
    status = child.wait()
    return 0 if stopping else status


def owned_directory(path, user, mode=0o700):
    location = Path(path)
    if location.is_symlink(): raise ValueError("Unsafe runtime directory")
    location.mkdir(parents=True, exist_ok=True)
    os.chown(location, user.pw_uid, user.pw_gid)
    location.chmod(mode)


def nginx_configuration(role, user):
    runtime = Path("/srv/analyst/nginx/runtime")
    owned_directory(runtime, user)
    certificate = Path("/run/pki/stage.crt").read_bytes()
    key = Path("/run/pki/stage.key").read_bytes()
    for name, value in (("stage.crt", certificate), ("stage.key", key)):
        path = runtime / name
        path.write_bytes(value)
        path.chmod(0o600)
        os.chown(path, user.pw_uid, user.pw_gid)
    tls = "ssl_certificate /srv/analyst/nginx/runtime/stage.crt; ssl_certificate_key /srv/analyst/nginx/runtime/stage.key; ssl_protocols TLSv1.2 TLSv1.3; ssl_session_tickets off; ssl_session_cache shared:STAGETLS:2m;"
    if role == "frontend":
        origin = os.environ["PUBLIC_ORIGIN"]
        app_host = os.environ["STAGE_APP_HOST"]
        upload_host = os.environ["STAGE_UPLOAD_HOST"]
        if not all(re.fullmatch(r"[a-z0-9.-]+", host) for host in (app_host, upload_host)):
            raise ValueError("Invalid stage host")
        text = Path("/srv/analyst/nginx/nginx.conf").read_text().replace("runtime/", "")
        for name in ("mime.types", "security-headers.conf", "lab-access.conf", "lab-auth-proxy.conf"):
            destination = runtime / name
            destination.write_bytes(Path("/srv/analyst/nginx", name).read_bytes())
            destination.chmod(0o600)
            os.chown(destination, user.pw_uid, user.pw_gid)
        expected = "listen 0.0.0.0:8080;"
        if text.count(expected) != 1: raise ValueError("Unexpected nginx build")
        text = text.replace(expected, f"listen 0.0.0.0:8443 ssl; server_name {app_host}; {tls}\n        if ($host != {app_host}) {{ return 444; }}")
        extra = f'''
    server {{ listen 8080; server_name {app_host}; if ($host != {app_host}) {{ return 444; }} return 308 {origin}$request_uri; }}
    server {{ listen 8081; access_log off; location = /healthz {{ return 200 "ok\\n"; }} location / {{ return 404; }} }}
    server {{
      listen 8444 ssl; server_name {upload_host}; {tls}
      if ($host != {upload_host}) {{ return 444; }}
      client_max_body_size 201m;
      error_log /dev/null crit;
      location ~ ^/analyst-quarantine/?$ {{
        limit_except POST OPTIONS {{ deny all; }}
        proxy_pass http://minio:9000;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header Connection "";
        proxy_set_header Cookie "";
        proxy_set_header Authorization "";
        proxy_set_header Referer "";
        proxy_set_header traceparent "";
        proxy_set_header tracestate "";
        proxy_set_header baggage "";
        proxy_set_header Forwarded "";
        proxy_set_header X-Forwarded-For "";
        proxy_set_header X-Forwarded-Proto "";
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_connect_timeout 5s;
        proxy_read_timeout 60s;
        proxy_next_upstream off;
      }}
      location / {{ return 404; }}
    }}
'''
        position = text.rfind("}")
        text = text[:position] + extra + text[position:]
        token = os.environ["MEDIA_RELAY_TOKEN"]
        for name in ("proxy-api", "guest-shell-auth-proxy"):
            path = runtime / (name + ".conf")
            path.write_text(Path("/srv/analyst/" + name + ".conf.template").read_text().replace("__MEDIA_RELAY_TOKEN__", token))
            path.chmod(0o600)
            os.chown(path, user.pw_uid, user.pw_gid)
        os.environ.pop("MEDIA_RELAY_TOKEN", None)
    else:
        grafana_host, minio_host = os.environ["STAGE_GRAFANA_HOST"], os.environ["STAGE_MINIO_HOST"]
        if not all(re.fullmatch(r"[a-z0-9.-]+", host) for host in (grafana_host, minio_host)):
            raise ValueError("Invalid management host")
        blocks = []
        for port, host, upstream in ((8445, grafana_host, "grafana:3000"), (8446, minio_host, "minio:9001")):
            blocks.append(f'''server {{ listen {port} ssl; server_name {host}; {tls}
              if ($host != {host}) {{ return 444; }}
              location / {{ proxy_pass http://{upstream}; proxy_http_version 1.1;
                proxy_set_header Host $http_host; proxy_set_header X-Forwarded-Proto https;
                proxy_set_header X-Forwarded-For $remote_addr; proxy_set_header Forwarded "";
                proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection $stage_connection;
                proxy_read_timeout 60s; proxy_connect_timeout 5s; proxy_next_upstream off;
              }} }}''')
        text = '''worker_processes 1; pid nginx.pid; error_log stderr warn;
events { worker_connections 512; }
http { include /srv/analyst/nginx/mime.types; server_tokens off; access_log off;
client_body_temp_path client_body; proxy_temp_path proxy;
fastcgi_temp_path fastcgi; uwsgi_temp_path uwsgi; scgi_temp_path scgi;
map $http_upgrade $stage_connection { default upgrade; "" close; }
server { listen 8081; location = /healthz { return 200 "ok\\n"; } location / { return 404; } }
''' + "\n".join(blocks) + "\n}\n"
    destination = runtime / "nginx.conf"
    destination.write_text(text)
    destination.chmod(0o600)
    os.chown(destination, user.pw_uid, user.pw_gid)


def main(argv=None):
    role = (argv or sys.argv[1:])[0]
    if role not in ROLE_USERS: raise ValueError("Unknown stage role")
    values = {name: read_secret(name) for name in ROLE_SECRET_NAMES[role]}
    user = pwd.getpwnam(ROLE_USERS[role])
    owned_directory("/var/log/analyst", user, 0o755)
    if role in {"api", "worker"}:
        os.environ["DATABASE_URL"] = "postgresql://analyst_app:" + values["PG_APP_PASSWORD"] + "@postgres:5432/analyst"
        os.environ["REDIS_URL"] = "redis://analyst_cache:" + values["REDIS_PASSWORD"] + "@redis:6379/0" if role == "api" else "redis://unused:6379/0"
        os.environ.update(S3_ACCESS_KEY_ID=values["S3_ACCESS_KEY"], S3_SECRET_ACCESS_KEY=values["S3_SECRET_KEY"])
        if role == "api": os.environ["MEDIA_RELAY_TOKEN"] = values["MEDIA_RELAY_TOKEN"]
        else:
            import secrets
            os.environ["MEDIA_RELAY_TOKEN"] = secrets.token_urlsafe(32)  # worker never relays HTTP
            owned_directory("/run/analyst", user)
        command = ["/app/backend/.venv/bin/python", "backend/tools/serve.py"] if role == "api" else ["/app/backend/.venv/bin/python", "-m", "app.workers.media"]
    elif role == "postgres":
        os.environ.update(POSTGRES_PASSWORD=values["PG_OWNER_PASSWORD"], POSTGRES_APP_PASSWORD=values["PG_APP_PASSWORD"])
        owned_directory("/var/lib/postgresql", user)
        command = ["/usr/local/bin/docker-entrypoint.sh", "postgres", "-c", "log_statement=none", "-c", "log_min_messages=log", "-c", "log_min_error_statement=panic", "-c", "log_parameter_max_length=0", "-c", "log_parameter_max_length_on_error=0", "-c", "log_duration=on", "-c", "log_line_prefix=STAGEPG|%m|%e|%a|"]
    elif role == "redis":
        os.environ["REDIS_PASSWORD"] = values["REDIS_PASSWORD"]
        command = ["/bin/sh", "/opt/analyst/redis-entrypoint.sh"]
    elif role == "minio":
        os.environ.update(MINIO_ROOT_USER=values["MINIO_ROOT_USER"], MINIO_ROOT_PASSWORD=values["MINIO_ROOT_PASSWORD"])
        owned_directory("/data", user)
        command = ["minio", "server", "/data", "--address", os.environ["STAGE_S3_BIND"] + ":9000", "--console-address", os.environ["STAGE_CONSOLE_BIND"] + ":9001", "--quiet"]
    elif role == "storage-init":
        os.environ.update(MINIO_ROOT_USER=values["MINIO_ROOT_USER"], MINIO_ROOT_PASSWORD=values["MINIO_ROOT_PASSWORD"], S3_ACCESS_KEY_ID=values["S3_ACCESS_KEY"], S3_SECRET_ACCESS_KEY=values["S3_SECRET_KEY"])
        command = ["/bin/sh", "/opt/analyst/storage-init.sh"]
    elif role == "grafana":
        os.environ["GF_SECURITY_ADMIN_PASSWORD"] = values["GRAFANA_ADMIN_PASSWORD"]
        owned_directory("/var/lib/grafana", user)
        command = ["/run.sh"]
    else:
        if role == "frontend": os.environ["MEDIA_RELAY_TOKEN"] = values["MEDIA_RELAY_TOKEN"]
        nginx_configuration(role, user)
        command = ["nginx", "-p", "/srv/analyst/nginx/runtime/", "-c", "nginx.conf", "-g", "daemon off;"]
    values.clear()
    os.setgroups([])
    os.setgid(user.pw_gid)
    os.setuid(user.pw_uid)
    # This is permanent; no privilege regain by the runner or child.
    ctypes.CDLL(None).prctl(38, 1, 0, 0, 0)
    return capture(command, {"frontend": "nginx", "admin": "nginx"}.get(role, role))


if __name__ == "__main__":
    try: raise SystemExit(main())
    except Exception as error:
        print(json.dumps({"service": "stage", "event": "bootstrap_failed", "error_type": type(error).__name__}), file=sys.stderr)
        raise SystemExit(1) from None

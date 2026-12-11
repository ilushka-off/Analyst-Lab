"""Private native localhost service control; never touches unrelated services."""
from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
import shlex
import shutil
import subprocess
import sys
import time
import tempfile
from urllib.parse import quote

ROOT=Path(__file__).resolve().parents[2]
SERVICES_FILE=ROOT/".local/services.json"
APP_TABLES=("account_users","account_sessions","account_access_tokens","account_rate_limits","learning_lessons","learning_homework","interview_sessions","interview_history","live_rooms","live_room_limits","media_assets","media_jobs","media_renditions",
            "learning_courses","learning_topics","learning_groups","learning_group_members","learning_group_enrollments","learning_group_assignments","lab_exercise_visibility","learning_submissions","learning_workflows","learning_review_events","catalog_import_packages","catalog_import_domains","catalog_import_exercises")


def private_text(path,value,*,replace=True):
    """Publish credentials atomically, with private permissions before any write."""
    path=Path(path);path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    descriptor,name=tempfile.mkstemp(prefix=".services-",dir=path.parent)
    try:
        with os.fdopen(descriptor,"w",encoding="utf-8") as handle:
            os.fchmod(handle.fileno(),0o600)
            handle.write(value)
            handle.flush();os.fsync(handle.fileno())
        if replace:
            os.replace(name,path)
        else:
            # A second first-time setup must not replace the first one's secret.
            os.link(name,path)
    finally:
        Path(name).unlink(missing_ok=True)


def private_json(path,value):
    private_text(path,json.dumps(value))


def persistent_directory():
    override=os.environ.get("ANALYST_DATA_DIR")
    if override:
        return Path(override).expanduser().resolve()
    from installation import load_installation
    installation = load_installation()
    if installation:
        return Path(installation["data_directory"])
    if sys.platform=="darwin":
        return Path.home()/"Library/Application Support/Analyst Lab"
    return Path(os.environ.get("XDG_DATA_HOME",str(Path.home()/".local/share")))/"analyst-lab"


def binary(name):
    candidates=[]
    if name in {"pg_ctl","initdb","postgres","pg_dump","pg_restore"}:
        candidates.append(Path("/opt/homebrew/opt/postgresql@18/bin")/name)
    if name in {"nginx","redis-server","ffmpeg","ffprobe"}:
        candidates.append(Path("/opt/homebrew/bin")/name)
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    found=shutil.which(name)
    if not found:
        raise RuntimeError(f"Required local executable is missing: {name}")
    return found


def load_services(path=SERVICES_FILE):
    if not Path(path).is_file():
        raise RuntimeError("Run backend/tools/setup_local.py before starting the application")
    return json.loads(Path(path).read_text())


def create_services(path=SERVICES_FILE):
    if Path(path).exists() or Path(path).is_symlink():
        return load_services(path)
    root=persistent_directory()
    # Missing metadata must never rotate a credential belonging to existing data.
    owned_state=(root/"postgres/data",root/"postgres-owner.pass",root/"redis/redis.conf")
    if any(item.exists() or item.is_symlink() for item in owned_state):
        raise RuntimeError("Existing service data or credentials found without saved metadata; restore services.json before setup")
    root.mkdir(parents=True,exist_ok=True,mode=0o700)
    owner,runtime,cache=[secrets.token_urlsafe(32) for _ in range(3)]
    port=int(os.environ.get("POSTGRES_PORT","55432"));redis_port=int(os.environ.get("REDIS_PORT","56379"))
    owner_base=f"postgresql://analyst_migrator:{quote(owner)}@127.0.0.1:{port}/"
    runtime_base=f"postgresql://analyst_runtime:{quote(runtime)}@127.0.0.1:{port}/"
    settings={"data_directory":str(root),"pg_port":port,"redis_port":redis_port,
              "admin_database_url":owner_base+"postgres","migration_database_url":owner_base+"analyst_lab",
              "test_database_url":owner_base+"analyst_test","staging_database_url":owner_base+"analyst_staging",
              "database_url":runtime_base+"analyst_lab","staging_runtime_database_url":runtime_base+"analyst_staging",
              "runtime_password":runtime,"redis_url":f"redis://analyst:{quote(cache)}@127.0.0.1:{redis_port}/0"}
    from installation import load_installation
    installation = load_installation()
    if installation:
        settings.update(profile=installation["profile"], installation_id=installation["installation_id"], public_origin=installation["public_origin"], http_port=installation["ports"]["http"], api_port=installation["ports"]["api"])
    private_text(root/"postgres-owner.pass",owner+"\n",replace=False)
    private_json(path,settings)
    return settings


def paths(settings):
    directory=Path(settings.get("data_directory",str(ROOT/".local")))
    return directory,directory/"postgres/data",directory/"postgres",directory/"redis"


def ensure_running(settings):
    import psycopg
    import redis
    from urllib.parse import urlsplit,unquote
    directory,data,pg,cache=paths(settings)
    for item in (directory,pg,cache):
        item.mkdir(parents=True,exist_ok=True,mode=0o700)
    if not (data/"PG_VERSION").exists():
        owner_password=directory/"postgres-owner.pass"
        if not owner_password.exists():
            # Compatibility with the initial isolated migration workspace.
            owner_password=ROOT/".local/secrets/pg-owner.pass"
        if not owner_password.exists():
            raise RuntimeError("PostgreSQL bootstrap credential is missing")
        subprocess.run([binary("initdb"),"-D",str(data),"--username=analyst_migrator","--auth=scram-sha-256",f"--pwfile={owner_password}","--encoding=UTF8","--no-locale"],check=True,stdout=subprocess.DEVNULL)
    try:
        with psycopg.connect(settings["admin_database_url"],connect_timeout=2):
            pass
    except psycopg.OperationalError:
        status=subprocess.run([binary("pg_ctl"),"-D",str(data),"status"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        if status.returncode==0:
            raise RuntimeError("Owned PostgreSQL is running but its saved connection could not authenticate") from None
        options=shlex.join(["-h","127.0.0.1","-p",str(settings["pg_port"]),"-k",str(pg)])
        subprocess.run([binary("pg_ctl"),"-D",str(data),"-l",str(pg/"postgres.log"),"-o",options,"start"],check=True,stdout=subprocess.DEVNULL)
    client=redis.Redis.from_url(settings["redis_url"],socket_connect_timeout=1,socket_timeout=1)
    try:
        client.ping()
    except redis.AuthenticationError:
        raise RuntimeError("Redis is running but its saved credential was rejected") from None
    except redis.ConnectionError:
        credential=unquote(urlsplit(settings["redis_url"]).password or "")
        def q(value):
            return '"'+str(value).replace('\\','\\\\').replace('"','\\"')+'"'
        conf=cache/"redis.conf"
        private_text(conf,f'bind 127.0.0.1\nprotected-mode yes\nport {settings["redis_port"]}\ndaemonize yes\npidfile {q(cache/"redis.pid")}\nlogfile {q(cache/"redis.log")}\ndir {q(cache)}\nsave ""\nappendonly no\nmaxmemory 64mb\nmaxmemory-policy allkeys-lru\nuser default off\nuser analyst on >{credential} ~analyst:* +get +set +ping +scan +ttl +pttl +exists +del +unlink +info\n')
        subprocess.run([binary("redis-server"),str(conf)],check=True,stdout=subprocess.DEVNULL)
        # A daemonized Redis process can return before its listener is ready.
        for attempt in range(50):
            try:
                client.ping()
                break
            except redis.AuthenticationError:
                raise RuntimeError("Redis started but its saved credential was rejected") from None
            except redis.ConnectionError:
                if attempt==49:
                    raise RuntimeError("Redis did not become ready") from None
                time.sleep(.1)
    finally:
        client.close()


def ensure_databases(settings):
    import psycopg
    from psycopg import sql
    with psycopg.connect(settings["admin_database_url"],autocommit=True) as conn:
        if not conn.execute("SELECT 1 FROM pg_roles WHERE rolname='analyst_runtime'").fetchone():
            conn.execute(sql.SQL("CREATE ROLE analyst_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD {}").format(sql.Literal(settings["runtime_password"])))
        for name in ("analyst_lab","analyst_test","analyst_staging"):
            if not conn.execute("SELECT 1 FROM pg_database WHERE datname=%s",(name,)).fetchone():
                conn.execute(sql.SQL("CREATE DATABASE {} OWNER analyst_migrator").format(sql.Identifier(name)))


def grant_runtime(settings,url_key="migration_database_url"):
    import psycopg
    from psycopg import sql
    with psycopg.connect(settings[url_key]) as conn:
        conn.execute("REVOKE CREATE ON SCHEMA public FROM PUBLIC")
        conn.execute("GRANT USAGE ON SCHEMA public TO analyst_runtime")
        conn.execute(sql.SQL("GRANT SELECT, INSERT, UPDATE, DELETE ON {} TO analyst_runtime").format(sql.SQL(",").join(map(sql.Identifier,APP_TABLES))))
        conn.execute("GRANT SELECT ON schema_migrations TO analyst_runtime")
        conn.execute("GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO analyst_runtime")

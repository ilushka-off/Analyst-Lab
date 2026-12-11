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
                          ("network", ["docker", "network", "ls", "--quiet"]),
                          ("volume", ["docker", "volume", "ls", "--quiet"])]:
        identities = run(command + ["--filter", "label=" + OWNER_LABEL + "=" + owner]).decode().split()
        for identity in identities:
            require((identity == owner + "-postgres-data") if kind == "volume" else RESOURCE_ID.fullmatch(identity), "Invalid cleanup resource ID")
            value = inspect(kind, identity)
            labels = value.get("Config", {}).get("Labels", {}) if kind == "container" else value.get("Labels", {})
            require(labels.get(OWNER_LABEL) == owner, "CI cleanup ownership changed")
            run(["docker", "container", "rm", "--force", "--volumes", identity] if kind == "container"
                else ["docker", kind, "rm", identity])
    proof["cleaned"] = True
    save(output, proof)


def startup_diagnostics(output, owner, private_values):
    collected = []
    for role in ["postgres", "postgres-previous", "redis", "api", "ingress", "nginx-smoke"]:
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
        require(not files, "Public PostgreSQL contains excluded native XML/SQLite parsers")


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


def request(base, path, *, headers=None, value=None, expected=200, method=None):
    body = json.dumps(value, ensure_ascii=False).encode() if value is not None else None
    supplied = {**(headers or {})}
    if body is not None:
        supplied.update({"Content-Type": "application/json", "Origin": ORIGIN})
    req = urllib.request.Request(base + path, data=body, headers=supplied, method=method)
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


def test_api(base, api, private_values, owner, email_namespace=""):
    pilot = module("ci_pilot", "backend/tools/pilot.py")
    config = json.loads(request(base, "/api/account/config")[0])
    require(config == {"registrationEnabled": False, "deploymentProfile": "public",
                       "capabilities": {"customer": False, "media": False, "plantuml": False, "xlsx": False}}, "Public API capability contract differs")
    identities = {}
    credentials = []
    for role in ["admin", "student", "interviewer"]:
        password = secrets.token_urlsafe(32)
        private_values.add(password)
        email = email_namespace + role + "@public-ci.invalid"
        payload = {"role": role, "email": email, "name": "CI " + role, "password": password}
        credentials.append({"email": email, "password": password, "role": role})
        run(["docker", "exec", "-i", api, "/app/backend/.venv/bin/python", "-c", pilot.ACCOUNT_SCRIPT],
            input=json.dumps(payload).encode(), private_values=private_values)
        content, response_headers, _ = request(base, "/api/account/login", value={"email": email, "password": password})
        body = json.loads(content)
        cookie = response_headers["Set-Cookie"]
        require("; Secure" in cookie and "; HttpOnly" in cookie and "Domain=" not in cookie, "Public session cookie differs")
        private_values.update([body["accessToken"], cookie.split(";", 1)[0].split("=", 1)[1]])
        identities[role] = {"Cookie": cookie.split(";", 1)[0], "Authorization": "Bearer " + body["accessToken"], "Origin": ORIGIN}
    admin, student, interviewer = (identities[role] for role in ["admin", "student", "interviewer"])
    for kind in ["json", "csv"]:
        content, _, _ = request(base, "/api/catalog/imports/template?format=" + kind, headers=admin)
        wrapper = {"format": kind, "fileName": "template." + kind, "content": base64.b64encode(content).decode()}
        preview = json.loads(request(base, "/api/catalog/imports/validate", headers=admin, value=wrapper)[0])
        require(preview["valid"] is True, "Ordinary import preview failed: " + kind)
        published = json.loads(request(base, "/api/catalog/imports", headers=admin, value=wrapper, expected={200, 201})[0])
        require(published["package"]["packageHash"] == preview["packageHash"], "Published import differs: " + kind)
        request(base, "/api/catalog/imports/template?format=" + kind, headers=student, expected=403)
    for path in ["/api/account/users", "/api/catalog/imports/template?format=json"]:
        request(base, path, headers=interviewer, expected=403)
    interview_config = {"title": "CI interview", "domainId": "bookstore", "stages": [
        {"id": "one", "lab": "er", "title": "ER model", "description": "Design entities and relations", "level": "middle", "minutes": 15, "exerciseId": "er-bookstore-middle"}]}
    interviews = {}
    for actor in ["admin", "interviewer"]:
        interviews[actor] = json.loads(request(base, "/api/interviews", headers=identities[actor],
                                               value={"config": interview_config}, expected=201)[0])
    own = interviews["interviewer"]
    observer = {**interviewer, "X-Interview-Access": own["observerToken"]}
    assessed = json.loads(request(base, "/api/interviews/" + own["id"], headers=observer, method="PUT",
        value={"action": "assessment", "revision": 0, "mutationId": str(uuid.uuid4()),
               "assessment": {"summary": "CI feedback", "stages": {}}})[0])
    require(assessed["assessment"]["summary"] == "CI feedback", "Interviewer feedback was not saved")
    foreign = interviews["admin"]
    request(base, "/api/interviews/" + foreign["id"],
            headers={**interviewer, "X-Interview-Access": foreign["observerToken"]}, expected=403)
    request(base, "/api/catalog/imports/template?format=xlsx", headers=admin, expected=503)
    refused = json.loads(request(base, "/api/catalog/imports/validate", headers=admin,
                                value={"format": "xlsx", "content": "ordinary-input"}, expected=503)[0])
    require(refused.get("code") == "FEATURE_DISABLED" and refused.get("feature") == "xlsx", "XLSX must be refused before XML parsing")
    request(base, "/api/labs/customer/exercises?domain=bookstore", headers=student, expected=503)
    request(base, "/api/account/register", value={}, expected=403)
    created = json.loads(request(base, "/api/learning/practice", headers=student,
                                 value={"lab": "broker", "domainId": "bookstore", "level": "middle"}, expected=201)[0])
    # Exercise the actual browser auth module with private synthetic credentials,
    # not only raw HTTP login responses. The helper owns and logs out its sessions.
    transport_contract = json.loads(run(["node", "scripts/qa/public-auth-transport.mjs"],
        input=json.dumps({"base": base, "origin": ORIGIN, "credentials": credentials}).encode(),
        timeout=90, private_values=private_values))
    require(transport_contract == {"accepted": True, "actualFrontendTransport": True,
            "admin": True, "student": True, "interviewer": True, "loginAndMe": True,
            "forcedRefresh": True, "cookieBootstrap": True, "logoutAndAccessRevocation": True,
            "secureHttpOnlyCookie": True}, "Actual frontend authentication transport contract differs")
    credentials.clear()
    base = restart_api(api, owner)
    request(base, "/api/interviews/" + created["id"], headers=student)
    reloaded = json.loads(request(base, "/api/interviews/" + own["id"], headers=observer)[0])
    require(reloaded["assessment"]["summary"] == "CI feedback", "Interviewer feedback differs after API restart")
    return {"loginSecureCookies": True, "jsonCsvPublish": True, "studentImportDenied": True,
            "interviewerOwnFeedbackAndRestart": True, "interviewerForeignAndAdminDenied": True,
            "actualFrontendAuthTransportContract": True,
            "xlsxGuardBeforeParser": True, "customerAndRegistrationDisabled": True, "accountAndPracticeAfterRestart": True}


def pg_sql(container, source, database="analyst"):
    require(re.fullmatch(r"[a-z_][a-z0-9_]{0,62}", database), "Invalid synthetic database name")
    return run(["docker", "exec", "-i", container, "psql", "-X", "-qAt", "--set", "ON_ERROR_STOP=1",
                "-U", "analyst_owner", "-d", database], input=source.encode())



def interviewer_schema_upgrade(container):
    """Exercise the exact nine-migration VPS schema before any new account API."""
    pilot = module("ci_interviewer_upgrade", "backend/tools/pilot.py")
    available = pilot.migration_sources()
    require([entry[0] for entry in available[:9]][-1] == "009_catalog_imports"
            and [entry[0] for entry in available[9:]] == ["010_interviewer_role"],
            "Review the explicit VPS migration acceptance before extending its baseline")
    database = "qa_interviewer_upgrade"
    pg_sql(container, 'CREATE DATABASE "' + database + '" TEMPLATE template0;', "postgres")
    try:
        statements = ["BEGIN;", "CREATE TABLE schema_migrations(version TEXT PRIMARY KEY,checksum TEXT NOT NULL,applied_at BIGINT NOT NULL);"]
        for version, checksum, source in available[:9]:
            statements += [source, "INSERT INTO schema_migrations VALUES('" + version + "','" + checksum + "',0);"]
        for role in ["admin", "teacher", "student"]:
            statements.append("INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES('preserved-" + role + "','" + role + "@upgrade.invalid','Preserved','synthetic-private-hash','" + role + "',7,1,1);")
        statements.append("COMMIT;")
        pg_sql(container, "\n".join(statements), database)
        account_sql = "SELECT json_agg(a ORDER BY id) FROM account_users a;"
        before = pg_sql(container, account_sql, database)
        rows = [[version, checksum] for version, checksum, _ in available[:9]]
        pg_sql(container, pilot.migration_sql(rows, available), database)
        require(pg_sql(container, account_sql, database) == before, "VPS role upgrade changed existing account credentials or identities")
        actual = json.loads(pg_sql(container, "SELECT json_agg(json_build_array(version,checksum) ORDER BY version) FROM schema_migrations;", database))
        require(actual == [[version, checksum] for version, checksum, _ in available]
                and pilot.migration_sql(actual, available) == "", "VPS migration ledger or idempotency differs")
        pg_sql(container, "INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES('new-interviewer','interviewer@upgrade.invalid','Interviewer','synthetic-private-hash','interviewer',0,1,1);", database)
        return {"baselineMigrationCount": 9, "applied": ["010_interviewer_role"],
                "existingAccountsAndPasswordHashesPreserved": True, "idempotent": True, "interviewerConstraintAccepted": True}
    finally:
        pg_sql(container, 'DROP DATABASE "' + database + '";', "postgres")


def wait_postgres(container):
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        ready = subprocess.run(["docker", "exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "analyst_owner", "-d", "analyst"], capture_output=True, timeout=5)
        if ready.returncode == 0:
            return
        require(inspect("container", container)["State"]["Running"], "CI PostgreSQL exited")
        time.sleep(1)
    raise RuntimeError("CI PostgreSQL failed readiness")


def owned_stop(container, owner):
    require(inspect("container", container)["Config"]["Labels"].get(OWNER_LABEL) == owner,
            "Compatibility container ownership differs")
    run(["docker", "stop", "--time", "30", container], timeout=60)
    require(inspect("container", container)["State"]["Status"] == "exited", "Compatibility writer was not stopped")


PG_CATALOG_SQL = r"""SELECT jsonb_build_object(
 'databases',(SELECT jsonb_agg(jsonb_build_object('name',datname,'provider',datlocprovider,'encoding',pg_encoding_to_char(encoding),'collate',datcollate,'ctype',datctype,'locale',datlocale,'collationVersion',datcollversion,'owner',pg_get_userbyid(datdba),'acl',datacl,'allowConnections',datallowconn) ORDER BY datname) FROM pg_database WHERE datname NOT LIKE 'qa_ci_restore_%'),
 'extensions',(SELECT COALESCE(jsonb_agg(jsonb_build_object('name',extname,'version',extversion,'schema',n.nspname) ORDER BY extname),'[]'::jsonb) FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace),
 'languages',(SELECT jsonb_agg(lanname ORDER BY lanname) FROM pg_language),
 'customCollations',(SELECT COALESCE(jsonb_agg(jsonb_build_object('name',c.collname,'schema',n.nspname,'provider',c.collprovider) ORDER BY n.nspname,c.collname),'[]'::jsonb) FROM pg_collation c JOIN pg_namespace n ON n.oid=c.collnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema')),
 'icuDependencies',(SELECT COALESCE(jsonb_agg(jsonb_build_object('collation',c.collname,'object',pg_describe_object(d.classid,d.objid,d.objsubid)) ORDER BY c.collname,d.classid,d.objid,d.objsubid),'[]'::jsonb) FROM pg_depend d JOIN pg_collation c ON d.refclassid='pg_collation'::regclass AND d.refobjid=c.oid WHERE c.collprovider='i' AND d.deptype<>'p'),
 'icuAttributes',(SELECT COALESCE(jsonb_agg(n.nspname||'.'||r.relname||'.'||a.attname ORDER BY n.nspname,r.relname,a.attname),'[]'::jsonb) FROM pg_attribute a JOIN pg_class r ON r.oid=a.attrelid JOIN pg_namespace n ON n.oid=r.relnamespace JOIN pg_collation c ON c.oid=a.attcollation WHERE c.collprovider='i' AND n.nspname NOT IN ('pg_catalog','information_schema') AND NOT a.attisdropped),
 'externalProcedures',(SELECT COALESCE(jsonb_agg(n.nspname||'.'||p.proname ORDER BY n.nspname,p.proname),'[]'::jsonb) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND l.lanname NOT IN ('sql','plpgsql')),
 'foreignServers',(SELECT count(*) FROM pg_foreign_server),
 'tablespaces',(SELECT jsonb_agg(spcname ORDER BY spcname) FROM pg_tablespace),
 'controlSystem',(SELECT jsonb_build_object('pgControlVersion',pg_control_version,'catalogVersion',catalog_version_no,'systemIdentifier',system_identifier) FROM pg_control_system()),
 'controlInit',(SELECT to_jsonb(i) FROM pg_control_init() i),
 'encoding',current_setting('server_encoding'),
 'unicode',(SELECT jsonb_build_object('provider',collprovider,'fold',casefold('КУРСАНТ Straße Σς' COLLATE pg_catalog."pg_unicode_fast")) FROM pg_collation WHERE oid='pg_catalog."pg_unicode_fast"'::regcollation));"""


def validate_pg_catalog(catalog):
    require(isinstance(catalog, dict) and catalog.get("encoding") == "UTF8", "Compatibility database encoding differs")
    databases = catalog.get("databases", [])
    require(databases and all(row.get("provider") in {"b", "c"} for row in databases), "ICU database locale provider is incompatible")
    app = [row for row in databases if row.get("name") == "analyst"]
    require(len(app) == 1 and app[0].get("provider") == "c" and app[0].get("collate") == "en_US.utf8"
            and app[0].get("ctype") == "en_US.utf8" and app[0].get("encoding") == "UTF8",
            "Previous pilot en_US.utf8 database locale was not preserved")
    require(catalog.get("extensions") == [{"name": "plpgsql", "version": "1.0", "schema": "pg_catalog"}],
            "Unsupported existing PostgreSQL extension")
    require(catalog.get("languages") == ["c", "internal", "plpgsql", "sql"], "Unsupported existing procedural language")
    for key in ["customCollations", "icuDependencies", "icuAttributes", "externalProcedures"]:
        require(catalog.get(key) == [], "Unsupported existing PostgreSQL feature: " + key)
    require(catalog.get("foreignServers") == 0 and catalog.get("tablespaces") == ["pg_default", "pg_global"],
            "Unsupported existing foreign server or tablespace")
    require(catalog.get("unicode") == {"provider": "b", "fold": "курсант strasse σσ"}, "Built-in Unicode casefold differs")
    return app[0]


def pg_catalog(container):
    compatibility = module("ci_public_database", "backend/tools/public_database.py")
    compatibility.validate_inventory(ROOT, json.loads(pg_sql(container, compatibility.COMPATIBILITY_SQL)))
    value = json.loads(pg_sql(container, PG_CATALOG_SQL))
    validate_pg_catalog(value)
    return value


def pg_snapshot(container, database="analyst"):
    pilot = module("ci_snapshot_" + uuid.uuid4().hex, "backend/tools/pilot.py")
    pilot.sql = lambda _data, _values, source, database="analyst": pg_sql(container, source, database)
    return pilot.snapshot({}, {}, database)


def role_credentials(container):
    # Compare only in private process memory. No auth material goes into artifacts.
    return pg_sql(container, "SELECT jsonb_build_object('roles',(SELECT jsonb_agg(to_jsonb(a) ORDER BY rolname) FROM pg_authid a),'memberships',(SELECT jsonb_agg(to_jsonb(m) ORDER BY roleid,member,grantor) FROM pg_auth_members m));", "postgres")


def sql_literal(value):
    require(isinstance(value, str) and "\x00" not in value, "Invalid synthetic locale value")
    return "'" + value.replace("'", "''") + "'"


def restore_database_sql(name, locale):
    require(re.fullmatch(r"qa_ci_restore_[a-f0-9]{20}", name), "Invalid owned restore database")
    require(locale.get("provider") == "c" and locale.get("encoding") == "UTF8", "Unsupported restore locale provider")
    return ('CREATE DATABASE "' + name + '" WITH TEMPLATE template0 ENCODING \'UTF8\' LOCALE_PROVIDER libc LC_COLLATE '
            + sql_literal(locale["collate"]) + " LC_CTYPE " + sql_literal(locale["ctype"]) + ";")


def restore_and_compare(container, archive, expected, locale):
    name = "qa_ci_restore_" + uuid.uuid4().hex[:20]
    pg_sql(container, restore_database_sql(name, locale), "postgres")
    try:
        run(["docker", "exec", "-i", container, "pg_restore", "--exit-on-error", "--no-owner", "-U", "analyst_owner", "-d", name],
            input=archive, timeout=120)
        require(pg_snapshot(container, name) == expected, "Cross-image restored rows, sequences, DDL or ACL differ")
        value = json.loads(pg_sql(container, "SELECT jsonb_build_object('provider',datlocprovider,'encoding',pg_encoding_to_char(encoding),'collate',datcollate,'ctype',datctype) FROM pg_database WHERE datname=current_database();", name))
        require(value == {key: locale[key] for key in ["provider", "encoding", "collate", "ctype"]}, "Restored database locale differs")
    finally:
        pg_sql(container, 'DROP DATABASE "' + name + '";', "postgres")
    return {"restored": True, "exactSnapshot": True, "localePreserved": True, "qaDatabaseRemoved": True,
            "archiveSHA256": hashlib.sha256(archive).hexdigest(), "bytes": len(archive)}


def pg_dump(container, compression="gzip"):
    data = run(["docker", "exec", container, "pg_dump", "-U", "analyst_owner", "--format=custom", "--compress=" + compression, "analyst"], timeout=120)
    require(data.startswith(b"PGDMP") and len(data) <= 32 * 1024**2, "Unexpected synthetic backup archive")
    return data


def public_pg_sql(container):
    require(pg_sql(container, "SHOW server_version_num;").strip() == b"180007", "Public PostgreSQL version differs")
    result = json.loads(pg_sql(container, "DO $$BEGIN PERFORM 1; END$$; SELECT jsonb_build_object('jsonb',('{\"a\":[1,2]}'::jsonb#>>'{a,1}')='2','unicode',casefold('КУРСАНТ Straße Σς' COLLATE pg_catalog.\"pg_unicode_fast\")='курсант strasse σσ','sha256',encode(sha256(convert_to('ordinary','UTF8')),'hex'));"))
    require(result.get("jsonb") is True and result.get("unicode") is True
            and result.get("sha256") == hashlib.sha256(b"ordinary").hexdigest(), "Ordinary public SQL feature compatibility failed")
    source = "\\set ON_ERROR_STOP off\nSELECT XMLPARSE(CONTENT '<root>ordinary</root>');\n\\echo XML_SQLSTATE :SQLSTATE\n"
    result = pg_sql(container, source)
    require(b"XML_SQLSTATE 0A000" in result, "Public PostgreSQL SQL/XML exclusion differs")
    return {"version": "18.7", "ordinarySql": True, "builtInUnicode": True, "xmlSQLState": "0A000"}


def public_pg_create_args(previous_args, owner, public_image):
    require(IMAGE_ID.fullmatch(public_image), "An exact public PostgreSQL image ID is required")
    result = list(previous_args)
    require(result.count(owner + "-postgres-previous") == 1 and result.count("LC_ALL=en_US.utf8") == 1
            and result.count(owner + ":postgres-previous") == 1, "Previous PostgreSQL container arguments differ")
    result[result.index(owner + "-postgres-previous")] = owner + "-postgres"
    result[result.index("LC_ALL=en_US.utf8")] = "LC_ALL=C.UTF-8"
    image_index = result.index(owner + ":postgres-previous")
    require(result[image_index + 1] == "postgres", "PostgreSQL command boundary differs")
    result[image_index] = public_image
    return result


def postgres_compatibility(previous, previous_args, public_image, api, owner, environment, output, revision):
    owned_stop(api, owner)
    baseline = pg_snapshot(previous)
    require(baseline["tables"]["account_users"]["rows"] >= 2 and baseline["tables"]["interview_sessions"]["rows"] >= 1,
            "Compatibility baseline must contain actual saved application data")
    catalog = pg_catalog(previous)
    locale = validate_pg_catalog(catalog)
    credentials = role_credentials(previous)
    dumps = {compression: pg_dump(previous, compression) for compression in ["gzip", "lz4", "zstd"]}
    require(pg_snapshot(previous) == baseline, "Previous database changed during compatibility backup")
    private_xml = pg_sql(previous, "SELECT XMLSERIALIZE(CONTENT XMLPARSE(CONTENT '<root>ordinary</root>') AS TEXT);").strip()
    require(private_xml == b"<root>ordinary</root>", "Private PostgreSQL XML capability changed")
    owned_stop(previous, owner)
    args = public_pg_create_args(previous_args, owner, public_image)
    public = run(args, env=environment).decode().strip()
    run(["docker", "start", public]); wait_postgres(public)
    require(pg_snapshot(public) == baseline and pg_catalog(public) == catalog and role_credentials(public) == credentials,
            "Previous PGDATA, locales, roles or saved application data differ under public PostgreSQL")
    ordinary = public_pg_sql(public)
    provenance = json.loads(run(["docker", "exec", public, "cat", "/usr/share/analyst-postgres-public/provenance.json"]))
    require(provenance.get("sourceRevision") == revision, "Public PostgreSQL source provenance differs")
    (output / "postgres-public-provenance.json").write_text(json.dumps(provenance, indent=2) + "\n")
    release = module("ci_pg_elf_fingerprint", "backend/tools/public_release.py")
    compiled_fingerprint = release.postgres_elf_fingerprint(provenance.get("compiledPostgresELF"))
    restores = {kind: restore_and_compare(public, archive, baseline, locale) for kind, archive in dumps.items()}
    reverse = pg_dump(public)
    require(pg_snapshot(public) == baseline and pg_catalog(public) == catalog, "Restore verification changed main database")
    owned_stop(public, owner)
    run(["docker", "start", previous]); wait_postgres(previous)
    require(pg_snapshot(previous) == baseline and pg_catalog(previous) == catalog and role_credentials(previous) == credentials,
            "Old PostgreSQL rollback changed the previous PGDATA or credentials")
    require(pg_sql(previous, "SELECT XMLSERIALIZE(CONTENT XMLPARSE(CONTENT '<root>ordinary</root>') AS TEXT);").strip() == private_xml,
            "Private PostgreSQL XML failed after rollback")
    reverse_restore = restore_and_compare(previous, reverse, baseline, locale)
    owned_stop(previous, owner)
    run(["docker", "start", public]); wait_postgres(public)
    require(pg_snapshot(public) == baseline and pg_catalog(public) == catalog and role_credentials(public) == credentials,
            "Final public restart changed previous PGDATA or credentials")
    run(["docker", "start", api])
    base = "http://127.0.0.1:" + str(port(api, 3001)); wait_api(base)
    proof = {"previousPGDataReused": True, "databaseLocale": {k: locale[k] for k in ["provider", "encoding", "collate", "ctype", "collationVersion"]},
             "catalogAndControlPreserved": True, "rolesAndCredentialsPreserved": True, "applicationSnapshotPreserved": True,
             "privateRollback": True, "privateXmlPreserved": True, "publicSql": ordinary, "oldArchiveRestore": restores,
             "compiledPostgresELFInventorySha256": compiled_fingerprint,
             "newArchiveRestoresUnderPrivate": reverse_restore, "provenanceSHA256": hashlib.sha256((output / "postgres-public-provenance.json").read_bytes()).hexdigest()}
    (output / "postgres-compatibility.json").write_text(json.dumps(proof, indent=2) + "\n")
    return public, base, proof


def native_dependency_review(rows, roots):
    by_path = {row["path"]: row for row in rows}
    sonames = {}
    for row in rows:
        if row.get("soname"):
            sonames.setdefault(row["soname"], []).append(row["path"])
    selected, pending = set(), list(roots)
    require(pending and all(path in by_path for path in pending), "Native entrypoint evidence is incomplete")
    while pending:
        path = pending.pop()
        if path in selected:
            continue
        selected.add(path)
        for needed in by_path[path]["needed"]:
            matches = sonames.get(needed, [])
            require(len(matches) == 1, "Native dependency cannot be resolved uniquely: " + needed)
            pending.append(matches[0])
    consumers = [{"path": path, "symbols": by_path[path]["treeImports"]} for path in sorted(selected) if by_path[path]["treeImports"]]
    require(not consumers, "A supported native entrypoint imports glibc tree APIs")
    return {"entrypoints": sorted(roots), "dependencyClosure": sorted(selected), "glibcTreeApiConsumers": []}


def verify_compiled_pg_inventory(rows, compiled):
    require(isinstance(compiled, list) and compiled, "Compiled PostgreSQL ELF provenance is missing")
    actual = {row["path"]: row for row in rows}
    for row in compiled:
        observed = actual.get(row.get("path"))
        require(observed is not None and observed.get("sha256") == row.get("sha256")
                and sorted(observed.get("needed", [])) == sorted(row.get("needed", [])),
                "Actual PostgreSQL ELF bytes differ from source-build provenance")


def validate_api_ordinary(result):
    require(isinstance(result, dict) and result.get("accepted") is True
            and result.get("scope") == "public-api-ordinary-smoke" and result.get("effectiveUid") == 10001,
            "Ordinary API proof must use the actual unprivileged runtime user")
    smoke = result.get("ordinarySmoke", {})
    require(smoke.get("protobufImplementation") == "python" and smoke.get("nativeCppMapped") is False
            and smoke.get("externalRequestsPerformed") is False
            and all(smoke.get(key) is True for key in ["pydanticValidation", "psycopgImport", "applicationImport", "libgccRetained"])
            and all(type(smoke.get(key)) is int and smoke[key] > 0 for key in ["protobufRoundtripBytes", "otlpRoundtripBytes"]),
            "Ordinary pure-Python protobuf/API proof differs")


API_ORDINARY_SCRIPT = r'''import json,os,pathlib,runpy,sys
sys.path.insert(0,'/usr/local/lib/analyst-public-runtime')
namespace=runpy.run_path('/usr/local/lib/analyst-public-runtime/verify_api.py')
ordinary=namespace['ordinary_smoke']()
files=set()
for line in pathlib.Path('/proc/self/maps').read_text().splitlines():
    fields=line.split(None,5)
    if len(fields)!=6 or not fields[5].startswith('/'):
        continue
    path=pathlib.Path(fields[5])
    if path.is_file():
        with path.open('rb') as stream:
            if stream.read(4)==b'\x7fELF': files.add(str(path))
assert files
print(json.dumps({'schemaVersion':1,'scope':'public-api-ordinary-smoke','accepted':True,'effectiveUid':os.geteuid(),
                  'cppFilesystemAuditPerformed':False,'ordinarySmoke':ordinary,'mappedNativeFiles':sorted(files)}))
'''


def api_entrypoint_roots(rows, mapped):
    paths = {row["path"] for row in rows}
    require(isinstance(mapped, list) and mapped and all(isinstance(path, str) and path in paths for path in mapped),
            "Actual mapped API native files are absent from the complete image inventory")
    require(any(path.startswith("/usr/local/bin/python") for path in mapped), "Actual Python executable mapping is missing")
    return sorted(set(mapped) | {path for path in paths if path.startswith("/app/backend/.venv/")})


def collect_native_evidence(output, workspace, proof, owner):
    native = module("ci_native_cpp", "configs/dependencies/public-runtime/native_cpp.py")
    # This is a copied, stopped image filesystem without mounted /proc or /dev.
    # Scan its entire virtual root, including nonstandard native locations.
    native.SCAN_ROOTS = (".",)
    proof["nativeImplementation"] = {}
    api = proof["images"]["api"]["imageId"]
    raw = run(["docker", "run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
               "--memory=256m", "--pids-limit=64", "--label", OWNER_LABEL + "=" + owner, "--entrypoint", "/app/backend/.venv/bin/python", api,
               "-c", API_ORDINARY_SCRIPT], timeout=60)
    result = json.loads(raw)
    validate_api_ordinary(result)
    path = output / "images/api-ordinary-native.json"
    path.write_text(json.dumps(result, indent=2) + "\n")
    ordinary_hash = hashlib.sha256(path.read_bytes()).hexdigest()
    ordinary_result = result
    for role in ["api", "postgres"]:
        name = owner + "-elf-" + role
        identity = run(container_args(owner, "elf-" + role) + ["--entrypoint", "/bin/true", proof["images"][role]["imageId"]]).decode().strip()
        root = workspace / (role + "-root")
        root.mkdir(mode=0o700)
        try:
            run(["docker", "cp", identity + ":/.", str(root)], timeout=180)
        finally:
            require(inspect("container", identity)["Config"]["Labels"].get(OWNER_LABEL) == owner, "ELF evidence ownership differs")
            run(["docker", "rm", "--volumes", identity])
        cpp = native.audit_cpp(root)
        require(cpp.get("accepted") is True and cpp.get("elfFilesChecked", 0) > 0, "Actual public C++ exclusion evidence missing")
        rows = []
        for path in native.image_files(root):
            info = native.elf_info(path)
            if info is not None:
                rows.append({"path": "/" + path.relative_to(root).as_posix(), **info,
                             "treeImports": sorted(set(info["undefined"]) & {"tsearch", "tfind", "tdelete", "twalk", "twalk_r", "tdestroy"})})
        rows.sort(key=lambda row: row["path"])
        if role == "postgres":
            required = ["usr/lib/postgresql/18/bin/" + name for name in ["postgres", "psql", "pg_dump", "pg_restore", "initdb"]]
            required += ["usr/lib/postgresql/18/lib/plpgsql.so"]
            roots = ["/" + native.resolve_image_path(root, Path(path)).relative_to(root).as_posix() for path in required]
        else:
            mapped = ["/" + native.resolve_image_path(root, Path(path)).relative_to(root).as_posix() for path in ordinary_result["mappedNativeFiles"]]
            roots = api_entrypoint_roots(rows, mapped)
        selected = native_dependency_review(rows, roots)
        compiled_fingerprint = None
        if role == "postgres":
            provenance = json.loads((root / "usr/share/analyst-postgres-public/provenance.json").read_bytes())
            verify_compiled_pg_inventory(rows, provenance.get("compiledPostgresELF"))
            release = module("ci_compiled_pg_elfs", "backend/tools/public_release.py")
            compiled_fingerprint = release.postgres_elf_fingerprint(provenance["compiledPostgresELF"])
        result = {"scope": "public-native-complete-image-files-and-supported-entrypoints", "imageId": proof["images"][role]["imageId"],
                  "architecture": proof["architecture"], "sourceRevision": proof["sourceRevision"], "cpp": cpp, "elfFiles": rows,
                  "supportedEntryPointReview": selected,
                  "compiledPostgresELFInventorySha256": compiled_fingerprint,
                  "allImageTreeApiConsumers": [{"path": row["path"], "symbols": row["treeImports"]} for row in rows if row["treeImports"]],
                  "limits": "All ELF bytes are recorded; glibc API definitions remain in libc. Runtime call-path exclusion applies only to the named supported entrypoints and their exact native dependencies, not operator utilities or a compromised service."}
        path = output / "images" / (role + "-elf.json")
        path.write_text(json.dumps(result, indent=2) + "\n")
        proof["nativeImplementation"][role] = {"artifact": path.name, "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                                              "elfFiles": len(rows), "cppAbsent": True, "supportedTreeImportsAbsent": True}
        if role == "api":
            proof["nativeImplementation"][role]["ordinarySmokeSHA256"] = ordinary_hash



def check_actual_release(output, proof):
    release = module("ci_actual_public_release", "backend/tools/public_release.py")
    document = release.strict_json(release.public_bytes(ROOT, "configs/public/dependency-gates.json"))
    gates = document.get("gates", []) if isinstance(document, dict) else []
    native = [row for row in gates if isinstance(row, dict) and row.get("id") == "public-native-runtime"]
    require(len(native) == 1 and native[0].get("status") in {"open", "closed"}, "Invalid actual native release gate")
    if native[0]["status"] == "open":
        return {"accepted": False, "exercised": False,
                "reason": "Actual public-native-runtime gate remains open; candidate checks do not fabricate release acceptance."}
    config = {"services": {name: {"image": entry["imageId"]} for name, entry in proof["images"].items()}}
    require(set(config["services"]) == {"api", "postgres", "nginx", "redis"}, "Actual admission requires all four images")
    config["services"]["api"]["environment"] = {"ANALYST_DEPLOYMENT_PROFILE": "public", "PUBLIC_ORIGIN": ORIGIN,
                                                   "MEDIA_ENABLED": "0", "REGISTRATION_ENABLED": "0"}
    transport = ["public-ci-compose-transport"]
    def runner(args, values, **kwargs):
        if args == [*transport, "config", "--format", "json"]:
            return json.dumps(config).encode()
        require(args[:1] == ["git"] or args[:2] in [["docker", "image"], ["docker", "run"]],
                "Actual release validator attempted an unexpected operation")
        return run(args, **kwargs)
    directory = ROOT / ".local/pilot"
    require(not directory.is_symlink() and not directory.parent.is_symlink(), "Unsafe CI private admission directory")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    release.check_release(ROOT, {"deploymentProfile": "public", "publicOrigin": ORIGIN, "port": 18180}, {},
                          runner=runner, command=transport)
    attestation = directory / "public-release-images.json"
    value = release.strict_json(attestation.read_bytes())
    require(value.get("accepted") is True and value.get("sourceRevision") == proof["sourceRevision"]
            and {name: row["imageId"] for name, row in value.get("images", {}).items()}
                == {name: row["imageId"] for name, row in proof["images"].items()}, "Actual admission attestation differs")
    return {"accepted": True, "exercised": True, "validator": "backend/tools/public_release.py:check_release",
            "sourceRevision": value["sourceRevision"], "privateAttestationSHA256": hashlib.sha256(attestation.read_bytes()).hexdigest()}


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
            ("postgres", "configs/docker/postgres-public.Dockerfile", []),
            ("api", "configs/docker/backend-reduced.Dockerfile", ["--target", "public", "--build-arg", "ANALYST_BUILD_PROFILE=public"]),
            ("nginx", "configs/docker/frontend.Dockerfile", ["--build-arg", "ANALYST_BUILD_PROFILE=public", "--build-arg", "EDGE_PROXY_IP=172.30.0.1", "--build-arg", "S3_ENDPOINT_INTERNAL=http://127.0.0.1:9", "--build-arg", "API_UPSTREAM=127.0.0.1:3001"]),
        ]:
            print(json.dumps({"step": "build", "role": role}), flush=True)
            run(["docker", "build", "--file", recipe, "--tag", tags[role], "--build-arg", "SOURCE_REVISION=" + revision, *extra, "."],
                timeout=1800, log=output / ("build-" + role + ".log"), private_values=private_values)
        previous_tag = owner + ":postgres-previous"
        run(["docker", "build", "--file", "configs/docker/postgres.Dockerfile", "--tag", previous_tag,
             "--build-arg", "SOURCE_REVISION=" + revision, "."], timeout=1800,
            log=output / "build-postgres-previous.log", private_values=private_values)
        proof["previousPostgresImage"] = image_metadata("postgres", previous_tag, architecture, revision)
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
        collect_native_evidence(output, workspace, proof, owner)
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
        volume = owner + "-postgres-data"
        run(["docker", "volume", "create", "--label", OWNER_LABEL + "=" + owner, volume])
        require(inspect("volume", volume).get("Labels", {}).get(OWNER_LABEL) == owner, "Compatibility volume ownership differs")
        pg_args = container_args(owner, "postgres-previous", network=owner, memory="768m")
        pg_args += ["--network-alias", "postgres", "--publish", "127.0.0.1::5432", "--cap-add=CHOWN", "--cap-add=DAC_OVERRIDE", "--cap-add=FOWNER", "--cap-add=SETGID", "--cap-add=SETUID",
                    "--mount", "type=volume,source=" + volume + ",target=/var/lib/postgresql", "--tmpfs", "/var/run/postgresql:rw,noexec,nosuid,size=8m,mode=0777",
                    "--env", "POSTGRES_PASSWORD", "--env", "POSTGRES_APP_PASSWORD", "--env", "LC_ALL=en_US.utf8", "--env", "POSTGRES_USER=analyst_owner", "--env", "POSTGRES_DB=analyst", "--env", "PGDATA=/var/lib/postgresql/18/docker",
                    "--mount", "type=bind,source=" + str(ROOT / "configs/postgres/01-init.sh") + ",target=/docker-entrypoint-initdb.d/01-analyst.sh,readonly",
                    "--mount", "type=bind,source=" + str(ROOT / "backend/migrations") + ",target=/opt/analyst/migrations,readonly", previous_tag,
                    "postgres", "-c", "shared_buffers=32MB", "-c", "max_connections=30", "-c", "max_wal_size=64MB", "-c", "min_wal_size=32MB", "-c", "jit=off"]
        postgres = run(pg_args, env=environment, private_values=private_values).decode().strip()
        run(["docker", "start", postgres])
        wait_postgres(postgres)
        proof["interviewerSchemaUpgrade"] = interviewer_schema_upgrade(postgres)
        # The mount root is traversable; initdb still protects the actual
        # PGDATA directory as postgres-owned 0700 after dropping privileges.
        data_mode = run(["docker", "exec", postgres, "stat", "-c", "%u:%a", "/var/lib/postgresql/18/docker"]).decode().strip()
        pg_uid = run(["docker", "exec", postgres, "id", "-u", "postgres"]).decode().strip()
        require(data_mode == pg_uid + ":700", "CI PostgreSQL data-directory ownership or mode differs")
        proof["postgresDataDirectory"] = {"mode": "0700", "owner": "postgres"}
        pg_port = port(postgres, 5432)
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
        proof["beforeTransitionApplication"] = test_api(base, api, private_values, owner, email_namespace="preserved-")
        postgres, base, proof["postgresCompatibility"] = postgres_compatibility(
            postgres, pg_args, image_ids["postgres"], api, owner, environment, output, revision)
        pg_port = port(postgres, 5432)
        proof["application"] = test_api(base, api, private_values, owner)
        uv = install_uv(owner, workspace)
        run([str(uv), "sync", "--project", "backend", "--frozen", "--python", sys.executable, "--no-python-downloads"], timeout=300,
            log=output / "host-environment.log", private_values=private_values)
        db_url = "postgresql://analyst_owner:" + owner_password + "@127.0.0.1:" + str(pg_port) + "/analyst"
        private_values.add(db_url)
        raw_junit = workspace / "tests.xml"
        test_env = {**os.environ, "ANALYST_TEST_DATABASE_URL": db_url, "PYTHONPATH": str(ROOT / "backend"), "PYTHONDONTWRITEBYTECODE": "1"}
        tests = ["backend/tests/test_public_runtime.py", "backend/tests/test_pilot_runtime.py", "backend/tests/test_statistics.py", "backend/tests/test_statistics_qa.py", "backend/tests/test_public_uploads.py", "backend/tests/test_catalog_imports.py", "backend/tests/test_catalog_uploads.py",
                 "backend/tools/tests/test_pilot.py", "backend/tools/tests/test_public_cli.py", "backend/tools/tests/test_pilot_migrations.py", "backend/tests/test_interviewer_role.py", "backend/tests/test_interviews_live.py", "backend/tests/test_accounts_learning.py", "backend/tools/tests/test_public_release.py", "backend/tools/tests/test_public_image_inventory.py", "backend/tools/tests/test_public_database.py", "backend/tools/tests/test_public_ci.py"]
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
        proof["releaseAdmission"] = check_actual_release(output, proof)
        proof["releaseAccepted"] = proof["releaseAdmission"]["accepted"]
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
    print(json.dumps({"passed": proof["passed"], "releaseAccepted": proof["releaseAccepted"], "architecture": architecture, "output": str(output)}))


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

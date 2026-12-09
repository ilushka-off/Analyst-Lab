"""Read-only, offline validation of a proposed production configuration.

No environment inheritance, DNS, HTTP, Docker, deployment, secret writes or
runtime changes. A passing result means static configuration checks passed;
it never certifies production readiness, backups or notification delivery.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import stat
import sys
from urllib.parse import parse_qsl, unquote, urlsplit

ROOT = Path(__file__).resolve().parents[2]
GATE_IDS = {"storage-support", "inherited-os-parser", "embedded-layout"}
KEYS = set("""ANALYST_ENV PUBLIC_ORIGIN REGISTRATION_ENABLED TRUST_PROXY DATABASE_URL REDIS_URL
DB_POOL_MIN DB_POOL_MAX MEDIA_ENABLED S3_ENDPOINT_INTERNAL S3_UPLOAD_ENDPOINT_PUBLIC
S3_REGION S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY MEDIA_RELAY_TOKEN S3_BUCKET_QUARANTINE
S3_BUCKET_MEDIA PRODUCTION_S3_MANAGED PRODUCTION_S3_VERSIONING PRODUCTION_S3_PUBLIC_ACCESS_BLOCK
BACKUP_DESTINATION BACKUP_FAILURE_DOMAIN BACKUP_SCOPE BACKUP_ENCRYPTION BACKUP_AGE_RECIPIENT
BACKUP_INTERVAL_MINUTES BACKUP_RETENTION_DAYS BACKUP_RPO_MINUTES BACKUP_RTO_MINUTES
BACKUP_RESTORE_DRILL_DAYS GRAFANA_ORIGIN GRAFANA_CONTACT_POINT_UID GRAFANA_CONTACT_SECRET_FILE
AV_WARNING_AGE_SECONDS MEDIA_AV_MAX_DB_AGE_SECONDS AV_OBSERVATION_MAX_AGE_SECONDS""".split())
PLACEHOLDER = re.compile(r"change[_-]?me|replace[_-]?me|placeholder|\bTODO\b|[<>]|\$\{", re.I)
PG_AUTHORITY_OVERRIDES = {"user", "password", "host", "hostaddr", "port", "dbname", "service", "servicefile", "passfile"}


def issue(issues, key, code):
    # Never include supplied values, paths, exception text or raw document data.
    issues.append({"key": key, "code": code})


def private_text(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as source:
        info = os.fstat(source.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o077 or info.st_size > 65536):
            raise ValueError("unsafe input")
        raw = source.read(65537)
        if len(raw) > 65536:
            raise ValueError("unsafe input")
        return raw.decode("utf-8")


def public_bytes(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > 1024 * 1024:
            raise ValueError("unsafe public input")
        raw = source.read(1024 * 1024 + 1)
        if len(raw) > 1024 * 1024:
            raise ValueError("unsafe public input")
        return raw


def parse_settings(text):
    values, issues = {}, []
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key, separator, value = line.partition("=")
        key, value = key.strip(), value.strip()
        if not separator or key not in KEYS:
            issue(issues, "configuration", "UNKNOWN_OR_MALFORMED_KEY")
            continue
        if key in values:
            issue(issues, key, "DUPLICATE_KEY")
            continue
        if any(ord(char) < 32 or ord(char) == 127 for char in value):
            issue(issues, key, "CONTROL_CHARACTERS_REFUSED")
            continue
        if value.startswith(("'", '"')):
            if len(value) < 2 or value[-1] != value[0]:
                issue(issues, key, "UNBALANCED_QUOTES")
                continue
            value = value[1:-1]
        values[key] = value
    return values, issues


def hostname(value, *, public=False):
    if not value:
        return False
    name = value.rstrip(".").lower()
    if (name == "localhost" or name.endswith((".localhost", ".local", ".test", ".invalid", ".example"))
            or name in {"example.com", "example.net", "example.org"}
            or any(name.endswith("." + domain) for domain in ("example.com", "example.net", "example.org"))):
        return False
    try:
        address = ipaddress.ip_address(name)
        if address.is_loopback or address.is_link_local or address.is_unspecified or address.is_multicast:
            return False
        return address.is_global if public else True
    except ValueError:
        return bool(len(name) <= 253 and "." in name and all(
            re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", part) for part in name.split(".")))


def url(value, schemes, *, origin=False, public=False, credentials=False):
    try:
        parsed = urlsplit(value)
        parsed.port
        if parsed.scheme not in schemes or not hostname(parsed.hostname, public=public):
            return None
        if parsed.fragment or (not credentials and (parsed.username or parsed.password)):
            return None
        if origin and (parsed.path not in {"", "/"} or parsed.query):
            return None
        return parsed
    except (ValueError, TypeError):
        return None


def age_recipient(value):
    # Age X25519 recipient: Bech32 HRP age, 32-byte payload, Bech32 checksum.
    alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
    if not re.fullmatch(r"age1[" + alphabet + r"]{58}", value):
        return False
    data = [alphabet.index(char) for char in value[4:]]
    checksum = 1
    for number in [ord(char) >> 5 for char in "age"] + [0] + [ord(char) & 31 for char in "age"] + data:
        top, checksum = checksum >> 25, ((checksum & 0x1FFFFFF) << 5) ^ number
        for index, generator in enumerate((0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3)):
            if (top >> index) & 1:
                checksum ^= generator
    # 256 bits require 52 groups; the final four padding bits must be zero.
    return checksum == 1 and data[-7] & 15 == 0


def validate_settings(values):
    issues = []
    for key in sorted(KEYS):
        if not values.get(key) or PLACEHOLDER.search(values[key]):
            issue(issues, key, "MISSING_OR_PLACEHOLDER")
    for key, expected in {"ANALYST_ENV": "production", "REGISTRATION_ENABLED": "0", "MEDIA_ENABLED": "1",
                          "PRODUCTION_S3_MANAGED": "1", "PRODUCTION_S3_VERSIONING": "1",
                          "PRODUCTION_S3_PUBLIC_ACCESS_BLOCK": "1", "BACKUP_ENCRYPTION": "age",
                          "BACKUP_FAILURE_DOMAIN": "independent-account"}.items():
        if values.get(key) != expected:
            issue(issues, key, "REQUIRED_POLICY_VALUE")
    for key in ("PUBLIC_ORIGIN", "S3_ENDPOINT_INTERNAL", "S3_UPLOAD_ENDPOINT_PUBLIC", "GRAFANA_ORIGIN"):
        if not url(values.get(key, ""), {"https"}, origin=True, public=True):
            issue(issues, key, "HTTPS_PUBLIC_ORIGIN_REQUIRED")
    peers = values.get("TRUST_PROXY", "").split(",")
    try:
        addresses = [ipaddress.ip_address(peer.strip()) for peer in peers]
        if not 1 <= len(addresses) <= 16 or len(set(addresses)) != len(addresses) or any(
                peer.is_unspecified or peer.is_link_local or peer.is_multicast for peer in addresses):
            raise ValueError()
    except ValueError:
        issue(issues, "TRUST_PROXY", "EXACT_PROXY_IPS_REQUIRED")
    database = url(values.get("DATABASE_URL", ""), {"postgresql", "postgres"}, credentials=True)
    if database:
        parameters = parse_qsl(database.query, keep_blank_values=True)
        options = dict(parameters)
        good = (len(parameters) == len(options) and options.get("sslmode") == "verify-full"
                and not (PG_AUTHORITY_OVERRIDES & {key.casefold() for key in options})
                and bool(database.username) and unquote(database.username).casefold() not in {"postgres", "root", "admin", "analyst_owner"}
                and len(unquote(database.password or "")) >= 20 and len(database.path) > 1)
    else:
        good = False
    if not good:
        issue(issues, "DATABASE_URL", "POSTGRES_RUNTIME_ROLE_AND_VERIFY_FULL_REQUIRED")
    redis = url(values.get("REDIS_URL", ""), {"rediss"}, credentials=True)
    if redis:
        parameters = parse_qsl(redis.query, keep_blank_values=True)
        options = dict(parameters)
        good = (len(parameters) == len(options) and bool(redis.username)
                and unquote(redis.username).casefold() not in {"default", "root", "admin"}
                and len(unquote(redis.password or "")) >= 20 and options.get("ssl_cert_reqs", "required").lower() == "required"
                and options.get("ssl_check_hostname", "true").lower() in {"true", "1"})
    else:
        good = False
    if not good:
        issue(issues, "REDIS_URL", "REDIS_TLS_VERIFICATION_AND_ACL_USER_REQUIRED")
    for key, minimum in (("S3_ACCESS_KEY_ID", 8), ("S3_SECRET_ACCESS_KEY", 32)):
        if len(values.get(key, "")) < minimum:
            issue(issues, key, "CREDENTIAL_NOT_CONFIGURED")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", values.get("MEDIA_RELAY_TOKEN", "")):
        issue(issues, "MEDIA_RELAY_TOKEN", "URLSAFE_43_CHARACTER_SECRET_REQUIRED")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", values.get("S3_REGION", "")):
        issue(issues, "S3_REGION", "REGION_REQUIRED")
    buckets = [values.get(key, "") for key in ("S3_BUCKET_QUARANTINE", "S3_BUCKET_MEDIA")]
    if any(not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", value) for value in buckets) or len(set(buckets)) != 2:
        issue(issues, "S3_BUCKET_MEDIA", "TWO_DISTINCT_PRIVATE_BUCKETS_REQUIRED")
    try:
        destination = urlsplit(values.get("BACKUP_DESTINATION", ""))
        destination_good = (destination.scheme == "s3" and destination.hostname not in buckets
                            and bool(re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", destination.netloc))
                            and not destination.query and not destination.fragment and len(destination.path) > 1)
    except ValueError:
        destination_good = False
    if not destination_good:
        issue(issues, "BACKUP_DESTINATION", "INDEPENDENT_BUCKET_AND_PREFIX_REQUIRED")
    if set(values.get("BACKUP_SCOPE", "").split(",")) != {"postgresql", "s3-versions", "private-config"}:
        issue(issues, "BACKUP_SCOPE", "PG_OBJECT_VERSIONS_AND_PRIVATE_CONFIG_REQUIRED")
    if not age_recipient(values.get("BACKUP_AGE_RECIPIENT", "")):
        issue(issues, "BACKUP_AGE_RECIPIENT", "VALID_AGE_X25519_RECIPIENT_REQUIRED")
    numeric = {}
    for key in ("DB_POOL_MIN", "DB_POOL_MAX", "BACKUP_INTERVAL_MINUTES", "BACKUP_RETENTION_DAYS", "BACKUP_RPO_MINUTES",
                "BACKUP_RTO_MINUTES", "BACKUP_RESTORE_DRILL_DAYS", "AV_WARNING_AGE_SECONDS",
                "MEDIA_AV_MAX_DB_AGE_SECONDS", "AV_OBSERVATION_MAX_AGE_SECONDS"):
        raw = values.get(key, "")
        if not re.fullmatch(r"[1-9][0-9]{0,7}", raw):
            issue(issues, key, "POSITIVE_INTEGER_REQUIRED")
        else:
            numeric[key] = int(raw)
    if not 1 <= numeric.get("DB_POOL_MIN", 0) <= numeric.get("DB_POOL_MAX", 0) <= 100:
        issue(issues, "DB_POOL_MAX", "POOL_LIMITS_INVALID")
    if numeric.get("BACKUP_INTERVAL_MINUTES", math.inf) > numeric.get("BACKUP_RPO_MINUTES", 0):
        issue(issues, "BACKUP_INTERVAL_MINUTES", "INTERVAL_EXCEEDS_RPO")
    if numeric.get("BACKUP_RESTORE_DRILL_DAYS", math.inf) > numeric.get("BACKUP_RETENTION_DAYS", 0):
        issue(issues, "BACKUP_RESTORE_DRILL_DAYS", "DRILL_EXCEEDS_RETENTION")
    if numeric.get("BACKUP_RETENTION_DAYS", 0) * 1440 < 2 * numeric.get("BACKUP_RPO_MINUTES", math.inf):
        issue(issues, "BACKUP_RETENTION_DAYS", "RETENTION_MUST_COVER_TWO_RPO_WINDOWS")
    if not 3600 <= numeric.get("MEDIA_AV_MAX_DB_AGE_SECONDS", 0) <= 604800:
        issue(issues, "MEDIA_AV_MAX_DB_AGE_SECONDS", "MAXIMUM_SEVEN_DAY_AV_POLICY_REQUIRED")
    if not 0 < numeric.get("AV_WARNING_AGE_SECONDS", 0) < numeric.get("MEDIA_AV_MAX_DB_AGE_SECONDS", 0):
        issue(issues, "AV_WARNING_AGE_SECONDS", "WARNING_MUST_PRECEDE_STALE_CUTOFF")
    if not 1 <= numeric.get("AV_OBSERVATION_MAX_AGE_SECONDS", 0) <= 3600:
        issue(issues, "AV_OBSERVATION_MAX_AGE_SECONDS", "OBSERVATION_LIMIT_MUST_BE_AT_MOST_ONE_HOUR")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", values.get("GRAFANA_CONTACT_POINT_UID", "")):
        issue(issues, "GRAFANA_CONTACT_POINT_UID", "CONTACT_POINT_UID_REQUIRED")
    secret_path = Path(values.get("GRAFANA_CONTACT_SECRET_FILE", ""))
    if not secret_path.is_absolute() or ".." in secret_path.parts:
        issue(issues, "GRAFANA_CONTACT_SECRET_FILE", "ABSOLUTE_SECRET_REFERENCE_REQUIRED")
    return issues


def validate_gates(document, root):
    issues = []
    if (not isinstance(document, dict) or type(document.get("schemaVersion")) is not int
            or document.get("schemaVersion") != 1 or not isinstance(document.get("gates"), list)):
        return [{"key": "dependency-gates", "code": "INVALID_GATE_DOCUMENT"}]
    seen = set()
    for gate in document["gates"]:
        if (not isinstance(gate, dict) or not isinstance(gate.get("id"), str)
                or gate["id"] not in GATE_IDS or gate["id"] in seen):
            issue(issues, "dependency-gates", "UNKNOWN_OR_DUPLICATE_GATE")
            continue
        identifier = gate["id"]
        seen.add(identifier)
        if gate.get("requiredForExternalProduction") is not True or gate.get("status") != "closed":
            issue(issues, identifier, "REQUIRED_RELEASE_GATE_OPEN")
            continue
        evidence = gate.get("evidence")
        if not isinstance(evidence, list) or not evidence:
            issue(issues, identifier, "ACCEPTED_HASHED_EVIDENCE_REQUIRED")
            continue
        for item in evidence:
            try:
                relative = Path(item["path"])
                if (relative.is_absolute() or any(part in {"..", ".local", ".git", "secrets"} or part.startswith(".env") for part in relative.parts)
                        or not re.fullmatch(r"[0-9a-f]{64}", item["sha256"])):
                    raise ValueError()
                target = root / relative
                if any(parent.is_symlink() for parent in [target, *target.parents]) or not target.resolve().is_relative_to(root.resolve()):
                    raise ValueError()
                raw = public_bytes(target)
                if hashlib.sha256(raw).hexdigest() != item["sha256"]:
                    raise ValueError()
                proof = json.loads(raw)
                if proof.get("accepted") is not True or proof.get("gateId") != identifier:
                    raise ValueError()
            except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
                issue(issues, identifier, "ACCEPTED_HASHED_EVIDENCE_REQUIRED")
    if seen != GATE_IDS:
        issue(issues, "dependency-gates", "REQUIRED_GATES_MISSING")
    return issues


def timestamp(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.utcoffset() is None:
        raise ValueError()
    return parsed.timestamp()


def validate_av_observation(document, values, *, now=None):
    issues = []
    try:
        if not isinstance(document, dict) or set(document) != {"schemaVersion", "observedAtUTC", "databaseCreatedAtUTC", "databaseVersion", "scannerAvailable"}:
            raise ValueError()
        if type(document["schemaVersion"]) is not int or document["schemaVersion"] != 1 or type(document["scannerAvailable"]) is not bool:
            raise ValueError()
        if not document["scannerAvailable"]:
            return [{"key": "av-observation", "code": "SCANNER_UNAVAILABLE"}]
        if type(document["databaseVersion"]) is not int or document["databaseVersion"] <= 0:
            raise ValueError()
        current = datetime.now(timezone.utc).timestamp() if now is None else now
        observed, created = timestamp(document["observedAtUTC"]), timestamp(document["databaseCreatedAtUTC"])
        if not 0 <= current - observed <= int(values["AV_OBSERVATION_MAX_AGE_SECONDS"]):
            issue(issues, "av-observation", "OBSERVATION_STALE_OR_FUTURE")
        if created > observed + 3600:
            issue(issues, "av-observation", "DATABASE_TIMESTAMP_IN_FUTURE")
        age = current - created
        if age > int(values["MEDIA_AV_MAX_DB_AGE_SECONDS"]):
            issue(issues, "av-observation", "DATABASE_STALE")
        elif age >= int(values["AV_WARNING_AGE_SECONDS"]):
            issue(issues, "av-observation", "DATABASE_AGE_WARNING")
    except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
        issue(issues, "av-observation", "INVALID_OBSERVATION")
    return issues


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", required=True, type=Path)
    parser.add_argument("--gates-file", type=Path, default=ROOT / "configs/production/dependency-gates.json")
    parser.add_argument("--av-observation", type=Path, help="Optional private, offline operator VERSION observation; never contacts clamd")
    args = parser.parse_args(argv)
    try:
        values, issues = parse_settings(private_text(args.env_file))
        issues.extend(validate_settings(values))
    except (OSError, ValueError, UnicodeError):
        values, issues = {}, [{"key": "configuration", "code": "PRIVATE_REGULAR_INPUT_REQUIRED"}]
    try:
        document = json.loads(public_bytes(args.gates_file))
        issues.extend(validate_gates(document, ROOT))
    except (OSError, ValueError, TypeError, RecursionError):
        issue(issues, "dependency-gates", "GATE_DOCUMENT_UNREADABLE")
    if args.av_observation:
        try:
            issues.extend(validate_av_observation(json.loads(private_text(args.av_observation)), values))
        except (OSError, ValueError, UnicodeError, RecursionError):
            issue(issues, "av-observation", "PRIVATE_REGULAR_INPUT_REQUIRED")
    report = {"schemaVersion": 1, "scope": "offline-static-configuration", "status": "BLOCKED" if issues else "CONFIGURATION_CHECKS_PASSED",
              "productionReady": False, "networkChecksPerformed": False, "runtimeChanged": False,
              "backupOrRestorePerformed": False, "alertDeliveryVerified": False,
              "avObservationChecked": args.av_observation is not None, "issues": issues,
              "notVerified": ["public DNS and TLS deployment", "actual DB/Redis TLS and runtime privileges", "S3 policies/versioning and service support",
                              "off-host encrypted backup, schedule and measured recovery", "Grafana contact provisioning and notification delivery",
                              "identity provisioning policy and external IdP", "dependency gate evidence semantics"]}
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 1 if issues else 0


if __name__ == "__main__":
    sys.exit(main())

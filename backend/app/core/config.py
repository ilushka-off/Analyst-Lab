from __future__ import annotations

from dataclasses import dataclass, field
import ipaddress
import os
import re
from pathlib import Path
from urllib.parse import urlsplit

BACKEND_ROOT = Path(__file__).resolve().parents[2]


@dataclass(frozen=True)
class Settings:
    database_url: str = field(repr=False)
    redis_url: str = field(repr=False)
    public_origin: str = "http://localhost:8080"
    trust_proxy: str = ""
    registration_enabled: bool = True
    deployment_profile: str = "full"
    catalog_path: Path = BACKEND_ROOT / "data" / "catalog.json"
    redis_prefix: str = "analyst:catalog:v1:"
    pool_min_size: int = 1
    pool_max_size: int = 10
    database_timeout_ms: int = 15000
    request_timeout_seconds: float = 30
    body_timeout_seconds: float = 15
    cache_ttl_seconds: int = 600
    cache_max_entries: int = 384

    def __post_init__(self):
        value = urlsplit(self.public_origin)
        if value.scheme not in {"http", "https"} or not value.hostname or value.username or value.password or value.path not in {"", "/"} or value.query or value.fragment:
            raise ValueError("PUBLIC_ORIGIN must be an http(s) origin")
        object.__setattr__(self, "public_origin", self.public_origin.rstrip("/"))
        if not self.database_url.startswith(("postgresql://", "postgres://")):
            raise ValueError("DATABASE_URL must reference PostgreSQL")
        if not self.redis_url.startswith(("redis://", "rediss://")):
            raise ValueError("REDIS_URL must reference Redis")
        for peer in filter(None, map(str.strip, self.trust_proxy.split(","))):
            if peer != "loopback":
                ipaddress.ip_address(peer)
        if self.deployment_profile not in {"full", "pilot", "public"}:
            raise ValueError("ANALYST_DEPLOYMENT_PROFILE must be full, pilot or public")
        if self.deployment_profile in {"pilot", "public"} and self.registration_enabled:
            raise ValueError("The reduced deployment requires REGISTRATION_ENABLED=0")
        if self.deployment_profile == "pilot":
            if value.scheme != "http" or value.hostname not in {"127.0.0.1", "localhost", "::1"}:
                raise ValueError("The SSH-only pilot requires an HTTP loopback PUBLIC_ORIGIN")
        if self.deployment_profile == "public":
            hostname = value.hostname
            # A canonical ASCII DNS origin keeps browser Origin and cookie scope
            # unambiguous. Local QA may use a DNS override and a nondefault TLS port.
            dns_name = re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?", hostname)
            port = value.port
            canonical = "https://" + hostname + (":" + str(port) if port not in {None, 443} else "")
            if (value.scheme != "https" or len(hostname) > 253 or not dns_name
                    or hostname.endswith((".localhost", ".local", ".internal", ".invalid"))
                    or (port is not None and not 1 <= port <= 65535)
                    or self.public_origin != canonical):
                raise ValueError("The public deployment requires a canonical HTTPS DNS PUBLIC_ORIGIN")
        if type(self.registration_enabled) is not bool:
            raise ValueError("REGISTRATION_ENABLED must be 0 or 1")
        if not 1 <= self.pool_min_size <= self.pool_max_size <= 100:
            raise ValueError("Invalid database pool size")

    @classmethod
    def from_env(cls):
        registration = os.environ.get("REGISTRATION_ENABLED", "1")
        if registration not in {"0", "1"}:
            raise ValueError("REGISTRATION_ENABLED must be 0 or 1")
        return cls(
            database_url=os.environ.get("DATABASE_URL", ""),
            redis_url=os.environ.get("REDIS_URL", ""),
            public_origin=os.environ.get("PUBLIC_ORIGIN", "http://localhost:8080"),
            trust_proxy=os.environ.get("TRUST_PROXY", ""),
            registration_enabled=registration == "1",
            deployment_profile=os.environ.get("ANALYST_DEPLOYMENT_PROFILE", "full"),
            catalog_path=Path(os.environ.get("CATALOG_PATH", str(BACKEND_ROOT / "data" / "catalog.json"))),
            pool_min_size=int(os.environ.get("DB_POOL_MIN", "1")),
            pool_max_size=int(os.environ.get("DB_POOL_MAX", "10")),
        )

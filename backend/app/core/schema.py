"""Ordered, checksummed SQL migrations shared by startup and explicit upgrades."""
from __future__ import annotations

import hashlib
from pathlib import Path
import re

DIRECTORY = Path(__file__).resolve().parents[2] / "migrations"


def migrations():
    paths = sorted(path for path in DIRECTORY.glob("*.sql")
                   if re.fullmatch(r"\d{3}_[a-z0-9_]+", path.stem))
    if not paths or paths[0].stem != "001_initial":
        raise RuntimeError("The application migration sequence is missing")
    return [(path.stem, hashlib.sha256(path.read_bytes()).hexdigest(), path)
            for path in paths]


def expected_versions():
    return [{"version": version, "checksum": checksum}
            for version, checksum, _ in migrations()]

"""Apply only missing, ordered migrations; never initialize or reset user data."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import psycopg
from psycopg import sql
from app.core.schema import migrations


def upgrade(url, schema="public"):
    if not re.fullmatch(r"[a-z_][a-z0-9_]{0,62}", schema):
        raise ValueError("Invalid schema")
    available = migrations()
    expected = [(version, checksum) for version, checksum, _ in available]
    applied = []
    with psycopg.connect(url) as conn:
        conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,0))",
                     ("analyst-lab-migration:" + schema,))
        conn.execute(sql.SQL("SET LOCAL search_path TO {}, pg_catalog").format(sql.Identifier(schema)))
        rows = conn.execute("SELECT version,checksum FROM schema_migrations ORDER BY version").fetchall()
        if not rows or rows != expected[:len(rows)]:
            raise RuntimeError("Existing migration history differs; no upgrade applied")
        for version, checksum, path in available[len(rows):]:
            conn.execute(path.read_text())
            conn.execute("INSERT INTO schema_migrations(version,checksum,applied_at) VALUES(%s,%s,%s)",
                         (version, checksum, int(time.time() * 1000)))
            applied.append(version)
    return applied


def main():
    from installation import load_installation, apply_profile_environment
    profile = load_installation()
    if profile: apply_profile_environment(profile)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database-url", default=os.environ.get("MIGRATION_DATABASE_URL"))
    args = parser.parse_args()
    local_settings = None
    if not args.database_url:
        from local_services import load_services
        local_settings = load_services()
        args.database_url = local_settings["migration_database_url"]
    applied = upgrade(args.database_url)
    if local_settings is not None:
        from local_services import grant_runtime
        grant_runtime(local_settings)
    print("Applied: " + (", ".join(applied) if applied else "already current"))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        raise SystemExit("Database upgrade refused: " + type(error).__name__) from None

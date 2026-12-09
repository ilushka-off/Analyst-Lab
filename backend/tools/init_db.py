"""Initialize an empty PostgreSQL database without changing existing data."""
from __future__ import annotations

import argparse
import hashlib
import os
from pathlib import Path
import sys
import time

import psycopg

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from app.core.schema import migrations

SCHEMA=Path(__file__).resolve().parents[1]/"migrations"/"001_initial.sql"


def initialize(url):
    available=migrations()
    expected=[(version,checksum) for version,checksum,_ in available]
    with psycopg.connect(url) as conn:
        conn.execute("SELECT pg_advisory_xact_lock(hashtextextended('analyst-lab-migration:public',0))")
        tables={r[0] for r in conn.execute("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")}
        if tables:
            if "schema_migrations" not in tables or conn.execute("SELECT version,checksum FROM schema_migrations ORDER BY version").fetchall()!=expected:
                raise RuntimeError("Existing database has an unknown schema; nothing overwritten")
            return "already_initialized"
        conn.execute("CREATE TABLE schema_migrations(version TEXT PRIMARY KEY,checksum TEXT NOT NULL,applied_at BIGINT NOT NULL)")
        conn.execute("CREATE TABLE data_migrations(source_id TEXT PRIMARY KEY,source_sha256 TEXT NOT NULL,manifest_json TEXT NOT NULL,imported_at BIGINT NOT NULL)")
        for version,checksum,path in available:
            conn.execute(path.read_text())
            conn.execute("INSERT INTO schema_migrations VALUES(%s,%s,%s)",(version,checksum,int(time.time()*1000)))
    return "initialized"


if __name__=="__main__":
    from installation import load_installation, apply_profile_environment
    profile = load_installation()
    if profile: apply_profile_environment(profile)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database-url",default=os.environ.get("MIGRATION_DATABASE_URL"))
    args=parser.parse_args()
    if not args.database_url:
        from local_services import load_services
        args.database_url = load_services()["migration_database_url"]
    try:
        print(initialize(args.database_url))
    except Exception as error:
        raise SystemExit("Initialization refused: "+type(error).__name__) from None

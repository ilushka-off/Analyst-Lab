"""Create the first PostgreSQL administrator; never reset an existing account."""
from __future__ import annotations

import argparse
import getpass
import os
from pathlib import Path
import sys
import time
import uuid

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import psycopg
from app.accounts.service import hash_password,normalize_email,normalize_name
from tools.local_services import load_services


def resolve_database_url(explicit=None):
    return explicit or os.environ.get("MIGRATION_DATABASE_URL") or os.environ.get("DATABASE_URL") or load_services()["migration_database_url"]


def main():
    from installation import load_installation, apply_profile_environment
    profile = load_installation()
    if profile: apply_profile_environment(profile)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database-url")
    parser.add_argument("--email",required=True)
    parser.add_argument("--name",required=True)
    args=parser.parse_args()
    args.database_url=resolve_database_url(args.database_url)
    if not args.database_url:
        parser.error("DATABASE_URL or MIGRATION_DATABASE_URL is required")
    email,name=normalize_email(args.email),normalize_name(args.name)
    password=getpass.getpass("New administrator password: ")
    if password!=getpass.getpass("Repeat password: "):
        raise SystemExit("Passwords differ; no account created")
    hashed=hash_password(password)
    del password
    now=int(time.time()*1000)
    with psycopg.connect(args.database_url) as conn:
        conn.execute("SELECT pg_advisory_xact_lock(619293001)")
        if conn.execute("SELECT 1 FROM account_users WHERE email=%s",(email,)).fetchone():
            raise SystemExit("Account already exists; password and role were not changed")
        conn.execute("INSERT INTO account_users(id,email,password_hash,name,role,auth_version,created_at,updated_at) VALUES(%s,%s,%s,%s,'admin',0,%s,%s)",
                     (str(uuid.uuid4()),email,hashed,name,now,now))
    print("Administrator created")


if __name__=="__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as error:
        raise SystemExit("Account creation failed: "+type(error).__name__) from None

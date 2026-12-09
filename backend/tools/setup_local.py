"""Explicit first-time native localhost setup, with optional read-only SQLite import."""
from __future__ import annotations

import argparse
from pathlib import Path
import time

from local_services import ROOT,create_services,ensure_running,ensure_databases,grant_runtime


def main():
    from installation import load_installation, apply_profile_environment
    profile = load_installation()
    if profile: apply_profile_environment(profile)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--import-sqlite",type=Path)
    parser.add_argument("--initialize-empty",action="store_true")
    args=parser.parse_args()
    if args.import_sqlite and args.initialize_empty:
        parser.error("Choose an import or an empty database")
    if not args.import_sqlite and not args.initialize_empty:
        parser.error("Choose --import-sqlite PATH or --initialize-empty explicitly")
    settings=create_services()
    ensure_running(settings)
    ensure_databases(settings)
    if args.import_sqlite:
        from migrate_sqlite import snapshot_source,migrate_snapshot,write_report
        folder=ROOT/".local/backups";folder.mkdir(parents=True,exist_ok=True)
        stamp=time.strftime("%Y%m%dT%H%M%SZ",time.gmtime())
        backup=snapshot_source(args.import_sqlite,folder/f"sqlite-before-postgres-{stamp}.sqlite")
        report=migrate_snapshot(backup,settings["migration_database_url"])
        write_report(folder/f"postgres-import-{stamp}.json",report)
        from upgrade_db import upgrade
        upgrade(settings["migration_database_url"])
        print("SQLite snapshot and PostgreSQL import verified")
    else:
        from init_db import initialize
        print(initialize(settings["migration_database_url"]))
    grant_runtime(settings)
    print("Local PostgreSQL and Redis ready; private credentials saved in .local/services.json")


if __name__=="__main__":
    try:
        main()
    except Exception as error:
        raise SystemExit("Local setup refused: "+type(error).__name__) from None

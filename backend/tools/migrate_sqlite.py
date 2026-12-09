"""One-off, fail-closed SQLite → PostgreSQL migration; no backend runtime choice.

The source is opened read-only and copied with SQLite's backup API (including
committed WAL records). PostgreSQL changes are atomic; an existing populated
target is accepted only as an exact, previously completed import of this data.
No password, session token hash, JSON payload or primary key is printed.
"""
from __future__ import annotations

import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import uuid

VERSION = "001_initial"
SCHEMA_FILE = Path(__file__).resolve().parents[1] / "migrations" / "001_initial.sql"
TABLES = {
    "account_users": ("id email password_hash name role auth_version created_at updated_at", "auth_version created_at updated_at"),
    "account_sessions": ("token_hash user_id user_version created_at expires_at", "user_version created_at expires_at"),
    "account_rate_limits": ("id hits expires_at", "hits expires_at"),
    "learning_lessons": ("id owner_id title body video_url published created_at updated_at last_mutation_id", "published created_at updated_at"),
    "learning_homework": ("id lesson_id title description lab domain_id level minutes exercise_id position created_at updated_at", "minutes position created_at updated_at"),
    "interview_sessions": ("id config_json state_json assessment_json mutation_log_json candidate_hash observer_hash revision last_mutation_id created_at expires_at report_expires_at updated_at candidate_seen_at observer_seen_at owner_user_id teacher_user_id homework_id practice_key", "revision created_at expires_at report_expires_at updated_at candidate_seen_at observer_seen_at"),
    "interview_history": ("id session_id stage_id attempt reason snapshot_json created_at expires_at history_order", "attempt created_at expires_at history_order"),
    "live_rooms": ("id lab task_json state_json candidate_hash observer_hash revision last_mutation_id created_at expires_at updated_at candidate_seen_at observer_seen_at", "revision created_at expires_at updated_at candidate_seen_at observer_seen_at"),
    "live_room_limits": ("id hits expires_at", "hits expires_at"),
}
SOURCE_METADATA = {"_cf_METADATA", "backend_migrations", "d1_migrations"}
TARGET_METADATA = {"schema_migrations", "data_migrations"}


class MigrationError(Exception):
    """Safe user-facing error containing no row contents or connection secrets."""


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def sha256(value):
    return hashlib.sha256(value).hexdigest()


def table_columns(table):
    return TABLES[table][0].split()


def sqlite_readonly(path):
    connection = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)
    connection.execute("PRAGMA query_only=ON")
    connection.execute("PRAGMA busy_timeout=10000")
    return connection


def snapshot_source(source, destination, timeout=60):
    source, destination = Path(source).resolve(), Path(destination).resolve()
    if source == destination or destination.exists():
        raise MigrationError("Backup destination already exists or equals the source; nothing overwritten.")
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = destination.parent / ("." + destination.name + "." + uuid.uuid4().hex + ".tmp")
    fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(fd)
    started = time.monotonic()

    def progress(_status, _remaining, _total):
        if time.monotonic() - started > timeout:
            raise MigrationError("Consistent SQLite snapshot timed out; no target data changed.")

    try:
        with closing(sqlite_readonly(source)) as original, closing(sqlite3.connect(temporary)) as backup:
            original.backup(backup, pages=256, progress=progress, sleep=0.1)
            if backup.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise MigrationError("SQLite integrity check failed; no target data changed.")
            if backup.execute("PRAGMA foreign_key_check").fetchone():
                raise MigrationError("SQLite foreign-key check failed; no target data changed.")
        # A standalone, closed backup contains all committed source WAL data.
        with closing(sqlite3.connect(temporary)) as backup:
            backup.execute("PRAGMA journal_mode=DELETE")
        with temporary.open("rb") as handle:
            os.fsync(handle.fileno())
        os.link(temporary, destination)  # Atomic no-replace: unlike os.replace.
        os.chmod(destination, 0o600)
        return destination
    finally:
        temporary.unlink(missing_ok=True)


def validate_source(connection):
    tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
    if not set(TABLES) <= tables or tables - set(TABLES) - SOURCE_METADATA:
        raise MigrationError("SQLite has missing application tables or unknown tables; update the migration explicitly.")
    for table in TABLES:
        info = connection.execute(f'PRAGMA table_info("{table}")').fetchall()
        expected = set(table_columns(table)) - ({"history_order"} if table == "interview_history" else set())
        if {row[1] for row in info} != expected:
            raise MigrationError(f"SQLite column mismatch in {table}; no data changed.")
        if [row[1] for row in info if row[5]] != [table_columns(table)[0]]:
            raise MigrationError(f"SQLite primary-key mismatch in {table}; no data changed.")
    return sorted(tables - set(TABLES))


def sqlite_rows(connection, table):
    names = ",".join('rowid AS history_order' if name == "history_order" else '"' + name + '"' for name in table_columns(table))
    yield from connection.execute(f'SELECT {names} FROM "{table}"')


def table_manifest(table, rows):
    columns = table_columns(table)
    integers = set(TABLES[table][1].split())
    checksums = []
    for row in rows:
        if len(row) != len(columns):
            raise MigrationError(f"Unexpected row shape in {table}.")
        cells = []
        for column, value in zip(columns, row):
            if value is None:
                cells.append(["null"])
            elif column in integers:
                if type(value) is not int or not -(2**63) <= value < 2**63:
                    raise MigrationError(f"Non-BIGINT value in {table}.{column}; nothing truncated.")
                cells.append(["integer", str(value)])
            elif type(value) is str and "\0" not in value:
                cells.append(["text", value])
            else:
                raise MigrationError(f"Unsupported text value in {table}.{column}; nothing converted.")
        # Hash the key as well: account_sessions PK is a credential hash.
        checksums.append({"key_sha256": sha256(canonical(cells[0])), "row_sha256": sha256(canonical(cells))})
    checksums.sort(key=lambda item: item["key_sha256"])
    if len({item["key_sha256"] for item in checksums}) != len(checksums):
        raise MigrationError(f"Duplicate row key in {table}.")
    return {"columns": columns, "rows": len(checksums), "sha256": sha256(canonical([columns, checksums])), "row_checksums": checksums}


def source_manifest(connection):
    return {table: table_manifest(table, sqlite_rows(connection, table)) for table in TABLES}


def postgres_rows(connection, sql, schema, table):
    statement = sql.SQL("SELECT {} FROM {}.{}").format(
        sql.SQL(",").join(map(sql.Identifier, table_columns(table))), sql.Identifier(schema), sql.Identifier(table)
    )
    with connection.cursor() as cursor:
        cursor.execute(statement)
        while rows := cursor.fetchmany(1000):
            yield from rows


def target_manifest(connection, sql, schema):
    return {table: table_manifest(table, postgres_rows(connection, sql, schema, table)) for table in TABLES}


def assert_target_shape(connection, schema):
    expected_tables = set(TABLES) | TARGET_METADATA
    rows = connection.execute("SELECT table_name FROM information_schema.tables WHERE table_schema=%s AND table_type='BASE TABLE'", (schema,)).fetchall()
    if {row[0] for row in rows} != expected_tables:
        raise MigrationError("PostgreSQL target has an unexpected schema; nothing overwritten.")
    for table in TABLES:
        columns = connection.execute(
            "SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=%s AND table_name=%s", (schema, table)
        ).fetchall()
        integers = set(TABLES[table][1].split())
        expected = {name: "bigint" if name in integers else "text" for name in table_columns(table)}
        if dict(columns) != expected:
            raise MigrationError(f"PostgreSQL column mismatch in {table}; nothing overwritten.")


def migrate_snapshot(snapshot, database_url, schema="public"):
    if not re.fullmatch(r"[a-z_][a-z0-9_]{0,62}", schema):
        raise MigrationError("Invalid PostgreSQL schema identifier.")
    # Optional migration dependency, not a decision about the backend language.
    try:
        import psycopg
        from psycopg import sql
    except ImportError as error:
        raise MigrationError("Migration requires psycopg 3; no framework or backend runtime is installed by this tool.") from error
    ddl = SCHEMA_FILE.read_bytes()
    ddl_checksum = sha256(ddl)
    with closing(sqlite_readonly(snapshot)) as source:
        excluded_metadata = validate_source(source)
        expected = source_manifest(source)
        source_id = sha256(canonical(expected))
        report = {"status": "imported", "schema_version": VERSION, "schema_sha256": ddl_checksum,
                  "source_id": source_id, "snapshot_sha256": sha256(Path(snapshot).read_bytes()),
                  "excluded_source_metadata_tables": excluded_metadata, "tables": expected}
        try:
            # One transaction covers DDL, every row, verification, and ledgers.
            with psycopg.connect(database_url, autocommit=False, connect_timeout=10) as target:
                target.execute("SET LOCAL lock_timeout='10s'")
                target.execute("SET LOCAL statement_timeout='5min'")
                target.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,0))", ("analyst-lab-migration:" + schema,))
                target.execute(sql.SQL("CREATE SCHEMA IF NOT EXISTS {}").format(sql.Identifier(schema)))
                target.execute(sql.SQL("SET LOCAL search_path TO {}, pg_catalog").format(sql.Identifier(schema)))
                existing = target.execute("SELECT table_name FROM information_schema.tables WHERE table_schema=%s AND table_type='BASE TABLE'", (schema,)).fetchall()
                if not existing:
                    target.execute(ddl.decode("utf-8"))
                    target.execute("CREATE TABLE schema_migrations(version TEXT PRIMARY KEY,checksum TEXT NOT NULL,applied_at BIGINT NOT NULL)")
                    target.execute("CREATE TABLE data_migrations(source_id TEXT PRIMARY KEY,source_sha256 TEXT NOT NULL,manifest_json TEXT NOT NULL,imported_at BIGINT NOT NULL)")
                    target.execute("INSERT INTO schema_migrations VALUES(%s,%s,%s)", (VERSION, ddl_checksum, int(time.time() * 1000)))
                assert_target_shape(target, schema)
                # Freeze target writes across all table reads and verification.
                # This does not substitute for stopping the old SQLite writer at
                # final cutover, but prevents a racing new API from being mixed
                # into an import or an exact-rerun verification.
                locked = [sql.Identifier(schema, table) for table in sorted(set(TABLES) | TARGET_METADATA)]
                target.execute(sql.SQL("LOCK TABLE {} IN SHARE ROW EXCLUSIVE MODE").format(sql.SQL(",").join(locked)))
                versions = target.execute("SELECT version,checksum FROM schema_migrations ORDER BY version").fetchall()
                if versions != [(VERSION, ddl_checksum)]:
                    raise MigrationError("PostgreSQL migration history/checksum mismatch; nothing overwritten.")
                current = target_manifest(target, sql, schema)
                imported = target.execute("SELECT source_id FROM data_migrations").fetchall()
                if imported or any(table["rows"] for table in current.values()):
                    if imported == [(source_id,)] and current == expected:
                        report["status"] = "already_imported"
                        return report
                    raise MigrationError("PostgreSQL target already contains different data or import history; use a new empty target.")
                for table in TABLES:
                    statement = sql.SQL("COPY {}.{} ({}) FROM STDIN").format(
                        sql.Identifier(schema), sql.Identifier(table), sql.SQL(",").join(map(sql.Identifier, table_columns(table)))
                    )
                    with target.cursor().copy(statement) as copy:
                        for row in sqlite_rows(source, table):
                            copy.write_row(row)
                if target_manifest(target, sql, schema) != expected:
                    raise MigrationError("PostgreSQL row counts/checksums differ; the entire import was rolled back.")
                # RESTART is transactional; newly created rows must sort after
                # imported SQLite rowids even when timestamps are equal.
                last_order = target.execute("SELECT MAX(history_order) FROM interview_history").fetchone()[0]
                next_order = max(last_order or 0, 0) + 1
                if next_order >= 2**63:
                    raise MigrationError("History ordering has reached the BIGINT limit; no import committed.")
                target.execute(sql.SQL("ALTER TABLE interview_history ALTER COLUMN history_order RESTART WITH {}").format(sql.Literal(next_order)))
                target.execute("INSERT INTO data_migrations VALUES(%s,%s,%s,%s)",
                               (source_id, report["snapshot_sha256"], canonical(expected).decode("utf-8"), int(time.time() * 1000)))
            return report  # Connection context committed successfully.
        except MigrationError:
            raise
        except psycopg.Error as error:
            # Server diagnostics can include failing rows/password hashes: hide them.
            raise MigrationError(f"PostgreSQL rejected the transaction (SQLSTATE {error.sqlstate or 'connection'}); no partial import committed.") from error


def write_report(destination, report):
    destination = Path(destination).resolve()
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
        handle.write("\n")


def main(argv=None):
    from installation import load_installation, apply_profile_environment
    profile = load_installation()
    if profile: apply_profile_environment(profile)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path, help="Existing SQLite file; read-only")
    parser.add_argument("--database-url", default=os.environ.get("DATABASE_URL"), help="PostgreSQL URL; prefer DATABASE_URL to avoid shell history")
    parser.add_argument("--schema", default="public")
    parser.add_argument("--backup", type=Path, help="New standalone SQLite backup; never overwritten")
    parser.add_argument("--report", type=Path, help="New JSON report; hashes and counts only")
    args = parser.parse_args(argv)
    if not args.database_url:
        from local_services import load_services
        args.database_url = load_services()["migration_database_url"]
    tag = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()) + "-" + uuid.uuid4().hex[:8]
    backup = args.backup or Path(".local/backups") / ("analyst-" + tag + ".sqlite")
    report_path = args.report or Path(".local/backups") / ("analyst-" + tag + "-report.json")
    if report_path.resolve() == backup.resolve():
        parser.error("Backup and report destinations must differ")
    # Refuse report collisions before committing a migration.
    if report_path.exists():
        parser.error("Report destination already exists; choose a new path")
    try:
        snapshot = snapshot_source(args.source, backup)
        report = migrate_snapshot(snapshot, args.database_url, args.schema)
        report["snapshot_path"] = str(snapshot)
        try:
            write_report(report_path, report)
        except OSError:
            print("PostgreSQL import committed or was verified, but the report file could not be written. The snapshot and database migration ledger are preserved; rerun against the same source to verify.", file=sys.stderr)
            return 1
        print(json.dumps({"status": report["status"], "tables": {name: value["rows"] for name, value in report["tables"].items()}, "report": str(report_path)}, sort_keys=True))
        return 0
    except (MigrationError, sqlite3.Error, OSError) as error:
        # SQLite/OSError may mention paths, but never include database row values.
        print(str(error) if isinstance(error, MigrationError) else "Migration failed while accessing local files; the source was not modified.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

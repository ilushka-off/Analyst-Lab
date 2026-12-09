"""Acceptance against an explicitly supplied local PostgreSQL test database.

Each test owns an isolated random schema; public/application data is not touched.
Set TEST_DATABASE_URL only after the parent task has started its local PG service.
"""
from contextlib import closing
import json
import os
import unittest
from unittest import mock
import uuid

try:
    from . import test_migrate_sqlite as fixture
except ImportError:
    import test_migrate_sqlite as fixture

migration = fixture.migration


class PostgreSQLImportAcceptance(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.url = os.environ.get("TEST_DATABASE_URL")
        if not cls.url:
            raise unittest.SkipTest("TEST_DATABASE_URL is required for real local PostgreSQL acceptance")
        import psycopg
        from psycopg import sql
        from psycopg.conninfo import conninfo_to_dict
        info = conninfo_to_dict(cls.url)
        host = info.get("host", "")
        if host not in {"localhost", "127.0.0.1", "::1"} and not host.startswith("/"):
            raise RuntimeError("PostgreSQL acceptance is restricted to localhost or a local Unix socket")
        cls.psycopg, cls.sql = psycopg, sql

    def setUp(self):
        fixture.MigrationPreflight.setUp(self)
        self.schema = "qa_migration_" + uuid.uuid4().hex
        self.addCleanup(self.drop_schema)

    snapshot = fixture.MigrationPreflight.snapshot

    def drop_schema(self):
        with self.psycopg.connect(self.url, autocommit=True) as connection:
            connection.execute(self.sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(self.sql.Identifier(self.schema)))

    def target(self):
        connection = self.psycopg.connect(self.url)
        connection.execute(self.sql.SQL("SET search_path TO {}, pg_catalog").format(self.sql.Identifier(self.schema)))
        return connection

    def import_snapshot(self):
        snapshot = self.snapshot()
        return snapshot, migration.migrate_snapshot(snapshot, self.url, self.schema)

    def test_import_preserves_credentials_progress_types_and_history_order(self):
        _snapshot, report = self.import_snapshot()
        self.assertEqual(report["status"], "imported")
        self.assertEqual(sum(value["rows"] for value in report["tables"].values()), 10)
        with self.target() as connection:
            self.assertEqual(connection.execute("SELECT password_hash,auth_version FROM account_users").fetchone(), (self.password_hash, 9))
            self.assertEqual(connection.execute("SELECT token_hash,expires_at FROM account_sessions").fetchone(), (self.token_hash, self.timestamp + 604800000))
            self.assertEqual(connection.execute("SELECT state_json,revision,owner_user_id,homework_id FROM interview_sessions").fetchone(), (self.payload, 27, "user", "homework"))
            self.assertEqual(connection.execute("SELECT id,history_order FROM interview_history ORDER BY created_at DESC,history_order DESC").fetchall(), [("a-second", 2), ("z-first", 1)])
            self.assertEqual(connection.execute("SELECT data_type FROM information_schema.columns WHERE table_schema=%s AND table_name='account_sessions' AND column_name='expires_at'", (self.schema,)).fetchone()[0], "bigint")
            order = connection.execute("INSERT INTO interview_history(id,session_id,stage_id,attempt,reason,snapshot_json,created_at,expires_at) VALUES('new','interview','stage',5,'checkpoint','{}',%s,%s) RETURNING history_order", (self.timestamp, self.timestamp + 86400000)).fetchone()[0]
            self.assertEqual(order, 3, "new history must sort after imported SQLite rowids")
        encoded = json.dumps(report)
        self.assertNotIn(self.password_hash, encoded)
        self.assertNotIn(self.token_hash, encoded)

    def test_exact_rerun_is_verified_without_duplicate_rows(self):
        snapshot, first = self.import_snapshot()
        second = migration.migrate_snapshot(snapshot, self.url, self.schema)
        self.assertEqual(second["status"], "already_imported")
        self.assertEqual(second["tables"], first["tables"])
        with self.target() as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM data_migrations").fetchone()[0], 1)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM account_users").fetchone()[0], 1)

    def test_new_postgres_progress_prevents_reimport_of_old_sqlite(self):
        snapshot, _ = self.import_snapshot()
        with self.target() as connection:
            connection.execute("UPDATE interview_sessions SET state_json='new confirmed progress',revision=28")
        with self.assertRaisesRegex(migration.MigrationError, "different data"):
            migration.migrate_snapshot(snapshot, self.url, self.schema)
        with self.target() as connection:
            self.assertEqual(connection.execute("SELECT state_json,revision FROM interview_sessions").fetchone(), ("new confirmed progress", 28))

    def test_changed_source_is_not_merged_into_an_existing_target(self):
        self.import_snapshot()
        self.connection.execute("UPDATE interview_sessions SET revision=28")
        self.connection.commit()
        changed = migration.snapshot_source(self.source, self.directory / "changed.sqlite")
        with self.assertRaisesRegex(migration.MigrationError, "different data"):
            migration.migrate_snapshot(changed, self.url, self.schema)
        with self.target() as connection:
            self.assertEqual(connection.execute("SELECT revision FROM interview_sessions").fetchone()[0], 27)

    def test_verification_failure_rolls_back_ddl_rows_and_ledgers(self):
        snapshot = self.snapshot()
        real_manifest = migration.target_manifest
        calls = 0

        def verify(connection, sql, schema):
            nonlocal calls
            calls += 1
            result = real_manifest(connection, sql, schema)
            if calls == 2:
                # Inject a checksum failure after all real PostgreSQL COPYs.
                raise migration.MigrationError("Injected verification failure")
            return result

        with mock.patch.object(migration, "target_manifest", side_effect=verify):
            with self.assertRaisesRegex(migration.MigrationError, "Injected verification"):
                migration.migrate_snapshot(snapshot, self.url, self.schema)
        self.assertEqual(calls, 2)
        with self.psycopg.connect(self.url) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name=%s", (self.schema,)).fetchone()[0], 0)
        with closing(migration.sqlite_readonly(snapshot)) as copy:
            self.assertEqual(copy.execute("SELECT state_json FROM interview_sessions").fetchone()[0], self.payload)

    def test_changed_schema_checksum_is_rejected(self):
        snapshot, _ = self.import_snapshot()
        with self.target() as connection:
            connection.execute("UPDATE schema_migrations SET checksum='tampered'")
        with self.assertRaisesRegex(migration.MigrationError, "history/checksum"):
            migration.migrate_snapshot(snapshot, self.url, self.schema)
        with self.target() as connection:
            self.assertEqual(connection.execute("SELECT revision FROM interview_sessions").fetchone()[0], 27)

    def test_unknown_target_column_is_rejected_without_overwrite(self):
        snapshot, _ = self.import_snapshot()
        with self.target() as connection:
            connection.execute("ALTER TABLE account_users ADD COLUMN future_private_field TEXT")
        with self.assertRaisesRegex(migration.MigrationError, "column mismatch"):
            migration.migrate_snapshot(snapshot, self.url, self.schema)
        with self.target() as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM account_users").fetchone()[0], 1)

    def test_existing_unrelated_table_is_not_dropped_or_adopted(self):
        with self.psycopg.connect(self.url) as connection:
            connection.execute(self.sql.SQL("CREATE SCHEMA {}").format(self.sql.Identifier(self.schema)))
        with self.target() as connection:
            connection.execute("CREATE TABLE unrelated(data TEXT)")
            connection.execute("INSERT INTO unrelated VALUES('keep me')")
        with self.assertRaisesRegex(migration.MigrationError, "unexpected schema"):
            migration.migrate_snapshot(self.snapshot(), self.url, self.schema)
        with self.target() as connection:
            self.assertEqual(connection.execute("SELECT data FROM unrelated").fetchone()[0], "keep me")

    def test_orphan_in_source_fails_before_creating_target_schema(self):
        self.connection.execute("PRAGMA foreign_keys=OFF")
        self.connection.execute("INSERT INTO account_sessions VALUES('orphan','missing-user',0,1,2)")
        self.connection.commit()
        with self.assertRaisesRegex(migration.MigrationError, "foreign-key"):
            self.snapshot()
        with self.psycopg.connect(self.url) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name=%s", (self.schema,)).fetchone()[0], 0)


if __name__ == "__main__":
    unittest.main()

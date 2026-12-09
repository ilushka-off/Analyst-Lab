"""Pure migration preflight tests; no PostgreSQL/Redis service is started."""
from contextlib import closing
import importlib.util
import json
from pathlib import Path
import sqlite3
import stat
import tempfile
import unittest

MODULE_PATH = Path(__file__).resolve().parents[1] / "migrate_sqlite.py"
SPEC = importlib.util.spec_from_file_location("migrate_sqlite", MODULE_PATH)
migration = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(migration)


class MigrationPreflight(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.source = self.directory / "active.sqlite"
        self.connection = sqlite3.connect(self.source)
        self.addCleanup(self.connection.close)
        self.connection.execute("PRAGMA journal_mode=WAL")
        self.connection.execute("PRAGMA wal_autocheckpoint=0")
        self.connection.execute("PRAGMA foreign_keys=ON")
        self.connection.executescript((Path(__file__).parent / "fixtures" / "sqlite_schema.sql").read_text())
        self.connection.execute("CREATE TABLE backend_migrations(name TEXT PRIMARY KEY,hash TEXT,applied_at INTEGER)")
        self.connection.execute("CREATE TABLE _cf_METADATA(key TEXT PRIMARY KEY,value TEXT)")
        self.timestamp = 1_796_467_200_123
        self.password_hash = "scrypt$16384$8$5$unchanged-salt$PRIVATE-PASSWORD-HASH"
        self.token_hash = "PRIVATE-SESSION-TOKEN-HASH"
        self.connection.execute("INSERT INTO account_users VALUES(?,?,?,?,?,?,?,?)", ("user", "user@example.test", self.password_hash, "Курсант 🧪", "student", 9, self.timestamp, self.timestamp))
        self.connection.execute("INSERT INTO account_sessions VALUES(?,?,?,?,?)", (self.token_hash, "user", 9, self.timestamp, self.timestamp + 604800000))
        self.connection.execute("INSERT INTO account_rate_limits VALUES(?,?,?)", ("limit", 3, self.timestamp + 60000))
        self.connection.execute("INSERT INTO learning_lessons VALUES(?,?,?,?,?,?,?,?,?)", ("lesson", "user", "Урок", "Строка 1\nСтрока 2", "https://example.test/video", 1, self.timestamp, self.timestamp, None))
        self.connection.execute("INSERT INTO learning_homework VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", ("homework", "lesson", "Задание", "Описание", "sql", "bookstore", "middle", 3, None, 0, self.timestamp, self.timestamp))
        self.payload = '{ "answer": "Прогресс 🧪", "nullable": null, "number": 1234567890123456 }'
        self.connection.execute("INSERT INTO interview_sessions(id,config_json,state_json,assessment_json,mutation_log_json,candidate_hash,observer_hash,revision,created_at,expires_at,report_expires_at,updated_at,owner_user_id,homework_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", ("interview", "{}", self.payload, "{}", "[]", "candidate-secret-hash", "observer-secret-hash", 27, self.timestamp, self.timestamp + 60000, self.timestamp + 86400000, self.timestamp, "user", "homework"))
        for key in ["z-first", "a-second"]:
            self.connection.execute("INSERT INTO interview_history VALUES(?,?,?,?,?,?,?,?)", (key, "interview", "stage", 5, "checkpoint", self.payload, self.timestamp, self.timestamp + 86400000))
        self.connection.execute("INSERT INTO live_rooms(id,lab,task_json,state_json,candidate_hash,observer_hash,created_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)", ("live", "er", "{}", self.payload, "live-candidate-hash", "live-observer-hash", self.timestamp, self.timestamp + 60000, self.timestamp))
        self.connection.execute("INSERT INTO live_room_limits VALUES(?,?,?)", ("live-limit", 2, self.timestamp + 60000))
        self.connection.commit()

    def snapshot(self):
        return migration.snapshot_source(self.source, self.directory / "snapshot.sqlite")

    def test_backup_copies_committed_wal_and_does_not_change_source(self):
        main_before = self.source.read_bytes()
        wal = self.source.with_name(self.source.name + "-wal")
        wal_before = wal.read_bytes()
        snapshot = self.snapshot()
        self.assertEqual(self.source.read_bytes(), main_before)
        self.assertEqual(wal.read_bytes(), wal_before)
        self.assertEqual(stat.S_IMODE(snapshot.stat().st_mode), 0o600)
        self.assertFalse(snapshot.with_name(snapshot.name + "-wal").exists())
        with closing(sqlite3.connect(snapshot)) as copy:
            self.assertEqual(copy.execute("SELECT password_hash,auth_version FROM account_users").fetchone(), (self.password_hash, 9))
            self.assertEqual(copy.execute("SELECT state_json,revision FROM interview_sessions").fetchone(), (self.payload, 27))
            self.assertEqual(copy.execute("SELECT token_hash,expires_at FROM account_sessions").fetchone(), (self.token_hash, self.timestamp + 604800000))

    def test_backup_does_not_include_an_uncommitted_source_write(self):
        self.connection.execute("UPDATE interview_sessions SET state_json='uncommitted'")
        snapshot = self.snapshot()
        with closing(sqlite3.connect(snapshot)) as copy:
            self.assertEqual(copy.execute("SELECT state_json FROM interview_sessions").fetchone()[0], self.payload)
        self.connection.rollback()

    def test_existing_backup_and_source_path_are_never_overwritten(self):
        output = self.directory / "existing.sqlite"
        output.write_bytes(b"keep existing backup")
        for destination in [output, self.source]:
            with self.assertRaises(migration.MigrationError):
                migration.snapshot_source(self.source, destination)
        self.assertEqual(output.read_bytes(), b"keep existing backup")

    def test_manifest_covers_all_tables_and_redacts_values_and_keys(self):
        with closing(migration.sqlite_readonly(self.snapshot())) as copy:
            self.assertEqual(migration.validate_source(copy), ["_cf_METADATA", "backend_migrations"])
            manifest = migration.source_manifest(copy)
        self.assertEqual(set(manifest), set(migration.TABLES))
        self.assertEqual(manifest["interview_history"]["rows"], 2)
        encoded = json.dumps(manifest)
        for secret in [self.password_hash, self.token_hash, self.payload, "z-first", "a-second", "user@example.test"]:
            self.assertNotIn(secret, encoded)
        for table in manifest.values():
            self.assertEqual(len(table["row_checksums"]), table["rows"])
            for row in table["row_checksums"]:
                self.assertEqual(len(row["row_sha256"]), 64)
                self.assertEqual(len(row["key_sha256"]), 64)

    def test_equal_timestamp_history_keeps_sqlite_row_order(self):
        with closing(migration.sqlite_readonly(self.snapshot())) as copy:
            rows = list(migration.sqlite_rows(copy, "interview_history"))
        self.assertEqual([(row[0], row[-1]) for row in rows], [("z-first", 1), ("a-second", 2)])
        self.assertEqual(rows[0][-2], self.timestamp + 86400000)
        self.assertIn("history_order", migration.table_columns("interview_history"))

    def test_manifest_is_order_independent_but_detects_any_data_change(self):
        with closing(migration.sqlite_readonly(self.snapshot())) as copy:
            rows = list(migration.sqlite_rows(copy, "interview_history"))
        first = migration.table_manifest("interview_history", rows)
        self.assertEqual(first, migration.table_manifest("interview_history", reversed(rows)))
        changed = list(rows[0])
        changed[5] += " "
        self.assertNotEqual(first, migration.table_manifest("interview_history", [changed, rows[1]]))

    def test_bigint_and_text_are_never_coerced_or_truncated(self):
        valid = ["id", 2**63 - 1, -(2**63)]
        self.assertEqual(migration.table_manifest("account_rate_limits", [valid])["rows"], 1)
        for invalid in [["id", 2**63, 1], ["id", "5", 1], ["id", 5.0, 1], [b"id", 5, 1], ["nul\0text", 5, 1]]:
            with self.assertRaises(migration.MigrationError):
                migration.table_manifest("account_rate_limits", [invalid])

    def test_unknown_tables_or_columns_require_explicit_migration_update(self):
        self.connection.execute("CREATE TABLE future_progress(id TEXT PRIMARY KEY)")
        self.connection.commit()
        with self.assertRaises(migration.MigrationError):
            migration.validate_source(self.connection)
        self.connection.execute("DROP TABLE future_progress")
        self.connection.execute("ALTER TABLE account_users ADD COLUMN future_role TEXT")
        with self.assertRaises(migration.MigrationError):
            migration.validate_source(self.connection)

    def test_report_is_private_and_never_overwritten(self):
        path = self.directory / "migration-report.json"
        migration.write_report(path, {"status": "verified", "row_sha256": "a" * 64})
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        before = path.read_bytes()
        with self.assertRaises(FileExistsError):
            migration.write_report(path, {"status": "overwrite"})
        self.assertEqual(path.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()

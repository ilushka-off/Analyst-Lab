"""Real PostgreSQL checks for non-destructive incremental media migration."""
import hashlib
import os
from pathlib import Path
import sys
import uuid

import psycopg
from psycopg import sql
import pytest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import upgrade_db


@pytest.fixture
def old_schema():
    url=os.environ.get("TEST_DATABASE_URL")
    if not url:
        pytest.fail("TEST_DATABASE_URL is required for migration checks")
    schema="qa_media_upgrade_"+uuid.uuid4().hex
    migration=Path(__file__).resolve().parents[2]/"migrations/001_initial.sql"
    checksum=hashlib.sha256(migration.read_bytes()).hexdigest()
    with psycopg.connect(url,autocommit=True) as db:
        db.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        db.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
        db.execute(migration.read_text())
        db.execute("CREATE TABLE schema_migrations(version TEXT PRIMARY KEY,checksum TEXT NOT NULL,applied_at BIGINT NOT NULL)")
        db.execute("INSERT INTO schema_migrations VALUES('001_initial',%s,123)",(checksum,))
        db.execute("INSERT INTO account_users(id,email,password_hash,name,role,auth_version,created_at,updated_at) VALUES('preserved','preserved@qa.local','unchanged-hash','Existing','admin',3,123,456)")
    try:
        yield url,schema
    finally:
        with psycopg.connect(url,autocommit=True) as db:
            db.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


def test_upgrade_keeps_account_and_is_idempotent(old_schema):
    url,schema=old_schema
    assert upgrade_db.upgrade(url,schema)==[version for version,_,_ in upgrade_db.migrations()[1:]]
    assert upgrade_db.upgrade(url,schema)==[]
    with psycopg.connect(url,options=f"-c search_path={schema}") as db:
        assert db.execute("SELECT password_hash,auth_version,created_at,updated_at FROM account_users").fetchall()==[("unchanged-hash",3,123,456)]
        assert db.execute("SELECT count(*) FROM media_assets").fetchone()==(0,)
        assert db.execute("SELECT count(*) FROM media_jobs").fetchone()==(0,)


def test_tampered_old_ledger_refuses_without_creating_media(old_schema):
    url,schema=old_schema
    with psycopg.connect(url,options=f"-c search_path={schema}") as db:
        db.execute("UPDATE schema_migrations SET checksum='tampered'")
    with pytest.raises(RuntimeError):
        upgrade_db.upgrade(url,schema)
    with psycopg.connect(url,options=f"-c search_path={schema}") as db:
        assert db.execute("SELECT to_regclass('media_assets')").fetchone()==(None,)
        assert db.execute("SELECT password_hash FROM account_users").fetchone()==("unchanged-hash",)


def test_failed_new_migration_rolls_back_ddl_and_ledger(old_schema,tmp_path,monkeypatch):
    url,schema=old_schema
    old=upgrade_db.migrations()[0]
    broken=tmp_path/"002_media.sql"
    broken.write_text("CREATE TABLE partial_media(id TEXT); SELECT no_such_function();")
    checksum=hashlib.sha256(broken.read_bytes()).hexdigest()
    monkeypatch.setattr(upgrade_db,"migrations",lambda:[old,("002_media",checksum,broken)])
    with pytest.raises(psycopg.Error):
        upgrade_db.upgrade(url,schema)
    with psycopg.connect(url,options=f"-c search_path={schema}") as db:
        assert db.execute("SELECT to_regclass('partial_media')").fetchone()==(None,)
        assert db.execute("SELECT count(*) FROM schema_migrations").fetchone()==(1,)
        assert db.execute("SELECT password_hash FROM account_users").fetchone()==("unchanged-hash",)

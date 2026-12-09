"""Pool options preserve explicit schema scope and retain enforced timeouts."""
from types import SimpleNamespace
import os
import uuid
from urllib.parse import quote

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo
import pytest

import app.db.session as session


def settings(conninfo, timeout=15000):
    return SimpleNamespace(database_url=conninfo, database_timeout_ms=timeout,
                           pool_min_size=1, pool_max_size=1)


def captured_options(monkeypatch, conninfo, timeout=15000):
    captured = {}
    def pool(**kwargs):
        captured.update(kwargs)
        return object()
    monkeypatch.setattr(session, "ConnectionPool", pool)
    session.DatabasePool(settings(conninfo, timeout))
    assert captured["conninfo"] == conninfo
    return captured["kwargs"]["options"]


@pytest.mark.parametrize("kind", ["uri", "keyword", "dictionary"])
def test_trusted_options_preserved_before_enforced_limits(monkeypatch, kind):
    options = "-c search_path=qa_scope -c application_name=pool_options_qa"
    if kind == "uri":
        conninfo = "postgresql://qa:synthetic@127.0.0.1/qa?options=" + quote(options, safe="")
    elif kind == "keyword":
        conninfo = "host=127.0.0.1 dbname=qa user=qa options='" + options + "'"
    else:
        conninfo = make_conninfo(**{"host": "127.0.0.1", "dbname": "qa", "user": "qa", "options": options})
    assert captured_options(monkeypatch, conninfo) == options + " -c statement_timeout=15000 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=30000"


@pytest.mark.parametrize("conninfo", ["postgresql://qa:synthetic@127.0.0.1/qa", "host=127.0.0.1 dbname=qa user=qa"])
def test_no_options_behavior_is_byte_equivalent(monkeypatch, conninfo):
    assert captured_options(monkeypatch, conninfo) == "-c statement_timeout=15000 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=30000"


def test_trusted_options_cannot_disable_enforced_limits(monkeypatch):
    options = "-c statement_timeout=0 -c lock_timeout=0 -c idle_in_transaction_session_timeout=0"
    conninfo = make_conninfo(host="127.0.0.1", dbname="qa", user="qa", options=options)
    assert captured_options(monkeypatch, conninfo, timeout=1234) == options + " -c statement_timeout=1234 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=30000"


def test_real_pool_preserves_schema_and_enforces_timeouts():
    url = os.environ.get("ANALYST_TEST_DATABASE_URL") or os.environ.get("TEST_DATABASE_URL")
    if not url:
        pytest.fail("Explicit isolated PostgreSQL test URL is required")
    schema = "qa_pool_options_" + uuid.uuid4().hex
    pool = None
    with psycopg.connect(url, autocommit=True) as db:
        assert db.execute("SELECT current_database()").fetchone()[0] not in {"analyst", "postgres", "template0", "template1"}
        db.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        db.execute(sql.SQL("CREATE TABLE {}.schema_migrations(version TEXT PRIMARY KEY, checksum TEXT NOT NULL)").format(sql.Identifier(schema)))
    try:
        configured = "-c search_path=" + schema + " -c statement_timeout=0 -c lock_timeout=0 -c idle_in_transaction_session_timeout=0"
        pool = session.DatabasePool(settings(make_conninfo(url, options=configured), timeout=1234))
        pool.open()
        with pool.connect() as db:
            row = db.first("SELECT current_schema() AS schema, current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock, current_setting('idle_in_transaction_session_timeout') AS idle")
            assert row == {"schema": schema, "statement": "1234ms", "lock": "5s", "idle": "30s"}
        with pytest.raises(RuntimeError, match="schema version"):
            pool.verify_schema()
    finally:
        if pool is not None:
            pool.close()
        with psycopg.connect(url, autocommit=True) as db:
            db.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))

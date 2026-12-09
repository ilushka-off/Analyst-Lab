"""Opt-in demo seeding never changes an existing account or rotates passwords."""
import json,os,uuid
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit,urlencode,quote

import psycopg
from psycopg import sql
import pytest
import importlib.util
spec=importlib.util.spec_from_file_location('seed_demo_under_test',Path(__file__).resolve().parents[1]/'seed_demo.py')
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
seed_demo=module.seed_demo


@pytest.fixture
def demo_database(tmp_path):
    url=os.environ.get('ANALYST_TEST_DATABASE_URL') or os.environ.get('TEST_DATABASE_URL')
    assert url,'Use the explicit test PostgreSQL database'
    schema='qa_demo_'+uuid.uuid4().hex
    with psycopg.connect(url,autocommit=True) as conn:
        conn.execute(sql.SQL('CREATE SCHEMA {}').format(sql.Identifier(schema)))
        conn.execute(sql.SQL('SET search_path TO {}').format(sql.Identifier(schema)))
        for p in sorted((Path(__file__).resolve().parents[2]/'migrations').glob('[0-9][0-9][0-9]_*.sql')):conn.execute(p.read_text())
    value=urlsplit(url);target=value._replace(query=urlencode({'options':'-c search_path='+schema},quote_via=quote)).geturl()
    settings={'database_url':target,'data_directory':str(tmp_path/'data')}
    try:yield settings,tmp_path/'private/demo-credentials.json'
    finally:
        with psycopg.connect(url,autocommit=True) as conn:conn.execute(sql.SQL('DROP SCHEMA {} CASCADE').format(sql.Identifier(schema)))


def test_fresh_demo_has_three_private_once_only_accounts_and_two_unopened_assignments(demo_database):
    settings,path=demo_database
    first=seed_demo(settings,{},path);raw=path.read_bytes();md=path.with_suffix('.md').read_bytes()
    assert len(first['accounts'])==3 and len(first['homeworkIds'])==2 and first['alreadySeeded'] is False
    assert 'password' not in json.dumps(first)
    assert path.stat().st_mode&0o777==0o600 and path.with_suffix('.md').stat().st_mode&0o777==0o600
    with psycopg.connect(settings['database_url']) as conn:
        before=conn.execute('SELECT id,password_hash FROM account_users ORDER BY id').fetchall()
        assert conn.execute('SELECT COUNT(*) FROM learning_group_assignments WHERE active=1').fetchone()[0]==2
        assert conn.execute('SELECT COUNT(*) FROM interview_sessions').fetchone()[0]==0
    second=seed_demo(settings,{},path)
    assert second['alreadySeeded'] is True and path.read_bytes()==raw and path.with_suffix('.md').read_bytes()==md
    with psycopg.connect(settings['database_url']) as conn:assert conn.execute('SELECT id,password_hash FROM account_users ORDER BY id').fetchall()==before


def test_existing_users_refuse_before_creating_credentials(demo_database):
    from app.services.identity import hash_password
    settings,path=demo_database
    with psycopg.connect(settings['database_url']) as conn:
        conn.execute("INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(%s,'original@test.local','Original',%s,'student',0,1,1)",(str(uuid.uuid4()),hash_password('Original-untouched-123')))
        before=conn.execute('SELECT password_hash FROM account_users').fetchone()[0]
    with pytest.raises(RuntimeError,match='empty database'):seed_demo(settings,{},path)
    assert not path.exists()
    with psycopg.connect(settings['database_url']) as conn:assert conn.execute('SELECT password_hash FROM account_users').fetchone()[0]==before


def test_missing_credentials_never_reset_existing_demo_passwords(demo_database):
    settings,path=demo_database;seed_demo(settings,{},path)
    with psycopg.connect(settings['database_url']) as conn:before=conn.execute('SELECT id,password_hash FROM account_users ORDER BY id').fetchall()
    path.unlink()
    with pytest.raises(RuntimeError,match='missing'):seed_demo(settings,{},path)
    with psycopg.connect(settings['database_url']) as conn:assert conn.execute('SELECT id,password_hash FROM account_users ORDER BY id').fetchall()==before

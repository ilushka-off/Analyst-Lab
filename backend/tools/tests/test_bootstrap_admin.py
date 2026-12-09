"""Administrator CLI checks without contacting a database or real saved services."""
import importlib.util
from pathlib import Path
import sys

import pytest

spec=importlib.util.spec_from_file_location("bootstrap_admin_under_test",Path(__file__).resolve().parents[1]/"bootstrap_admin.py")
bootstrap=importlib.util.module_from_spec(spec);spec.loader.exec_module(bootstrap)


@pytest.mark.parametrize("explicit,migration,runtime,expected",[
    ("explicit-url","migration-url","runtime-url","explicit-url"),
    (None,"migration-url","runtime-url","migration-url"),
    (None,None,"runtime-url","runtime-url"),
    (None,None,None,"private-owner-url"),
])
def test_database_url_uses_explicit_then_environment_then_private_owner_metadata(monkeypatch,explicit,migration,runtime,expected):
    for key,value in (("MIGRATION_DATABASE_URL",migration),("DATABASE_URL",runtime)):
        if value is None:monkeypatch.delenv(key,raising=False)
        else:monkeypatch.setenv(key,value)
    reads=[]
    def private_services():
        reads.append(True)
        return {"migration_database_url":"private-owner-url","database_url":"private-runtime-url"}
    monkeypatch.setattr(bootstrap,"load_services",private_services)
    assert bootstrap.resolve_database_url(explicit)==expected
    assert bool(reads)==(expected=="private-owner-url")


def configure_cli(monkeypatch,existing=False,passwords=("test-password-marker","test-password-marker")):
    for key in ("MIGRATION_DATABASE_URL","DATABASE_URL"):
        monkeypatch.delenv(key,raising=False)
    monkeypatch.setattr(sys,"argv",["bootstrap_admin.py","--email","Admin@Example.test","--name","Test Administrator"])
    private_url="postgresql://owner:private-dsn-marker@localhost/isolated-test"
    monkeypatch.setattr(bootstrap,"load_services",lambda:{"migration_database_url":private_url,"database_url":"not-owner"})
    supplied=iter(passwords)
    monkeypatch.setattr(bootstrap.getpass,"getpass",lambda _:next(supplied))
    monkeypatch.setattr(bootstrap,"hash_password",lambda _:"hash-only-marker")
    calls=[];connections=[]
    class Connection:
        def __enter__(self):return self
        def __exit__(self,*_):return None
        def execute(self,statement,parameters=None):
            calls.append((statement,parameters));return self
        def fetchone(self):return (1,) if existing else None
    def connect(url):
        connections.append(url);return Connection()
    monkeypatch.setattr(bootstrap.psycopg,"connect",connect)
    return private_url,connections,calls


def test_cli_creates_admin_with_saved_owner_dsn_and_does_not_print_secrets(monkeypatch,capsys):
    private_url,connections,calls=configure_cli(monkeypatch)
    bootstrap.main()
    assert connections==[private_url]
    assert "pg_advisory_xact_lock" in calls[0][0]
    assert calls[1][1]==("admin@example.test",)
    assert calls[2][0].startswith("INSERT INTO account_users")
    assert calls[2][1][1:4]==("admin@example.test","hash-only-marker","Test Administrator")
    output=capsys.readouterr()
    assert output.out=="Administrator created\n" and not output.err
    assert all(secret not in output.out+output.err for secret in (private_url,"private-dsn-marker","test-password-marker","hash-only-marker"))


def test_cli_refuses_existing_account_without_replacing_password_or_role(monkeypatch,capsys):
    _,_,calls=configure_cli(monkeypatch,existing=True)
    with pytest.raises(SystemExit,match="Account already exists"):
        bootstrap.main()
    assert len(calls)==2
    assert not capsys.readouterr().out


def test_cli_password_mismatch_never_opens_database(monkeypatch):
    _,connections,_=configure_cli(monkeypatch,passwords=("first-password-marker","different-password-marker"))
    with pytest.raises(SystemExit,match="Passwords differ"):
        bootstrap.main()
    assert not connections

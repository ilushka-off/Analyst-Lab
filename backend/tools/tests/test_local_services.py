"""Regressions for native service readiness and safe saved credentials."""
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import psycopg
import pytest
import redis

spec=importlib.util.spec_from_file_location("local_services_under_test",Path(__file__).resolve().parents[1]/"local_services.py")
services=importlib.util.module_from_spec(spec);spec.loader.exec_module(services)


def fixture_settings(tmp_path):
    root=tmp_path/"persistent data"
    data=root/"postgres/data";data.mkdir(parents=True)
    (data/"PG_VERSION").write_text("18")
    return {"data_directory":str(root),"admin_database_url":"postgresql://test@localhost/test", "pg_port":55432,"redis_port":56379,"redis_url":"redis://analyst:test@localhost:56379/0"}


class Connection:
    def __enter__(self):return self
    def __exit__(self,*_):return None


def test_daemon_start_waits_until_redis_listener_is_ready(tmp_path,monkeypatch):
    settings=fixture_settings(tmp_path);commands=[]
    class Client:
        calls=0;closed=False
        def ping(self):
            self.calls+=1
            if self.calls<4:raise redis.ConnectionError("starting")
            return True
        def close(self):self.closed=True
    client=Client()
    monkeypatch.setattr(psycopg,"connect",lambda *_,**__:Connection())
    monkeypatch.setattr(redis.Redis,"from_url",staticmethod(lambda *_,**__:client))
    monkeypatch.setattr(services,"binary",lambda name:name)
    monkeypatch.setattr(services.subprocess,"run",lambda command,**_:commands.append(command) or SimpleNamespace(returncode=0))
    monkeypatch.setattr(services.time,"sleep",lambda _:None)
    services.ensure_running(settings)
    assert commands==[["redis-server",str(Path(settings["data_directory"])/"redis/redis.conf")]]
    assert client.calls==4 and client.closed
    assert 'dir "' in (Path(settings["data_directory"])/"redis/redis.conf").read_text()


def test_wrong_redis_credential_never_restarts_an_existing_service(tmp_path,monkeypatch):
    settings=fixture_settings(tmp_path);commands=[]
    class Client:
        closed=False
        def ping(self):raise redis.AuthenticationError("invalid credential")
        def close(self):self.closed=True
    client=Client()
    monkeypatch.setattr(psycopg,"connect",lambda *_,**__:Connection())
    monkeypatch.setattr(redis.Redis,"from_url",staticmethod(lambda *_,**__:client))
    monkeypatch.setattr(services.subprocess,"run",lambda *a,**k:commands.append(a))
    with pytest.raises(RuntimeError,match="credential was rejected"):
        services.ensure_running(settings)
    assert not commands and client.closed


def test_private_configuration_write_is_atomic_and_mode_600(tmp_path):
    path=tmp_path/"services.json"
    services.private_json(path,{"version":1})
    services.private_json(path,{"version":2})
    assert json.loads(path.read_text())=={"version":2}
    assert path.stat().st_mode & 0o777==0o600
    assert list(tmp_path.iterdir())==[path]


@pytest.mark.parametrize("relative",["postgres/data","postgres-owner.pass","redis/redis.conf"])
@pytest.mark.parametrize("symlink",[False,True])
def test_missing_metadata_refuses_existing_service_state_without_touching_it(tmp_path,monkeypatch,relative,symlink):
    root=tmp_path/"persistent"
    existing=root/relative
    existing.parent.mkdir(parents=True)
    if symlink:
        existing.symlink_to(tmp_path/"unavailable-previous-location")
    elif relative=="postgres/data":
        existing.mkdir()
        (existing/"PG_VERSION").write_text("18\n")
    else:
        existing.write_text("existing-credential-marker\n")
    metadata=tmp_path/"checkout/.local/services.json"
    before=sorted(str(item.relative_to(tmp_path)) for item in tmp_path.rglob("*"))
    monkeypatch.setattr(services,"persistent_directory",lambda:root)
    monkeypatch.setattr(services.secrets,"token_urlsafe",lambda *_:pytest.fail("must refuse before generating new credentials"))
    with pytest.raises(RuntimeError,match="restore services.json"):
        services.create_services(metadata)
    assert not metadata.exists()
    assert sorted(str(item.relative_to(tmp_path)) for item in tmp_path.rglob("*"))==before
    if symlink:
        assert existing.is_symlink()
    elif relative=="postgres/data":
        assert (existing/"PG_VERSION").read_text()=="18\n"
    else:
        assert existing.read_text()=="existing-credential-marker\n"


def test_existing_metadata_is_loaded_without_rotating_any_credential(tmp_path,monkeypatch):
    root=tmp_path/"persistent";root.mkdir()
    password=root/"postgres-owner.pass";password.write_text("saved-password\n")
    metadata=tmp_path/"services.json"
    services.private_json(metadata,{"data_directory":str(root),"saved":True})
    monkeypatch.setattr(services.secrets,"token_urlsafe",lambda *_:pytest.fail("must not regenerate credentials"))
    assert services.create_services(metadata)=={"data_directory":str(root),"saved":True}
    assert password.read_text()=="saved-password\n"


def test_first_setup_creates_private_consistent_credentials(tmp_path,monkeypatch):
    from urllib.parse import unquote,urlsplit
    root=tmp_path/"persistent";metadata=tmp_path/"checkout/.local/services.json"
    monkeypatch.setattr(services,"persistent_directory",lambda:root)
    settings=services.create_services(metadata)
    assert json.loads(metadata.read_text())==settings
    password=root/"postgres-owner.pass"
    assert password.read_text().strip()==unquote(urlsplit(settings["admin_database_url"]).password)
    assert all(item.stat().st_mode & 0o777==0o600 for item in (metadata,password))


@pytest.mark.parametrize("existing",[False,True])
def test_secret_text_is_private_before_publication_and_replaces_atomically(tmp_path,monkeypatch,existing):
    path=tmp_path/"secret.conf"
    if existing:
        path.write_text("old contents");path.chmod(0o644)
    replace=services.os.replace
    observed=[]
    def checked_replace(source,destination):
        source=Path(source);destination=Path(destination)
        assert source.stat().st_mode & 0o777==0o600
        assert source.read_text()=="new private contents"
        if existing:
            assert destination.read_text()=="old contents"
        else:
            assert not destination.exists()
        observed.append(True)
        return replace(source,destination)
    monkeypatch.setattr(services.os,"replace",checked_replace)
    services.private_text(path,"new private contents")
    assert observed and path.read_text()=="new private contents"
    assert path.stat().st_mode & 0o777==0o600
    assert list(tmp_path.iterdir())==[path]


def test_failed_secret_publication_keeps_previous_credential_and_removes_tempfile(tmp_path,monkeypatch):
    path=tmp_path/"secret.conf";path.write_text("previous credential")
    def refuse_replace(*_):
        raise OSError("simulated publication failure")
    monkeypatch.setattr(services.os,"replace",refuse_replace)
    with pytest.raises(OSError,match="publication failure"):
        services.private_text(path,"replacement credential")
    assert path.read_text()=="previous credential"
    assert list(tmp_path.iterdir())==[path]


def test_simultaneous_first_setups_cannot_overwrite_each_others_owner_credential(tmp_path,monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from urllib.parse import unquote,urlsplit
    root=tmp_path/"persistent"
    monkeypatch.setattr(services,"persistent_directory",lambda:root)
    ready=Barrier(2);private_text=services.private_text
    def synchronized_private_text(path,value,**kwargs):
        if Path(path).name=="postgres-owner.pass":
            ready.wait(timeout=5)
        return private_text(path,value,**kwargs)
    monkeypatch.setattr(services,"private_text",synchronized_private_text)
    metadata=[tmp_path/name/"services.json" for name in ("checkout-a","checkout-b")]
    with ThreadPoolExecutor(max_workers=2) as executor:
        futures=[executor.submit(services.create_services,path) for path in metadata]
        outcomes=[]
        for future in futures:
            try:outcomes.append(future.result(timeout=5))
            except FileExistsError:outcomes.append(None)
    winners=[value for value in outcomes if value is not None]
    assert len(winners)==1
    assert sum(path.exists() for path in metadata)==1
    assert (root/"postgres-owner.pass").read_text().strip()==unquote(urlsplit(winners[0]["admin_database_url"]).password)

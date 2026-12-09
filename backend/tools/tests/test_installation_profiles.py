"""Portable native setup must not attach to an existing installation."""
from pathlib import Path
import json
import socket
import sys
import os
import tempfile

import pytest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import installation
import local_services
import media_services

PORTS={'http':18088,'api':13008,'postgres':15542,'redis':16489,'minio':19028,'minio_console':19029,'model':11448}

@pytest.fixture
def profile_root(tmp_path,monkeypatch):
    root=tmp_path/'install';root.mkdir();(root/'.local').mkdir(mode=0o700)
    monkeypatch.setattr(installation,'ROOT',root);monkeypatch.setattr(installation,'FILE',root/'.local/installation.json')
    monkeypatch.setattr(installation,'assert_available',lambda ports: None)
    monkeypatch.setattr(local_services,'ROOT',root)
    for key in list(os.environ):
        if key.startswith(('S3_','MEDIA_')) or key in {'DATABASE_URL','MIGRATION_DATABASE_URL','REDIS_URL'}:
            monkeypatch.setenv(key,os.environ[key])
    for key in ['ANALYST_DATA_DIR','POSTGRES_PORT','REDIS_PORT','MINIO_PORT','MINIO_CONSOLE_PORT','PUBLIC_ORIGIN','NGINX_PORT','API_PORT','CUSTOMER_MODEL_ENDPOINT']:
        monkeypatch.setenv(key,os.environ.get(key,''))
    return root

@pytest.fixture
def short_data():
    with tempfile.TemporaryDirectory(prefix='al-prof-',dir='/private/tmp') as folder:
        yield Path(folder)/'data'

def test_profile_is_idempotent_and_different_ports_cannot_rotate_metadata(profile_root,short_data):
    data=short_data
    first=installation.create_installation('uat-test',PORTS,data)
    before=installation.FILE.read_bytes()
    second=installation.create_installation('uat-test',PORTS,data)
    assert first==second and installation.FILE.read_bytes()==before
    assert first['public_origin']=='http://127.0.0.1:18088'
    assert installation.FILE.stat().st_mode & 0o077==0
    with pytest.raises(RuntimeError,match='already initialized'):
        installation.create_installation('uat-test',{**PORTS,'http':18089},data)
    assert installation.FILE.read_bytes()==before

def test_existing_private_service_metadata_prevents_new_profile(profile_root,tmp_path):
    (profile_root/'.local/services.json').write_text('{}')
    with pytest.raises(RuntimeError,match='Existing private service metadata'):
        installation.create_installation('new',PORTS,tmp_path/'data')
    assert not installation.FILE.exists()

def test_profile_overrides_inherited_application_secrets(profile_root,short_data,monkeypatch):
    profile=installation.create_installation('uat-test',PORTS,short_data)
    for key in ['DATABASE_URL','MIGRATION_DATABASE_URL','REDIS_URL','S3_ACCESS_KEY_ID','S3_SECRET_ACCESS_KEY','MEDIA_CLAMD_SOCKET']:
        monkeypatch.setenv(key,'unrelated-installation-secret')
    installation.apply_profile_environment(profile)
    import os
    assert all(key not in os.environ for key in ['DATABASE_URL','MIGRATION_DATABASE_URL','REDIS_URL','S3_ACCESS_KEY_ID','S3_SECRET_ACCESS_KEY','MEDIA_CLAMD_SOCKET'])
    assert os.environ['PUBLIC_ORIGIN']=='http://127.0.0.1:18088'
    assert os.environ['CUSTOMER_MODEL_ENDPOINT']=='http://127.0.0.1:11448'

def test_profile_keeps_missing_configuration_guard(profile_root,short_data,monkeypatch):
    data=short_data;installation.create_installation('uat-test',PORTS,data)
    monkeypatch.setattr(local_services,'persistent_directory',lambda: data)
    (data/'postgres-owner.pass').write_text('existing-secret')
    with pytest.raises(RuntimeError,match='Existing service data'):
        local_services.create_services(profile_root/'.local/services.json')
    assert (data/'postgres-owner.pass').read_text()=='existing-secret'

def test_occupied_port_is_rejected_without_attaching_to_listener():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1',0));listener.listen()
        with pytest.raises(RuntimeError,match='already occupied'):
            installation.assert_available([listener.getsockname()[1]])

def test_media_keys_and_endpoints_belong_to_new_profile(profile_root,tmp_path,monkeypatch):
    directory=tmp_path/'data';directory.mkdir()
    for name in ['minio','mc']:
        p=tmp_path/name;p.write_text('test prerequisite');p.chmod(0o700)
    monkeypatch.setattr(media_services,'persistent_directory',lambda: directory)
    monkeypatch.setenv('MINIO_BINARY',str(tmp_path/'minio'));monkeypatch.setenv('MINIO_CLIENT_BINARY',str(tmp_path/'mc'))
    monkeypatch.setenv('MINIO_PORT','19028');monkeypatch.setenv('MINIO_CONSOLE_PORT','19029');monkeypatch.setenv('PUBLIC_ORIGIN','http://127.0.0.1:18088')
    path=profile_root/'.local/media-services.json';first=media_services.create_media_config(path)
    before=path.read_bytes();second=media_services.create_media_config(path)
    assert before==path.read_bytes() and first==second
    assert first['environment']['S3_ENDPOINT_INTERNAL']=='http://127.0.0.1:19028'
    assert first['allowed_origins']==['http://127.0.0.1:18088']
    assert first['console_port']==19029
    assert Path(first['admin_file']).stat().st_mode & 0o077==0

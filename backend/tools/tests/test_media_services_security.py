"""Private MinIO provisioning must not expose credentials in process arguments."""
import importlib.util
import json
from pathlib import Path
import sys
from types import SimpleNamespace

TOOL_DIR=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(TOOL_DIR))
spec=importlib.util.spec_from_file_location('qa_media_services',TOOL_DIR/'media_services.py')
media_services=importlib.util.module_from_spec(spec);spec.loader.exec_module(media_services)


def test_provision_pipes_application_keys_without_secret_arguments(tmp_path,monkeypatch,capsys):
    root_secret='Root-QA-placeholder-secret-123'
    application_secret='Application-QA-placeholder-secret-456'
    admin_file=tmp_path/'admin.json';admin_file.write_text(json.dumps({'access_key':'qa_root','secret_key':root_secret}));admin_file.chmod(0o600)
    config={'directory':str(tmp_path),'admin_file':str(admin_file),'client':'/qa-not-an-executable/mc','environment':{'S3_ENDPOINT_INTERNAL':'http://127.0.0.1:9000','S3_REGION':'us-east-1','S3_ACCESS_KEY_ID':'qa_application','S3_SECRET_ACCESS_KEY':application_secret}}
    calls=[]
    class Buckets:
        def list_buckets(self):return {'Buckets':[]}
        def create_bucket(self,**kwargs):pass
        def delete_bucket_policy(self,**kwargs):pass
        def put_bucket_versioning(self,**kwargs):pass
        def put_bucket_lifecycle_configuration(self,**kwargs):pass
        def close(self):pass
    def run(arguments,**kwargs):
        calls.append((arguments,kwargs));return SimpleNamespace(returncode=0,stdout=(root_secret+' '+application_secret).encode(),stderr=(root_secret+' '+application_secret).encode())
    monkeypatch.setattr(media_services,'ensure_minio',lambda _:None)
    monkeypatch.setattr(media_services,'owner_client',lambda _:Buckets())
    monkeypatch.setattr(media_services.subprocess,'run',run)
    media_services.provision(config)
    captured=capsys.readouterr()
    assert root_secret not in captured.out+captured.err and application_secret not in captured.out+captured.err
    assert len(calls)==3
    for arguments,options in calls:
        assert root_secret not in ' '.join(arguments)
        assert application_secret not in ' '.join(arguments)
        assert options['capture_output'] is True
    arguments,options=calls[0]
    assert arguments[-4:]==['admin','user','add','analyst']
    assert options['input']==('qa_application\n'+application_secret+'\n').encode()
    assert all(options['input'] is None for _,options in calls[1:])
    assert (tmp_path/'application-policy.json').stat().st_mode&0o777==0o600

from pathlib import Path
import sys,json,socket
from types import SimpleNamespace
import pytest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import runtime_local as runtime


def test_plain_nginx_health_is_ready(monkeypatch):
    class Response:
        status=200
        def __enter__(self):return self
        def __exit__(self,*args):pass
        def read(self):return b'ok\n'
    monkeypatch.setattr(runtime.urllib.request,'build_opener',lambda *args:SimpleNamespace(open=lambda *a,**kw:Response()))
    assert runtime.http_json('http://127.0.0.1:8088/healthz')=={'httpStatus':200}


def test_pid_reuse_is_never_signalled(tmp_path,monkeypatch):
    root=tmp_path;state=tmp_path/'state.json';state.write_text(json.dumps({'installation_id':'test','root':str(root),'pid':55,'created_at':10}));state.chmod(0o600)
    monkeypatch.setattr(runtime,'ROOT',root);monkeypatch.setattr(runtime,'STATE',state)
    monkeypatch.setattr(runtime.psutil,'Process',lambda pid:SimpleNamespace(status=lambda:'running',create_time=lambda:20))
    assert runtime.owned_process({'installation_id':'test'}) is None


def test_occupied_unowned_application_port_refuses_before_mutation(monkeypatch):
    monkeypatch.setattr(runtime,'owned_process',lambda p:None)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0));sock.listen();port=sock.getsockname()[1]
        with pytest.raises(runtime.StartupFailure,match='PORT_UNAVAILABLE'):runtime.start({'ports':{'http':port,'api':3008}})

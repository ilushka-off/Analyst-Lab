from pathlib import Path
import os,sys,threading
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from runtime_logs import RotatingOutput,secret_values,spawn_logged


def test_redacts_credentials_and_keeps_bounded_rotation(tmp_path):
    sink=RotatingOutput(tmp_path/'api.log',[b'secret-value'],max_bytes=32,backups=2)
    for _ in range(10):sink.write(b'secret-value HTTP 200\n')
    sink.close();files=list(tmp_path.iterdir());assert len(files)==3
    assert all(f.stat().st_size<=32 and f.stat().st_mode&0o777==0o600 and b'secret-value' not in f.read_bytes() for f in files)
    assert b'[redacted]' in (tmp_path/'api.log').read_bytes()


def test_uri_password_is_redacted_separately():
    values=secret_values({'DATABASE_URL':'postgresql://someone:passwordXYZ@127.0.0.1/db','PUBLIC_ORIGIN':'http://localhost:8088'})
    assert b'passwordXYZ' in values and not any(b'localhost' in v for v in values)


def test_child_stdout_stderr_are_drained_and_closed(tmp_path):
    threads=[];p=spawn_logged([sys.executable,'-c','import sys; print("hello"); print("problem",file=sys.stderr)'],env=os.environ.copy(),path=tmp_path/'worker.log',threads=threads)
    assert p.wait(timeout=5)==0
    for t in threads:t.join(5);assert not t.is_alive()
    assert b'hello' in (tmp_path/'worker.log').read_bytes() and b'problem' in (tmp_path/'worker.log').read_bytes()


def test_proxy_env_is_allowlist_even_with_inherited_secrets():
    from runtime_logs import minimal_environment
    source={'PATH':'/usr/bin','HOME':'/tmp/example','LANG':'ru_RU.UTF-8','DATABASE_URL':'synthetic-db','REDIS_URL':'synthetic-redis','S3_SECRET_ACCESS_KEY':'synthetic-s3','MEDIA_RELAY_TOKEN':'synthetic-relay','NODE_OPTIONS':'--inspect','DYLD_INSERT_LIBRARIES':'untrusted'}
    assert minimal_environment(source)=={k:source[k] for k in ['PATH','HOME','LANG']}

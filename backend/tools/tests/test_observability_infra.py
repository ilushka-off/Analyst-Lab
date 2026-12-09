from pathlib import Path
import sys,json
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from runtime_logs import safe_proxy_line


def test_nginx_raw_error_drops_request_query_headers_and_referrer():
    line=b'2026/12/08 [error] client sent invalid method, request: "GET /?SyntheticPrivateCanary=xyz HTTP/1.1", referrer: "https://bad.test/secret", host: "Bearer token"\n'
    actual=safe_proxy_line(line)
    assert b'SyntheticPrivateCanary' not in actual and b'bad.test' not in actual and b'Bearer token' not in actual and b'GET /' not in actual
    value=json.loads(actual);assert value['error_type']=='invalid_request' and value['level']=='error'


def test_safe_nginx_json_keeps_correlation_but_not_unknown_fields():
    actual=json.loads(safe_proxy_line(json.dumps({'service':'nginx','event':'http_request','trace_id':'a'*32,'request_id':'b'*32,'body':'SyntheticPrivateCanary','cookie':'forbidden'}).encode()))
    assert actual['trace_id']=='a'*32 and 'body' not in actual and 'cookie' not in actual


def test_pg_rotation_is_bounded_and_never_follows_backup_symlink(tmp_path,monkeypatch):
    # Tool imports are isolated; no service or database operation is invoked.
    import observability
    path=tmp_path/'postgres.log';outside=tmp_path/'keep-data';outside.write_bytes(b'preserved');path.with_name('postgres.log.1').symlink_to(outside)
    for _ in range(6):
        path.write_bytes(b'duration-event\n'*(800000));path.chmod(0o600);assert observability.rotate_postgres_log(path)
    assert outside.read_bytes()==b'preserved'
    assert path.stat().st_size==0
    assert len(list(tmp_path.glob('postgres.log.*')))==3
    assert all(f.stat().st_size<=10485760 and f.stat().st_mode&0o777==0o600 for f in tmp_path.glob('postgres.log.*'))


def test_pg_parser_fullmatch_no_raw_sql_or_primary_error_values():
    import observability
    base='2026-12-08 10:11:12.123 UTC [123] app=analyst_api trace='+'a'*32+' sqlstate=00000 LOG:  duration: 1.234 ms\n'
    event=observability.parse_postgres_duration(base);assert event['duration_ms']==1.234 and event['trace_id']=='a'*32
    assert set(event)=={'timestamp','service','level','event','duration_ms','trace_id','error_code'}
    for line in [base.rstrip()+' SELECT secret',base.replace('LOG:  duration: 1.234 ms','ERROR: invalid cast SyntheticPrivateCanary'),base.replace('a'*32,'0'*32),'untrusted '+base]:assert observability.parse_postgres_duration(line) is None


def test_pg_native_positions_partial_line_and_restart_do_not_duplicate(tmp_path,monkeypatch):
    import observability
    from runtime_logs import RotatingOutput
    monkeypatch.setattr(observability,'PRIVATE',tmp_path/'private');source=tmp_path/'postgres.log';target=tmp_path/'spool'/'postgres.log';sink=RotatingOutput(target)
    line='2026-12-08 10:11:12.123 UTC [123] app=analyst_api trace='+'b'*32+' sqlstate=00000 LOG:  duration: 3.000 ms\n'
    source.write_text(line[:-4]);meta={'log_sources':{'postgres':str(source)}};state=observability.forward_postgres(meta,sink,{})
    assert target.read_bytes()==b''
    with source.open('a') as f:f.write(line[-4:]+'ERROR SyntheticPrivateCanary\n')
    state=observability.forward_postgres(meta,sink,state);assert len(target.read_text().splitlines())==1
    observability.forward_postgres(meta,sink,state);assert len(target.read_text().splitlines())==1
    assert b'SyntheticPrivateCanary' not in target.read_bytes();sink.close()

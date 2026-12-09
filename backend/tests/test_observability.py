"""Tracing without a running collector: real SDK spans, threadpool context and safe data."""
import asyncio
import json
import time

import pytest
from starlette.concurrency import run_in_threadpool
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from app.core.telemetry import Telemetry, TraceBoundary, parse_context, safe_route
from app.api.v1.telemetry import browser_span
from app.core.http import APIError
from app.db.session import Database, DatabasePool
from opentelemetry import trace


def test_real_server_to_threadpool_database_spans_and_safe_json(capsys):
    exporter=InMemorySpanExporter();telemetry=Telemetry(enabled=True,exporter=exporter);telemetry.start()
    secret='password-SUPER-SECRET email@example.test SELECT private_body'
    class Connection:
        def execute(self,sql,params=()): return 1
    async def app(scope,receive,send):
        await run_in_threadpool(lambda: Database(Connection(),telemetry=telemetry).execute('SELECT %s',(secret,)))
        await send({'type':'http.response.start','status':200,'headers':[]})
        await send({'type':'http.response.body','body':b'ok'})
    sent=[]
    async def receive():return {'type':'http.request','body':b''}
    async def send(value):sent.append(value)
    try:
        asyncio.run(TraceBoundary(app,telemetry)({'type':'http','path':'/api/learning/works/'+secret,'method':'GET','headers':[(b'traceparent',b'00-'+b'1'*32+b'-'+b'2'*16+b'-01')]},receive,send))
        telemetry.provider.force_flush()
        spans=exporter.get_finished_spans();assert len(spans)==2
        server=next(s for s in spans if s.kind.name=='SERVER');database=next(s for s in spans if s.kind.name=='CLIENT')
        assert server.context.trace_id==int('1'*32,16) and server.parent.span_id==int('2'*16,16)
        assert database.parent.span_id==server.context.span_id
        assert database.context.trace_id==server.context.trace_id
        assert database.attributes['db.operation.name']=='SELECT'
        assert 'db.statement' not in database.attributes and secret not in repr(dict(database.attributes))
        headers=dict(sent[0]['headers']);assert headers[b'x-trace-id']==b'1'*32
        output=capsys.readouterr().out;assert secret not in output
        records=[json.loads(line) for line in output.splitlines()]
        assert {r['event'] for r in records}=={'db.SELECT','http.request'}
        assert all(r['trace_id']=='1'*32 for r in records)
    finally:telemetry.close()


@pytest.mark.parametrize('value',['', 'private@example.test', '00-'+'0'*32+'-'+'1'*16+'-01','00-'+'1'*32+'-'+'0'*16+'-01','x'*257,None,[]])
def test_invalid_trace_context_is_ignored_without_identity_or_exception(value):
    assert not trace.get_current_span(parse_context(value)).get_span_context().is_valid


def test_database_pool_reset_uses_bound_constant_no_trace_leak():
    seen=[]
    class Connection:
        def execute(self,*args):seen.append(args)
    pool=object.__new__(DatabasePool);pool.application_name='analyst_api'
    pool._reset(Connection())
    assert seen==[("SELECT set_config('application_name',%s,false)",('analyst_api',))]


def test_browser_span_is_real_otlp_without_freeform_fields():
    now=int(time.time()*1000)
    event={'kind':'fetch','path':'/api/account/me','method':'GET','status':200,'traceId':'1'*32,'spanId':'2'*16,'startMs':now-3,'endMs':now}
    span=browser_span(event,now)
    assert span['kind']==3 and span['traceId']=='1'*32 and span['endTimeUnixNano']==str(now*1000000)
    with pytest.raises(APIError):browser_span({**event,'message':'never-accept-PII'},now)
    for key,value in [('kind',[]),('method',{}),('errorType',[])]:
        with pytest.raises(APIError):browser_span({**event,key:value},now)
    assert safe_route('/api/learning/works/private@example.test')=='/api/learning/works/:id'


def test_browser_queue_is_bounded_and_nonblocking():
    telemetry=Telemetry(enabled=False)
    for _ in range(256):assert telemetry.enqueue_browser([])
    assert telemetry.enqueue_browser([]) is False


def test_database_failure_exports_sqlstate_type_and_lowercase_level_without_statement(capsys):
    exporter=InMemorySpanExporter();telemetry=Telemetry(enabled=True,exporter=exporter);telemetry.start()
    class DriverError(Exception): sqlstate='23505'
    class Connection:
        def execute(self,*args):raise DriverError('SELECT private password=never-export')
    try:
        with telemetry.tracer.start_as_current_span('safe test'):
            with pytest.raises(DriverError):Database(Connection(),telemetry=telemetry).execute('INSERT INTO private VALUES(%s)',('password',))
        telemetry.provider.force_flush()
        record=json.loads(capsys.readouterr().out)
        assert record['level']=='error' and record['error_code']=='23505' and record['error_type']=='DriverError'
        assert 'password' not in json.dumps(record) and 'private' not in json.dumps(record)
        span=next(s for s in exporter.get_finished_spans() if s.kind.name=='CLIENT')
        assert span.attributes['db.response.status_code']=='23505' and span.status.status_code.name=='ERROR'
    finally:telemetry.close()


def test_sdk_wire_export_ignores_shell_headers_proxies_certificates_and_resource_pii(monkeypatch):
    import requests
    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
    marker='CANARY-SHELL-SECRET'
    for name,value in {'OTEL_EXPORTER_OTLP_HEADERS':'authorization=Bearer%20'+marker+',x-secret='+marker,
        'OTEL_EXPORTER_OTLP_TRACES_HEADERS':'x-trace-secret='+marker,'HTTPS_PROXY':'http://'+marker+':1','HTTP_PROXY':'http://'+marker+':1',
        'OTEL_EXPORTER_OTLP_TRACES_CLIENT_KEY':'/private/'+marker,'OTEL_EXPORTER_OTLP_TRACES_CLIENT_CERTIFICATE':'/private/'+marker,
        'REQUESTS_CA_BUNDLE':'/private/'+marker,'OTEL_RESOURCE_ATTRIBUTES':'person.email='+marker+'@example.test'}.items():monkeypatch.setenv(name,value)
    sent=[]
    def send(session,request,**kwargs):
        sent.append((request,kwargs));response=requests.Response();response.status_code=200;response._content=b'';return response
    monkeypatch.setattr(requests.Session,'send',send)
    telemetry=Telemetry(enabled=True);telemetry.start()
    try:
        with telemetry.tracer.start_as_current_span('safe test'):pass
        assert telemetry.provider.force_flush(timeout_millis=3000)
        assert sent
        request,kwargs=sent[0]
        assert marker not in str(request.headers) and marker not in request.url and marker.encode() not in request.body
        assert 'authorization' not in request.headers and 'x-trace-secret' not in request.headers
        assert kwargs['proxies']=={} and kwargs['verify'] is True and kwargs['cert'] is None
        payload=ExportTraceServiceRequest.FromString(request.body)
        assert marker not in str(payload)
    finally:telemetry.close()

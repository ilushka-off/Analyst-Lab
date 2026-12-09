"""Opt-in, bounded tracing and allowlisted JSON events. Never records payloads or SQL."""
from __future__ import annotations

from contextlib import nullcontext
from contextvars import ContextVar
from datetime import datetime, timezone
import json
import os
import queue
import re
import threading
import time
import uuid
from urllib.parse import urlsplit

import httpx
import requests
from opentelemetry import context, trace
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.exporter.otlp.proto.http import Compression
from opentelemetry.trace import SpanKind, Status, StatusCode

REQUEST = ContextVar('analyst_telemetry_request', default={})
OUTPUT_LOCK = threading.Lock()
PAGES = {'/': '/', '/index.html': '/', '/learning': '/learning', '/learning.html': '/learning', '/interview': '/interview', '/interview.html': '/interview', '/sql': '/sql', '/sql.html': '/sql', '/api': '/api', '/api.html': '/api', '/lab': '/lab', '/lab.html': '/lab', '/live':'/live', '/live.html':'/live'}
STATIC_API = {'/api/account/me', '/api/account/login', '/api/account/logout', '/api/account/register', '/api/account/users', '/api/account/lab-access', '/api/learning', '/api/learning/statistics', '/api/learning/statistics/options', '/api/learning/review-queue', '/api/labs', '/api/customer/conversation'}


def safe_route(path):
    if path in PAGES: return PAGES[path]
    if path in STATIC_API: return path
    if not isinstance(path, str) or len(path) > 1024 or any(c in path for c in '?#\\\r\n'):
        return '/api/:unknown'
    parts = path.strip('/').split('/')
    # Only route vocabulary is retained. Every identifier and unknown segment is discarded.
    words = {'api','account','me','login','logout','register','refresh','lab-access','users','learning','lessons','homework','courses','topics','groups','members','enrollments','assignments','runs','practice','works','review','review-queue','options','submit','reviews','submissions','statistics','students','labs','exercises','visibility','interviews','sessions','state','history','assessment','time','start','reset','finish','stage','live','rooms','events','presence','questions','customer','conversation','media','assets','shell-access','upload','complete','materials','content','hls','retry','archive','restore'}
    if not parts or parts[0] != 'api': return '/:unknown'
    return '/' + '/'.join(word if word in words else ':id' for word in parts[:10])


def current_ids():
    value = trace.get_current_span().get_span_context()
    return {'trace_id': format(value.trace_id, '032x'), 'span_id': format(value.span_id, '016x')} if value.is_valid else {}


def deployment_environment():
    value = os.environ.get('ANALYST_ENV', 'local')
    if value not in {'local', 'stage', 'production'}:
        raise ValueError('ANALYST_ENV must be local, stage or production')
    return value


def emit(event, *, service='api', level='INFO', **fields):
    record = {'timestamp': datetime.now(timezone.utc).isoformat(timespec='milliseconds'), 'service': service, 'level': level.lower() if level.lower() in {'debug','info','warn','error'} else 'info', 'event': event,
              'env': deployment_environment(), **REQUEST.get(), **current_ids()}
    allowed = {'method','path','status','duration_ms','trace_id','span_id','request_id','error_type','error_code'}
    record.update({key: value for key, value in fields.items() if key in allowed})
    with OUTPUT_LOCK:
        print(json.dumps(record, ensure_ascii=True, separators=(',', ':')), flush=True)


def parse_context(value):
    if not isinstance(value, str) or len(value) > 256: return context.Context()
    # The official W3C propagator validates version/length/nonzero IDs; no tracestate or baggage.
    try: return TraceContextTextMapPropagator().extract({'traceparent': value})
    except Exception: return context.Context()


class CollectorSession(requests.Session):
    """SDK 1.46 merges OTEL_*_HEADERS even with headers={}; enforce the wire allowlist."""
    def __init__(self):
        super().__init__()
        self.trust_env=False
        self.headers.clear()

    def request(self, method, url, **kwargs):
        self.cookies.clear()
        self.cert=None
        self.verify=True
        self.auth=None
        self.proxies.clear()
        kwargs.update(headers={'Content-Type':'application/x-protobuf'},proxies={},verify=True,cert=None,allow_redirects=False)
        return super().request(method,url,**kwargs)


class Telemetry:
    def __init__(self, *, enabled=None, exporter=None, service='api'):
        self.enabled = os.environ.get('ANALYST_TELEMETRY_ENABLED') == '1' if enabled is None else enabled
        self.environment = deployment_environment()
        self.service, self.provider, self.tracer = service, None, None
        self.exporter = exporter
        self.endpoint = os.environ.get('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'http://127.0.0.1:14318/v1/traces')
        value = urlsplit(self.endpoint)
        if self.enabled and (value.scheme not in {'http','https'} or not value.hostname or value.username or value.password or value.query or value.fragment or value.path != '/v1/traces'):
            raise ValueError('OTLP traces endpoint must be a fixed HTTP(S) /v1/traces URL without credentials or query')
        self.browser_queue = queue.Queue(maxsize=256)
        self.stopped = threading.Event()
        self.browser_thread = None

    def start(self):
        if not self.enabled or self.provider: return
        # Resource.create() would merge arbitrary OTEL_RESOURCE_ATTRIBUTES from the shell.
        self.provider = TracerProvider(resource=Resource({'service.name': self.service, 'deployment.environment.name': self.environment, 'telemetry.sdk.language':'python'}), shutdown_on_exit=False)
        exporter = self.exporter or OTLPSpanExporter(endpoint=self.endpoint, timeout=2,headers={},session=CollectorSession(),compression=Compression.NoCompression)
        self.provider.add_span_processor(BatchSpanProcessor(exporter, max_queue_size=512, max_export_batch_size=64, schedule_delay_millis=1000, export_timeout_millis=2000))
        self.tracer = self.provider.get_tracer('analyst.manual', '1')
        self.browser_thread = threading.Thread(target=self._send_browser, name='analyst-browser-export', daemon=True)
        self.browser_thread.start()

    def close(self):
        self.stopped.set()
        if self.browser_thread: self.browser_thread.join(timeout=3)
        if self.provider: self.provider.shutdown()

    def _send_browser(self):
        with httpx.Client(timeout=1, trust_env=False, follow_redirects=False) as client:
            while not self.stopped.is_set():
                try: payload = self.browser_queue.get(timeout=.2)
                except queue.Empty: continue
                try: client.post(self.endpoint, json=payload).raise_for_status()
                except Exception: pass  # Deliberately drop on collector outage; never retry application actions.
                finally: self.browser_queue.task_done()

    def enqueue_browser(self, spans):
        payload = {'resourceSpans': [{'resource': {'attributes': [{'key':'service.name','value':{'stringValue':'frontend'}}, {'key':'deployment.environment.name','value':{'stringValue':self.environment}}]}, 'scopeSpans':[{'scope':{'name':'analyst.browser','version':'1'},'spans':spans}]}]}
        try: self.browser_queue.put_nowait(payload); return True
        except queue.Full: return False

    def db_span(self, operation):
        if not self.tracer or not trace.get_current_span().get_span_context().is_valid: return nullcontext(None)
        return self.tracer.start_as_current_span('postgresql '+operation, kind=SpanKind.CLIENT, attributes={'db.system.name':'postgresql','db.operation.name':operation}, record_exception=False, set_status_on_exception=False)


class TraceBoundary:
    def __init__(self, app, telemetry): self.app, self.telemetry = app, telemetry

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http' or not self.telemetry.tracer or scope['path'] == '/healthz' or scope['path'].startswith('/api/telemetry/'):
            return await self.app(scope, receive, send)
        headers = {}
        for key, value in scope.get('headers', []):
            key = key.decode('latin1').lower()
            if key in headers: headers[key] = ''
            else: headers[key] = value.decode('latin1')
        request_id = headers.get('x-request-id','')
        if not re.fullmatch('[a-f0-9]{32}', request_id): request_id = uuid.uuid4().hex
        method = scope.get('method','GET')
        if method not in {'GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'}: method = 'OTHER'
        path, status, started = safe_route(scope['path']), 500, time.monotonic()
        token = REQUEST.set({'request_id':request_id,'method':method,'path':path})
        try:
            with self.telemetry.tracer.start_as_current_span(method+' '+path, context=parse_context(headers.get('traceparent')), kind=SpanKind.SERVER,
                    attributes={'http.request.method':method,'http.route':path}, record_exception=False,set_status_on_exception=False) as span:
                async def traced_send(message):
                    nonlocal status
                    if message['type'] == 'http.response.start':
                        status = message['status']; ids = current_ids()
                        span.set_attribute('http.response.status_code',status)
                        outbound = [(k,v) for k,v in message.get('headers',[]) if k.lower() not in {b'x-trace-id',b'x-request-id',b'traceparent'}]
                        outbound.extend([(b'x-request-id',request_id.encode()),(b'x-trace-id',ids['trace_id'].encode()),(b'traceparent',f'00-{ids["trace_id"]}-{ids["span_id"]}-{int(span.get_span_context().trace_flags):02x}'.encode())])
                        message = {**message,'headers':outbound}
                    await send(message)
                try: await self.app(scope, receive, traced_send)
                except BaseException as error:
                    span.set_status(Status(StatusCode.ERROR))
                    emit('http.error',service=self.telemetry.service,level='ERROR',error_type=type(error).__name__)
                    raise
                finally:
                    if status >= 500: span.set_status(Status(StatusCode.ERROR))
                    emit('http.request',service=self.telemetry.service,status=status,duration_ms=round((time.monotonic()-started)*1000,3))
        finally: REQUEST.reset(token)

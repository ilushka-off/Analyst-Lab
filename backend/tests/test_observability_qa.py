"""Independent observability boundaries, real pool reset and no payload export."""
import copy,json,os,queue,threading,time
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
import pytest
import psycopg
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from app.core.http import APIError
from app.api.v1.telemetry import browser_span,router
from app.core.telemetry import Telemetry,parse_context,safe_route
from app.db.session import DatabasePool
from app.core.config import Settings
from test_accounts_learning import env,headers,NOW,ORIGIN


def event(**updates):
 return {'kind':'fetch','path':'/api/learning/statistics','method':'GET','status':200,'traceId':'1'*32,'spanId':'2'*16,'parentSpanId':'3'*16,'startMs':NOW-10,'endMs':NOW,**updates}

@pytest.mark.parametrize('changes',[
 {'kind':[]},{'kind':{}},{'method':[]},{'method':{}},{'errorType':[]},{'errorType':{}},
 {'traceId':'0'*32},{'traceId':'A'*32},{'spanId':'0'*16},{'spanId':'2'*15},{'parentSpanId':'2'*16},
 {'startMs':True},{'endMs':float(NOW)},{'startMs':NOW+1},{'startMs':NOW-300001},
 {'status':True},{'status':600},{'path':'/api/learning/statistics?password=QA_PRIVATE'},
 {'path':'/api/learning/statistics\nCookie: QA_PRIVATE'},{'message':'QA_PRIVATE'},
 {'attributes':{'body':'QA_PRIVATE'}},{'stack':'QA_PRIVATE'}, {'kind':'error','method':None,'status':None,'errorType':'user_supplied_text'},
])
def test_qa_invalid_typed_or_private_fields_are_api400(changes):
 with pytest.raises(APIError)as error:browser_span(event(**changes),NOW)
 assert error.value.status==400


def test_qa_event_export_is_allowlisted_without_any_freeform_payload():
 value=browser_span(event(errorType='http'),NOW)
 assert value['parentSpanId']=='3'*16 and value['traceId']=='1'*32
 keys={a['key']for a in value['attributes']}
 assert keys=={'http.route','http.request.method','http.response.status_code','error.type'}
 assert value['startTimeUnixNano']==str((NOW-10)*1000000)
 assert not any(key in json.dumps(value)for key in('password','cookie','statement','params','stack'))


@pytest.fixture
def telemetry_api(env):
 class Sink:
  enabled=True
  def __init__(self):self.queue=queue.Queue(maxsize=1)
  def enqueue_browser(self,spans):
   try:self.queue.put_nowait(spans);return True
   except queue.Full:return False
 env.app.state.telemetry=Sink();env.app.include_router(router);return env


def test_qa_endpoint_accepts_bounded_anonymous_events_drops_full_queue_and_requires_origin(telemetry_api,capsys):
 e=telemetry_api
 r=e.client.post('/api/telemetry/traces',json={'events':[event()]},headers={'Origin':ORIGIN});assert r.status_code==202 and r.json()=={'accepted':1,'dropped':0}
 r=e.client.post('/api/telemetry/traces',json={'events':[event()]},headers={'Origin':ORIGIN});assert r.status_code==202 and r.json()=={'accepted':0,'dropped':1}
 for h in ({},{'Origin':'http://evil.invalid'},{'Origin':ORIGIN,'Sec-Fetch-Site':'cross-site'}):
  assert e.client.post('/api/telemetry/traces',json={'events':[event()]},headers=h).status_code==403
 out=capsys.readouterr().out
 assert 'browser.fetch'in out and 'trace_id'in out and 'statement'not in out


def test_qa_endpoint_rejects_raw_otlp_oversize_and_too_many_events_before_emitting(telemetry_api,capsys):
 e=telemetry_api
 for body in [{'resourceSpans':[]},{'events':[]},{'events':[event()]*11},{'events':[event(message='QA_BODY_CANARY')]},{'events':[event()],'password':'QA_BODY_CANARY'}]:
  assert e.client.post('/api/telemetry/traces',json=body,headers={'Origin':ORIGIN}).status_code==400
 r=e.client.post('/api/telemetry/traces',content='{"events":[],"padding":"'+'X'*17000+'"}',headers={'Origin':ORIGIN,'Content-Type':'application/json'});assert r.status_code==413
 assert 'QA_BODY_CANARY'not in capsys.readouterr().out


def test_qa_rate_limit_is_bounded_and_endpoint_never_changes_business_rows(telemetry_api,monkeypatch):
 e=telemetry_api
 from app.api.v1 import telemetry as module
 from app.services.accounts import rate_limit as actual
 monkeypatch.setattr(module,'rate_limit',lambda db,scope,identity,maximum,window,now:actual(db,scope,identity,2,window,now))
 with e.db.connect()as db:before=db.all('SELECT id,email,role,updated_at FROM account_users ORDER BY id')
 statuses=[e.client.post('/api/telemetry/traces',json={'events':[event()]},headers={'Origin':ORIGIN}).status_code for _ in range(3)]
 assert statuses==[202,202,429]
 with e.db.connect()as db:assert db.all('SELECT id,email,role,updated_at FROM account_users ORDER BY id')==before


def make_pool(maximum=1):
 url=os.environ['ANALYST_TEST_DATABASE_URL'];sink=InMemorySpanExporter();telemetry=Telemetry(enabled=True,exporter=sink);telemetry.start();pool=DatabasePool(Settings(database_url=url,redis_url=os.environ.get('REDIS_URL','redis://127.0.0.1:56489/0'),pool_min_size=1,pool_max_size=maximum),telemetry);pool.open();return telemetry,pool,sink


def raw_name(pool):
 with pool.pool.connection()as c:return c.execute("SELECT current_setting('application_name') AS name").fetchone()['name']


def test_qa_real_pool_resets_application_name_after_success_and_error_and_exports_no_sql(capsys):
 telemetry,pool,sink=make_pool();canary='QA_SQL_BIND_PRIVATE_7d2ef9'
 try:
  assert raw_name(pool)in('', 'analyst_api')
  with telemetry.tracer.start_as_current_span('qa.request')as span:
   traceid=format(span.get_span_context().trace_id,'032x')
   with pool.connect()as db:
    assert db.first("SELECT current_setting('application_name') AS name")['name']=='analyst_api trace='+traceid
    assert db.first('SELECT %s AS payload',(canary,))['payload']==canary
  assert raw_name(pool)=='analyst_api'
  with pytest.raises(RuntimeError):
   with telemetry.tracer.start_as_current_span('qa.failure',record_exception=False,set_status_on_exception=False):
    with pool.connect()as db:
     db.first('SELECT 1');raise RuntimeError(canary)
  assert raw_name(pool)=='analyst_api'
  telemetry.provider.force_flush()
  rendered=json.dumps([{'name':s.name,'attributes':dict(s.attributes),'events':[dict(e.attributes)for e in s.events]}for s in sink.get_finished_spans()],default=str)
  assert canary not in rendered and 'db.statement'not in rendered and 'db.query.text'not in rendered
  assert canary not in capsys.readouterr().out
 finally:pool.close();telemetry.close()


def test_qa_real_cancel_resets_pool_and_stale_cancel_does_not_cancel_next_lease():
 telemetry,pool,sink=make_pool()
 try:
  with telemetry.tracer.start_as_current_span('qa.cancel'):
   with pool.connect()as old:
    timer=threading.Timer(.1,old.cancel);timer.start()
    try:
     with pytest.raises(psycopg.errors.QueryCanceled):old.first('SELECT pg_sleep(5)')
    finally:timer.join(2)
  assert raw_name(pool)=='analyst_api'
  with telemetry.tracer.start_as_current_span('qa.next'):
   with pool.connect()as nextdb:
    old.cancel();assert nextdb.first('SELECT 1 AS ok')['ok']==1
  assert raw_name(pool)=='analyst_api'
 finally:pool.close();telemetry.close()


def test_qa_concurrent_trace_ids_never_bleed_between_real_pooled_connections():
 telemetry,pool,sink=make_pool(2);barrier=threading.Barrier(2)
 def run(number):
  with telemetry.tracer.start_as_current_span('qa.concurrent.'+str(number))as span:
   tid=format(span.get_span_context().trace_id,'032x')
   with pool.connect()as db:
    barrier.wait(3);name=db.first("SELECT current_setting('application_name') AS name, pg_sleep(.05)")['name'];assert name=='analyst_api trace='+tid;return tid
 try:
  with ThreadPoolExecutor(max_workers=2)as executor:ids=list(executor.map(run,[1,2]))
  assert ids[0]!=ids[1]
  assert raw_name(pool)=='analyst_api'
 finally:pool.close();telemetry.close()

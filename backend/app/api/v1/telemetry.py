"""Strict same-origin browser telemetry; this is not an arbitrary OTLP proxy."""
import re
from fastapi import APIRouter, Request
from app.core.http import APIError, client_ip, now_ms, read_json, reply, same_origin
from app.core.telemetry import emit, safe_route
from app.db.session import get_db
from app.services.accounts import rate_limit

router=APIRouter(prefix='/api/telemetry',tags=['telemetry'])
FIELDS={'kind','path','method','status','traceId','spanId','parentSpanId','startMs','endMs','errorType'}
METHODS={'GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'}
ERRORS={'error','type_error','syntax_error','network','http','unknown'}


def browser_span(event,now):
    bad=lambda: APIError(400,'Некорректное событие диагностики.')
    if not isinstance(event,dict) or set(event)-FIELDS or not {'kind','path','traceId','spanId','startMs','endMs'}<=set(event): raise bad()
    kind,path=event['kind'],event['path']
    if not isinstance(kind,str) or kind not in {'navigation','error','fetch'} or not isinstance(path,str) or len(path)>160 or safe_route(path)!=path: raise bad()
    for key,size in [('traceId',32),('spanId',16)]:
        value=event[key]
        if not isinstance(value,str) or not re.fullmatch('[a-f0-9]{'+str(size)+'}',value) or not int(value,16): raise bad()
    parent=event.get('parentSpanId')
    if parent is not None and (not isinstance(parent,str) or not re.fullmatch('[a-f0-9]{16}',parent) or not int(parent,16) or parent==event['spanId']): raise bad()
    start,end=event['startMs'],event['endMs']
    if type(start) is not int or type(end) is not int or not now-300000<=start<=end<=now+30000 or end-start>120000: raise bad()
    method,status=event.get('method'),event.get('status')
    if kind=='fetch':
        if not isinstance(method,str) or method not in METHODS or type(status) is not int or not 0<=status<=599: raise bad()
    elif method is not None or status is not None: raise bad()
    error=event.get('errorType')
    if error is not None and (not isinstance(error,str) or error not in ERRORS): raise bad()
    if kind=='error' and error is None: raise bad()
    attributes=[{'key':'http.route','value':{'stringValue':path}}]
    if method: attributes.append({'key':'http.request.method','value':{'stringValue':method}})
    if status: attributes.append({'key':'http.response.status_code','value':{'intValue':str(status)}})
    if error: attributes.append({'key':'error.type','value':{'stringValue':error}})
    result={'traceId':event['traceId'],'spanId':event['spanId'],'name':(method+' '+path) if kind=='fetch' else 'browser.'+kind,
            'kind':3 if kind=='fetch' else 1,'startTimeUnixNano':str(start*1000000),'endTimeUnixNano':str(end*1000000),
            'attributes':attributes,'status':{'code':2 if kind=='error' or kind=='fetch' and (status==0 or status>=400) else 0}}
    if parent: result['parentSpanId']=parent
    return result


@router.get('/config')
def config(request:Request):
    return reply({'enabled':request.app.state.telemetry.enabled})


@router.post('/traces')
def ingest(request:Request):
    same_origin(request)
    telemetry=request.app.state.telemetry
    if not telemetry.enabled: raise APIError(404,'Диагностика выключена.')
    body=read_json(request,allowed={'events'},max_bytes=16384)
    events=body.get('events')
    if not isinstance(events,list) or not 1<=len(events)<=10: raise APIError(400,'Передайте от одного до десяти событий.')
    now=now_ms(request)
    spans=[browser_span(event,now) for event in events]
    with get_db(request) as database: rate_limit(database,'browser-telemetry',client_ip(request),120,60000,now)
    queued=telemetry.enqueue_browser(spans)
    for event in events:
        fields={'path':event['path'],'trace_id':event['traceId'],'span_id':event['spanId'],'duration_ms':event['endMs']-event['startMs']}
        if event['kind']=='fetch': fields.update(method=event['method'],status=event['status'])
        if 'errorType' in event: fields['error_type']=event['errorType']
        level='error' if event['kind']=='error' or event.get('status')==0 or event.get('status',0)>=500 else 'warn' if event.get('status',0)>=400 else 'info'
        emit('browser.'+event['kind'],service='frontend',level=level,**fields)
    return reply({'accepted':len(spans) if queued else 0,'dropped':0 if queued else len(spans)},202)

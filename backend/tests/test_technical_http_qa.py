"""Independent Bearer challenge regression on disposable PostgreSQL schemas."""
import asyncio
import pytest
from starlette.responses import Response
from app.core.config import Settings
from app.main import RequestBoundary
from test_accounts_learning import env, headers, NOW


def challenge(response):
 values=response.headers.get_list('www-authenticate')
 assert len(values)==1
 assert values[0]in('Bearer','Bearer realm="analyst-lab"')
 assert 'basic'not in values[0].lower() and 'error'not in values[0].lower()
 assert 'no-store'in response.headers['cache-control']
 return values[0]

@pytest.mark.parametrize('bad',[None,'Basic QA_HEADER_PRIVATE','Bearer al_access_short','Bearer al_access_'+'q'*43])
def test_qa_cookie_or_invalid_header_cannot_fallback_and_challenge_never_reflects_input(env,bad):
 h={'Cookie':env.cookies['student']}
 if bad is not None:h['Authorization']=bad
 response=env.client.get('/api/account/me',headers=h)
 assert response.status_code==401;challenge(response)
 assert response.headers['vary']=='Authorization, Cookie'
 assert 'QA_HEADER_PRIVATE'not in str(response.headers)


def test_qa_duplicate_bearer_and_expiry_have_single_safe_challenge(env):
 response=env.client.get('/api/account/me',headers=[('Cookie',env.cookies['student']),('Authorization','Bearer '+env.tokens['student']),('Authorization','Bearer '+env.tokens['teacher'])])
 assert response.status_code==401;challenge(response)
 env.app.state.clock=lambda:NOW+900000
 response=env.client.get('/api/account/me',headers=headers(env,'student'));assert response.status_code==401;challenge(response)


def test_qa_forbidden_notfound_and_success_keep_status_without_challenge(env):
 for endpoint,status in[('/api/account/users',403),('/api/no-such-technical-qa-route',404),('/api/account/me',200)]:
  response=env.client.get(endpoint,headers=headers(env,'student'));assert response.status_code==status
  assert 'www-authenticate'not in response.headers
  assert 'no-store'in response.headers['cache-control']


@pytest.mark.parametrize('raw_headers',[
 [],[(b'WWW-Authenticate',b'Basic realm="QA_PRIVATE"')],
 [(b'www-authenticate',b'Bearer token="QA_PRIVATE"'),(b'WWW-Authenticate',b'Basic private')],
 [(b'www-authenticate',b'Bearer')],
])
def test_qa_direct_asgi_401_cannot_bypass_challenge_normalization(raw_headers):
 async def app(scope,receive,send):
  await send({'type':'http.response.start','status':401,'headers':[(b'content-type',b'application/json'),*raw_headers]})
  await send({'type':'http.response.body','body':b'{"error":"unauthorized"}'})
 boundary=RequestBoundary(app,Settings(database_url='postgresql://unused.invalid/unused',redis_url='redis://unused.invalid/0'))
 sent=[]
 async def receive():return {'type':'http.request','body':b'','more_body':False}
 async def send(value):sent.append(value)
 scope={'type':'http','path':'/api/test','method':'GET','headers':[],'client':('127.0.0.1',1)}
 asyncio.run(boundary(scope,receive,send));start=sent[0];values=[v for k,v in start['headers']if k.lower()==b'www-authenticate'];assert len(values)==1
 assert values[0]in(b'Bearer',b'Bearer realm="analyst-lab"')
 assert b'QA_PRIVATE'not in b' '.join(v for k,v in start['headers']);assert b'no-store'in next(v for k,v in start['headers']if k.lower()==b'cache-control')

"""HTTP challenge contract independent of message text and cookie fallback."""
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.responses import Response
from app.core.config import Settings
from app.core.http import BEARER_CHALLENGE,reply
from app.main import RequestBoundary
from test_accounts_learning import env,headers,ORIGIN


def assert_challenge(response,expected=BEARER_CHALLENGE):
    assert response.status_code==401
    assert response.headers.get_list('www-authenticate')==[expected]
    assert response.headers['cache-control']=='private, no-store'
    assert 'Basic' not in response.headers['www-authenticate']


def test_direct_response_boundary_normalizes_duplicates_without_echo():
    app=FastAPI();app.add_middleware(RequestBoundary,settings=Settings(database_url='postgresql://unused.invalid/unused',redis_url='redis://unused',public_origin=ORIGIN))
    @app.get('/native')
    def native():
        r=Response(status_code=401);r.raw_headers +=[(b'www-authenticate',b'Basic realm="CANARY"'),(b'www-authenticate',b'Bearer error_description="CANARY"')];return r
    assert_challenge(TestClient(app).get('/native'))


@pytest.mark.parametrize('auth',[None,'Basic CANARY','Bearer al_access_'+('x'*43)])
def test_protected_json_challenge_no_cookie_fallback_or_token_echo(env,auth):
    h={'Cookie':env.cookies['student']}
    if auth is not None:h['Authorization']=auth
    r=env.client.get('/api/account/me',headers=h);assert_challenge(r)
    assert 'CANARY' not in str(r.headers) and ('x'*43) not in str(r.headers)
    assert r.headers['vary']=='Authorization, Cookie'


def test_duplicate_headers_and_native_access_have_one_challenge(env):
    h=[('Cookie',env.cookies['student']),('Authorization','Bearer '+env.tokens['student']),('Authorization','Bearer '+env.tokens['teacher'])]
    assert_challenge(env.client.get('/api/account/me',headers=h))
    assert_challenge(env.client.get('/api/account/lab-access',headers=h))
    assert_challenge(env.client.get('/api/account/lab-access'))


def test_forbidden_and_concealed_status_are_not_reclassified(env):
    r=env.client.get('/api/account/users',headers=headers(env,'student'));assert r.status_code==403 and 'www-authenticate' not in r.headers
    r=reply({'error':'hidden'},404);assert r.status_code==404 and 'www-authenticate' not in r.headers


def test_control_plane_origin_and_logout_semantics_unchanged(env):
    assert_challenge(env.client.post('/api/account/refresh',headers={'Origin':ORIGIN},json={}))
    r=env.client.post('/api/account/login',headers={'Origin':'https://else.invalid'},json={});assert r.status_code==403 and 'www-authenticate' not in r.headers
    r=env.client.post('/api/account/logout',headers={'Origin':ORIGIN,'Authorization':'Bearer al_access_'+('x'*43)},json={});assert_challenge(r,'Bearer');assert 'Max-Age=0' in r.headers['set-cookie']

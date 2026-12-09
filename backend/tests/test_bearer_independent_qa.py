"""Independent API-client logout and expired browser control-plane regression."""
from test_accounts_learning import env,headers,NOW,ORIGIN,PASSWORD
from app.accounts.service import hash_token


def test_qa_login_then_bearer_only_logout_revokes_parent_and_access(env):
 e=env
 login=e.client.post('/api/account/login',json={'email':e.users['student']['email'],'password':PASSWORD},headers={'Origin':ORIGIN});assert login.status_code==200
 access=login.json()['accessToken'];e.client.cookies.clear()
 auth={'Origin':ORIGIN,'Authorization':'Bearer '+access}
 assert e.client.get('/api/account/me',headers=auth).status_code==200
 response=e.client.post('/api/account/logout',headers=auth)
 assert 'cookie'not in response.request.headers,'The regression must use only account Bearer'
 assert response.status_code==200
 assert e.client.get('/api/account/me',headers=auth).status_code==401,'A successful logout must actually revoke a Bearer-only API client'
 with e.db.connect()as db:assert db.first('SELECT COUNT(*) AS n FROM account_access_tokens WHERE token_hash=%s',(hash_token(access),))['n']==0


def test_qa_expired_cookie_session_can_still_clear_browser_cookie_without_access(env):
 e=env;e.app.state.clock=lambda:NOW+1000001;e.client.cookies.clear()
 cookie={'Origin':ORIGIN,'Cookie':e.cookies['student']}
 assert e.client.post('/api/account/refresh',headers=cookie).status_code==401
 response=e.client.post('/api/account/logout',headers=cookie)
 assert response.status_code==200 and 'Max-Age=0'in response.headers['set-cookie']
 assert e.client.get('/api/account/me',headers={'Origin':ORIGIN,'Cookie':e.cookies['student']}).status_code==401

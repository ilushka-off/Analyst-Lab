from test_accounts_learning import env, headers, NOW, ORIGIN
from test_bearer_auth import access_headers, refresh, cookie_headers


def test_bearer_only_logout_revokes_parent_and_sibling_access(env):
    sibling=refresh(env).json()['accessToken'];token=env.tokens['student'];env.client.cookies.clear()
    result=env.client.post('/api/account/logout',headers=access_headers(token))
    assert result.status_code==200
    for access in [token,sibling]:assert env.client.get('/api/account/me',headers=access_headers(access)).status_code==401
    assert env.client.get('/api/account/me',headers=access_headers(env.tokens['teacher'])).status_code==200
    assert refresh(env).status_code==401


def test_expired_bearer_logout_without_cookie_refuses_authentication(env):
    env.client.cookies.clear();env.app.state.clock=lambda:NOW+900000
    result=env.client.post('/api/account/logout',headers=access_headers(env.tokens['student']))
    assert result.status_code==401 and result.headers['www-authenticate']=='Bearer'
    # Expired credential grants no parent lookup/revocation. Cookie can recover.
    assert refresh(env).status_code==200


def test_invalid_bearer_logout_can_clear_explicit_cookie_control_plane(env):
    result=env.client.post('/api/account/logout',headers=cookie_headers(env,Authorization='Bearer malformed'))
    assert result.status_code==401 and 'Max-Age=0' in result.headers['set-cookie']
    assert refresh(env).status_code==401
    assert env.client.get('/api/account/me',headers=access_headers(env.tokens['student'])).status_code==401

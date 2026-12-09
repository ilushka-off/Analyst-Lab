from types import SimpleNamespace
import pytest
from test_accounts_learning import env, headers, NOW, ORIGIN
from test_interviews_live import rooms, create, config, cap, live_task

SECRET='G'*43


def grant(e,room,lab,kind='interview',role='candidate',account=None):
    prefix='/api/interviews/' if kind=='interview' else '/api/live/rooms/'
    return e.client.post(prefix+room['id']+'/shell-access',json={'lab':lab},headers=cap(e,room,role,account))


def check(e,room,lab,token,kind='interview',account=None,**extra):
    e.app.state.media_store=SimpleNamespace(settings=SimpleNamespace(relay_token=SECRET))
    prefix='/api/interviews/' if kind=='interview' else '/api/live/rooms/'
    urlkind='guest-lab' if kind=='interview' else 'guest-live'
    cookie='analyst_guest_shell='+token
    if account:cookie+='; '+e.cookies[account]
    h={'Cookie':cookie,'X-Analyst-HTML-Gate':SECRET,'X-Original-URI':f'/{urlkind}/{room["id"]}/{lab}',**extra}
    return e.client.get(prefix+room['id']+'/shell-access?lab='+lab,headers=h)


def test_anonymous_interview_grant_scoped_cookie_and_no_json_fallback(rooms):
    e=rooms;r=create(e);x=grant(e,r,'debug');assert x.status_code==200
    assert x.json()['url']==f'/guest-lab/{r["id"]}/debug'
    cookie=x.headers['set-cookie'];assert 'HttpOnly' in cookie and 'SameSite=Strict' in cookie and 'Max-Age=300' in cookie and f'Path=/guest-lab/{r["id"]}/' in cookie
    assert check(e,r,'debug',r['candidateToken']).status_code==204
    assert e.client.get('/api/account/me',headers={'Cookie':'analyst_guest_shell='+r['candidateToken']}).status_code==401
    assert e.client.get('/api/interviews/'+r['id'],headers={'Cookie':'analyst_guest_shell='+r['candidateToken']}).status_code==401


def test_cross_room_lab_expiry_and_private_gate_negative(rooms):
    e=rooms;a=create(e);b=create(e)
    assert check(e,b,'debug',a['candidateToken']).status_code==403
    assert check(e,a,'sql',a['candidateToken']).status_code==403
    assert grant(e,a,'sql').status_code==403
    assert check(e,a,'debug',a['candidateToken'],**{'X-Analyst-HTML-Gate':'wrong'}).status_code==401
    assert check(e,a,'debug',a['candidateToken'],**{'X-Original-URI':f'/guest-lab/{b["id"]}/debug'}).status_code==403
    e.app.state.clock=lambda:NOW+3600000
    assert check(e,a,'debug',a['candidateToken']).status_code==410


def test_observer_grant_requires_fresh_staff_and_cookie_navigation(rooms):
    e=rooms;r=create(e)
    assert grant(e,r,'debug',role='observer').status_code==401
    assert grant(e,r,'debug',role='observer',account='student').status_code==403
    assert grant(e,r,'debug',role='observer',account='teacher').status_code==200
    assert check(e,r,'debug',r['observerToken']).status_code==401
    assert check(e,r,'debug',r['observerToken'],account='student').status_code==403
    assert check(e,r,'debug',r['observerToken'],account='teacher').status_code==204
    with e.db.connect() as db:db.run('UPDATE account_users SET auth_version=auth_version+1 WHERE id=%s',(e.users['teacher']['id'],))
    assert check(e,r,'debug',r['observerToken'],account='teacher').status_code==401


def test_live_grant_scoped_to_its_lab_and_original_cookie_paths(rooms):
    e=rooms;r=e.client.post('/api/live/rooms',json={'lab':'er','taskPayload':live_task()},headers=headers(e,'teacher')).json()
    x=grant(e,r,'er','live');assert x.status_code==200 and x.json()['url']==f'/guest-live/{r["id"]}/er'
    assert check(e,r,'er',r['candidateToken'],'live').status_code==204
    assert check(e,r,'sql',r['candidateToken'],'live').status_code==403
    assert grant(e,r,'er','live',role='observer').status_code==401

"""Statistics use unique assignments and immutable submissions, never artifacts."""
import uuid
from test_accounts_learning import env,headers
from test_submissions_qa import coursework,answer,submit,decide,current,mutation


def test_saved_work_lifecycle_is_counted_once_and_open_is_not_start(coursework):
    e=coursework;p='/api/learning/statistics'
    data=e.client.get(p,headers=headers(e,'teacher'));assert data.status_code==200,data.text
    m=data.json()['totals'];assert m['assigned']==1 and m['opened']==1 and m['started']==0 and m['accepted']==0
    answer(e);submit(e);decide(e);answer(e,'second version');submit(e);decide(e,decision='accepted',text='Accepted')
    data=e.client.get(p,headers=headers(e,'teacher')).json();m=data['totals']
    assert m['assigned']==1 and m['started']==1 and m['accepted']==1 and m['everSubmitted']==1 and m['submissionAttempts']==2
    detail=e.client.get(p+'/students/'+e.users['student']['id'],headers=headers(e,'teacher'))
    assert detail.status_code==200,detail.text
    assert len(detail.json()['works'])==1 and detail.json()['works'][0]['status']=='accepted'
    assert 'second version' not in detail.text


def test_all_dimensions_and_options_are_scoped_and_do_not_return_answers(coursework):
    e=coursework;answer(e,'private diagram body');submit(e)
    for key in ['student','group','course','topic','lab','grade','domain','status']:
        response=e.client.get('/api/learning/statistics?groupBy='+key,headers=headers(e,'teacher'))
        assert response.status_code==200,response.text
        assert response.json()['totals']['assigned']==1 and len(response.json()['rows'])==1
        assert 'private diagram body' not in response.text
    response=e.client.get('/api/learning/statistics/options',headers=headers(e,'teacher'))
    assert response.status_code==200,response.text
    assert response.json()['students'][0]['id']==e.users['student']['id']
    assert e.client.get('/api/learning/statistics?studentId='+e.users['teacher']['id'],headers=headers(e,'student')).status_code==403


def test_invalid_filters_and_date_order_are_rejected(env):
    for query in ['from=2026-02-30','from=2026-12-10&to=2026-12-09','offset=-1','limit=101','grade=expert','studentId=bad','groupBy=secret','x=1','lab=sql&lab=er','search=%00']:
        r=env.client.get('/api/learning/statistics?'+query,headers=headers(env,'admin'));assert r.status_code==400,(query,r.text)
    assert env.client.get('/api/learning/statistics',headers=headers(env)).status_code==401
    assert env.client.post('/api/learning/statistics',json={},headers=headers(env,'admin')).status_code==405


def test_saved_task_filter_uses_snapshot_when_homework_changes(coursework):
    e=coursework
    with e.db.connect() as db:
        db.run("UPDATE learning_homework SET lab='sql',level='senior',domain_id='booking',title='Changed after opening' WHERE id=(SELECT homework_id FROM interview_sessions WHERE id=%s)",(e.work_id,))
    original=e.client.get('/api/learning/statistics?lab=debug&grade=middle&domainId=bookstore',headers=headers(e,'teacher'))
    assert original.status_code==200,original.text
    assert original.json()['totals']['assigned']==1
    changed=e.client.get('/api/learning/statistics?lab=sql&grade=senior&domainId=booking',headers=headers(e,'teacher'))
    assert changed.json()['totals']['assigned']==0



def test_expected_actor_stops_cookie_flip_for_report_options_and_detail(coursework):
    e=coursework
    verified=e.client.get('/api/account/me',headers=headers(e,'student')).json()['user']['id']
    for suffix in ['', '/options','/students/'+e.users['student']['id']]:
        response=e.client.get('/api/learning/statistics'+suffix+'?expectedActorId='+verified,headers=headers(e,'admin'))
        assert response.status_code==403 and response.json()['code']=='STATISTICS_ACTOR_CHANGED'
        assert 'rows' not in response.json() and 'works' not in response.json()
        allowed=e.client.get('/api/learning/statistics'+suffix+'?expectedActorId='+e.users['admin']['id'],headers=headers(e,'admin'))
        assert allowed.status_code==200,allowed.text
    assert e.client.get('/api/learning/statistics?expectedActorId=bad',headers=headers(e,'student')).status_code==400

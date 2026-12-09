"""Independent AL-006 semantics and authorization on random PostgreSQL schemas."""
from datetime import datetime, timezone
import copy
import json
from urllib.parse import urlencode

import pytest

from test_accounts_learning import env, headers, lesson_payload, NOW
from test_learning_courses import post, put, enroll
from test_submissions_qa import add_actor, answer, submit, decide, mutation


@pytest.fixture
def population(env):
    e=env;add_actor(e,'second_student','student');add_actor(e,'other_teacher','teacher')
    e.course=post(e,'courses',{'title':'QA course','description':'Stats cohort','published':True})['course']
    e.topic=post(e,'topics',{'courseId':e.course['id'],'title':'QA topic','position':1})['topic']
    payload=lesson_payload();payload['topicId']=e.topic['id'];payload['homework'].append({'title':'QA sequence','description':'Explain message order','lab':'sequence','domainId':'bookstore','level':'junior','minutes':5,'exerciseId':'sequence-bookstore-junior'})
    e.lesson=post(e,'lessons',payload)['lesson'];e.hw1,e.hw2=e.lesson['homework']
    e.g1=post(e,'groups',{'name':'QA group one','description':''})['group'];e.g2=post(e,'groups',{'name':'QA group two','description':''})['group']
    for group in [e.g1,e.g2]:enroll(e,e.course,group)
    put(e,'groups/'+e.g1['id']+'/members',{'email':e.users['second_student']['email'],'active':True})
    for group,homeworks in [(e.g1,[e.hw1,e.hw2]),(e.g2,[e.hw1])]:
        for homework in homeworks:put(e,'groups/'+group['id']+'/assignments/'+homework['id'],{'active':True})
    return e


def stats(e,role='teacher',**query):
    response=e.client.get('/api/learning/statistics'+('?' + urlencode(query) if query else ''),headers=headers(e,role))
    assert response.status_code==200,response.text
    return response.json()


def detail(e,student='student',role='teacher',**query):
    response=e.client.get('/api/learning/statistics/students/'+e.users[student]['id']+('?' + urlencode(query) if query else ''),headers=headers(e,role))
    assert response.status_code==200,response.text
    return response.json()


def open_work(e,homework=None,actor='student'):
    homework=homework or e.hw1
    response=e.client.post('/api/learning/homework/'+homework['id']+'/start',json={},headers=headers(e,actor))
    assert response.status_code==201,response.text
    identifier=response.json()['id'];e.work_id=identifier;e.work_path='/api/interviews/'+identifier;e.review_path='/api/learning/works/'+identifier
    return identifier


def test_qa_current_assignments_are_unique_without_opening_and_group_totals_can_overlap(population):
    e=population;result=stats(e)
    assert result['totals']['assigned']==4 and result['totals']['students']==2
    for name in ['opened','started','everSubmitted','accepted','submissionAttempts']:assert result['totals'][name]==0
    assert stats(e,'student')['totals']['assigned']==2
    grouped=stats(e,groupBy='group');by_id={row['key']:row for row in grouped['rows']}
    assert by_id[e.g1['id']]['assigned']==4 and by_id[e.g2['id']]['assigned']==1
    assert sum(row['assigned'] for row in grouped['rows'])==5 and grouped['totals']['assigned']==4
    assert grouped['definitions']['groupTotals']


def test_qa_opened_is_not_started_and_legacy_finished_is_not_submission_or_acceptance(population):
    e=population;open_work(e)
    current=stats(e)['totals'];assert current['opened']==1 and current['started']==0
    answer(e);room=e.client.get(e.work_path,headers=headers(e,'student')).json();stage=room['config']['stages'][0]['id']
    assert mutation(e,'finish',stageId=stage).status_code==200
    result=stats(e)['totals']
    assert result['started']==1 and result['completedWithoutSubmission']==1
    assert result['accepted']==0 and result['everSubmitted']==0 and result['submissionAttempts']==0


def test_qa_unique_work_and_submission_attempts_remain_separate_through_rework(population):
    e=population;open_work(e);answer(e,'AL006 first');submit(e)
    first=stats(e)['totals'];assert first['pendingReview']==1 and first['everSubmitted']==1 and first['submissionAttempts']==1
    decide(e);returned=stats(e)['totals'];assert returned['pendingReview']==0 and returned['changesRequested']==1 and returned['started']==1
    answer(e,'AL006 second');submit(e);decide(e,decision='accepted',text='Accepted version two')
    result=stats(e)['totals'];assert result['accepted']==1 and result['everSubmitted']==1 and result['submissionAttempts']==2
    assert result['assigned']==4 and result['acceptancePercent']==25.0
    filtered=stats(e,status='accepted')['totals'];assert filtered['assigned']==1 and filtered['accepted']==1 and filtered['submissionAttempts']==2


def test_qa_replay_does_not_inflate_statistics(population):
    from test_submissions_qa import submit_payload
    e=population;open_work(e);answer(e)
    body=submit_payload(e);response=e.client.post(e.review_path+'/submit',json=body,headers=headers(e,'student'));assert response.status_code==201
    response=e.client.post(e.review_path+'/submit',json=body,headers=headers(e,'student'));assert response.status_code==200 and response.json()['duplicate']
    assert stats(e)['totals']['submissionAttempts']==1


def test_qa_revoked_membership_keeps_saved_work_without_inventing_a_current_group(population):
    e=population;open_work(e,e.hw2)
    put(e,'groups/'+e.g1['id']+'/members',{'email':e.users['student']['email'],'active':False})
    assert stats(e)['totals']['assigned']==4
    own=detail(e);rows={row['homeworkId']:row for row in own['works']}
    assert rows[e.hw2['id']]['currentlyAssigned'] is False and rows[e.hw2['id']]['currentGroups']==[]
    assert {group['id'] for group in rows[e.hw1['id']]['currentGroups']}=={e.g2['id']}
    assert stats(e,groupId=e.g1['id'])['totals']['assigned']==2
    assert stats(e,groupId=e.g2['id'])['totals']['assigned']==1
    assert stats(e,studentId=e.users['student']['id'],groupId=e.g1['id'])['totals']['assigned']==0


def test_qa_archived_course_removes_unopened_paths_but_retains_saved_owned_work(population):
    e=population;open_work(e,e.hw1)
    updated=put(e,'courses/'+e.course['id'],{'title':e.course['title'],'description':'','published':True,'archived':True,'expectedUpdatedAt':e.course['updatedAt']})
    assert stats(e)['totals']['assigned']==1
    own=detail(e);assert len(own['works'])==1 and own['works'][0]['currentGroups']==[] and own['works'][0]['currentlyAssigned'] is False


def test_qa_students_and_foreign_teachers_cannot_infer_other_learners(population):
    e=population;open_work(e)
    own=stats(e,'student');assert own['totals']['assigned']==2 and own['totals']['students']==1
    assert {row['studentId'] for row in own['rows']}=={e.users['student']['id']}
    assert e.users['second_student']['email'] not in json.dumps(own)
    response=e.client.get('/api/learning/statistics?studentId='+e.users['second_student']['id'],headers=headers(e,'student'));assert response.status_code==403
    response=e.client.get('/api/learning/statistics/students/'+e.users['second_student']['id'],headers=headers(e,'student'));assert response.status_code==403
    assert stats(e,'other_teacher')['totals']['assigned']==0
    response=e.client.get('/api/learning/statistics/students/'+e.users['student']['id'],headers=headers(e,'other_teacher'));assert response.status_code==404
    options=e.client.get('/api/learning/statistics/options',headers=headers(e,'other_teacher')).json();assert options['students']==[] and options['groups']==[]
    assert stats(e,'admin')['totals']['assigned']==4


def test_qa_fresh_role_change_revokes_old_teacher_scope(population):
    e=population;assert stats(e)['totals']['assigned']==4
    with e.db.connect() as db:db.run("UPDATE account_users SET role='student' WHERE id=%s",(e.users['teacher']['id'],))
    after=stats(e,'teacher');assert after['totals']['assigned']==0
    response=e.client.get('/api/learning/statistics?studentId='+e.users['student']['id'],headers=headers(e,'teacher'));assert response.status_code==403


def test_qa_private_answers_and_assessment_never_appear_in_statistics(population):
    e=population;open_work(e);answer(e,'AL006_PRIVATE_STUDENT_SOURCE')
    for path in ['/api/learning/statistics','/api/learning/statistics/options','/api/learning/statistics/students/'+e.users['student']['id']]:
        response=e.client.get(path,headers=headers(e,'teacher'));assert response.status_code==200
        assert 'AL006_PRIVATE_STUDENT_SOURCE' not in response.text
        assert response.headers['cache-control']=='private, no-store'
        assert not any(token in response.json() for token in ['assessment','rubrics','materials','password_hash','state_json','config_json'])
    value=detail(e,role='student');assert 'email' not in value['student']


def test_qa_personal_practice_is_separate_from_assigned_homework(population):
    e=population
    response=e.client.post('/api/learning/practice',json={'lab':'debug','domainId':'bookstore','level':'middle'},headers=headers(e,'student'));assert response.status_code==201
    assert stats(e)['totals']['assigned']==4 and stats(e)['totals']['opened']==0
    assert all(row['workId']!=response.json()['id'] for row in detail(e)['works'])


def test_qa_pagination_changes_rows_not_global_totals(population):
    e=population
    first=stats(e,limit=1,offset=0);second=stats(e,limit=1,offset=1)
    assert first['totals']==second['totals'] and first['totals']['assigned']==4
    assert first['pagination']=={'limit':1,'offset':0,'totalRows':2,'hasMore':True}
    assert second['pagination']=={'limit':1,'offset':1,'totalRows':2,'hasMore':False}
    assert first['rows'][0]['key']!=second['rows'][0]['key']
    assert stats(e,offset=99)['rows']==[]


def test_qa_filters_match_course_topic_lab_grade_domain_and_status(population):
    e=population
    assert stats(e,courseId=e.course['id'],topicId=e.topic['id'])['totals']['assigned']==4
    assert stats(e,lab='debug',grade='middle',domainId='bookstore')['totals']['assigned']==2
    assert stats(e,lab='sequence',grade='junior')['totals']['assigned']==2
    assert stats(e,lab='sql')['totals']['assigned']==0
    assert stats(e,status='accepted')['totals']['assigned']==0
    assert stats(e,studentId=e.users['second_student']['id'])['totals']['assigned']==2


def test_qa_moscow_inclusive_days_map_to_half_open_utc_and_only_real_opening_dates(population):
    e=population;start=int(datetime(2026,12,7,21,tzinfo=timezone.utc).timestamp()*1000);end=start+86400000
    with e.db.connect() as db:db.run('UPDATE account_sessions SET expires_at=%s',(end+86400000,))
    for actor,homework,opened_at in [('student',e.hw1,start-1),('student',e.hw2,start),('second_student',e.hw1,end-1),('second_student',e.hw2,end)]:
        e.app.state.clock=lambda value=opened_at:value
        e.tokens[actor]=e.client.post('/api/account/refresh',headers={'Origin':'http://localhost:8080','Cookie':e.cookies[actor]}).json()['accessToken']
        open_work(e,homework,actor)
    e.tokens['teacher']=e.client.post('/api/account/refresh',headers={'Origin':'http://localhost:8080','Cookie':e.cookies['teacher']}).json()['accessToken']
    result=stats(e,**{'from':'2026-12-08','to':'2026-12-08'})
    assert result['totals']['assigned']==2 and result['totals']['opened']==2 and result['totals']['started']==0
    assert result['period']=={'basis':'work_created_at','timezone':'Europe/Moscow','fromInclusive':start,'toExclusive':end}
    assert result['undatedAssignedCount']==0


def test_qa_undated_assignments_are_reported_separately_and_not_given_an_invented_date(population):
    e=population;open_work(e)
    day=datetime.fromtimestamp(NOW/1000,timezone.utc).date().isoformat()
    result=stats(e,**{'from':day,'to':day})
    assert result['totals']['assigned']==1 and result['undatedAssignedCount']==3
    assert stats(e)['totals']['assigned']==4 and stats(e)['undatedAssignedCount']==0


@pytest.mark.parametrize('query',['groupBy=student;DROP%20TABLE%20account_users','studentId=%27%20OR%201=1--','lab=unknown','grade=expert','status=done','limit=0','limit=101','offset=-1','unexpected=true','groupBy=lab&groupBy=student','from=2026-02-29','to=9999-12-31','from=2026-12-09&to=2026-12-08','from=2026-12-08T00:00:00Z'])
def test_qa_invalid_or_duplicate_filters_are_rejected_without_writes(population,query):
    e=population
    response=e.client.get('/api/learning/statistics?'+query,headers=headers(e,'teacher'))
    assert response.status_code==400,response.text
    with e.db.connect() as db:assert db.first('SELECT COUNT(*) AS n FROM account_users')['n']==5


def test_qa_anonymous_denied_and_statistics_reads_do_not_mutate_saved_progress(population):
    e=population;open_work(e);answer(e)
    with e.db.connect() as db:before=db.first('SELECT * FROM interview_sessions WHERE id=%s',(e.work_id,))
    assert e.client.get('/api/learning/statistics').status_code==401
    for group in ['student','group','course','topic','lab','grade','domain','status']:stats(e,groupBy=group)
    detail(e)
    with e.db.connect() as db:assert db.first('SELECT * FROM interview_sessions WHERE id=%s',(e.work_id,))==before


def test_qa_saved_condition_dimensions_do_not_change_when_homework_is_edited(population):
    e=population;open_work(e,e.hw1)
    keys=['id','title','description','lab','domainId','level','minutes','exerciseId']
    first={'id':e.hw1['id'],'title':'New SQL condition','description':'Changed for future runs','lab':'sql','domainId':'warehouse','level':'middle','minutes':5,'exerciseId':'middle'}
    second={key:e.hw2[key] for key in keys}
    value={'title':e.lesson['title'],'body':e.lesson['body'],'videoUrl':e.lesson['videoUrl'],'published':True,'topicId':e.topic['id'],'expectedUpdatedAt':e.lesson['updatedAt'],'homework':[first,second]}
    put(e,'lessons/'+e.lesson['id'],value)
    assert stats(e,lab='debug')['totals']['assigned']==1,'The opened debug work retains its original condition'
    assert stats(e,lab='sql',domainId='warehouse')['totals']['assigned']==1,'Only the unopened assignment follows the current SQL condition'
    own={row['homeworkId']:row for row in detail(e)['works']}
    assert own[e.hw1['id']]['lab']=='debug' and own[e.hw1['id']]['domainId']=='bookstore'


def test_qa_russian_search_is_case_insensitive_and_wildcards_quotes_are_literal(population):
    e=population
    with e.db.connect() as db:
        db.run('UPDATE account_users SET name=%s WHERE id=%s',("Курсант QA_% O'Neil",e.users['student']['id']))
        db.run('UPDATE account_users SET name=%s,email=%s WHERE id=%s',('Слушатель второй','second@qa.local',e.users['second_student']['id']))
    expected={e.users['student']['id']}
    for query in ['курсант','КУРСАНТ','%',"_","O'Neil"]:
        response=e.client.get('/api/learning/statistics/options?'+urlencode({'search':query}),headers=headers(e,'teacher'))
        assert response.status_code==200,response.text
        assert {item['id'] for item in response.json()['students']}==expected, 'Literal Russian search failed: '+query
    malicious=e.client.get('/api/learning/statistics/options?'+urlencode({'search':"%' OR 1=1 --"}),headers=headers(e,'teacher'))
    assert malicious.status_code==200 and malicious.json()['students']==[]
    assert stats(e,search='курсант')['totals']['assigned']==2


def test_qa_more_than_two_hundred_learners_remain_searchable_and_totals_are_not_truncated(population):
    from test_accounts_learning import password_hash
    e=population
    with e.db.connect() as db:
        db.run("""INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at)
            SELECT '20000000-0000-4000-8000-'||lpad(g::text,12,'0'),'qa-learner-'||g::text||'@qa.local','QA Learner'||lpad(g::text,4,'0'),%s,'student',0,%s,%s
            FROM generate_series(1,205) g""",(password_hash(),NOW,NOW))
        db.run("""INSERT INTO learning_group_members(group_id,user_id,active,created_at,updated_at)
            SELECT %s,'20000000-0000-4000-8000-'||lpad(g::text,12,'0'),1,%s,%s FROM generate_series(1,205) g""",(e.g1['id'],NOW,NOW))
    ids=set()
    for offset,expected in [(0,100),(100,100),(200,7)]:
        page=stats(e,limit=100,offset=offset);assert len(page['rows'])==expected
        assert page['totals']['assigned']==414 and page['totals']['students']==207
        assert page['pagination']['totalRows']==207
        ids.update(row['studentId'] for row in page['rows'])
    assert len(ids)==207
    options=e.client.get('/api/learning/statistics/options',headers=headers(e,'teacher')).json()
    assert len(options['students'])==200 and options['truncated']['students'] is True
    late='20000000-0000-4000-8000-000000000205'
    found=e.client.get('/api/learning/statistics/options?'+urlencode({'search':'QA Learner0205'}),headers=headers(e,'teacher')).json()
    assert [row['id'] for row in found['students']]==[late]
    result=e.client.get('/api/learning/statistics/students/'+late,headers=headers(e,'teacher'))
    assert result.status_code==200 and len(result.json()['works'])==2


@pytest.mark.parametrize('suffix',['','/options','/students/student'])
def test_qa_pinned_actor_rejects_cookie_flip_before_any_population_query(population,monkeypatch,suffix):
    from app.db.repositories.statistics import StatisticsRepository
    e=population
    if suffix.endswith('/student'):suffix=suffix[:-len('student')]+e.users['student']['id']
    def forbidden(*args,**kwargs):raise AssertionError('Population SQL must not execute for a different verified actor')
    for name in ['report','options','detail']:monkeypatch.setattr(StatisticsRepository,name,forbidden)
    response=e.client.get('/api/learning/statistics'+suffix+'?'+urlencode({'expectedActorId':e.users['teacher']['id']}),headers=headers(e,'admin'))
    assert response.status_code==403,response.text
    assert response.json()['code']=='STATISTICS_ACTOR_CHANGED'
    assert 'totals' not in response.json() and 'works' not in response.json()

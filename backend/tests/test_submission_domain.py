"""Domain regression tests around immutable evidence, budgets and safe lists."""
import json
import uuid

import psycopg
import pytest
from test_accounts_learning import env, headers
from test_submissions_qa import coursework,answer,current,review,submit,decide,mutation,snapshot


def test_evidence_and_events_are_immutable_even_for_direct_sql(coursework):
    e=coursework;answer(e);sent=submit(e)
    with e.db.connect() as db:
        for table in ('learning_submissions','learning_review_events'):
            with pytest.raises(psycopg.Error):
                db.run('UPDATE '+table+' SET run_id=run_id WHERE run_id=%s',(e.work_id,))
            with pytest.raises(psycopg.Error):
                db.run('DELETE FROM '+table+' WHERE run_id=%s',(e.work_id,))
    assert snapshot(e,sent['submissionId'])['submission']['id']==sent['submissionId']


def test_return_budget_starts_on_student_action_and_cannot_reset(coursework):
    e=coursework;answer(e);submit(e);decide(e)
    room=current(e);sid=room['config']['stages'][0]['id'];state=room['state']['stages'][sid]
    assert state['attempt']==2 and state['startedAt'] is None and state['deadlineAt'] is None
    assert mutation(e,'reset',stageId=sid).status_code==409
    start=mutation(e,'start',stageId=sid)
    assert start.status_code==200
    active=start.json()['state']['stages'][sid]
    assert active['deadlineAt']-active['startedAt']==180000
    assert 'AL005 answer A' in json.dumps(active['artifact'])
    assert mutation(e,'reset',stageId=sid).status_code==409


def test_expired_persisted_answer_can_submit_without_extending_or_injecting_answer(coursework):
    e=coursework;room=answer(e);sid=room['config']['stages'][0]['id'];old=room['state']['stages'][sid]
    e.app.state.clock=lambda:old['deadlineAt']+1
    assert mutation(e,'save',stageId=sid,artifact={'source':'late'}).status_code==423
    sent=submit(e)
    saved=snapshot(e,sent['submissionId'])['session']['state']['stages'][sid]
    assert saved['artifact']==old['artifact'] and saved['deadlineAt']==old['deadlineAt']


def test_list_projection_and_bounded_review_queue_never_return_large_artifacts(coursework):
    e=coursework;answer(e,'private SQL result '*6000);submit(e)
    for role in ('student','teacher','admin'):
        result=e.client.get('/api/learning',headers=headers(e,role))
        assert result.status_code==200,result.text
        assert 'private SQL result' not in result.text
        runs=result.json()['homeworkRuns'] if role=='student' else result.json()['runs']
        assert runs[0]['review']['status']=='submitted'
    q=e.client.get('/api/learning/review-queue?limit=1&status=submitted',headers=headers(e,'teacher'))
    assert q.status_code==200 and len(q.json()['items'])==1
    assert 'private SQL result' not in q.text and len(q.content)<4000
    assert e.client.get('/api/learning/review-queue',headers=headers(e,'student')).status_code==403
    for query in ('limit=0','limit=101','offset=-1','status=unknown'):
        assert e.client.get('/api/learning/review-queue?'+query,headers=headers(e,'teacher')).status_code==400


def test_review_comment_and_old_assessment_are_separate_from_acceptance(coursework):
    e=coursework;answer(e);sent=submit(e)
    assert review(e)['review']['status']=='submitted'
    accepted=decide(e,decision='accepted',text='Reviewed evidence')
    assert accepted['review']['status']=='accepted'
    before=snapshot(e,sent['submissionId'],'teacher')['session']['assessment']
    assert before=={}
    response=mutation(e,'assessment',role='teacher',assessment={'summary':'Private rubric note','stages':{}})
    assert response.status_code==200
    assert response.json()['assessment']['summary']=='Private rubric note'
    assert snapshot(e,sent['submissionId'],'teacher')['session']['assessment']==before
    assert 'Private rubric note' not in json.dumps(current(e))


def test_feedback_total_budget_keeps_aggregate_readable_and_failed_write_atomic(coursework):
    e=coursework;answer(e);submit(e)
    for _ in range(21):
        data=review(e,'teacher')
        response=e.client.post(e.review_path+'/reviews',json={'decision':'comment','submissionId':data['review']['latestSubmissionId'],'text':'я'*6000,'expectedVersion':data['review']['version'],'mutationId':str(uuid.uuid4())},headers=headers(e,'teacher'))
        assert response.status_code==200,response.text[:300]
    before=review(e,'teacher')
    response=e.client.post(e.review_path+'/reviews',json={'decision':'comment','submissionId':before['review']['latestSubmissionId'],'text':'я'*6000,'expectedVersion':before['review']['version'],'mutationId':str(uuid.uuid4())},headers=headers(e,'teacher'))
    assert response.status_code==429
    after=review(e,'teacher');assert after==before
    assert len(json.dumps(after,ensure_ascii=False).encode())<1000000


@pytest.mark.parametrize('bad',[{'decision':[]},{'decision':{}},{'text':'bad\x00comment'},{'text':'\ud800'}])
def test_invalid_comment_encoding_or_decision_is_rejected_without_state_change(coursework,bad):
    e=coursework;answer(e);submit(e);before=review(e,'teacher')
    body={'decision':'comment','submissionId':before['review']['latestSubmissionId'],'text':'valid','expectedVersion':before['review']['version'],'mutationId':str(uuid.uuid4()),**bad}
    response=e.client.post(e.review_path+'/reviews',content=json.dumps(body,ensure_ascii=True),headers={**headers(e,'teacher'),'Content-Type':'application/json'})
    assert response.status_code==400
    assert review(e,'teacher')==before



def test_expected_actor_blocks_stale_cross_account_intent_before_any_write(coursework):
    e=coursework;answer(e);before=review(e)
    payload={'expectedRevision':before['runRevision'],'expectedVersion':0,'mutationId':str(uuid.uuid4()),'expectedActorId':e.users['teacher']['id']}
    response=e.client.post(e.review_path+'/submit',json=payload,headers=headers(e,'student'))
    assert response.status_code==403 and review(e)==before
    sent=submit(e);before=review(e,'admin')
    payload={'submissionId':sent['submissionId'],'decision':'accepted','text':'stale teacher text','expectedVersion':before['review']['version'],'mutationId':str(uuid.uuid4()),'expectedActorId':e.users['teacher']['id']}
    response=e.client.post(e.review_path+'/reviews',json=payload,headers=headers(e,'admin'))
    assert response.status_code==403 and review(e,'admin')==before
    payload['expectedActorId']=e.users['admin']['id']
    assert e.client.post(e.review_path+'/reviews',json=payload,headers=headers(e,'admin')).status_code==200

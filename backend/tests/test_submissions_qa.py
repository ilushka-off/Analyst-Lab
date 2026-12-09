"""Independent AL-005 acceptance on fresh PostgreSQL schemas, never production data."""
from concurrent.futures import ThreadPoolExecutor
import copy
import json
import secrets
import uuid

import pytest

from app.accounts.service import hash_token
from test_accounts_learning import env, headers, lesson_payload, NOW, password_hash


@pytest.fixture
def coursework(env):
    lesson = env.client.post('/api/learning/lessons', json=lesson_payload(), headers=headers(env, 'teacher'))
    assert lesson.status_code == 201, lesson.text
    assignment = lesson.json()['lesson']['homework'][0]
    created = env.client.post('/api/learning/homework/' + assignment['id'] + '/start', json={}, headers=headers(env, 'student'))
    assert created.status_code == 201, created.text
    env.work_id = created.json()['id']
    env.work_path = '/api/interviews/' + env.work_id
    env.review_path = '/api/learning/works/' + env.work_id
    return env


def current(e, role='student'):
    response = e.client.get(e.work_path, headers=headers(e, role))
    assert response.status_code == 200, response.text
    return response.json()


def review(e, role='student'):
    response = e.client.get(e.review_path + '/review', headers=headers(e, role))
    assert response.status_code == 200, response.text
    return response.json()


def mutation(e, action, role='student', **value):
    room = current(e, role)
    payload = {'action': action, 'revision': room['revision'], 'mutationId': str(uuid.uuid4()), **value}
    return e.client.put(e.work_path, json=payload, headers=headers(e, role))


def answer(e, source='AL005 answer A'):
    room = current(e)
    stage_id = room['config']['stages'][0]['id']
    state = room['state']['stages'][stage_id]
    if state['startedAt'] is None:
        response = mutation(e, 'start', stageId=stage_id)
        assert response.status_code == 200, response.text
    response = mutation(e, 'save', stageId=stage_id, artifact={'source': source, 'notes': 'student notes', 'data': {}})
    assert response.status_code == 200, response.text
    return response.json()


def submit_payload(e, **value):
    aggregate = review(e)
    return {'expectedRevision': aggregate['runRevision'], 'expectedVersion': aggregate['review']['version'], 'mutationId': str(uuid.uuid4()), **value}


def submit(e, **value):
    response = e.client.post(e.review_path + '/submit', json=submit_payload(e, **value), headers=headers(e, 'student'))
    assert response.status_code == 201, response.text
    return response.json()


def decision_payload(e, decision='changes_requested', text='Explain the chosen constraints.', **value):
    aggregate = review(e, 'teacher')
    return {'submissionId': aggregate['review']['latestSubmissionId'], 'decision': decision, 'text': text, 'expectedVersion': aggregate['review']['version'], 'mutationId': str(uuid.uuid4()), **({'correctionMinutes': 3} if decision == 'changes_requested' else {}), **value}


def decide(e, **value):
    response = e.client.post(e.review_path + '/reviews', json=decision_payload(e, **value), headers=headers(e, 'teacher'))
    assert response.status_code == 200, response.text
    return response.json()


def snapshot(e, submission_id, role='student'):
    response = e.client.get(e.review_path + '/submissions/' + submission_id, headers=headers(e, role))
    assert response.status_code == 200, response.text
    return response.json()


def add_actor(e, name, role):
    user_id, token = str(uuid.uuid4()), secrets.token_urlsafe(32)
    e.users[name] = {'id': user_id, 'email': name + '@qa.local', 'name': name, 'role': role}
    e.cookies[name] = 'analyst_session=' + token
    with e.db.connect() as db:
        db.run('INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,0,%s,%s)', (user_id, name + '@qa.local', name, password_hash(), role, NOW, NOW))
        db.run('INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(%s,%s,0,%s,%s)', (hash_token(token), user_id, NOW, NOW + 1000000))
    e.tokens[name] = e.client.post("/api/account/refresh", headers={"Origin": "http://localhost:8080", "Cookie": e.cookies[name]}).json()["accessToken"]


def test_qa_full_rework_cycle_keeps_immutable_answer_and_timeline(coursework):
    e = coursework
    answer(e)
    submitted = submit(e, comment='Please review version A.')
    assert submitted['review']['status'] == 'submitted' and submitted['review']['locked'] is True
    first_id = submitted['review']['latestSubmissionId']
    first = snapshot(e, first_id)
    first_session = copy.deepcopy(first['session'])
    assert first['session']['readOnly'] is True
    assert 'AL005 answer A' in json.dumps(first['session'])
    returned = decide(e)
    assert returned['review']['status'] == 'changes_requested' and returned['review']['locked'] is False
    before = current(e)
    stage_id = before['config']['stages'][0]['id']
    assert before['state']['stages'][stage_id]['startedAt'] is None
    assert 'AL005 answer A' in json.dumps(before['state'])
    answer(e, 'AL005 answer B after review')
    second = submit(e, comment='Constraints are now explicit.')
    second_id = second['review']['latestSubmissionId']
    assert second_id != first_id and second['review']['attemptCount'] == 2
    accepted = decide(e, decision='accepted', text='Constraints and assumptions are justified.')
    assert accepted['review']['status'] == 'accepted'
    later_snapshot = snapshot(e, first_id)['session']
    for key in ['id', 'config', 'state', 'revision', 'createdAt', 'updatedAt']:
        assert later_snapshot[key] == first_session[key], 'Earlier submitted answer field changed: ' + key
    assert 'AL005 answer B' in json.dumps(snapshot(e, second_id)['session'])
    aggregate = review(e)
    assert len(aggregate['submissions']) == 2
    assert any(comment['kind'] == 'changes_requested' for comment in aggregate['comments'])
    assert any(comment['kind'] == 'accepted' for comment in aggregate['comments'])


def test_qa_idor_ownership_and_current_teacher_assignment(coursework):
    e = coursework
    answer(e);submitted = submit(e)
    add_actor(e, 'other_student', 'student');add_actor(e, 'other_teacher', 'teacher')
    identifier = submitted['review']['latestSubmissionId']
    for actor in ['other_student', 'other_teacher']:
        for suffix in ['/review', '/submissions/' + identifier]:
            response = e.client.get(e.review_path + suffix, headers=headers(e, actor))
            assert response.status_code in {403, 404}
        response = e.client.post(e.review_path + '/reviews', json=decision_payload(e, decision='accepted'), headers=headers(e, actor))
        assert response.status_code in {403, 404}
    assert review(e, 'admin')['review']['canReview'] is True
    assert e.client.post(e.review_path + '/reviews', json=decision_payload(e, decision='accepted'), headers=headers(e, 'student')).status_code == 403


def test_qa_snapshot_cross_work_identifier_never_returns_another_answer(coursework):
    e = coursework
    answer(e);first = submit(e)['review']['latestSubmissionId']
    second_lesson = e.client.post('/api/learning/lessons', json={**lesson_payload(), 'title': 'Second isolated lesson'}, headers=headers(e, 'teacher')).json()['lesson']
    second = e.client.post('/api/learning/homework/' + second_lesson['homework'][0]['id'] + '/start', json={}, headers=headers(e, 'student')).json()['id']
    response = e.client.get('/api/learning/works/' + second + '/submissions/' + first, headers=headers(e, 'student'))
    assert response.status_code in {403, 404}
    assert 'AL005 answer A' not in response.text


def test_qa_private_assessment_never_leaks_in_student_review_or_snapshot(coursework):
    e = coursework
    answer(e)
    room = current(e, 'teacher');stage = room['config']['stages'][0]['id']
    private = {'stages': {stage: {'scores': {}, 'notes': 'AL005_PRIVATE_ASSESSOR_SECRET'}}}
    response = mutation(e, 'assessment', role='teacher', assessment=private)
    assert response.status_code == 200, response.text
    submitted = submit(e)
    identifier = submitted['review']['latestSubmissionId']
    student = snapshot(e, identifier)
    for value in [submitted, review(e), student, current(e)]:
        serialized = json.dumps(value)
        assert 'AL005_PRIVATE_ASSESSOR_SECRET' not in serialized
    assert not {'assessment', 'rubrics', 'materials'} & student['session'].keys()
    teacher = snapshot(e, identifier, 'teacher')
    assert 'AL005_PRIVATE_ASSESSOR_SECRET' in json.dumps(teacher)


@pytest.mark.parametrize('bad', [{'expectedVersion': True}, {'expectedVersion': -1}, {'expectedRevision': False}, {'expectedRevision': -1}, {'artifact': {'source': 'injected answer'}}, {'comment': 12}, {'comment': 'x' * 6001}])
def test_qa_submission_has_strict_body_and_no_inline_answer_injection(coursework, bad):
    e = coursework
    answer(e)
    response = e.client.post(e.review_path + '/submit', json={**submit_payload(e), **bad}, headers=headers(e, 'student'))
    assert response.status_code == 400, response.text
    assert review(e)['review']['status'] == 'draft'


def test_qa_csrf_and_authentication_fail_before_submission(coursework):
    e = coursework
    answer(e);body = submit_payload(e)
    assert e.client.post(e.review_path + '/submit', json=body).status_code == 401
    assert e.client.post(e.review_path + '/submit', json=body, headers={'Cookie':e.cookies['student']}).status_code == 401
    for auth in [{'Authorization':'Bearer '+e.tokens['student']}, {**headers(e, 'student'), 'Origin': 'https://other.invalid'}, {**headers(e, 'student'), 'Sec-Fetch-Site': 'cross-site'}]:
        assert e.client.post(e.review_path + '/submit', json=body, headers=auth).status_code == 403
    response = e.client.post(e.review_path + '/submit', content=json.dumps(body), headers={**headers(e, 'student'), 'Content-Type': 'text/plain'})
    assert response.status_code == 415
    assert review(e)['review']['attemptCount'] == 0


def test_qa_submit_replay_is_idempotent_and_changed_reuse_conflicts(coursework):
    e = coursework
    answer(e);body = submit_payload(e, comment='Version A')
    first = e.client.post(e.review_path + '/submit', json=body, headers=headers(e, 'student'))
    assert first.status_code == 201, first.text
    replay = e.client.post(e.review_path + '/submit', json=body, headers=headers(e, 'student'))
    assert replay.status_code == 200 and replay.json().get('duplicate') is True
    changed = e.client.post(e.review_path + '/submit', json={**body, 'comment': 'Different payload'}, headers=headers(e, 'student'))
    assert changed.status_code == 409
    assert review(e)['review']['attemptCount'] == 1


def test_qa_concurrent_submit_has_one_snapshot_and_loser_conflict(coursework):
    e = coursework
    answer(e);base = submit_payload(e)
    def run(_):
        return e.client.post(e.review_path + '/submit', json={**base, 'mutationId': str(uuid.uuid4())}, headers=headers(e, 'student')).status_code
    with ThreadPoolExecutor(max_workers=2) as pool:results=list(pool.map(run, range(2)))
    assert sorted(results) == [201, 409]
    assert review(e)['review']['attemptCount'] == 1


def test_qa_stale_run_revision_cannot_submit_and_late_save_cannot_change_snapshot(coursework):
    e = coursework
    answer(e);stale = submit_payload(e)
    answer(e, 'AL005 newer acknowledged answer')
    denied = e.client.post(e.review_path + '/submit', json=stale, headers=headers(e, 'student'))
    assert denied.status_code == 409
    frozen = submit(e)
    identifier = frozen['review']['latestSubmissionId']
    response = mutation(e, 'save', stageId=current(e)['config']['stages'][0]['id'], artifact={'source': 'LATE_UNACKNOWLEDGED_EDIT'})
    assert response.status_code == 423
    assert 'LATE_UNACKNOWLEDGED_EDIT' not in json.dumps(snapshot(e, identifier))


@pytest.mark.parametrize('status', ['submitted', 'accepted'])
def test_qa_frozen_work_rejects_candidate_and_observer_reconfiguration(coursework, status):
    e = coursework
    answer(e);submit(e)
    if status == 'accepted':decide(e, decision='accepted', text='Accepted after review')
    stage = current(e)['config']['stages'][0]['id']
    for action, actor, fields in [('reset', 'student', {}), ('resume', 'student', {}), ('question', 'student', {'text': 'New question'}), ('extend-time', 'teacher', {'minutes': 1}), ('condition', 'teacher', {'text': 'Changed condition'})]:
        response = mutation(e, action, role=actor, stageId=stage, **fields)
        assert response.status_code == 423, (action, response.text)
    assert current(e)['readOnly'] is True


def test_qa_return_requires_comment_and_bounded_budget_and_old_decision_cannot_target_resubmission(coursework):
    e = coursework
    answer(e);submit(e)
    for bad in [{'text': ''}, {'correctionMinutes': 0}, {'correctionMinutes': 181}, {'correctionMinutes': True}, {'extra': 'not permitted'}]:
        response=e.client.post(e.review_path + '/reviews', json=decision_payload(e, **bad), headers=headers(e, 'teacher'))
        assert response.status_code == 400, response.text
    stale = decision_payload(e, decision='accepted', text='Old version decision')
    decide(e)
    answer(e, 'Updated answer');submit(e)
    stale['expectedVersion'] = review(e, 'teacher')['review']['version']
    assert e.client.post(e.review_path + '/reviews', json=stale, headers=headers(e, 'teacher')).status_code == 409
    assert review(e)['review']['status'] == 'submitted'


def test_qa_public_comment_preserves_unicode_sql_like_text_and_html_as_data(coursework):
    e = coursework
    answer(e);submit(e)
    text = "Поясните ограничения; '); DROP TABLE account_users; -- <img src=x onerror=alert(1)>"
    response = e.client.post(e.review_path + '/reviews', json=decision_payload(e, decision='comment', text=text), headers=headers(e, 'teacher'))
    assert response.status_code == 200, response.text
    aggregate=review(e)
    assert aggregate['review']['status'] == 'submitted'
    assert any(item['text'] == text for item in aggregate['comments'])
    with e.db.connect() as db:assert db.first('SELECT COUNT(*) AS n FROM account_users')['n'] == 3


def test_qa_teacher_demotion_revokes_decision_and_existing_snapshot_access(coursework):
    e = coursework
    answer(e);submitted=submit(e);body=decision_payload(e, decision='accepted')
    with e.db.connect() as db:db.run("UPDATE account_users SET role='student' WHERE id=%s", (e.users['teacher']['id'],))
    response=e.client.post(e.review_path+'/reviews',json=body,headers=headers(e,'teacher'))
    assert response.status_code == 403
    assert e.client.get(e.review_path+'/submissions/'+submitted['review']['latestSubmissionId'],headers=headers(e,'teacher')).status_code in {403,404}
    assert review(e)['review']['status'] == 'submitted'


def test_qa_practice_and_guest_sessions_do_not_acquire_teacher_review(coursework):
    e = coursework
    created = e.client.post('/api/learning/practice', json={'lab':'debug','domainId':'booking','level':'middle'}, headers=headers(e,'student'))
    assert created.status_code == 201
    practice='/api/learning/works/'+created.json()['id']
    result=e.client.get(practice+'/review',headers=headers(e,'student'))
    assert result.status_code==200
    assert result.json()['review']['eligible'] is False and result.json()['review']['canSubmit'] is False
    response=e.client.post(practice+'/submit',json={'expectedRevision':0,'expectedVersion':0,'mutationId':str(uuid.uuid4())},headers=headers(e,'student'))
    assert response.status_code in {403,409}
    from test_interviews_live import create
    guest=create(e)
    response=e.client.get('/api/learning/works/'+guest['id']+'/review',headers={'Authorization':'Bearer '+guest['candidateToken'],'Origin':'http://localhost:8080'})
    assert response.status_code==401


def test_qa_expired_submission_uses_only_previously_acknowledged_artifact(coursework):
    e=coursework
    room=answer(e,'AL005 acknowledged before expiry')
    stage_id=room['config']['stages'][0]['id'];deadline=room['state']['stages'][stage_id]['deadlineAt']
    e.app.state.clock=lambda:deadline+1
    denied=mutation(e,'save',stageId=stage_id,artifact={'source':'AFTER_DEADLINE_UNACKNOWLEDGED'})
    assert denied.status_code==423
    frozen=submit(e)
    content=json.dumps(snapshot(e,frozen['review']['latestSubmissionId']))
    assert 'AL005 acknowledged before expiry' in content and 'AFTER_DEADLINE_UNACKNOWLEDGED' not in content


def test_qa_rework_budget_starts_on_click_then_expires_without_self_reset(coursework):
    e=coursework
    old=answer(e);submit(e);decide(e,correctionMinutes=1)
    returned=current(e);stage_id=returned['config']['stages'][0]['id'];state=returned['state']['stages'][stage_id]
    assert state['attempt']==old['state']['stages'][stage_id]['attempt']+1
    assert state['startedAt'] is None and state['deadlineAt'] is None
    assert mutation(e,'reset',stageId=stage_id).status_code==409
    e.app.state.clock=lambda:NOW+10000
    started=mutation(e,'start',stageId=stage_id)
    assert started.status_code==200
    deadline=started.json()['state']['stages'][stage_id]['deadlineAt']
    assert deadline==NOW+10000+60000
    e.app.state.clock=lambda:deadline
    assert mutation(e,'save',stageId=stage_id,artifact={'source':'late correction'}).status_code==423
    assert mutation(e,'reset',stageId=stage_id).status_code in {409,423}


def test_qa_multistage_submission_requires_each_saved_answer_and_rework_preserves_both(coursework):
    from app.interviews.domain import normalize_interview_config,initial_state
    e=coursework;configuration=current(e)['config'];second={**configuration['stages'][0],'id':'second-stage','title':'Second stage'}
    configuration['stages'].append(second);configuration=normalize_interview_config(configuration)
    with e.db.connect() as db:db.run('UPDATE interview_sessions SET config_json=%s,state_json=%s WHERE id=%s',(json.dumps(configuration),json.dumps(initial_state(configuration)),e.work_id))
    answer(e,'First-stage answer')
    denied=e.client.post(e.review_path+'/submit',json=submit_payload(e),headers=headers(e,'student'))
    assert denied.status_code==409
    assert mutation(e,'finish',stageId=configuration['stages'][0]['id']).status_code==200
    assert mutation(e,'start',stageId='second-stage').status_code==200
    assert mutation(e,'save',stageId='second-stage',artifact={'source':'Second-stage answer'}).status_code==200
    first=submit(e);snapshot_before=snapshot(e,first['review']['latestSubmissionId'])['session']
    assert 'First-stage answer' in json.dumps(snapshot_before) and 'Second-stage answer' in json.dumps(snapshot_before)
    decide(e,correctionMinutes=2)
    room=current(e)
    assert all(state['startedAt'] is None and state['attempt']==2 for state in room['state']['stages'].values())
    assert all(stage['minutes']==2 for stage in room['config']['stages'])
    assert 'First-stage answer' in json.dumps(room) and 'Second-stage answer' in json.dumps(room)
    assert snapshot(e,first['review']['latestSubmissionId'])['session']['state']==snapshot_before['state']


def test_qa_revocation_during_decision_validation_cannot_commit(coursework,monkeypatch):
    import app.services.submissions as module
    e=coursework;answer(e);submit(e);body=decision_payload(e,decision='accepted')
    original=module.read_json
    def demote(request,**kwargs):
        value=original(request,**kwargs)
        with e.db.connect() as db:db.run("UPDATE account_users SET role='student',auth_version=auth_version+1 WHERE id=%s",(e.users['teacher']['id'],))
        return value
    monkeypatch.setattr(module,'read_json',demote)
    response=e.client.post(e.review_path+'/reviews',json=body,headers=headers(e,'teacher'))
    assert response.status_code==401
    assert review(e)['review']['status']=='submitted'


def test_qa_customer_generation_cannot_write_into_submitted_work_before_or_after_inference(env):
    from app.api.v1.customer import router
    from app.services.customer_model import CustomerModelSettings
    from types import SimpleNamespace
    e=env;e.app.include_router(router)
    payload=lesson_payload();payload['homework'][0].update(lab='customer',exerciseId='customer-bookstore-middle')
    lesson=e.client.post('/api/learning/lessons',json=payload,headers=headers(e,'teacher')).json()['lesson']
    work=e.client.post('/api/learning/homework/'+lesson['homework'][0]['id']+'/start',json={},headers=headers(e,'student')).json()['id']
    e.work_id=work;e.work_path='/api/interviews/'+work;e.review_path='/api/learning/works/'+work
    state=answer(e);stage=state['config']['stages'][0]['id'];attempt=state['state']['stages'][stage]['attempt'];calls=[]
    class Model:
        settings=CustomerModelSettings()
        async def answer(self,*args,**kwargs):
            calls.append('generated')
            import asyncio
            await asyncio.to_thread(submit, e)
            return 'AL005 late model response'
    e.app.state.customer_model=Model()
    body={'domainId':'bookstore','exerciseId':'customer-bookstore-middle','message':'Кто принимает решение?','history':[],'room':work,'stageId':stage,'attempt':attempt}
    response=e.client.post('/api/labs/customer/conversation',json=body,headers=headers(e,'student'))
    assert response.status_code==423 and len(calls)==1
    response=e.client.post('/api/labs/customer/conversation',json=body,headers=headers(e,'student'))
    assert response.status_code==423 and len(calls)==1,'Submitted work must fail before contacting the model'
    assert 'AL005 late model response' not in json.dumps(review(e))


def _fill_ordinary_comment_quota(e, submission_id):
    with e.db.connect() as db:
        db.run("""INSERT INTO learning_review_events(id,run_id,submission_id,kind,text,author_id,author_name,author_role,mutation_id,signature,created_at)
            SELECT 'qa-quota-event-'||g::text,%s,%s,'comment',%s,%s,'Quota QA','student','qa-quota-mutation-'||g::text,%s,%s+g FROM generate_series(1,800) g""",
            (e.work_id,submission_id,'q'*320,e.users['student']['id'],'0'*64,NOW))


@pytest.mark.parametrize('decision', ['accepted','changes_requested'])
def test_qa_exhausted_discussion_quota_never_blocks_a_workflow_decision(coursework,decision):
    e=coursework;answer(e);submitted=submit(e);identifier=submitted['review']['latestSubmissionId']
    _fill_ordinary_comment_quota(e,identifier)
    excess=decision_payload(e,decision='comment',text='one more ordinary message')
    denied=e.client.post(e.review_path+'/reviews',json=excess,headers=headers(e,'student'))
    assert denied.status_code==429
    result=decide(e,decision=decision,text='Mandatory decision feedback despite a full discussion quota.')
    assert result['review']['status']==decision
    assert any(event['kind']==decision for event in result['comments'])


def test_qa_hundredth_submission_can_be_accepted_but_return_cannot_strand_student(coursework):
    e=coursework;answer(e);submitted=submit(e);first=submitted['review']['latestSubmissionId']
    latest='10000000-0000-4000-8000-000000000100'
    with e.db.connect() as db:
        db.run("""INSERT INTO learning_submissions(id,run_id,number,submitted_by,submitted_at,run_revision,comment,config_json,state_json,assessment_json)
            SELECT '10000000-0000-4000-8000-'||lpad(g::text,12,'0'),run_id,g,submitted_by,submitted_at+g,run_revision,'',config_json,state_json,assessment_json
            FROM learning_submissions CROSS JOIN generate_series(2,100) g WHERE id=%s""",(first,))
        db.run("UPDATE learning_workflows SET submission_count=100,latest_submission_id=%s,version=199 WHERE run_id=%s",(latest,e.work_id))
    before=current(e)
    denied=e.client.post(e.review_path+'/reviews',json=decision_payload(e),headers=headers(e,'teacher'))
    assert denied.status_code==409
    after=current(e)
    assert after['state']==before['state'] and after['config']==before['config']
    assert review(e)['review']['status']=='submitted'
    accepted=decide(e,decision='accepted',text='Final allowed version accepted.')
    assert accepted['review']['status']=='accepted' and accepted['review']['attemptCount']==100


def test_qa_review_queue_is_scoped_paginated_and_has_no_private_answer_material(coursework):
    e=coursework;answer(e);submit(e);add_actor(e,'other_teacher','teacher')
    assert e.client.get('/api/learning/review-queue?status=all',headers=headers(e,'student')).status_code==403
    own=e.client.get('/api/learning/review-queue?status=submitted&limit=1&offset=0',headers=headers(e,'teacher'))
    assert own.status_code==200
    assert [item['id'] for item in own.json()['items']]==[e.work_id]
    assert not {'config','state','assessment','rubrics','materials'} & own.json()['items'][0].keys()
    other=e.client.get('/api/learning/review-queue?status=all',headers=headers(e,'other_teacher'))
    assert other.status_code==200 and other.json()['items']==[]
    for query in ['status=unknown','limit=0','limit=101','offset=-1','offset=0%20OR%201=1']:
        assert e.client.get('/api/learning/review-queue?'+query,headers=headers(e,'teacher')).status_code==400


def test_qa_actor_binding_rejects_an_old_reviewer_form_under_a_new_admin_login(coursework):
    e=coursework;answer(e);submit(e)
    body=decision_payload(e,decision='accepted',expectedActorId=e.users['teacher']['id'])
    response=e.client.post(e.review_path+'/reviews',json=body,headers=headers(e,'admin'))
    assert response.status_code==403 and response.json().get('code')=='REVIEW_ACTOR_CHANGED'
    assert review(e)['review']['status']=='submitted'
    body['expectedActorId']=e.users['admin']['id']
    accepted=e.client.post(e.review_path+'/reviews',json=body,headers=headers(e,'admin'))
    assert accepted.status_code==200 and accepted.json()['review']['status']=='accepted'


def test_qa_submit_actor_binding_and_malformed_actor_types_are_checked_before_writes(coursework):
    e=coursework;answer(e)
    base=submit_payload(e)
    mismatch=e.client.post(e.review_path+'/submit',json={**base,'expectedActorId':e.users['teacher']['id']},headers=headers(e,'student'))
    assert mismatch.status_code==403 and review(e)['review']['attemptCount']==0
    for actor in [True,{},'not-a-uuid']:
        response=e.client.post(e.review_path+'/submit',json={**base,'expectedActorId':actor},headers=headers(e,'student'))
        assert response.status_code==400
    own=e.client.post(e.review_path+'/submit',json={**base,'expectedActorId':e.users['student']['id']},headers=headers(e,'student'))
    assert own.status_code==201

"""Course access and concurrency regression tests using isolated real PG schemas."""
from concurrent.futures import ThreadPoolExecutor, TimeoutError

import pytest

from test_accounts_learning import env, headers, lesson_payload
from app.core.http import APIError
from app.services.media import lesson_access


def post(env, path, value, role='teacher'):
    response = env.client.post('/api/learning/' + path, json=value, headers=headers(env, role))
    assert response.status_code == 201, response.text
    return response.json()


def put(env, path, value, expected=200, role='teacher'):
    response = env.client.put('/api/learning/' + path, json=value, headers=headers(env, role))
    assert response.status_code == expected, response.text
    return response.json()


def setup_course(env):
    course = post(env, 'courses', {'title': 'SQL', 'description': 'Учебный курс', 'published': True})['course']
    topic = post(env, 'topics', {'courseId': course['id'], 'title': 'Транзакции', 'position': 10})['topic']
    lesson = post(env, 'lessons', {**lesson_payload(), 'topicId': topic['id']})['lesson']
    group = post(env, 'groups', {'name': 'Поток', 'description': 'Группа'})['group']
    return course, topic, lesson, group


def enroll(env, course, group):
    put(env, 'groups/' + group['id'] + '/members', {'email': env.users['student']['email'], 'active': True})
    put(env, 'groups/' + group['id'] + '/enrollments/' + course['id'], {'active': True})


def student_view(env):
    response = env.client.get('/api/learning', headers=headers(env, 'student'))
    assert response.status_code == 200, response.text
    return response.json()


def test_course_enrollment_assignment_revocation_preserves_work(env):
    course, topic, lesson, group = setup_course(env)
    homework = lesson['homework'][0]
    start = '/api/learning/homework/' + homework['id'] + '/start'
    assert student_view(env)['lessons'] == []
    enroll(env, course, group)
    visible = student_view(env)
    assert visible['courses'][0]['id'] == course['id']
    assert visible['topics'][0]['id'] == topic['id']
    assert visible['groups'][0]['members'] == []
    assert visible['lessons'][0]['homework'][0]['assigned'] is False
    assert env.client.post(start, json={}, headers=headers(env, 'student')).status_code == 404
    put(env, 'groups/' + group['id'] + '/assignments/' + homework['id'], {'active': True})
    first = env.client.post(start, json={}, headers=headers(env, 'student'))
    assert first.status_code == 201, first.text
    run_id = first.json()['id']
    with env.db.connect() as db:
        before = db.first('SELECT config_json,state_json,assessment_json,revision FROM interview_sessions WHERE id=%s', (run_id,))
    put(env, 'groups/' + group['id'] + '/members', {'email': env.users['student']['email'], 'active': False})
    assert student_view(env)['lessons'] == []
    assert student_view(env)['homeworkRuns'][0]['id'] == run_id
    resumed = env.client.post(start, json={}, headers=headers(env, 'student'))
    assert resumed.status_code == 200 and resumed.json()['id'] == run_id
    with env.db.connect() as db:
        assert db.first('SELECT config_json,state_json,assessment_json,revision FROM interview_sessions WHERE id=%s', (run_id,)) == before
    own = env.client.get('/api/interviews/' + run_id, headers=headers(env, 'student'))
    assert own.status_code == 200
    assert not {'rubrics', 'materials', 'assessment'} & own.json().keys()


def test_group_relationships_are_versioned_idempotent_and_real_accounts_only(env):
    course, topic, lesson, group = setup_course(env)
    path = 'groups/' + group['id'] + '/members'
    put(env, path, {'email': 'missing@example.test', 'active': True}, 404)
    put(env, path, {'email': env.users['teacher']['email'], 'active': True}, 400)
    intent = {'email': env.users['student']['email'], 'active': True, 'expectedUpdatedAt': group['updatedAt']}
    added = put(env, path, intent)['group']
    replay = put(env, path, intent)['group']
    assert replay == added
    put(env, path, {**intent, 'active': False}, 409)
    assert added['members'] == [{'userId': env.users['student']['id'], 'email': env.users['student']['email'], 'name': 'student', 'active': True}]
    with env.db.connect() as db:
        assert db.first('SELECT COUNT(*) AS n FROM account_users')['n'] == 3
        assert db.first('SELECT COUNT(*) AS n FROM learning_group_members')['n'] == 1


def test_course_and_topic_ownership_and_stale_edits(env):
    course, topic, lesson, group = setup_course(env)
    other = post(env, 'courses', {'title': 'Другой владелец', 'description': '', 'published': False}, 'admin')['course']
    put(env, 'groups/' + group['id'] + '/enrollments/' + other['id'], {'active': True}, 403, 'admin')
    move = {**topic, 'courseId': other['id'], 'expectedUpdatedAt': topic['updatedAt']}
    # Only request fields may be written; owner/response attributes are rejected.
    put(env, 'topics/' + topic['id'], move, 400, 'admin')
    put(env, 'topics/' + topic['id'], {'courseId': other['id'], 'title': topic['title'], 'position': 2, 'expectedUpdatedAt': topic['updatedAt']}, 409, 'admin')
    change = {'title': 'SQL II', 'description': '', 'published': True, 'archived': False, 'expectedUpdatedAt': course['updatedAt']}
    updated = put(env, 'courses/' + course['id'], change)['course']
    assert updated['updatedAt'] > course['updatedAt']
    put(env, 'courses/' + course['id'], change, 409)
    put(env, 'courses/' + other['id'], change, 403)


def test_media_authorization_and_revoke_serialize(env):
    course, topic, lesson, group = setup_course(env)
    enroll(env, course, group)
    with ThreadPoolExecutor(max_workers=1) as pool:
        with env.db.connect() as db:
            with db.transaction():
                assert lesson_access(db, lesson['id'], env.users['student'], lock=True)['id'] == lesson['id']
                future = pool.submit(put, env, 'groups/' + group['id'] + '/enrollments/' + course['id'], {'active': False})
                with pytest.raises(TimeoutError):
                    future.result(timeout=0.15)
            assert future.result(timeout=5)['group']['enrollments'][0]['active'] is False
    with env.db.connect() as db:
        with db.transaction():
            with pytest.raises(APIError) as error:
                lesson_access(db, lesson['id'], env.users['student'], lock=True)
            assert error.value.status == 404
    assert student_view(env)['courses'] == []


def test_homework_removal_is_soft_and_legacy_lesson_keeps_visibility(env):
    legacy = post(env, 'lessons', lesson_payload())['lesson']
    homework_id = legacy['homework'][0]['id']
    put(env, 'lessons/' + legacy['id'], {**lesson_payload(), 'homework': [], 'expectedUpdatedAt': legacy['updatedAt']})
    assert student_view(env)['lessons'][0]['homework'] == []
    with env.db.connect() as db:
        assert db.first('SELECT archived FROM learning_homework WHERE id=%s', (homework_id,))['archived'] == 1

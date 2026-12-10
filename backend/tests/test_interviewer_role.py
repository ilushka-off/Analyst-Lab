"""Real PostgreSQL boundaries for the restricted interviewer account role."""
from __future__ import annotations

import secrets
import uuid
from pathlib import Path

import psycopg
from psycopg import sql
import pytest

from app.api.v1.catalog_imports import router as catalog_router
from app.api.v1.labs import router as labs_router
from app.services.identity import hash_token
from test_accounts_learning import env, headers, NOW, ORIGIN, PASSWORD, password_hash, lesson_payload
from test_interviews_live import rooms, create, config, cap, change, live_task
from test_guest_shell import grant, check


@pytest.fixture
def interviewers(rooms):
    e = rooms
    e.app.include_router(catalog_router)
    e.app.include_router(labs_router)
    for key in ('interviewer', 'other_interviewer'):
        identity, token = str(uuid.uuid4()), secrets.token_urlsafe(32)
        user = {'id': identity, 'email': key + '@qa.local', 'name': key, 'role': 'interviewer'}
        with e.db.connect() as db:
            db.run('INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,0,%s,%s)',
                   (identity, user['email'], user['name'], password_hash(), user['role'], NOW, NOW))
            db.run('INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(%s,%s,0,%s,%s)',
                   (hash_token(token), identity, NOW, NOW + 1000000))
        e.users[key] = user
        e.cookies[key] = 'analyst_session=' + token
        refreshed = e.client.post('/api/account/refresh', headers={'Origin': ORIGIN, 'Cookie': e.cookies[key]})
        assert refreshed.status_code == 200, refreshed.text
        e.tokens[key] = refreshed.json()['accessToken']
    return e


def test_admin_can_assign_interviewer_and_old_credentials_are_revoked(interviewers):
    e = interviewers
    target = e.users['teacher']['id']
    result = e.client.patch('/api/account/users/' + target, json={'role': 'interviewer'}, headers=headers(e, 'admin'))
    assert result.status_code == 200 and result.json()['user']['role'] == 'interviewer'
    assert e.client.get('/api/account/me', headers=headers(e, 'teacher')).status_code == 401
    login = e.client.post('/api/account/login', json={'email': e.users['teacher']['email'], 'password': PASSWORD}, headers=headers(e))
    assert login.status_code == 200 and login.json()['user']['role'] == 'interviewer'
    assert e.client.get('/api/account/users', headers=headers(e, 'interviewer')).status_code == 403
    assert e.client.patch('/api/account/users/' + e.users['student']['id'], json={'role': 'admin'}, headers=headers(e, 'interviewer')).status_code == 403
    assert e.client.post('/api/account/register', json={'email': 'new@qa.local', 'name': 'New', 'password': PASSWORD, 'role': 'interviewer'}, headers=headers(e)).status_code == 400


def test_interviewer_owns_guest_session_and_feedback_remains_private(interviewers):
    e = interviewers
    room = create(e, role='interviewer')
    with e.db.connect() as db:
        assert db.first('SELECT created_by_user_id FROM interview_sessions WHERE id=%s', (room['id'],))['created_by_user_id'] == e.users['interviewer']['id']
    path = '/api/interviews/' + room['id']
    assert e.client.get(path, headers=cap(e, room, 'observer', 'interviewer')).status_code == 200
    assert e.client.get(path, headers=cap(e, room, 'observer', 'other_interviewer')).status_code == 403
    assert e.client.get(path, headers=cap(e, room, 'observer', 'student')).status_code == 403
    assessment = {'stages': {'one': {'scores': {'facts': 3}, 'notes': 'Готов к следующему этапу'}}}
    changed = change(e, room, 'assessment', 0, 'observer', 'interviewer', assessment=assessment)
    assert changed.status_code == 200 and changed.json()['assessment']['stages']['one']['notes'] == 'Готов к следующему этапу'
    assert change(e, room, 'extend-time', 1, 'observer', 'other_interviewer', stageId='one', minutes=2).status_code == 403
    candidate = e.client.get(path, headers=cap(e, room))
    assert candidate.status_code == 200 and not {'assessment', 'rubrics', 'materials'} & candidate.json().keys()
    teacher_room = create(e, role='teacher')
    assert e.client.get('/api/interviews/' + teacher_room['id'], headers=cap(e, teacher_room, 'observer', 'interviewer')).status_code == 403
    with e.db.connect() as db:
        db.run('UPDATE interview_sessions SET created_by_user_id=NULL WHERE id=%s', (room['id'],))
    assert e.client.get(path, headers=cap(e, room, 'observer', 'interviewer')).status_code == 403
    assert e.client.get(path, headers=cap(e, room, 'observer', 'teacher')).status_code == 200
    assert e.client.get(path, headers=cap(e, room, 'observer', 'admin')).status_code == 200


@pytest.mark.parametrize('kind,lab', [('interview', 'debug'), ('live', 'er')])
def test_own_observer_shell_and_live_room_require_fresh_creator_role(interviewers, kind, lab):
    e = interviewers
    if kind == 'interview':
        room = create(e, role='interviewer')
        path = '/api/interviews/' + room['id']
    else:
        created = e.client.post('/api/live/rooms', json={'lab': lab, 'taskPayload': live_task()}, headers=headers(e, 'interviewer'))
        assert created.status_code == 201, created.text
        room = created.json()
        path = '/api/live/rooms/' + room['id']
        with e.db.connect() as db:
            assert db.first('SELECT created_by_user_id FROM live_rooms WHERE id=%s', (room['id'],))['created_by_user_id'] == e.users['interviewer']['id']
    assert e.client.get(path, headers=cap(e, room, 'observer', 'interviewer')).status_code == 200
    assert e.client.get(path, headers=cap(e, room, 'observer', 'other_interviewer')).status_code == 403
    assert grant(e, room, lab, kind, 'observer', 'interviewer').status_code == 200
    assert grant(e, room, lab, kind, 'observer', 'other_interviewer').status_code == 403
    assert check(e, room, lab, room['observerToken'], kind, account='interviewer').status_code == 204
    assert check(e, room, lab, room['observerToken'], kind, account='other_interviewer').status_code == 403
    target = e.users['interviewer']['id']
    revoked = e.client.patch('/api/account/users/' + target, json={'role': 'student'}, headers=headers(e, 'admin'))
    assert revoked.status_code == 200
    assert e.client.get(path, headers=cap(e, room, 'observer', 'interviewer')).status_code == 401
    assert check(e, room, lab, room['observerToken'], kind, account='interviewer').status_code == 401
    login = e.client.post('/api/account/login', json={'email': e.users['interviewer']['email'], 'password': PASSWORD}, headers=headers(e))
    assert login.status_code == 200
    e.tokens['interviewer'] = login.json()['accessToken']
    assert e.client.get(path, headers=cap(e, room, 'observer', 'interviewer')).status_code == 403
    assert e.client.get(path, headers=cap(e, room)).status_code == 200


def test_interviewer_practice_is_private_and_does_not_grant_mentor_admin_access(interviewers):
    e = interviewers
    payload = {'lab': 'debug', 'domainId': 'bookstore', 'level': 'middle', 'exerciseId': 'debug-bookstore-middle'}
    first = e.client.post('/api/learning/practice', json=payload, headers=headers(e, 'interviewer'))
    assert first.status_code == 201, first.text
    second = e.client.post('/api/learning/practice', json=payload, headers=headers(e, 'interviewer'))
    assert second.status_code == 200 and second.json()['id'] == first.json()['id']
    path = '/api/interviews/' + first.json()['id']
    assert e.client.get(path, headers=headers(e, 'interviewer')).status_code == 200
    assert e.client.get(path, headers=headers(e, 'other_interviewer')).status_code == 403
    assert e.client.get(path, headers=headers(e, 'student')).status_code == 403
    student = e.client.post('/api/learning/practice', json=payload, headers=headers(e, 'student'))
    assert student.status_code == 201
    assert e.client.get('/api/interviews/' + student.json()['id'], headers=headers(e, 'interviewer')).status_code == 403
    lesson = e.client.post('/api/learning/lessons', json=lesson_payload(), headers=headers(e, 'teacher')).json()['lesson']
    homework_id = lesson['homework'][0]['id']
    homework = e.client.post('/api/learning/homework/' + homework_id + '/start', json={}, headers=headers(e, 'student'))
    assert homework.status_code == 201
    with e.db.connect() as db:
        db.run('UPDATE interview_sessions SET created_by_user_id=%s,teacher_user_id=%s WHERE id=%s', (e.users['interviewer']['id'], e.users['interviewer']['id'], homework.json()['id']))
    assert e.client.get('/api/interviews/' + homework.json()['id'], headers=headers(e, 'interviewer')).status_code == 403
    assert e.client.get('/api/learning/works/' + homework.json()['id'] + '/review', headers=headers(e, 'interviewer')).status_code == 403
    overview = e.client.get('/api/learning', headers=headers(e, 'interviewer'))
    assert overview.status_code == 200
    value = overview.json()
    assert [row['id'] for row in value['practiceRuns']] == [first.json()['id']]
    assert all(value[key] == [] for key in ('lessons', 'homeworkRuns', 'runs', 'courses', 'topics', 'groups'))
    assert e.client.post('/api/learning/lessons', json=lesson_payload(), headers=headers(e, 'interviewer')).status_code == 403
    assert e.client.post('/api/learning/homework/' + homework_id + '/start', json={}, headers=headers(e, 'interviewer')).status_code == 403
    for endpoint in ('statistics', 'statistics/options', 'review-queue'):
        assert e.client.get('/api/learning/' + endpoint, headers=headers(e, 'interviewer')).status_code == 403
    assert e.client.get('/api/catalog/imports', headers=headers(e, 'interviewer')).status_code == 403
    assert e.client.post('/api/catalog/imports/validate', json={}, headers=headers(e, 'interviewer')).status_code == 403
    assert e.client.get('/api/labs/debug/exercises?includeHidden=1', headers=headers(e, 'interviewer')).status_code == 403
    assert e.client.get('/api/labs/debug/exercises', headers=headers(e, 'interviewer')).status_code == 200


def test_claimed_interview_keeps_creator_feedback_and_account_bound_access(interviewers):
    e = interviewers
    room = create(e, role='interviewer')
    claimed = e.client.post('/api/learning/claim', json={'id': room['id'], 'token': room['candidateToken']}, headers=headers(e, 'student'))
    assert claimed.status_code == 200, claimed.text
    path = '/api/interviews/' + room['id']
    assert e.client.get(path, headers=cap(e, room)).status_code == 401
    assert e.client.get(path, headers=headers(e, 'student')).json()['role'] == 'candidate'
    creator = e.client.get(path, headers=headers(e, 'interviewer'))
    assert creator.status_code == 200 and creator.json()['role'] == 'observer' and creator.json()['accountBound'] is True
    assert e.client.get(path, headers=headers(e, 'other_interviewer')).status_code == 403
    updated = change(e, room, 'assessment', creator.json()['revision'], 'observer', 'interviewer', assessment={'stages': {'one': {'notes': 'Фидбэк после сохранения в аккаунт'}}})
    assert updated.status_code == 200
    assert 'assessment' not in e.client.get(path, headers=headers(e, 'student')).json()


def test_interviewer_cannot_commit_creation_after_role_revocation(interviewers, monkeypatch):
    e = interviewers
    import app.services.interviews as module
    original = module.read_json
    def revoke(request, **options):
        value = original(request, **options)
        with e.db.connect() as db:
            db.run("UPDATE account_users SET role='student',auth_version=auth_version+1 WHERE id=%s", (e.users['interviewer']['id'],))
        return value
    monkeypatch.setattr(module, 'read_json', revoke)
    result = e.client.post('/api/interviews', json={'config': config()}, headers=headers(e, 'interviewer'))
    assert result.status_code in {401, 403}
    with e.db.connect() as db:
        assert db.first('SELECT COUNT(*) AS n FROM interview_sessions')['n'] == 0


def test_additive_interviewer_migration_preserves_existing_rows_and_hashes():
    import os
    url = os.environ.get('ANALYST_TEST_DATABASE_URL') or os.environ.get('TEST_DATABASE_URL')
    assert url, 'Real PostgreSQL test database is required'
    schema = 'qa_interviewer_migration_' + uuid.uuid4().hex
    directory = Path(__file__).resolve().parents[1] / 'migrations'
    try:
        with psycopg.connect(url, autocommit=True) as db:
            db.execute(sql.SQL('CREATE SCHEMA {}').format(sql.Identifier(schema)))
            db.execute(sql.SQL('SET search_path TO {}').format(sql.Identifier(schema)))
            for path in sorted(directory.glob('00[1-9]_*.sql')):
                db.execute(path.read_text())
            db.execute("INSERT INTO account_users(id,email,name,password_hash,role,created_at,updated_at) VALUES('legacy','legacy@qa.local','Legacy','opaque-existing-hash','teacher',1,1)")
            before = db.execute('SELECT * FROM account_users').fetchall()
            db.execute((directory / '010_interviewer_role.sql').read_text())
            assert db.execute('SELECT * FROM account_users').fetchall() == before
            db.execute("UPDATE account_users SET role='interviewer' WHERE id='legacy'")
            assert db.execute('SELECT password_hash FROM account_users').fetchone()[0] == 'opaque-existing-hash'
            with pytest.raises(psycopg.errors.CheckViolation):
                db.execute("UPDATE account_users SET role='superadmin' WHERE id='legacy'")
    finally:
        with psycopg.connect(url, autocommit=True) as db:
            db.execute(sql.SQL('DROP SCHEMA IF EXISTS {} CASCADE').format(sql.Identifier(schema)))

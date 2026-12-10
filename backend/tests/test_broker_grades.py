"""Both broker profiles at every grade, immutable legacy choices and owned work."""
from __future__ import annotations

import copy
import json
from pathlib import Path
import uuid

import pytest

from test_accounts_learning import env, headers, NOW
from test_lab_catalog import labs, MemoryRedis


GRADES = ('junior', 'middle', 'middle_plus', 'senior')
ORIGINAL_BROKER = {'junior': 'kafka', 'middle': 'rabbitmq', 'middle_plus': 'kafka', 'senior': 'rabbitmq'}
CLOSED_MARKER = 'broker-assessor-only-test-value'


@pytest.fixture
def broker_labs(labs):
    # These tests verify catalogue/authorization semantics, not an external cache.
    original = labs.catalog.redis
    labs.catalog.redis = MemoryRedis()
    try:
        yield labs
    finally:
        labs.catalog.redis = original


def profile(exercise):
    return json.loads(exercise['starter'])['broker']

def profile_key(exercise):
    value=json.loads(exercise['starter'])
    return 'kafka-cluster' if value['version']==2 else value['broker']


def test_static_broker_catalog_has_both_profiles_everywhere_and_keeps_legacy_defaults():
    data = json.loads((Path(__file__).resolve().parents[1] / 'data/catalog.json').read_text())
    assert data['counts'] == {'modules': 17, 'domains': 5, 'grades': 4, 'exercises': 388, 'assessments': 1552}
    all_ids = set()
    for domain in data['domains']:
        domain_id = domain['id']
        rows = data['exercisesByLabDomain']['broker:' + domain_id]
        assert len(rows) == 12
        for grade in GRADES:
            pair = [row for row in rows if row['level'] == grade]
            assert len(pair) == 3
            assert {profile_key(row) for row in pair} == {'kafka', 'kafka-cluster', 'rabbitmq'}
            legacy_id = f'broker-{domain_id}-{grade}'
            assert data['defaults'][f'broker:{domain_id}:{grade}'] == legacy_id
            legacy = next(row for row in pair if row['id'] == legacy_id)
            assert profile(legacy) == ORIGINAL_BROKER[grade]
            cluster = next(row for row in pair if profile_key(row)=='kafka-cluster')
            assert cluster['id'] == f'broker-{domain_id}-cluster-{grade}'
            other = next(row for row in pair if row['id'] != legacy_id and profile_key(row)!='kafka-cluster')
            assert other['id'] == f"broker-{domain_id}-{profile(other)}-{grade}"
            for row in pair:
                assert (row['lab'], row['domainId'], row['format']) == ('broker', domain_id, 'json')
                assert json.loads(row['starter'])['actions'] == []
                assert row['id'] not in all_ids
                all_ids.add(row['id'])
                profiles = set()
                for override in GRADES:
                    private = data['assessments'][f"broker:{domain_id}:{row['id']}:{override}"]
                    rubric, materials = private['rubric'], private['materials']
                    assert rubric['exerciseId'] == row['id'] and rubric['grade'] == override
                    assert len(rubric['criteria']) == 5
                    assert materials['hints'] and materials['assessorNote']
                    first = rubric['criteria'][0]['description']
                    assert ('Кластер Kafka' if profile_key(row)=='kafka-cluster' else 'Журнал Kafka' if profile(row) == 'kafka' else 'Direct exchange') in first
                    profiles.add(json.dumps(rubric['criteria'], ensure_ascii=False))
                assert len(profiles) == 4, 'Every persisted grade override must retain its own calibration'
    assert len(all_ids) == 60


def test_broker_public_grade_domain_filters_include_both_and_keep_assessments_private(broker_labs):
    e = broker_labs
    for domain in e.catalog.data['domains']:
        domain_id = domain['id']
        for row in e.catalog.data['exercisesByLabDomain']['broker:' + domain_id]:
            row.update(assessment={'secret': CLOSED_MARKER}, expectedAnswer=CLOSED_MARKER,
                       assessorNotes=CLOSED_MARKER)
        for grade in GRADES:
            path = f'/api/labs/broker/exercises?domain={domain_id}&grade={grade}'
            response = e.client.get(path, headers=headers(e, 'student'))
            assert response.status_code == 200, response.text
            rows = response.json()['exercises']
            assert len(rows) == 3
            assert {profile_key(row) for row in rows} == {'kafka', 'kafka-cluster', 'rabbitmq'}
            assert all((row['lab'], row['domainId'], row['level']) == ('broker', domain_id, grade) for row in rows)
            assert CLOSED_MARKER not in response.text
            for row in rows:
                assert not {'assessment', 'rubrics', 'materials', 'expectedAnswer', 'assessorNotes'} & row.keys()
                detail = e.client.get(f"/api/labs/broker/exercises/{row['id']}?domain={domain_id}", headers=headers(e, 'student'))
                assert detail.status_code == 200 and detail.json()['exercise'] == row
                wrong = e.client.get(f"/api/labs/broker/exercises/{row['id']}?domain=missing", headers=headers(e, 'student'))
                assert wrong.status_code == 400
    assert e.client.get('/api/labs/broker/exercises?grade=expert', headers=headers(e, 'student')).status_code == 400
    assert e.client.get('/api/labs/broker/exercises').status_code == 401
    with e.db.connect() as db:
        db.run('UPDATE account_sessions SET expires_at=%s WHERE user_id=%s', (NOW, e.users['student']['id']))
    assert e.client.get('/api/labs/broker/exercises?domain=bookstore&grade=junior', headers=headers(e, 'student')).status_code == 401


@pytest.mark.parametrize('grade', GRADES)
def test_each_grade_keeps_default_and_separate_broker_practices_with_real_persistence(broker_labs, grade):
    e = broker_labs
    request = {'lab': 'broker', 'domainId': 'bookstore', 'level': grade}
    default = e.client.post('/api/learning/practice', json=request, headers=headers(e, 'student'))
    assert default.status_code == 201, default.text
    default_room = e.client.get('/api/interviews/' + default.json()['id'], headers=headers(e, 'student')).json()
    assert default_room['config']['stages'][0]['exerciseId'] == f'broker-bookstore-{grade}'
    exercises = e.client.get(f'/api/labs/broker/exercises?domain=bookstore&grade={grade}', headers=headers(e, 'student')).json()['exercises']
    run_ids = {}
    for exercise in exercises:
        kind = profile_key(exercise)
        selected = {**request, 'exerciseId': exercise['id']}
        response = e.client.post('/api/learning/practice', json=selected, headers=headers(e, 'student'))
        assert response.status_code == (200 if kind == ORIGINAL_BROKER[grade] else 201), response.text
        run_id = response.json()['id']
        run_ids[kind] = run_id
        repeated = e.client.post('/api/learning/practice', json=selected, headers=headers(e, 'student'))
        assert repeated.status_code == 200 and repeated.json()['id'] == run_id
        path = '/api/interviews/' + run_id
        room = e.client.get(path, headers=headers(e, 'student')).json()
        stage = room['config']['stages'][0]
        assert (stage['exerciseId'], stage['level']) == (exercise['id'], grade)
        source = json.loads(exercise['starter'])
        publication = {'type': 'publish', 'eventId': 'qa-' + grade + '-' + kind, 'payload': {'id': 'qa-object'}}
        publication.update({'key': 'qa-object', 'partition': 0} if kind in {'kafka','kafka-cluster'} else {'routingKey': source['config']['bindings'][0]['routingKey']})
        source['actions'].append(publication)
        artifact = {'source': json.dumps(source, ensure_ascii=False), 'notes': kind + ' / ' + grade, 'startedAt': NOW, 'finishedAt': None}
        def mutate(action, revision, **fields):
            return e.client.put(path, json={'action': action, 'stageId': stage['id'], 'revision': revision,
                                           'mutationId': str(uuid.uuid4()), **fields}, headers=headers(e, 'student'))
        assert mutate('start', 0).status_code == 200
        assert mutate('save', 1, artifact=copy.deepcopy(artifact)).status_code == 200
        readback = e.client.get(path, headers=headers(e, 'student'))
        assert readback.status_code == 200
        assert readback.json()['state']['stages'][stage['id']]['artifact'] == artifact
        assert e.client.get(path, headers=headers(e, 'teacher')).status_code == 403
        with e.db.connect() as db:
            stored = json.loads(db.first('SELECT state_json FROM interview_sessions WHERE id=%s', (run_id,))['state_json'])
        assert stored['stages'][stage['id']]['artifact'] == artifact
    assert len(set(run_ids.values())) == 3, 'The same grade must not deduplicate Kafka and RabbitMQ into one work'

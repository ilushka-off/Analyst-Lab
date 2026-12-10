"""Kafka V2 starter schema parity and import/persistence boundaries."""
from copy import deepcopy
import json
from pathlib import Path

import pytest

from app.schemas.broker_scenario import broker_starter_errors
from app.schemas.catalog_imports import CatalogImportError, validate_package
from test_catalog_imports import imported, package, publish, archive
from test_accounts_learning import env, headers
from test_interviews_live import cap, change, create

FIXTURE = Path(__file__).parent / 'fixtures' / 'kafka-cluster-schema.json'


def document():
    return {'version': 2, 'broker': 'kafka', 'config': {
        'topic': 'orders', 'partitions': 3,
        'brokers': ['broker-1', 'broker-2', 'broker-3'],
        'replicationFactor': 3, 'minInSyncReplicas': 2, 'acks': 'all',
        'consumers': [{'id': 'consumer-1', 'group': 'orders-app'}, {'id': 'consumer-2', 'group': 'orders-app'}]}, 'actions': []}


def cluster_package(source=None):
    value = package()
    value['exercises'][0].update(id='custom-cluster-order', lab='broker', format='json',
                                 starter=json.dumps(source or document(), ensure_ascii=False))
    return value


@pytest.mark.parametrize('case', json.loads(FIXTURE.read_text())['valid'], ids=lambda case: case['name'])
def test_v2_shared_valid_documents(case):
    assert broker_starter_errors(json.dumps(case['document'], ensure_ascii=False)) == []


@pytest.mark.parametrize('case', json.loads(FIXTURE.read_text())['invalid'], ids=lambda case: case['name'])
def test_v2_shared_invalid_documents(case):
    errors = broker_starter_errors(json.dumps(case['document'], ensure_ascii=False))
    assert errors and len(errors) <= 80
    assert all(set(error) == {'path', 'message'} and error['path'].startswith('starter') for error in errors)


def test_v1_historical_starters_are_not_revalidated_as_cluster_documents():
    for starter in ['', 'incomplete legacy text', '{"version":1,"broker":"kafka","config":{"consumers":[]},"actions":[]}']:
        assert broker_starter_errors(starter) == []
        value = cluster_package(); value['exercises'][0]['starter'] = starter
        assert validate_package(value)[0]['exercises'][0]['starter'] == starter


def test_v2_duplicate_keys_malformed_json_and_unknown_versions_are_field_errors():
    for starter in ['{"version":2,"version":2}', '{"version":2,"config":', '{"version":3,"broker":"kafka"}', '{"version":true}']:
        assert broker_starter_errors(starter)
        value = cluster_package(); value['exercises'][0]['starter'] = starter
        with pytest.raises(CatalogImportError) as raised:
            validate_package(value)
        assert any(error['path'].startswith('exercises[0].starter') for error in raised.value.errors)


def test_v2_payload_and_complexity_bounds_remain_bounded():
    value = document(); value['actions'] = [{'type': 'publish', 'payload': 'x' * 2047}]
    assert broker_starter_errors(json.dumps(value))
    value = document(); nested = value['actions'] = [{'type': 'publish'}]
    item = nested[0]
    for _ in range(13): item['payload'] = {}; item = item['payload']
    assert broker_starter_errors(json.dumps(value))
    value = document(); value['actions'] = [{'type': 'publish', 'payload': {'value': float('inf')}}]
    assert broker_starter_errors(json.dumps(value))


def test_invalid_v2_preview_and_publish_are_atomic(imported):
    e = imported; value = cluster_package()
    bad = document(); bad['config']['replicationFactor'] = 4
    value['exercises'][0]['starter'] = json.dumps(bad)
    response = e.client.post('/api/catalog/imports/validate', json=value, headers=headers(e, 'admin'))
    assert response.status_code == 200 and not response.json()['valid']
    assert any('.starter.config.replicationFactor' in error['path'] for error in response.json()['errors'])
    response = e.client.post('/api/catalog/imports', json=value, headers=headers(e, 'admin'))
    assert response.status_code == 400
    with e.db.connect() as db:
        assert db.first('SELECT count(*) AS n FROM catalog_import_packages')['n'] == 0


def test_v2_publication_saved_work_and_archive_keep_exact_source(imported):
    e = imported; value = cluster_package(); publish(e, value)
    task = value['exercises'][0]
    response = e.client.post('/api/learning/practice', json={'lab': 'broker', 'domainId': task['domainId'],
        'level': task['level'], 'exerciseId': task['id']}, headers=headers(e, 'student'))
    assert response.status_code == 201
    run_id = response.json()['id']; path = '/api/interviews/' + run_id
    room = e.client.get(path, headers=headers(e, 'student')).json(); stage = room['config']['stages'][0]
    assert stage['exerciseSnapshot']['starter'] == task['starter']
    source = document(); source['actions'] = [
        {'type': 'publish', 'eventId': 'one', 'partition': 0, 'key': 'order-1', 'payload': {'id': 'one'}},
        {'type': 'replicate', 'broker': 'broker-2', 'partition': 0},
        {'type': 'broker-down', 'broker': 'broker-3'}, {'type': 'broker-up', 'broker': 'broker-3'},
        {'type': 'replicate', 'broker': 'broker-3', 'partition': 0}]
    text = json.dumps(source, ensure_ascii=False, indent=2)
    artifact = {'source': text, 'notes': 'Проверены репликация и возврат.', 'startedAt': None, 'finishedAt': None}
    from uuid import uuid4
    def mutate(action, revision, **fields):
        return e.client.put(path, json={'action': action, 'stageId': stage['id'], 'revision': revision,
            'mutationId': str(uuid4()), **fields}, headers=headers(e, 'student'))
    assert mutate('start', 0).status_code == 200
    assert mutate('save', 1, artifact=deepcopy(artifact), checkpoint=True).status_code == 200
    assert archive(e).status_code == 200
    readback = e.client.get(path, headers=headers(e, 'student'))
    assert readback.status_code == 200
    saved = readback.json()['state']['stages'][stage['id']]['artifact']
    assert saved['source'] == text and saved['notes'] == artifact['notes']
    assert readback.json()['config']['stages'][0]['exerciseSnapshot']['starter'] == task['starter']
    room_catalog = e.client.get('/api/catalog?room=' + run_id, headers=headers(e, 'student'))
    assert room_catalog.status_code == 200
    assert any(row['id'] == task['id'] and row['starter'] == task['starter'] for row in room_catalog.json()['importedExercises'])
    response = mutate('save', 2, artifact={**saved, 'notes': 'Продолжено после архива.'})
    assert response.status_code == 200, response.text
    assert e.client.get(path, headers=headers(e, 'teacher')).status_code == 403

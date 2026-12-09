"""Persistent catalog publication, archive admission and frozen room regressions.

Integration cases use the existing random-schema PostgreSQL fixture only.
"""
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from copy import deepcopy
import base64
import json
from threading import Event

import pytest

from app.api.v1.catalog_imports import router as catalog_router
from app.api.v1.labs import router as labs_router
from app.api.v1.live import router as live_router
from app.core.http import APIError
from app.db.repositories.catalog_imports import CatalogImportsRepository
from app.schemas.catalog_imports import CatalogImportError, validate_package
from app.services.lab_visibility import ensure_selections_visible
from app.services.catalog_uploads import template_bytes
from test_accounts_learning import env, headers
from test_interviews_live import cap, change, create


def package():
    return {'schemaVersion':1,'packageId':'school-orders-v1',
        'domains':[{'id':'custom-orders','title':'Заказы школы','summary':'Заказ и возврат.',
                    'entities':['Заказ','Возврат'],'rules':['Возврат не превышает сумму заказа.']}],
        'exercises':[{'id':'custom-orders-er-middle','lab':'er','domainId':'custom-orders',
            'level':'middle','title':'Модель заказа и возврата','description':'Укажите ключи, связи и ограничения возвратов.',
            'minutes':20,'format':'dbml','starter':'Table orders {\n id uuid [pk]\n}\n',
            'checklist':['Ключи обозначены'],'changeRequest':'Добавьте частичный возврат.'}]}


def room_config(value=None):
    value=value or package();exercise=value['exercises'][0]
    return {'title':'Импортированный кейс','domainId':exercise['domainId'],'allowTaskChoice':True,
            'allowDomainChoice':False,'stages':[{**exercise,'id':'one','exerciseId':exercise['id']}]}


@pytest.fixture
def imported(env):
    for router in (catalog_router,labs_router,live_router):env.app.include_router(router)
    return env


def publish(env,value=None):
    response=env.client.post('/api/catalog/imports',json=value or package(),headers=headers(env,'admin'))
    assert response.status_code in {200,201},response.text
    return response.json()


def archive(env,archived=True,version=1,package_id='school-orders-v1'):
    return env.client.patch('/api/catalog/imports/'+package_id,
        json={'archived':archived,'expectedVersion':version},headers=headers(env,'admin'))


def test_canonical_hash_stable_after_ordering_and_defaults():
    value=package();second=deepcopy(value)
    second['domains'][0]['title']='  Заказы школы  '
    second['exercises'][0].pop('changeRequest')
    value['exercises'][0]['changeRequest']=''
    assert validate_package(value)==validate_package(second)
    assert len(validate_package(value)[1])==64


@pytest.mark.parametrize('field,value',[
    ('id','builtin-task'),('id','custom-bad:task'),('id','custom-'+('x'*100)),
    ('lab',[]),('lab',{}),('lab','sql'),('lab','customer'),('lab','unknown'),
    ('level',True),('format',[]),('minutes',True),('minutes',0),('minutes',181),
    ('description','x'*6001),('title','x'*101),('starter','x'*60001),
    ('expectedAnswer','private answer'),('checklist',['x'*1001]),
])
def test_invalid_exercises_are_field_errors_not_server_errors(field,value):
    body=package();body['exercises'][0][field]=value
    with pytest.raises(CatalogImportError)as error:validate_package(body)
    assert error.value.errors and all(set(e)=={'path','message'}for e in error.value.errors)


def test_domain_and_package_limits_and_domain_only():
    body=package();body['exercises']=[]
    assert validate_package(body)[0]['exercises']==[]
    for mutate in (
        lambda x:x['domains'][0].update(id='bookstore'),
        lambda x:x['domains'][0].update(rules=['x'*1000]*21),
        lambda x:x.update(domains=x['domains']*21),
        lambda x:x.update(exercises=x['exercises']*101),
        lambda x:x.update(schemaVersion=True),
        lambda x:x.update(domains=[],exercises=[]),
    ):
        body=package();mutate(body)
        with pytest.raises(CatalogImportError):validate_package(body)


def test_preview_read_only_admin_origin_and_strict_publication(imported):
    e=imported;body=package()
    assert e.client.post('/api/catalog/imports/validate',json=body,headers=headers(e)).status_code==401
    for role in ('student','teacher'):
        assert e.client.post('/api/catalog/imports/validate',json=body,headers=headers(e,role)).status_code==403
        assert e.client.get('/api/catalog/imports',headers=headers(e,role)).status_code==403
    assert e.client.post('/api/catalog/imports',json=body,headers=headers(e,'admin',Origin='https://evil.invalid')).status_code==403
    invalid=deepcopy(body);invalid['exercises'][0]['lab']='sql'
    preview=e.client.post('/api/catalog/imports/validate',json=invalid,headers=headers(e,'admin'))
    assert preview.status_code==200 and not preview.json()['valid']
    assert 'SQL' in preview.json()['errors'][0]['message']
    assert e.client.post('/api/catalog/imports',json=invalid,headers=headers(e,'admin')).status_code==400
    checked=e.client.post('/api/catalog/imports/validate',json=body,headers=headers(e,'admin')).json()
    assert checked['valid'] and checked['preview']['counts']=={'domains':1,'exercises':1}
    with e.db.connect()as db:
        assert db.first('SELECT count(*)AS n FROM catalog_import_packages')['n']==0
    saved=publish(e)
    assert saved['package']['packageHash']==checked['packageHash'] and saved['package']['version']==1
    assert saved['published'] and not saved['idempotent']
    assert e.client.get('/api/catalog/imports',headers=headers(e,'admin')).json()['packages']==[saved['package']]
    assert e.client.delete('/api/catalog/imports/school-orders-v1',headers=headers(e,'admin')).status_code==405


def test_persistent_overlay_and_no_builtin_mutation_or_assessment_leak(imported):
    e=imported;baseline=deepcopy(e.catalog.data);publish(e)
    metadata=e.client.get('/api/catalog',headers=headers(e,'student'))
    assert metadata.status_code==200 and metadata.headers['cache-control']=='private, no-store'
    domain=next(d for d in metadata.json()['domains']if d['id']=='custom-orders')
    assert domain['origin']=='import' and not domain['archived']
    task=metadata.json()['importedExercises'][0]
    assert task==validate_package(package())[0]['exercises'][0]
    assert not {'rubric','assessment','materials','expectedAnswer'} & task.keys()
    for lab in ('sql','customer'):
        rows=e.client.get('/api/labs/'+lab+'/exercises?domain=custom-orders',headers=headers(e,'student'))
        assert rows.status_code==200 and rows.json()['exercises']==[]
    uri='/api/labs/er/exercises?domain=custom-orders&grade=middle'
    assert e.client.get(uri,headers=headers(e,'student')).json()['exercises']==[task]
    with e.db.connect()as db:
        assert CatalogImportsRepository(db).exercise('er','custom-orders',task['id'])
    assert e.catalog.data==baseline
    assert e.client.get('/api/catalog').status_code==401


def test_idempotence_hash_conflicts_and_cross_package_collision_are_atomic(imported):
    e=imported;first=publish(e)
    assert publish(e)['idempotent']
    changed=package();changed['exercises'][0]['description']='Другой текст'
    response=e.client.post('/api/catalog/imports',json=changed,headers=headers(e,'admin'))
    assert response.status_code==409
    collision=package();collision['packageId']='different-package'
    assert e.client.post('/api/catalog/imports',json=collision,headers=headers(e,'admin')).status_code==409
    collision['domains']=[]
    assert e.client.post('/api/catalog/imports',json=collision,headers=headers(e,'admin')).status_code==409
    assert e.client.get('/api/catalog/imports',headers=headers(e,'admin')).json()['packages']==[first['package']]
    with ThreadPoolExecutor(max_workers=2)as pool:
        assert all(r['idempotent']for r in pool.map(lambda _:publish(e),range(2)))


def test_publish_rolls_back_whole_package_on_insert_failure(imported,monkeypatch):
    original=CatalogImportsRepository.insert
    def fail_after_insert(self,*args):
        original(self,*args)
        raise APIError(409,'Откат тестовой публикации.')
    monkeypatch.setattr(CatalogImportsRepository,'insert',fail_after_insert)
    response=imported.client.post('/api/catalog/imports',json=package(),headers=headers(imported,'admin'))
    assert response.status_code==409
    with imported.db.connect()as db:
        for table in ('catalog_import_packages','catalog_import_domains','catalog_import_exercises'):
            assert db.first('SELECT count(*)AS n FROM '+table)['n']==0


def test_admin_revoked_after_parse_cannot_publish(imported,monkeypatch):
    import app.services.catalog_uploads as uploads
    original=uploads.parse_catalog_upload
    def revoke(value):
        parsed=original(value)
        with imported.db.connect()as db:
            db.run("UPDATE account_users SET role='teacher',auth_version=auth_version+1 WHERE id=%s",(imported.users['admin']['id'],))
        return parsed
    monkeypatch.setattr(uploads,'parse_catalog_upload',revoke)
    assert imported.client.post('/api/catalog/imports',json=package(),headers=headers(imported,'admin')).status_code==401
    with imported.db.connect()as db:
        assert db.first('SELECT count(*)AS n FROM catalog_import_packages')['n']==0


def test_archive_restore_cas_and_dependent_domain_packages(imported):
    e=imported;publish(e)
    extra=package();extra['packageId']='dependent-exercises';extra['domains']=[]
    extra['exercises'][0]['id']='custom-dependent-er'
    publish(e,extra)
    assert archive(e).json()['package']['version']==2
    assert archive(e,False,1).status_code==409
    assert archive(e,True,2).json()['package']['version']==2
    metadata=e.client.get('/api/catalog',headers=headers(e,'student')).json()
    assert metadata['importedExercises']==[]
    assert next(d for d in metadata['domains']if d['id']=='custom-orders')['archived']
    assert not publish(e)['published'],'same hash must not silently restore archived package'
    assert archive(e,False,2).json()['package']['version']==3
    assert len(e.client.get('/api/catalog',headers=headers(e,'student')).json()['importedExercises'])==2
    with ThreadPoolExecutor(max_workers=2)as pool:
        statuses=list(pool.map(lambda _:archive(e,True,3).status_code,range(2)))
    assert sorted(statuses)==[200,409]


def test_archive_and_hide_preserve_practice_and_authorized_room_snapshots(imported):
    e=imported;publish(e);ex=package()['exercises'][0]
    request={'lab':'er','domainId':'custom-orders','level':'middle','exerciseId':ex['id']}
    work=e.client.post('/api/learning/practice',json=request,headers=headers(e,'student'))
    assert work.status_code==201,work.text
    room=create(e,room_config());url='/api/interviews/'+room['id']
    assert room['config']['domainSnapshot']['id']=='custom-orders'
    assert room['config']['stages'][0]['exerciseSnapshot']==ex
    visibility=e.client.patch('/api/labs/er/exercises/'+ex['id']+'/visibility',
        json={'domainId':'custom-orders','hidden':True,'expectedVersion':0},headers=headers(e,'admin'))
    assert visibility.status_code==200
    assert archive(e).status_code==200
    assert e.client.get('/api/catalog',headers=headers(e,'student')).json()['importedExercises']==[]
    resumed=e.client.post('/api/learning/practice',json=request,headers=headers(e,'student'))
    assert resumed.status_code==200 and resumed.json()['id']==work.json()['id']
    assert e.client.get('/api/interviews/'+work.json()['id'],headers=headers(e,'student')).status_code==200
    assert e.client.post('/api/interviews',json={'config':room_config()},headers=headers(e,'teacher')).status_code==400
    read=e.client.get(url,headers=cap(e,room))
    assert read.status_code==200 and read.json()['config']==room['config']
    private=e.client.get('/api/catalog?room='+room['id'],headers=cap(e,room))
    assert private.status_code==200 and private.json()['importedExercises'][0]['snapshot']
    assert [d['id']for d in private.json()['domains']]==['custom-orders']
    assert e.client.get('/api/catalog?room='+room['id'],headers=headers(e,'student')).status_code==401
    rows=e.client.get('/api/labs/er/exercises?room='+room['id'],headers=cap(e,room)).json()['exercises']
    assert rows==[ex]
    assert change(e,room,'choose',0,choices={'one':ex['id']}).status_code==200
    assert change(e,room,'start',1,stageId='one').status_code==200


def test_archived_exercise_on_builtin_domain_denies_new_practice(imported):
    e=imported;body=package();body['domains']=[];body['exercises'][0]['domainId']='bookstore'
    publish(e,body);archive(e)
    response=e.client.post('/api/learning/practice',json={'lab':'er','domainId':'bookstore','level':'middle','exerciseId':body['exercises'][0]['id']},headers=headers(e,'student'))
    assert response.status_code==409 and response.json()['code']=='EXERCISE_ARCHIVED'
    with e.db.connect()as db:
        assert db.first('SELECT count(*)AS n FROM interview_sessions')['n']==0


def test_archive_waits_for_new_work_transaction(imported):
    e=imported;publish(e);entered,release=Event(),Event()
    def admission():
        with e.db.connect()as db,db.transaction():
            ensure_selections_visible(db,[('er','custom-orders','custom-orders-er-middle')])
            entered.set();assert release.wait(5)
    with ThreadPoolExecutor(max_workers=2)as pool:
        first=pool.submit(admission);assert entered.wait(5)
        second=pool.submit(archive,e)
        try:
            with pytest.raises(TimeoutError):second.result(timeout=.15)
        finally:release.set()
        first.result(timeout=5);assert second.result(timeout=5).status_code==200
    with e.db.connect()as db,db.transaction(),pytest.raises(APIError)as error:
        ensure_selections_visible(db,[('er','custom-orders','custom-orders-er-middle')])
    assert error.value.status==409


@pytest.mark.parametrize('kind',['json','csv','xlsx'])
def test_template_download_and_upload_roundtrip(imported,kind):
    e=imported
    download=e.client.get('/api/catalog/imports/template?format='+kind,headers=headers(e,'admin'))
    assert download.status_code==200 and 'attachment' in download.headers['content-disposition']
    assert e.client.get('/api/catalog/imports/template?format='+kind,headers=headers(e,'student')).status_code==403
    wrapper={'format':kind,'fileName':'template.'+kind,'content':base64.b64encode(download.content).decode()}
    preview=e.client.post('/api/catalog/imports/validate',json=wrapper,headers=headers(e,'admin'))
    assert preview.status_code==200 and preview.json()['valid'],preview.text
    saved=e.client.post('/api/catalog/imports',json=wrapper,headers=headers(e,'admin'))
    assert saved.status_code==201 and saved.json()['package']['packageHash']==preview.json()['packageHash']


def test_broker_import_and_live_domain_snapshot(imported):
    e=imported;body=package();task=body['exercises'][0]
    task.update(id='custom-broker-order',lab='broker',format='json',starter='{"version":1,"broker":"kafka","config":{"topic":"orders","partitions":2,"consumers":[]},"actions":[]}')
    publish(e,body)
    response=e.client.post('/api/learning/practice',json={'lab':'broker','domainId':'custom-orders','level':'middle','exerciseId':task['id']},headers=headers(e,'student'))
    assert response.status_code==201,response.text
    for lab,kind in [('er','task'),('api','api-task')]:
        source={'id':'standalone-custom','title':'Задание','description':'Опишите решение','domainId':'custom-orders','duration':20,'minutes':20,'domainSnapshot':{'id':'custom-orders','title':'Fake'}}
        response=e.client.post('/api/live/rooms',json={'lab':lab,'taskPayload':{'version':1,'kind':kind,'task':source}},headers=headers(e,'teacher'))
        assert response.status_code==201,response.text
        assert response.json()['taskPayload']['task']['domainSnapshot']['title']=='Заказы школы'


def test_runtime_grants_cover_all_application_tables(imported):
    import sys
    from pathlib import Path
    sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
    from tools.local_services import APP_TABLES
    with imported.db.connect()as db:
        tables={r['table_name']for r in db.all("SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema() AND table_type='BASE TABLE'")}
    assert tables==set(APP_TABLES)


def test_large_public_snapshot_still_saves_maximum_artifact_and_domain_history(imported):
    e=imported;body=package();task=body['exercises'][0]
    task['starter']='x'*60000
    task['reviewMaterials']=[{'title':'Материал','source':'x'*29000}]
    publish(e,body);room=create(e,room_config(body))
    assert change(e,room,'start',0,stageId='one').status_code==200
    response=change(e,room,'save',1,stageId='one',artifact={'source':'x'*240000},checkpoint=True)
    assert response.status_code==200,response.text
    history_id=response.json()['history'][0]['id']
    history=e.client.get('/api/interviews/'+room['id']+'/history/'+history_id,headers=cap(e,room))
    assert history.status_code==200,history.text
    assert history.json()['snapshot']['domainSnapshot']['id']=='custom-orders'
    assert history.json()['snapshot']['task']['exerciseSnapshot']['starter']=='x'*60000

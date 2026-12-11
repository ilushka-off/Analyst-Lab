"""Administrator package publication and candidate-safe runtime catalog metadata."""
from __future__ import annotations
import json

from app.core.http import APIError,read_json,reply,same_origin,now_ms
from app.services.identity import require_user
from app.db.repositories.catalog_imports import CatalogImportsRepository
from app.db.repositories.interviews import InterviewRepository
from app.db.repositories.lab_visibility import LabVisibilityRepository
from app.schemas.catalog import public_exercise
from app.schemas.catalog_imports import validate_package,CatalogImportError,canonical_json
from app.storages.catalog import domain_metadata,room_exercise_snapshots
from app.interviews.domain import UUID

def ensure_upload_enabled(request, kind):
    if kind == 'xlsx' and getattr(request.app.state.settings, 'deployment_profile', 'full') == 'public':
        raise APIError(503, 'Импорт XLSX временно отключён в публичной версии. Используйте JSON или CSV.',
                       {'code': 'FEATURE_DISABLED', 'feature': 'xlsx'})


def package_view(row):
    return {'packageId':row['package_id'],'packageHash':row['package_hash'],'version':row['version'],
            'archived':row['archived'],'domainCount':row['domain_count'],'exerciseCount':row['exercise_count'],
            'createdAt':row['created_at'],'updatedAt':row['updated_at']}

class CatalogImportsService:
    def __init__(self,database):
        self.database=database;self.repository=CatalogImportsRepository(database)
    def admin(self,request,*,lock=False):
        user=require_user(request,InterviewRepository(self.database),now=now_ms(request),lock=lock)
        if user['role']!='admin':raise APIError(403,'Импортировать и архивировать пакеты может администратор.')
        return user
    def parse(self,request):
        from app.services.catalog_uploads import parse_catalog_upload
        raw=read_json(request,max_bytes=650000)
        ensure_upload_enabled(request,raw.get('format')if isinstance(raw,dict)else None)
        try:return validate_package(parse_catalog_upload(raw))
        except CatalogImportError:raise
        except ValueError as e:raise CatalogImportError([{'path':'file','message':str(e)[:1000]}])from None
    def conflicts(self,request,value,digest):
        repo=self.repository;existing=repo.package(value['packageId'])
        if existing:
            if existing['package_hash']==digest:return [],existing
            return [{'path':'packageId','message':'Пакет с таким ID уже существует с другим содержимым. Используйте новый packageId.'}],None
        errors=[];builtin=request.app.state.catalog.data
        builtin_domains={d['id']for d in builtin['domains']}
        own_domains={d['id']for d in value['domains']}
        available=builtin_domains|own_domains|{r['domain_id']for r in repo.domains(include_archived=False)}
        for i,d in enumerate(value['domains']):
            if d['id']in builtin_domains or repo.domain(d['id'],include_archived=True):
                errors.append({'path':f'domains[{i}].id','message':'Область с таким ID уже принадлежит встроенному каталогу или другому пакету.'})
        for i,ex in enumerate(value['exercises']):
            if ex['domainId']not in available:errors.append({'path':f'exercises[{i}].domainId','message':'Область не найдена или архивирована. Добавьте её в пакет либо выберите активную область.'})
            immutable=builtin['exercisesByLabDomain'].get(ex['lab']+':'+ex['domainId'],[])
            if any(row['id']==ex['id']for row in immutable)or repo.exercise(ex['lab'],ex['domainId'],ex['id'],include_archived=True):
                errors.append({'path':f'exercises[{i}].id','message':'Задание с таким ID уже существует в этой лаборатории и области.'})
        c=repo.capacity()
        if c['packages']>=100 or c['domains']+len(value['domains'])>200 or c['exercises']+len(value['exercises'])>2000 or c['bytes']+len(canonical_json(value).encode())>12000000:
            errors.append({'path':'package','message':'Достигнут лимит пользовательского каталога: 100 пакетов, 200 областей, 2000 заданий или 12 МБ.'})
        return errors,None
    def validate(self,request):
        same_origin(request);self.admin(request)
        if request.method!='POST':return reply({'error':'Используйте POST.'},405,{'Allow':'POST'})
        try:value,digest=self.parse(request)
        except CatalogImportError as error:return reply({'valid':False,'errors':error.errors,'preview':None})
        with self.repository.transaction():
            self.repository.lock(shared=True)
            self.admin(request,lock=True)
            errors,existing=self.conflicts(request,value,digest)
        return reply({'valid':not errors,'errors':errors,'packageHash':digest,'idempotent':existing is not None,
            'preview':{'packageId':value['packageId'],'domains':value['domains'],'exercises':value['exercises'],
                       'counts':{'domains':len(value['domains']),'exercises':len(value['exercises'])}},
            **({'package':package_view(existing)}if existing else {})})
    def collection(self,request):
        self.admin(request)
        if request.method in {'GET','HEAD'}:return reply({'packages':[package_view(r)for r in self.repository.packages()]})
        same_origin(request)
        if request.method!='POST':return reply({'error':'Используйте GET или POST.'},405,{'Allow':'GET, HEAD, POST'})
        try:value,digest=self.parse(request)
        except CatalogImportError as error:raise APIError(400,'Пакет содержит ошибки.',{'errors':error.errors})from None
        with self.repository.transaction():
            self.repository.lock(shared=False)
            user=self.admin(request,lock=True)
            errors,existing=self.conflicts(request,value,digest)
            if errors:raise APIError(409,'Пакет нельзя опубликовать.',{'errors':errors})
            if existing:return reply({'published':not existing['archived'],'idempotent':True,'package':package_view(existing)})
            self.repository.insert(value,digest,user['id'],now_ms(request))
            result=self.repository.package(value['packageId'])
        return reply({'published':True,'idempotent':False,'package':package_view(result)},201)
    def archive(self,request,package_id):
        same_origin(request);self.admin(request)
        if request.method!='PATCH':return reply({'error':'Используйте PATCH.'},405,{'Allow':'PATCH'})
        value=read_json(request,allowed={'archived','expectedVersion'},max_bytes=2048)
        if type(value.get('archived'))is not bool or type(value.get('expectedVersion'))is not int or not 1<=value['expectedVersion']<9007199254740991:
            raise APIError(400,'Укажите состояние архива и текущую версию пакета.')
        with self.repository.transaction():
            self.repository.lock(shared=False);self.admin(request,lock=True)
            row=self.repository.package(package_id)
            if not row:raise APIError(404,'Пакет не найден.')
            if row['version']!=value['expectedVersion']:raise APIError(409,'Пакет изменён в другой вкладке. Обновите список.',{'package':package_view(row)})
            if row['archived']!=value['archived']:
                row=self.repository.archive(package_id,value['archived'],row['version']+1,max(now_ms(request),row['updated_at']+1))
        return reply({'package':package_view(row)})
    def template(self,request):
        self.admin(request)
        if request.method not in {'GET','HEAD'}:
            same_origin(request);return reply({'error':'Используйте GET.'},405,{'Allow':'GET, HEAD'})
        ensure_upload_enabled(request,request.query_params.get('format','json'))
        from app.services.catalog_uploads import template_bytes
        from starlette.responses import Response
        try:name,media,content=template_bytes(request.query_params.get('format','json'))
        except ValueError as error:raise APIError(400,str(error))from None
        # Filenames are fixed template outputs, never supplied by the uploader.
        return Response(content,media_type=media,headers={'Content-Disposition':'attachment; filename="'+name+'"','Cache-Control':'private, no-store'})
    def metadata(self,request):
        room=request.query_params.get('room');config=None;role=None
        repo=InterviewRepository(self.database)
        if room is None:require_user(request,repo,now=now_ms(request))
        elif not UUID.fullmatch(room):raise APIError(400,'Некорректный адрес собеседования.')
        if request.method not in {'GET','HEAD'}:
            same_origin(request);return reply({'error':'Используйте GET.'},405,{'Allow':'GET, HEAD'})
        with self.repository.transaction():
            self.repository.lock(shared=True)
            if room is not None:
                from app.services.interviews import _authorize
                row=repo.find_session(room)
                if not row:raise APIError(404,'Собеседование не найдено.')
                role=_authorize(request,repo,row,now_ms(request),lock=True)
                if not row.get('owner_user_id')and row['report_expires_at']<=now_ms(request):raise APIError(410,'Срок доступа к собеседованию истёк.')
                config=json.loads(row['config_json'])
            domains=domain_metadata(self.database,include_archived=True)
            exercises=[]
            flags={(r['lab'],r['domain_id'],r['exercise_id']):r['hidden']for r in LabVisibilityRepository(self.database).all_flags()}
            for row in self.repository.exercises():
                value=json.loads(row['definition_json'])
                if not flags.get((row['lab'],row['domain_id'],row['exercise_id']),False):exercises.append(public_exercise(value))
            if config:
                snapshot=config.get('domainSnapshot')
                if snapshot and not any(d['id']==snapshot['id']for d in domains):domains.append({**snapshot,'archived':True,'origin':'snapshot'})
                for ex in room_exercise_snapshots(config):
                    exercises=[e for e in exercises if(e['lab'],e['domainId'],e['id'])!=(ex['lab'],ex['domainId'],ex['id'])]
                    exercises.append({**ex,'snapshot':True})
            if config and role=='candidate':
                labs={s['lab']for s in config['stages']}
                exercises=[e for e in exercises if e['lab']in labs and (config.get('allowDomainChoice')or e['domainId']==config['domainId'])]
                if not config.get('allowDomainChoice'):domains=[d for d in domains if d['id']==config['domainId']]
            catalog=request.app.state.catalog
            revision='|'.join(f"{p['package_id']}:{p['version']}:{int(p['archived'])}:{p['package_hash']}"for p in self.repository.packages())
        return reply({'modules':catalog.data['modules'],'domains':domains,'grades':catalog.data['grades'],
            'fingerprint':catalog.fingerprint+':'+__import__('hashlib').sha256(revision.encode()).hexdigest(),
            'importedExercises':exercises},headers={'Vary':'Authorization, Cookie'})

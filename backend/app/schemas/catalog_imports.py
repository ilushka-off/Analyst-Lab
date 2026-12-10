"""Bounded canonical authoring format, independent from HTTP and persistence."""
from __future__ import annotations
import hashlib
import json
import re

MAX_PACKAGE_BYTES = 600000
MAX_EXERCISE_BYTES = 100000
GRADES = frozenset(('junior','middle','middle_plus','senior'))
FORMATS = {'er':('dbml',),'api':('yaml','json'),'sequence':('plantuml',),
 'requirements':('markdown',),'review':('markdown',),'integration':('yaml','json'),
 'state':('json',),'bpmn':('xml',),'architecture':('plantuml',),'debug':('markdown',),
 'test-design':('markdown',),'change-impact':('markdown',),'observability':('markdown',),
 'data-flow':('plantuml',),'broker':('json',)}
RESERVED = frozenset(('__proto__','prototype','constructor'))

class CatalogImportError(ValueError):
    def __init__(self, errors):
        self.errors = errors
        super().__init__('Пакет содержит ошибки.')

def canonical_json(value):
    return json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(',',':'),allow_nan=False)

def validate_package(value):
    errors=[]
    def error(path,message): errors.append({'path':path,'message':message})
    def obj(v,path,allowed):
        if not isinstance(v,dict): error(path,'Ожидается объект.');return {}
        for key in v:
            if not isinstance(key,str) or key not in allowed: error(path+'.'+str(key),'Неизвестное поле.')
        return v
    def text(v,path,max_length,required=False,strip=False):
        if not isinstance(v,str): error(path,'Ожидается текст.');return ''
        try: encoded=v.encode('utf-8');length=len(v.encode('utf-16-le'))//2
        except UnicodeError: error(path,'Некорректный Unicode.');return ''
        if length>max_length or (required and not v.strip()): error(path,f'Укажите текст до {max_length} символов.');return ''
        if any(ord(c)<32 and c not in '\r\n\t' for c in v): error(path,'Текст содержит недопустимые управляющие символы.');return ''
        return v.strip() if strip else v
    def ident(v,path,custom=False):
        result=text(v,path,100,True)
        if result in RESERVED or not re.fullmatch(r'[A-Za-z0-9_-]{1,100}',result) or custom and not result.startswith('custom-'):
            error(path,'Используйте идентификатор custom-… из латинских букв, цифр, _ и -.' if custom else 'Некорректный идентификатор.')
        return result
    def texts(v,path,maximum=100,max_length=1000):
        if not isinstance(v,list) or len(v)>maximum: error(path,f'Ожидается список до {maximum} строк.');return []
        return [text(x,f'{path}[{i}]',max_length,True,True) for i,x in enumerate(v)]
    def materials(v,path):
        if not isinstance(v,list) or len(v)>20:error(path,'Ожидается до 20 материалов.');return []
        out=[]
        for i,x in enumerate(v):
            p=f'{path}[{i}]';x=obj(x,p,{'id','title','source','format'})
            row={'title':text(x.get('title'),p+'.title',100,True,True),'source':text(x.get('source'),p+'.source',30000,True)}
            if 'id'in x:row['id']=ident(x['id'],p+'.id')
            if 'format'in x:row['format']=text(x['format'],p+'.format',40,True,True)
            out.append(row)
        return out
    value=obj(value,'package',{'schemaVersion','packageId','domains','exercises'})
    if type(value.get('schemaVersion')) is not int or value['schemaVersion']!=1:error('schemaVersion','Поддерживается schemaVersion: 1.')
    package_id=ident(value.get('packageId'),'packageId')
    domains=value.get('domains',[]);exercises=value.get('exercises')
    if not isinstance(domains,list) or len(domains)>20:error('domains','Ожидается до 20 предметных областей.');domains=[]
    if not isinstance(exercises,list) or len(exercises)>100:error('exercises','Ожидается до 100 заданий.');exercises=[]
    if not domains and not exercises:error('package','Добавьте хотя бы одну область или задание.')
    normalized_domains=[];domain_ids=set()
    for i,d in enumerate(domains):
        p=f'domains[{i}]';d=obj(d,p,{'id','title','summary','entities','rules'})
        row={'id':ident(d.get('id'),p+'.id',True),'title':text(d.get('title'),p+'.title',100,True,True),
             'summary':text(d.get('summary',''),p+'.summary',6000,False,True),
             'entities':texts(d.get('entities',[]),p+'.entities'), 'rules':texts(d.get('rules',[]),p+'.rules')}
        if len(canonical_json(row).encode())>20000:error(p,'Область вместе с сущностями и правилами должна занимать до 20 КБ.')
        if row['id']in domain_ids:error(p+'.id','Область повторяется в пакете.')
        domain_ids.add(row['id']);normalized_domains.append(row)
    normalized_exercises=[];exercise_keys=set()
    for i,x in enumerate(exercises):
        p=f'exercises[{i}]';x=obj(x,p,{'id','lab','domainId','level','title','description','minutes','format','starter','checklist','changeRequest','reviewMaterials','caseMaterials'})
        lab=x.get('lab');level=x.get('level');fmt=x.get('format')
        if lab=='sql':error(p+'.lab','Импорт SQL пока не поддерживается: ему нужны отдельные учебные схема и данные.')
        elif lab=='customer':error(p+'.lab','Импорт Customer Lab пока не поддерживается: необходим отдельный сценарий с фактами заказчика.')
        elif not isinstance(lab,str) or lab not in FORMATS:error(p+'.lab','Лаборатория не поддерживает импорт.')
        if not isinstance(level,str) or level not in GRADES:error(p+'.level','Выберите Junior, Middle, Middle+ или Senior.')
        if not isinstance(fmt,str) or fmt not in FORMATS.get(lab if isinstance(lab,str) else '',()):error(p+'.format','Формат не подходит выбранной лаборатории.')
        minutes=x.get('minutes',20)
        if type(minutes)is not int or not 1<=minutes<=180:error(p+'.minutes','Укажите целое число от 1 до 180.');minutes=20
        row={'id':ident(x.get('id'),p+'.id',True),'lab':lab if isinstance(lab,str)else '',
             'domainId':ident(x.get('domainId'),p+'.domainId'),'level':level if isinstance(level,str)else '',
             'title':text(x.get('title'),p+'.title',100,True,True),'description':text(x.get('description'),p+'.description',6000,True,True),
             'minutes':minutes,'format':fmt if isinstance(fmt,str)else '', 'starter':text(x.get('starter',''),p+'.starter',60000),
             'checklist':texts(x.get('checklist',[]),p+'.checklist',50,1000),
             'changeRequest':text(x.get('changeRequest',''),p+'.changeRequest',6000)}
        if row['lab']=='broker':
            from app.schemas.broker_scenario import broker_starter_errors
            errors.extend(broker_starter_errors(row['starter'],p+'.starter'))
        for name in ('reviewMaterials','caseMaterials'):
            if name in x:row[name]=materials(x[name],p+'.'+name)
        key=(row['lab'],row['domainId'],row['id'])
        if key in exercise_keys:error(p+'.id','Задание повторяется в этой лаборатории и области.')
        exercise_keys.add(key)
        try:
            if len(canonical_json(row).encode())>MAX_EXERCISE_BYTES:error(p,'Одно задание вместе с материалами должно занимать до 100 КБ.')
        except (ValueError,UnicodeError):error(p,'Некорректные данные задания.')
        normalized_exercises.append(row)
    result={'schemaVersion':1,'packageId':package_id,'domains':sorted(normalized_domains,key=lambda x:x['id']),
            'exercises':sorted(normalized_exercises,key=lambda x:(x['lab'],x['domainId'],x['id']))}
    try:
        raw=canonical_json(result)
        if len(raw.encode())>MAX_PACKAGE_BYTES:error('package','Размер нормализованного пакета превышает 600 КБ.')
    except (ValueError,UnicodeError):error('package','Некорректные данные пакета.');raw=''
    if errors:raise CatalogImportError(errors)
    return result,hashlib.sha256(raw.encode()).hexdigest()

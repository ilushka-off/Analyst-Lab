"""Navigation-only grants for existing guest interview/live capabilities."""
from __future__ import annotations
import json,os,re,secrets
from urllib.parse import urlsplit,parse_qs
from starlette.responses import Response
from app.core.http import APIError,reply,read_json,same_origin,now_ms,client_ip
from app.services.identity import hash_token,room_capability,require_interview_staff,can_observe_invitation,get_navigation_account
from app.db.repositories.accounts import AccountsRepository
from app.db.repositories.guest_shell import GuestShellRepository

COOKIE='analyst_guest_shell'
CAP=re.compile(r'[A-Za-z0-9_-]{43}\Z')
LAB=re.compile(r'[a-z][a-z0-9-]{0,40}\Z')
HEADERS={'Cache-Control':'private, no-store','Vary':'Authorization, Cookie','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}


def _cookie(request):
    values=request.headers.getlist('cookie')
    if len(values)!=1:return None
    matches=[x.strip()[len(COOKIE)+1:] for x in values[0].split(';') if x.strip().startswith(COOKIE+'=')]
    return matches[0] if len(matches)==1 and CAP.fullmatch(matches[0]) else None


def _role(capability,row):
    digest=hash_token(capability)
    if secrets.compare_digest(digest,row['candidate_hash']):return 'candidate'
    if secrets.compare_digest(digest,row['observer_hash']):return 'observer'
    raise APIError(403,'Эта ссылка не даёт доступа к лаборатории.')


def _internal(request):
    store=getattr(request.app.state,'media_store',None)
    settings=getattr(store,'settings',None)
    expected=getattr(settings,'relay_token',None) or os.environ.get('MEDIA_RELAY_TOKEN','')
    values=request.headers.getlist('x-analyst-html-gate')
    if not CAP.fullmatch(expected) or len(values)!=1 or not secrets.compare_digest(values[0].encode(),expected.encode()):
        raise APIError(401,'Этот маршрут предназначен только для проверки HTML.')


def handle_shell_access(request,db,kind,room_id):
    db=GuestShellRepository(db)
    now=now_ms(request);prefix='guest-lab' if kind=='interview' else 'guest-live'
    if request.method=='POST':
        same_origin(request);value=read_json(request,allowed=['lab'],max_bytes=1024);lab=value.get('lab')
    elif request.method in {'GET','HEAD'}:
        _internal(request)
        values=request.query_params.getlist('lab');lab=values[0] if len(values)==1 else None
        original=request.headers.get('x-original-uri','')
        path=urlsplit(original).path
        if path!=f'/{prefix}/{room_id}/{lab}':raise APIError(403,'Лаборатория не совпадает с разрешённым маршрутом.')
        query=parse_qs(urlsplit(original).query)
        if query.get('lab') and query['lab']!=[lab]:raise APIError(403,'Лаборатория не совпадает с заданием.')
    else:return reply({'error':'Используйте POST.'},405,{'Allow':'POST'})
    if not isinstance(lab,str) or not LAB.fullmatch(lab):raise APIError(400,'Некорректная лаборатория.')
    with db.transaction():
        if kind=='interview':
            row=db.interview_for_shell(room_id)
            if row and row.get('owner_user_id'):raise APIError(403,'Работа аккаунта использует обычный вход.')
            allowed={stage['lab'] for stage in json.loads(row['config_json'])['stages']} if row else set()
        else:
            row=db.live_for_shell(room_id);allowed={row['lab']} if row else set()
        if not row:raise APIError(404,'Сессия не найдена.')
        if lab not in allowed:raise APIError(403,'Эта лаборатория не назначена сессии.')
        if request.method=='POST':
            capability=room_capability(request,'x-interview-access' if kind=='interview' else 'x-live-access',db,now=now,lock=True)
            role=_role(capability,row)
            if role=='observer':require_interview_staff(request,db,now=now,lock=True,room=row)
            if not AccountsRepository(db).take_rate_slot('guest-shell:'+hash_token(room_id+':'+client_ip(request)),120,60000,now):raise APIError(429,'Слишком много открытий лаборатории. Повторите позже.')
        else:
            capability=_cookie(request)
            if not capability:raise APIError(401,'Откройте лабораторию по исходной ссылке сессии.')
            role=_role(capability,row)
            if role=='observer':
                user=get_navigation_account(request,db,now=now,lock=True)
                if not user:raise APIError(401,'Войдите в учётную запись для просмотра.')
                if not can_observe_invitation(user,row):raise APIError(403,'Сессия недоступна вашей учётной записи.')
        deadline=row['report_expires_at'] if kind=='interview' and role=='observer' else row['expires_at']
        if deadline<=now:raise APIError(410,'Срок ссылки истёк.')
        if request.method!='POST':return Response(status_code=204,headers=HEADERS)
        seconds=min(300,max(1,(deadline-now)//1000));cookie=f'{COOKIE}={capability}; Path=/{prefix}/{room_id}/; Max-Age={seconds}; HttpOnly; SameSite=Strict'
        if request.app.state.settings.public_origin.startswith('https:'):cookie+='; Secure'
        return reply({'url':f'/{prefix}/{room_id}/{lab}','expiresAt':now+seconds*1000,'role':role},headers={**HEADERS,'Set-Cookie':cookie})

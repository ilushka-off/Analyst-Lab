"""Opt-in demonstration data for an empty, isolated installation; never resets users."""
from __future__ import annotations

from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import secrets
import sys
import time
import uuid
from urllib.parse import urlsplit

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import psycopg
from app.services.identity import hash_password,verify_password

ROLES=('admin','teacher','student')


def _private(path,value):
    path=Path(path);path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    if path.is_symlink():raise RuntimeError('Refusing a symbolic link for private demo metadata')
    data=value if isinstance(value,str) else json.dumps(value,ensure_ascii=False,indent=2)
    descriptor=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(descriptor,'w',encoding='utf-8') as stream:
        stream.write(data);stream.flush();os.fsync(stream.fileno())


def _identity(settings):
    value=urlsplit(settings['database_url'])
    # Bind metadata to a database identity; do not copy credentials into metadata.
    return hashlib.sha256(f'{value.hostname}:{value.port or 5432}{value.path}'.encode()).hexdigest()


def _public(bundle,credentials_path,*,already_seeded):
    return {'accounts':[{key:account[key] for key in ['id','email','name','role']} for account in bundle['accounts']],
            **bundle['structure'],'credentialsPath':str(credentials_path),'credentialsMarkdownPath':str(credentials_path.with_suffix('.md')),'alreadySeeded':already_seeded}


def _check_bundle(bundle,settings):
    if bundle.get('version')!=1 or bundle.get('databaseIdentity')!=_identity(settings) or len(bundle.get('accounts',[]))!=3:
        raise RuntimeError('Demo metadata does not match this installation')
    if {a.get('role') for a in bundle['accounts']}!=set(ROLES):raise RuntimeError('Invalid demo account metadata')
    for a in bundle['accounts']:
        uuid.UUID(a['id'])
        if a['email']!=a['role']+'.demo@analyst.local' or not isinstance(a.get('password'),str) or len(a['password'])<20:raise RuntimeError('Invalid demo credentials')


def _verify_existing(conn,bundle):
    for a in bundle['accounts']:
        row=conn.execute('SELECT email,role,password_hash FROM account_users WHERE id=%s',(a['id'],)).fetchone()
        if not row or row[0]!=a['email'] or row[1]!=a['role']:
            raise RuntimeError('Demo accounts differ from saved metadata; restore the original installation')
    s=bundle['structure']
    for table,key in [('learning_courses','courseId'),('learning_topics','topicId'),('learning_groups','groupId'),('learning_lessons','lessonId')]:
        # Fixed source-controlled table names only.
        if not conn.execute('SELECT 1 FROM '+table+' WHERE id=%s',(s[key],)).fetchone():raise RuntimeError('Demo structure is incomplete; restore it without reseeding passwords')
    for identifier in s['homeworkIds']:
        if not conn.execute('SELECT 1 FROM learning_homework WHERE id=%s',(identifier,)).fetchone():raise RuntimeError('Demo homework is incomplete')


def seed_demo(settings,installation,credentials_path):
    """Return public seed metadata. Passwords are written once to private files.

    This is explicitly called only by an opt-in isolated installation. A database
    with unrelated existing accounts or works is refused before any file write.
    """
    credentials_path=Path(credentials_path).resolve();data=Path(settings['data_directory']).resolve();data.mkdir(parents=True,exist_ok=True,mode=0o700)
    marker=data/'demo-seed.json';lock=data/'demo-seed.lock'
    if marker.is_symlink() or lock.is_symlink():raise RuntimeError('Refusing symbolic links for demo state')
    fd=os.open(lock,os.O_CREAT|os.O_RDWR,0o600)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX)
        with psycopg.connect(settings['database_url']) as conn:
            conn.execute('SELECT pg_advisory_xact_lock(hashtextextended(%s,0))',('analyst:demo-seed',))
            existing=conn.execute('SELECT COUNT(*) FROM account_users').fetchone()[0]
            if marker.exists():
                if not credentials_path.is_file() or not credentials_path.with_suffix('.md').is_file():
                    raise RuntimeError('Original private demo credentials are missing; restore them. Passwords were not reset')
                bundle=json.loads(credentials_path.read_text());_check_bundle(bundle,settings)
                saved=json.loads(marker.read_text())
                if saved.get('installationId')!=bundle['installationId']:raise RuntimeError('Demo marker and credentials differ')
                _verify_existing(conn,bundle)
                return _public(bundle,credentials_path,already_seeded=True)
            if existing:
                # Recover only a completed seed whose marker write was interrupted.
                if not credentials_path.is_file():raise RuntimeError('Demo seed requires an empty database; existing passwords were not changed')
                bundle=json.loads(credentials_path.read_text());_check_bundle(bundle,settings)
                _verify_existing(conn,bundle)
                if existing!=3:raise RuntimeError('Existing non-demo accounts found; seed refused')
                for a in bundle['accounts']:
                    stored=conn.execute('SELECT password_hash FROM account_users WHERE id=%s',(a['id'],)).fetchone()[0]
                    if not verify_password(a['password'],stored):raise RuntimeError('Existing demo password changed; restore metadata instead of reseeding')
                _private(marker,{'version':1,'installationId':bundle['installationId'],'databaseIdentity':bundle['databaseIdentity'],'structure':bundle['structure']})
                return _public(bundle,credentials_path,already_seeded=True)
            for table in ['interview_sessions','live_rooms','learning_lessons','learning_courses','learning_groups']:
                if conn.execute('SELECT COUNT(*) FROM '+table).fetchone()[0]:raise RuntimeError('Demo seed requires an empty database')
            if credentials_path.exists():
                bundle=json.loads(credentials_path.read_text());_check_bundle(bundle,settings)
            else:
                bundle={'version':1,'installationId':str(uuid.uuid4()),'databaseIdentity':_identity(settings),
                        'accounts':[{'id':str(uuid.uuid4()),'email':role+'.demo@analyst.local','name':{'admin':'Администратор демонстрации','teacher':'Преподаватель демонстрации','student':'Курсант демонстрации'}[role],'role':role,'password':'AL-Demo-'+secrets.token_urlsafe(24)} for role in ROLES],
                        'structure':{'courseId':str(uuid.uuid4()),'topicId':str(uuid.uuid4()),'groupId':str(uuid.uuid4()),'lessonId':str(uuid.uuid4()),'homeworkIds':[str(uuid.uuid4()),str(uuid.uuid4())]}}
                _private(credentials_path,bundle)
            md=credentials_path.with_suffix('.md')
            if not md.exists():
                _private(md,'# Учётные записи отдельной демонстрационной установки\n\nХраните этот файл приватно. При повторном запуске пароли не меняются.\n\n| Роль | Email | Пароль |\n|---|---|---|\n'+''.join(f"| {a['role']} | {a['email']} | {a['password']} |\n" for a in bundle['accounts']))
            now=int(time.time()*1000);accounts={a['role']:a for a in bundle['accounts']};s=bundle['structure'];teacher=accounts['teacher']['id'];student=accounts['student']['id']
            for a in bundle['accounts']:
                conn.execute('INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,0,%s,%s)',(a['id'],a['email'],a['name'],hash_password(a['password']),a['role'],now,now))
            conn.execute('INSERT INTO learning_courses(id,owner_id,title,description,published,archived,created_at,updated_at) VALUES(%s,%s,%s,%s,1,0,%s,%s)',(s['courseId'],teacher,'Демонстрационный курс','Изолированные данные для проверки обучения и статистики.',now,now))
            conn.execute('INSERT INTO learning_topics(id,course_id,title,position,created_at,updated_at) VALUES(%s,%s,%s,0,%s,%s)',(s['topicId'],s['courseId'],'Практика аналитика',now,now))
            conn.execute('INSERT INTO learning_lessons(id,owner_id,title,body,video_url,published,created_at,updated_at,topic_id) VALUES(%s,%s,%s,%s,\'\',1,%s,%s,%s)',(s['lessonId'],teacher,'Первый учебный цикл','Выполните домашнее задание, сдайте на проверку и проверьте статистику. Второе задание оставлено неоткрытым для проверки счётчиков.',now,now,s['topicId']))
            conn.execute('INSERT INTO learning_groups(id,owner_id,name,description,archived,created_at,updated_at) VALUES(%s,%s,%s,%s,0,%s,%s)',(s['groupId'],teacher,'Демонстрационная группа','Отдельная группа для проверки архива.',now,now))
            conn.execute('INSERT INTO learning_group_members(group_id,user_id,active,created_at,updated_at) VALUES(%s,%s,1,%s,%s)',(s['groupId'],student,now,now))
            conn.execute('INSERT INTO learning_group_enrollments(group_id,course_id,active,created_at,updated_at) VALUES(%s,%s,1,%s,%s)',(s['groupId'],s['courseId'],now,now))
            catalog=json.loads((Path(__file__).resolve().parents[1]/'data/catalog.json').read_text())
            for position,(lab,identifier) in enumerate(zip(['requirements','sql'],s['homeworkIds'])):
                exercise_id=catalog['defaults'][lab+':bookstore:middle'];exercise=next(x for x in catalog['exercisesByLabDomain'][lab+':bookstore'] if x['id']==exercise_id)
                conn.execute('INSERT INTO learning_homework(id,lesson_id,title,description,lab,domain_id,level,minutes,exercise_id,position,created_at,updated_at,archived) VALUES(%s,%s,%s,%s,%s,\'bookstore\',\'middle\',%s,%s,%s,%s,%s,0)',(identifier,s['lessonId'],exercise['title'],exercise['description'],lab,exercise['minutes'],exercise_id,position,now,now))
                conn.execute('INSERT INTO learning_group_assignments(group_id,homework_id,course_id,active,created_at,updated_at) VALUES(%s,%s,%s,1,%s,%s)',(s['groupId'],identifier,s['courseId'],now,now))
        _private(marker,{'version':1,'installationId':bundle['installationId'],'databaseIdentity':bundle['databaseIdentity'],'structure':bundle['structure']})
        return _public(bundle,credentials_path,already_seeded=False)
    finally:
        fcntl.flock(fd,fcntl.LOCK_UN);os.close(fd)

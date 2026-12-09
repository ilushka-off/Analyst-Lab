"""Homework submission/review lifecycle, separate from private assessment."""
from __future__ import annotations

import copy
import hashlib
import json
import re
import uuid

from app.core.http import APIError, json_compact, now_ms, read_json, reply, same_origin
from app.db.repositories.interviews import InterviewRepository
from app.db.repositories.submissions import SubmissionRepository
from app.interviews.domain import UUID, MAX_SAFE_INTEGER, bounded_json, history_entry
from app.services.identity import require_user, js_length

LOCKED = frozenset(('submitted', 'accepted'))


def eligible(row):
    return bool(row.get('owner_user_id') and row.get('homework_id') and row.get('teacher_user_id'))


def workflow_from_join(row):
    if row.get('review_status') is None:
        return None
    return {'status': row['review_status'], 'version': row['review_version'],
            'latest_submission_id': row['review_latest_submission_id'],
            'submission_count': row['review_submission_count'], 'updated_at': row['review_updated_at']}


def review_summary(row, workflow=None, user=None):
    available = eligible(row)
    status = workflow['status'] if workflow else 'draft'
    student = bool(user and user['role'] == 'student' and user['id'] == row.get('owner_user_id'))
    staff = bool(user and (user['role'] == 'admin' or (user['role'] == 'teacher' and user['id'] == row.get('teacher_user_id'))))
    return {'eligible': available, 'status': status, 'version': workflow['version'] if workflow else 0,
            'latestSubmissionId': workflow['latest_submission_id'] if workflow else None,
            'attemptCount': workflow['submission_count'] if workflow else 0,
            'canSubmit': available and student and status in {'draft', 'changes_requested'},
            'canReview': available and staff and status == 'submitted',
            'canComment': available and bool(workflow) and (student or staff),
            'locked': status in LOCKED, 'updatedAt': workflow['updated_at'] if workflow else None}


def current_review(db, row, user=None):
    return review_summary(row, SubmissionRepository(db).workflow(row['id']) if row.get('owner_user_id') else None, user)


def require_mutable_work(db, row, *, action=None, role='candidate'):
    if not row.get('owner_user_id'):
        return None
    workflow = SubmissionRepository(db).workflow(row['id'])
    if workflow and workflow['status'] in LOCKED and not (role == 'observer' and action == 'assessment'):
        raise APIError(423, 'Работа на проверке или зачтена. Решение заблокировано; история сдач сохранена.', {'code': 'WORK_REVIEW_LOCKED', 'review': review_summary(row, workflow)})
    if workflow and workflow['status'] == 'changes_requested' and role == 'candidate' and action == 'reset':
        raise APIError(409, 'Доработка выполняется в выданной попытке. Для дополнительного времени обратитесь к преподавателю.', {'code': 'REWORK_RESET_BLOCKED'})
    return workflow


def submission_view(row):
    return {'id': row['id'], 'number': row['number'], 'submittedAt': row['submitted_at'],
            'submittedBy': row['submitted_by'], 'comment': row['comment'], 'revision': row['run_revision']}


def event_view(row):
    return {'id': row['id'], 'submissionId': row['submission_id'], 'kind': row['kind'], 'text': row['text'],
            'authorId': row['author_id'], 'authorName': row['author_name'], 'authorRole': row['author_role'], 'createdAt': row['created_at']}


def _version(value, label):
    if type(value) is not int or not 0 <= value < MAX_SAFE_INTEGER:
        raise APIError(400, f'{label}: укажите текущую версию.')
    return value


def _comment(value, *, required=False):
    if not isinstance(value, str) or js_length(value) > 6000 or (required and not value.strip()):
        raise APIError(400, 'Комментарий: укажите текст до 6000 символов.')
    try:
        value.encode('utf-8')
    except UnicodeEncodeError:
        raise APIError(400,'Комментарий содержит некорректный символ Unicode.') from None
    if any(ord(char)<32 and char not in '\r\n\t' for char in value):
        raise APIError(400,'Комментарий содержит недопустимый управляющий символ.')
    return value.strip()


class SubmissionService:
    def __init__(self, database):
        self.db = InterviewRepository(database)
        self.repository = SubmissionRepository(database)

    def aggregate(self, row, user):
        return {'runId': row['id'], 'runRevision': row['revision'],
                'review': current_review(self.db, row, user),
                'submissions': [submission_view(item) for item in self.repository.list_submissions(row['id'])],
                'comments': [event_view(item) for item in self.repository.events(row['id'])]}

    def authorize(self, request, row, now):
        user = require_user(request, self.db, now=now, lock=True)
        if not row.get('owner_user_id'):
            raise APIError(404, 'Сохранённая учебная работа не найдена.')
        student = user['id'] == row['owner_user_id']
        staff = user['role'] == 'admin' or (user['role'] == 'teacher' and user['id'] == row.get('teacher_user_id'))
        if not student and not staff:
            raise APIError(403, 'Эта учебная работа недоступна вашей учётной записи.')
        return user

    def handle(self, request, path):
        match = re.fullmatch(r'works/([a-f0-9-]+)/(review|submit|reviews|submissions/([a-f0-9-]+))', path)
        if not match:
            return None
        run_id, resource, submission_id = match.groups()
        if not UUID.fullmatch(run_id) or (submission_id and not UUID.fullmatch(submission_id)):
            raise APIError(404, 'Учебная работа или сдача не найдена.')
        method = 'GET' if resource == 'review' or submission_id else 'POST'
        if request.method != method:
            raise APIError(405, f'Используйте {method}.')
        value = None
        if method == 'POST':
            same_origin(request)
            allowed = {'expectedRevision','expectedVersion','mutationId','comment','expectedActorId'} if resource == 'submit' else {'submissionId','decision','text','correctionMinutes','expectedVersion','mutationId','expectedActorId'}
            value = read_json(request, allowed=allowed, max_bytes=30000)
            if 'expectedActorId' in value and (not isinstance(value['expectedActorId'],str) or not UUID.fullmatch(value['expectedActorId'])):
                raise APIError(400,'Некорректная учётная запись автора действия.')
            _version(value.get('expectedVersion'), 'Версия проверки')
            if not isinstance(value.get('mutationId'), str) or not UUID.fullmatch(value['mutationId']):
                raise APIError(400, 'Укажите идентификатор изменения.')
            if resource == 'submit':
                _version(value.get('expectedRevision'), 'Версия решения')
                value['comment'] = _comment(value.get('comment', ''))
            else:
                if not isinstance(value.get('decision'),str) or value['decision'] not in {'comment','changes_requested','accepted'}:
                    raise APIError(400, 'Выберите действие проверки.')
                if not isinstance(value.get('submissionId'), str) or not UUID.fullmatch(value['submissionId']):
                    raise APIError(400, 'Выберите сдачу для проверки.')
                value['text'] = _comment(value.get('text', ''), required=value['decision'] != 'accepted')
                if value['decision'] == 'changes_requested':
                    if type(value.get('correctionMinutes')) is not int or not 1 <= value['correctionMinutes'] <= 180:
                        raise APIError(400, 'Для доработки укажите время от 1 до 180 минут.')
                elif 'correctionMinutes' in value:
                    raise APIError(400, 'Время указывается только при возврате на доработку.')
        now = now_ms(request)
        with self.db.transaction():
            row = self.db.lock_session(run_id)
            if not row:
                raise APIError(404, 'Учебная работа не найдена.')
            user = self.authorize(request, row, now)
            if method == 'GET':
                return reply(self.snapshot(row,user,submission_id,now) if submission_id else self.aggregate(row,user), headers={'Vary':'Authorization, Cookie'})
            if value.get('expectedActorId',user['id']) != user['id']:
                raise APIError(403,'Учётная запись изменилась. Проверьте текущий вход перед отправкой.',{'code':'REVIEW_ACTOR_CHANGED'})
            if not eligible(row):
                raise APIError(409, 'Проверка доступна для назначенного домашнего задания. Личная практика остаётся самостоятельной.')
            student = user['role'] == 'student' and user['id'] == row['owner_user_id']
            staff = user['role'] == 'admin' or (user['role'] == 'teacher' and user['id'] == row['teacher_user_id'])
            if (resource == 'submit' and not student) or (resource == 'reviews' and value['decision'] != 'comment' and not staff):
                raise APIError(403, 'Это действие недоступно вашей роли.')
            if resource == 'reviews' and value['decision'] == 'comment' and not (student or staff):
                raise APIError(403, 'Комментировать могут курсант и проверяющий.')
            signature = hashlib.sha256(json_compact({'resource':resource, **{k:v for k,v in value.items() if k not in {'expectedVersion','expectedRevision'}}}).encode()).hexdigest()
            previous = self.repository.mutation(run_id, value['mutationId'])
            if previous:
                if previous['author_id'] != user['id'] or previous['signature'] != signature:
                    raise APIError(409, 'Идентификатор уже использован для другого изменения.')
                return reply({**self.aggregate(row,user), 'submissionId':previous['submission_id'], 'duplicate':True})
            workflow = self.repository.workflow(run_id)
            summary = review_summary(row,workflow,user)
            if value['expectedVersion'] != summary['version']:
                raise APIError(409, 'Проверка изменилась в другой вкладке. Обновите состояние.', self.aggregate(row,user))
            events = self.repository.events(run_id)
            # Keep review decisions independent of a student's discussion quota.
            # 800 comments + 100 submissions + 100 decisions bound aggregate size
            # while reserving enough events for every return/accept action.
            incoming_text = value['comment'] if resource=='submit' else value['text']
            quota_kind = 'submitted' if resource=='submit' else value['decision']
            relevant = [event for event in events if event['kind']==quota_kind]
            if quota_kind=='comment' and (len(relevant)>=800 or sum(len(e['text'].encode('utf-8')) for e in relevant)+len(incoming_text.encode('utf-8'))>256000):
                raise APIError(429,'Достигнут лимит обсуждения работы (800 комментариев или 250 КБ). Решение преподавателя остаётся доступным.')
            if quota_kind=='submitted' and sum(len(e['text'].encode('utf-8')) for e in relevant)+len(incoming_text.encode('utf-8'))>128000:
                raise APIError(429,'Достигнут общий объём заметок к сдачам. Сдайте работу без новой заметки; прежние заметки сохранены.')
            stamp = max(now, workflow['updated_at'] + 1 if workflow else now)
            if resource == 'submit':
                if not summary['canSubmit']:
                    raise APIError(409, 'Работа уже сдана или зачтена.')
                if value['expectedRevision'] != row['revision']:
                    raise APIError(409, 'Решение изменилось. Сохраните черновик и проверьте актуальную версию.', self.aggregate(row,user))
                state = json.loads(row['state_json'])
                config = json.loads(row['config_json'])
                if any(state['stages'][stage['id']].get('startedAt') is None or not isinstance(state['stages'][stage['id']].get('artifact'),dict) for stage in config['stages']):
                    raise APIError(409, 'Начните задание и сохраните решение перед сдачей.')
                if summary['attemptCount'] >= 100:
                    raise APIError(429, 'Достигнут лимит сдач этой работы.')
                target = str(uuid.uuid4());number = summary['attemptCount'] + 1
                self.repository.insert_submission(target,run_id,number,user['id'],stamp,row['revision'],value['comment'],row['config_json'],row['state_json'],row['assessment_json'])
                status,kind,text = 'submitted','submitted',value['comment']
            else:
                target = value['submissionId']
                if not self.repository.submission(run_id,target):
                    raise APIError(404, 'Сдача не найдена в этой работе.')
                number,status,kind,text = summary['attemptCount'],summary['status'],value['decision'],value['text']
                if kind != 'comment':
                    if status != 'submitted' or target != summary['latestSubmissionId']:
                        raise APIError(409, 'Проверить можно только текущую сдачу, ожидающую проверки.')
                    if kind=='changes_requested' and summary['attemptCount']>=100:
                        raise APIError(409,'Достигнут лимит 100 сдач: возврат на новую сдачу недоступен. Текущая версия остаётся на проверке.')
                    status = kind
                    if kind == 'changes_requested':
                        self.reopen(row,value['correctionMinutes'],stamp)
            self.repository.set_workflow(run_id,status,summary['version']+1,target if resource=='submit' else summary['latestSubmissionId'],number,stamp)
            self.repository.event(str(uuid.uuid4()),run_id,target,kind,text,user,value['mutationId'],signature,stamp)
            self.repository.bump_work(run_id,stamp)
            fresh = self.db.find_session(run_id)
            return reply({**self.aggregate(fresh,user),'submissionId':target},201 if resource=='submit' else 200,{'Vary':'Authorization, Cookie'})

    def reopen(self,row,minutes,now):
        config,state = json.loads(row['config_json']),json.loads(row['state_json'])
        for stage in config['stages']:
            entry = history_entry(config,state,stage['id'],'revision-return',now)
            self.db.insert_history(entry['id'],row['id'],entry['stageId'],entry['attempt'],entry['reason'],bounded_json(entry['snapshot'],430000,'Версия'),now,row['report_expires_at'])
            current = state['stages'][stage['id']]
            current.update(attempt=current['attempt']+1,startedAt=None,finishedAt=None,deadlineAt=None,timeGrants=[],updatedAt=now,version=current.get('version',0)+1)
            stage['minutes'] = minutes
        self.repository.bump_work(row['id'],now,json_compact(config),json_compact(state))

    def snapshot(self,row,user,submission_id,now):
        source = self.repository.submission(row['id'],submission_id)
        if not source:
            raise APIError(404,'Сдача не найдена в этой работе.')
        from app.schemas.interviews import session_view
        from app.storages.catalog import get_rubric,get_materials
        role = 'candidate' if user['id']==row['owner_user_id'] else 'observer'
        config = json.loads(source['config_json'])
        session = {'id':row['id'],'role':role,'revision':source['run_revision'],'config':config,'state':json.loads(source['state_json']),
                   'createdAt':source['submitted_at'],'updatedAt':source['submitted_at'],'expiresAt':None,'reportExpiresAt':None,'serverNow':now,
                   'expired':False,'readOnly':True,'presence':{'candidateAt':None,'observerAt':None},'accountBound':True,'accountUserId':user['id'],'history':[],
                   'review':current_review(self.db,row,user)}
        if role=='observer':
            session.update(assessment=json.loads(source['assessment_json']),rubrics={s['id']:get_rubric(s['lab'],config['domainId'],s.get('exerciseId'),s['level'],database=self.db) for s in config['stages']},materials={s['id']:get_materials(s['lab'],config['domainId'],s.get('exerciseId'),s['level'],database=self.db) for s in config['stages']})
        return {'submission':submission_view(source),'session':session_view(session,role),'review':current_review(self.db,row,user),
                'comments':[event_view(e) for e in self.repository.events(row['id']) if e['submission_id']==submission_id]}

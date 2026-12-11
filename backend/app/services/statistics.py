"""Current homework results with an explicit, real work-opening period."""
from __future__ import annotations

from datetime import date,datetime,time,timedelta,timezone
import re
from zoneinfo import ZoneInfo

from app.core.http import APIError,now_ms,reply
from app.db.repositories.statistics import StatisticsRepository,GROUPS
from app.services.identity import require_user

UUID=re.compile(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\Z')
STATUSES={'assigned':'Не начато','in_progress':'В работе','completed':'Завершено, не сдано','submitted':'На проверке','changes_requested':'Нужна доработка','accepted':'Зачтено'}
METRIC_NAMES={'assigned':'assigned','students':'students','opened':'opened','started':'started','ever_submitted':'everSubmitted','pending_review':'pendingReview','changes_requested':'changesRequested','accepted':'accepted','submission_attempts':'submissionAttempts','completed_without_submission':'completedWithoutSubmission'}
ALLOWED={'expectedActorId','groupBy','studentId','groupId','courseId','topicId','lab','grade','domainId','status','from','to','limit','offset','search'}
DEFINITIONS={
 'unit':'Одна работа — один курсант и одно домашнее задание. Назначение через две группы не удваивает работу.',
 'period':'Период открытия работы: реальная дата создания сохранённой работы, дни включительно по Москве. Все показатели отражают текущее состояние выбранных работ, а не число событий за период.',
 'unopened':'Неоткрытые явные назначения входят в отчёт без периода. При выборе периода они не имеют даты открытия и показаны отдельно.',
 'groups':'Группы — текущие активные назначения и участники. История состава групп не восстанавливается. Старые работы после отзыва доступа видны без фильтра группы.',
 'context':'Курс и тема берутся из текущей связи урока. Лаборатория, грейд и область начатой работы — из её сохранённого условия.',
 'started':'Начато — этап действительно запускался; открытие страницы работы само по себе не считается началом.',
 'submitted':'Сдано хотя бы раз — есть неизменяемая сдача. На проверке и нужна доработка — отдельные текущие состояния.',
 'accepted':'Зачтено — текущее решение преподавателя в цикле проверки. Завершение задания или времени и приватная оценка не означают зачёт.',
 'attempts':'Попытки сдачи считаются отдельно по неизменяемым версиям. Повтор одного запроса не добавляет новую попытку.',
 'practice':'Личная практика не входит в показатели назначенных домашних заданий; она доступна отдельно во вкладке «Моя практика».',
 'groupTotals':'Курсант может входить в две текущие группы: строки групп пересекаются и не складываются в общий итог.',
}


def _metrics(row):
    value={public:int(row.get(key) or 0) for key,public in METRIC_NAMES.items()}
    value['acceptancePercent']=round(value['accepted']*100/value['assigned'],1) if value['assigned'] else 0
    return value


def _number(raw,minimum,maximum,label):
    if not isinstance(raw,str) or not re.fullmatch(r'[0-9]{1,6}',raw) or not minimum<=int(raw)<=maximum:
        raise APIError(400,f'{label}: некорректное значение.')
    return int(raw)


def _day(raw,*,end=False):
    if not isinstance(raw,str) or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}',raw):
        raise APIError(400,'Период: укажите дату в формате ГГГГ-ММ-ДД.')
    try:
        value=date.fromisoformat(raw)+(timedelta(days=1) if end else timedelta())
        result=datetime.combine(value,time.min,ZoneInfo('Europe/Moscow')).astimezone(timezone.utc)
        return int(result.timestamp()*1000)
    except (ValueError,OverflowError,OSError):
        raise APIError(400,'Период: некорректная дата.') from None


class StatisticsService:
    def __init__(self,database):
        self.repository=StatisticsRepository(database)

    def parse(self,request,user,student_id=None):
        items=list(request.query_params.multi_items());keys=[k for k,_ in items]
        if set(keys)-ALLOWED or len(keys)!=len(set(keys)):
            raise APIError(400,'Неизвестный или повторяющийся фильтр статистики.')
        raw=dict(items)
        if 'expectedActorId' in raw:
            if not UUID.fullmatch(raw['expectedActorId']):raise APIError(400,'Некорректная учётная запись запроса статистики.')
            if raw['expectedActorId']!=user['id']:raise APIError(403,'Учётная запись изменилась. Обновите статистику после проверки входа.',{'code':'STATISTICS_ACTOR_CHANGED'})
        catalog=request.app.state.catalog.data
        params={key:None for key in ['studentId','groupId','courseId','topicId','lab','grade','domainId','status','fromAt','toAt','search']}
        params.update(role=user['role'],actor=user['id'],hasPeriod=False,limit=_number(raw.get('limit','50'),1,100,'Размер страницы'),offset=_number(raw.get('offset','0'),0,100000,'Смещение'))
        group_by=raw.get('groupBy','student')
        if group_by not in GROUPS:raise APIError(400,'Неизвестная группировка статистики.')
        for key in ['studentId','groupId','courseId','topicId']:
            if key in raw:
                if not UUID.fullmatch(raw[key]):raise APIError(400,'Некорректный идентификатор фильтра.')
                params[key]=raw[key]
        if student_id:
            if params['studentId'] and params['studentId']!=student_id:raise APIError(400,'Курсант в адресе и фильтре не совпадает.')
            params['studentId']=student_id
        if user['role']=='student':
            if params['studentId'] and params['studentId']!=user['id']:raise APIError(403,'Курсант видит только собственную статистику.')
            params['studentId']=user['id']
        for key,collection in [('lab','modules'),('grade','grades'),('domainId','domains')]:
            if key in raw:
                if key=='domainId':
                    from app.storages.catalog import domain_known
                    valid=domain_known(raw[key],self.repository,include_archived=True)
                else:valid=raw[key] in {x['id'] for x in catalog[collection]}
                if not valid:raise APIError(400,'Неизвестная лаборатория, грейд или область.')
                params[key]=raw[key]
        if 'status' in raw:
            if raw['status'] not in STATUSES:raise APIError(400,'Неизвестный статус работы.')
            params['status']=raw['status']
        for field,target,end in [('from','fromAt',False),('to','toAt',True)]:
            if field in raw:params[target]=_day(raw[field],end=end);params['hasPeriod']=True
        if params['fromAt'] is not None and params['toAt'] is not None and params['fromAt']>=params['toAt']:
            raise APIError(400,'Начало периода не может быть позже окончания.')
        if 'search' in raw:
            if not raw['search'].strip() or len(raw['search'])>160 or any(ord(c)<32 or ord(c)==127 for c in raw['search']):raise APIError(400,'Поиск: укажите от 1 до 160 символов.')
            params['search']=raw['search'].strip()
        return params,group_by,raw

    def common(self,params,raw,result,now):
        total=int(result['total_rows']);offset=params['offset'];limit=params['limit']
        return {'definitions':DEFINITIONS,'totals':_metrics(result['totals']),
                'undatedAssignedCount':int(result['undated_assigned_count']) if params['hasPeriod'] else 0,
                'pagination':{'limit':limit,'offset':offset,'totalRows':total,'hasMore':offset+limit<total and offset+limit<=100000},
                'filters':{k:v for k,v in raw.items() if k not in {'limit','offset'}},
                'period':{'basis':'work_created_at','timezone':'Europe/Moscow','fromInclusive':params['fromAt'],'toExclusive':params['toAt']},'generatedAt':now}

    def handle(self,request,path):
        detail=re.fullmatch(r'statistics/students/([a-f0-9-]+)',path)
        if path not in {'statistics','statistics/options'} and not detail:return None
        if request.method not in {'GET','HEAD'}:raise APIError(405,'Используйте GET.')
        student_id=detail[1] if detail else None
        if student_id and not UUID.fullmatch(student_id):raise APIError(400,'Некорректный идентификатор курсанта.')
        repo=self.repository;now=now_ms(request)
        with repo.transaction():
            repo.snapshot();user=require_user(request,repo,now=now)
            params,group_by,raw=self.parse(request,user,student_id)
            if path=='statistics/options':
                value=repo.options(params)
                value['truncated']={key:len(value[key])>200 for key in ['courses','topics','groups','students']}
                for key in ['courses','topics','groups','students']:value[key]=value[key][:200]
                if user['role']=='student':
                    value['students']=[{'id':x['id'],'title':x['title']} for x in value['students']]
                value.update(labs=[{'id':x['id'],'title':x['title']} for x in request.app.state.catalog.data['modules']],
                             grades=[{'id':x['id'],'title':x['title']} for x in request.app.state.catalog.data['grades']],
                             domains=[{'id':x['id'],'title':x['title']} for x in request.app.state.catalog.data['domains']],
                             statuses=[{'id':key,'title':title} for key,title in STATUSES.items()],choiceLimit=200)
                return reply(value,headers={'Vary':'Authorization, Cookie'})
            if detail:
                result=repo.detail(params);student=result['student']
                if not student:
                    if student_id!=user['id']:raise APIError(404,'Курсант не найден в доступной статистике.')
                    student={'id':user['id'],'name':user['name']}
                if user['role']=='student':student.pop('email',None)
                works=[]
                for row in result['works']:
                    works.append({'homeworkId':row['homework_id'],'title':row['homework_title'],'workId':row['work_id'],
                     'lessonId':row['lesson_id'],'lessonTitle':row['lesson_title'],'courseId':row['course_id'],'courseTitle':row['course_title'],
                     'topicId':row['topic_id'],'topicTitle':row['topic_title'],'lab':row['lab'],'grade':row['grade'],'domainId':row['domain_id'],
                     'status':row['status'],'currentlyAssigned':row['currently_assigned'],'currentGroups':row['groups'],
                     'workOpenedAt':row['opened_at'],'dateSource':'work_created' if row['work_id'] else 'unopened',
                     'started':row['started'],'startedAt':row['started_at'],'submittedAt':row['submitted_at'],'acceptedAt':row['accepted_at'] if row['status']=='accepted' else None,
                     'submissionAttempts':row['attempts'],'workUrl':'/interview?room='+row['work_id']+'&account=1' if row['work_id'] else None})
                return reply({**self.common(params,raw,result,now),'student':student,'works':works},headers={'Vary':'Authorization, Cookie'})
            result=repo.report(params,group_by);rows=[];catalog=request.app.state.catalog.data
            names={'lab':{x['id']:x['title'] for x in catalog['modules']},'grade':{x['id']:x['title'] for x in catalog['grades']},'domain':{x['id']:x['title'] for x in catalog['domains']},'status':STATUSES}
            for row in result['rows']:
                item={'key':row['key'],'label':names.get(group_by,{}).get(row['key'],row['label']),**_metrics(row)}
                if group_by=='student':item['studentId']=row['key']
                rows.append(item)
            return reply({**self.common(params,raw,result,now),'groupBy':group_by,'rows':rows},headers={'Vary':'Authorization, Cookie'})

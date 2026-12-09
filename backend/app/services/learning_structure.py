"""Learning structure authorization and transactional edits."""
import re
import uuid

from app.core.http import APIError, read_json, reply
from app.db.repositories.learning import LearningRepository
from app.db.repositories.learning_structure import LearningStructureRepository
from app.schemas.learning import CourseInputSchema, GroupInputSchema, TopicInputSchema, GroupActivationSchema, GroupMembershipSchema
from app.services.identity import normalize_email, require_staff
from app.services.learning import UUID, text


def owned(row, user, label):
    if not row:
        raise APIError(404, label + ' не найден.')
    if user['role'] != 'admin' and row['owner_id'] != user['id']:
        raise APIError(403, 'Объект принадлежит другому преподавателю.')
    return row


def version(value, row):
    expected = value.get('expectedUpdatedAt')
    if type(expected) is not int or abs(expected) > 9007199254740991 or expected != row['updated_at']:
        raise APIError(409, 'Данные изменены в другой вкладке. Обновите страницу и повторите изменение.')


def flag(value, key, default=None):
    result = value.get(key, default)
    if type(result) is not bool:
        raise APIError(400, 'Укажите значение ' + key + '.')
    return result


def course_view(row):
    return {'id': row['id'], 'ownerId': row['owner_id'], 'ownerName': row.get('owner_name', ''), 'title': row['title'], 'description': row['description'], 'published': bool(row['published']), 'archived': bool(row['archived']), 'createdAt': row['created_at'], 'updatedAt': row['updated_at']}


def topic_view(row):
    return {'id': row['id'], 'courseId': row['course_id'], 'title': row['title'], 'position': row['position'], 'createdAt': row['created_at'], 'updatedAt': row['updated_at']}


def group_view(repository, row, user):
    student = user['role'] == 'student'
    return {'id': row['id'], 'ownerId': row['owner_id'], 'ownerName': row.get('owner_name', ''), 'name': row['name'], 'description': row['description'], 'archived': bool(row['archived']), 'createdAt': row['created_at'], 'updatedAt': row['updated_at'],
            'members': [] if student else [{'userId': m['user_id'], 'email': m['email'], 'name': m['name'], 'active': bool(m['active'])} for m in repository.members(row['id'])],
            'enrollments': [{'courseId': e['course_id'], 'active': bool(e['active'])} for e in repository.enrollments(row['id'], student)],
            'assignments': [{'homeworkId': a['homework_id'], 'courseId': a['course_id'], 'active': bool(a['active'])} for a in repository.assignments(row['id'], student)]}


def structure_view(database, user):
    repository = LearningStructureRepository(database)
    return {'courses': [course_view(c) for c in repository.courses(user)], 'topics': [topic_view(t) for t in repository.topics(user)], 'groups': [group_view(repository, g, user) for g in repository.groups(user)]}


class LearningStructureService:
    def __init__(self, database):
        self.learning = LearningRepository(database)
        self.repository = LearningStructureRepository(database)

    def handle(self, request, path, now):
        match = re.fullmatch(r'(courses|topics|groups)(?:/([^/]+))?', path)
        if match and request.method in {'POST', 'PUT'}:
            return self.edit(request, match[1], match[2], now)
        match = re.fullmatch(r'groups/([^/]+)/(members|enrollments|assignments)(?:/([^/]+))?', path)
        if match and request.method == 'PUT':
            return self.relationship(request, match[1], match[2], match[3], now)
        return None

    def edit(self, request, kind, identifier, now):
        update = request.method == 'PUT'
        if update != bool(identifier) or (identifier and not UUID.fullmatch(identifier)):
            raise APIError(400, 'Некорректный адрес учебного объекта.')
        allowed = {'courses': ['title', 'description', 'published', 'archived'], 'topics': ['courseId', 'title', 'position'], 'groups': ['name', 'description', 'archived']}[kind]
        value = read_json(request, allowed=allowed + ['expectedUpdatedAt'], max_bytes=30000)
        # Validate before locking; authorization is freshly read inside the unit of work.
        title = text(value.get('name' if kind == 'groups' else 'title'), 160, 'Название')
        description = text(value.get('description', ''), 10000, 'Описание', False) if kind != 'topics' else None
        if kind == 'courses':
            flag(value, 'published')
        if kind != 'topics' and 'archived' in value:
            flag(value, 'archived')
        if kind == 'topics':
            if not isinstance(value.get('courseId'), str) or not UUID.fullmatch(value['courseId']):
                raise APIError(400, 'Выберите курс.')
            if type(value.get('position')) is not int or not 0 <= value['position'] <= 100000:
                raise APIError(400, 'Порядок темы должен быть целым числом от 0 до 100000.')
        identifier = identifier or str(uuid.uuid4())
        repo = self.repository
        with repo.transaction():
            self.learning.lock_access()
            user = require_staff(request, repo, now=now, lock=True)
            old = {'courses': repo.course, 'topics': repo.topic, 'groups': repo.group}[kind](identifier, lock=True) if update else None
            if update:
                owned(old, user, 'Учебный объект')
                version(value, old)
            stamp = max(now, old['updated_at'] + 1 if old else 1)
            if kind == 'courses':
                parsed = CourseInputSchema(title=title, description=description, published=value['published'], archived=value.get('archived', bool(old['archived']) if old else False)).model_dump()
                if not update and repo.owner_course_count(user['id']) >= 100:
                    raise APIError(429, 'Достигнут лимит курсов преподавателя.')
                if update:
                    repo.update_course(identifier, parsed, stamp)
                else:
                    repo.create_course(identifier, user['id'], parsed, stamp)
                result, singular = course_view(repo.course(identifier)), 'course'
            elif kind == 'topics':
                course = owned(repo.course(value['courseId'], lock=True), user, 'Курс')
                if old and old['course_id'] != value['courseId']:
                    raise APIError(409, 'Тему нельзя переносить в другой курс. Создайте тему в нужном курсе.')
                if course['archived']:
                    raise APIError(409, 'Сначала восстановите курс из архива.')
                parsed = TopicInputSchema(courseId=value['courseId'], title=title, position=value['position']).model_dump()
                if not update and repo.course_topic_count(course['id']) >= 200:
                    raise APIError(429, 'Достигнут лимит тем курса.')
                if update:
                    repo.update_topic(identifier, parsed, stamp)
                else:
                    repo.create_topic(identifier, parsed, stamp)
                result, singular = topic_view(repo.topic(identifier)), 'topic'
            else:
                parsed = GroupInputSchema(name=title, description=description, archived=value.get('archived', bool(old['archived']) if old else False)).model_dump()
                if not update and repo.owner_group_count(user['id']) >= 100:
                    raise APIError(429, 'Достигнут лимит групп преподавателя.')
                if update:
                    repo.update_group(identifier, parsed, stamp)
                else:
                    repo.create_group(identifier, user['id'], parsed, stamp)
                result, singular = group_view(repo, repo.group(identifier), user), 'group'
        return reply({'id': identifier, singular: result}, 200 if update else 201)

    def relationship(self, request, group_id, kind, target_id, now):
        if not UUID.fullmatch(group_id) or (kind == 'members' and target_id is not None) or (kind != 'members' and (not target_id or not UUID.fullmatch(target_id))):
            raise APIError(400, 'Некорректный адрес связи учебной группы.')
        value = read_json(request, allowed=['active', 'expectedUpdatedAt'] + (['email'] if kind == 'members' else []), max_bytes=8192)
        active = flag(value, 'active')
        email = normalize_email(value.get('email')) if kind == 'members' else None
        if kind == 'members':
            GroupMembershipSchema(email=email, active=active)
        else:
            GroupActivationSchema(active=active)
        repo = self.repository
        with repo.transaction():
            self.learning.lock_access()
            user = require_staff(request, repo, now=now, lock=True)
            group = owned(repo.group(group_id, lock=True), user, 'Группа')
            if active and group['archived']:
                raise APIError(409, 'Сначала восстановите группу из архива.')
            course_id = None
            if kind == 'members':
                account = repo.member_account(email)
                if not account:
                    raise APIError(404, 'Аккаунт курсанта с такой почтой не найден. Сначала курсант должен зарегистрироваться.')
                if active and account['role'] != 'student':
                    raise APIError(400, 'В группу можно добавить только аккаунт курсанта.')
                target_id = account['id']
                old = repo.member(group_id, target_id)
            elif kind == 'enrollments':
                course = repo.course(target_id, lock=True)
                if not course:
                    raise APIError(404, 'Курс не найден.')
                if course['owner_id'] != group['owner_id']:
                    raise APIError(403, 'Группа и курс должны принадлежать одному преподавателю.')
                if active and course['archived']:
                    raise APIError(409, 'Нельзя зачислить группу на архивный курс.')
                old = repo.enrollment(group_id, target_id)
            else:
                old = repo.assignment(group_id, target_id)
                homework = repo.homework(target_id)
                if not homework:
                    raise APIError(404, 'Домашнее задание не найдено.')
                course_id = homework['course_id'] if active or not old else old['course_id']
                course = repo.course(course_id, lock=True) if course_id else None
                if not course or (active and homework['archived']):
                    raise APIError(409, 'Домашнее задание должно находиться в теме курса.')
                if homework['owner_id'] != group['owner_id'] or course['owner_id'] != group['owner_id']:
                    raise APIError(403, 'Группа, курс и домашнее задание должны принадлежать одному преподавателю.')
                enrollment = repo.enrollment(group_id, course_id)
                if active and (course['archived'] or not enrollment or not enrollment['active']):
                    raise APIError(409, 'Сначала зачислите группу на действующий курс.')
            # Same intent may be retried even with the timestamp from the first
            # response lost in transit. It neither creates rows nor bumps versions.
            unchanged = (bool(old['active']) if old else False) == active and (kind != 'assignments' or not old or old['course_id'] == course_id)
            if unchanged:
                return reply({'group': group_view(repo, group, user)})
            if 'expectedUpdatedAt' in value:
                version(value, group)
            if not old and repo.group_usage(group_id)[kind] >= {'members': 500, 'enrollments': 100, 'assignments': 1000}[kind]:
                raise APIError(429, 'Достигнут лимит связей учебной группы.')
            stamp = max(now, group['updated_at'] + 1)
            if kind == 'members':
                repo.set_member(group_id, target_id, active, stamp)
            elif kind == 'enrollments':
                repo.set_enrollment(group_id, target_id, active, stamp)
            else:
                repo.set_assignment(group_id, target_id, course_id, active, stamp)
            repo.touch_group(group_id, stamp)
            result = group_view(repo, repo.group(group_id), user)
        return reply({'group': result})

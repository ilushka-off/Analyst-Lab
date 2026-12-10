"""Learning API, using PostgreSQL transactions for lesson edits and starts."""
from __future__ import annotations

import json
import re
import uuid
from urllib.parse import urlsplit

from fastapi import Request

from app.services.identity import account_parent_session_hash, hash_token, js_length, js_trim, require_staff, require_user
from app.storages.catalog import build_exercise, get_exercise
from app.core.http import APIError, json_compact, now_ms, read_json, reply, same_origin

from app.db.repositories.learning import LearningRepository
from app.schemas.learning import LessonInputSchema
from app.services.lab_visibility import canonical_selection, ensure_selections_visible
from app.services.submissions import review_summary,workflow_from_join
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\Z")


def text(value, maximum, label, required=True):
    if not isinstance(value, str) or js_length(value) > maximum or (required and not js_trim(value)):
        raise APIError(400, f"{label}: укажите текст до {maximum} символов.")
    return js_trim(value)


def homework_config(value, homework_id, database=None):
    from app.interviews.service import normalize_interview_config
    if not isinstance(value, dict):
        raise APIError(400, "Некорректное домашнее задание.")
    config = normalize_interview_config({"title": value.get("title"), "domainId": value.get("domainId"), "stages": [{**value, "id": "work"}]}, database=database)
    stage = config["stages"][0]
    if stage.get("exerciseId") and not get_exercise(stage["lab"], config["domainId"], stage["exerciseId"], database=database, include_archived=True):
        raise APIError(400, "Упражнение не найдено в выбранной лаборатории.")
    return {"id": homework_id, "title": stage["title"], "description": stage["description"], "lab": stage["lab"], "domainId": config["domainId"], "level": stage["level"], "minutes": stage["minutes"], "exerciseId": stage.get("exerciseId")}


def lesson_input(value, database=None):
    title = text(value.get("title"), 160, "Название урока")
    content = text(value.get("body") if value.get("body") is not None else "", 30000, "Содержание урока", False)
    video_url = text(value.get("videoUrl") if value.get("videoUrl") is not None else "", 2000, "Видео", False)
    if video_url:
        try:
            parsed = urlsplit(video_url)
            valid = parsed.scheme.lower() == "https" and parsed.hostname and not parsed.username and not parsed.password
            valid = valid and not re.search(r"[\x00-\x20\x7f]", parsed.netloc)
            parsed.port  # Reject malformed authority/port before storing a link.
        except ValueError:
            valid = False
        if not valid:
            raise APIError(400, "Укажите HTTPS-ссылку на видео.")
    if type(value.get("published")) is not bool:
        raise APIError(400, "Укажите, опубликован ли урок.")
    if not isinstance(value.get("homework"), list) or len(value["homework"]) > 10:
        raise APIError(400, "В уроке можно указать до 10 домашних заданий.")
    homework = []
    for item in value["homework"]:
        homework_id = (item.get("id") if item.get("id") is not None else str(uuid.uuid4())) if isinstance(item, dict) else None
        if not isinstance(homework_id, str) or not UUID.fullmatch(homework_id):
            raise APIError(400, "Некорректный идентификатор домашнего задания.")
        homework.append(homework_config(item, homework_id, database))
    if len({item["id"] for item in homework}) != len(homework):
        raise APIError(400, "Домашние задания повторяются.")
    topic_id = value.get('topicId')
    if topic_id is not None and (not isinstance(topic_id, str) or not UUID.fullmatch(topic_id)):
        raise APIError(400, 'Выберите тему курса или отдельный урок.')
    return LessonInputSchema(title=title, body=content, videoUrl=video_url, published=value["published"], homework=homework, topicId=topic_id).model_dump()


def progress(row, user=None):
    config, state = json.loads(row["config_json"]), json.loads(row["state_json"])
    stages = list(state["stages"].values())
    started = next((stage["startedAt"] for stage in stages if stage.get("startedAt") is not None), None)
    finished = max(stage["finishedAt"] for stage in stages) if stages and all(stage.get("finishedAt") is not None for stage in stages) else None
    return {"id": row["id"], "revision": row["revision"], "title": config["title"], "lab": config["stages"][0]["lab"], "updatedAt": row["updated_at"], "startedAt": started, "finishedAt": finished, "review": review_summary(row,workflow_from_join(row),user)}


def lesson_view(db, row, user):
    db = LearningRepository(db)
    homework = db.homework_for_lesson(row["id"])
    runs = db.student_runs_for_lesson(user["id"], row["id"]) if user["role"] == "student" else []
    by_homework = {run["homework_id"]: run for run in runs}
    return {"id": row["id"], "ownerId": row["owner_id"], "ownerName": row.get("owner_name", ""), "title": row["title"], "body": row["body"], "videoUrl": row["video_url"], "published": bool(row["published"]), "createdAt": row["created_at"], "updatedAt": row["updated_at"], 'topicId': row.get('topic_id'), 'courseId': row.get('course_id'),
            "homework": [{"id": item["id"], "title": item["title"], "description": item["description"], "lab": item["lab"], "domainId": item["domain_id"], "level": item["level"], "minutes": item["minutes"], "exerciseId": item["exercise_id"], 'assigned': db.can_start_homework(item['id'], user['id']) if user['role'] == 'student' else True, "run": progress(by_homework[item["id"]],user) if item["id"] in by_homework else None} for item in homework]}


def run_url(interview_id):
    return {"id": interview_id, "url": "/interview?room=" + interview_id + "&account=1"}


def lesson_lock(db, lesson_id):
    LearningRepository(db).lock_access(shared=True)
    LearningRepository(db).lock_lesson(lesson_id)



class LearningService:
    def __init__(self, repository):
        self.repository = repository

    def handle(self, request: Request, path: str = ""):
        from app.interviews.service import create_account_interview
        from app.services.learning_structure import LearningStructureService, structure_view
        path = path.removesuffix("/")
        now = now_ms(request)
        db = self.repository
        user = require_user(request, db, now=now)
        if request.method not in {"GET", "HEAD"}:
            same_origin(request)
        if user["role"] == "interviewer" and path not in {"", "practice"}:
            raise APIError(403, "Собеседующему доступны личная практика и собственные собеседования.")
        if not path and request.method == "GET":
            with db.transaction():
                db.read_only_snapshot()
                user = require_user(request, db, now=now)
                rows = db.visible_lessons(user)
                lessons = [lesson_view(db, row, user) for row in rows]
                owned = db.practice_runs(user["id"]) if user["role"] in {"student", "interviewer"} else []
                submitted = db.submitted_runs(user["role"], user["id"]) if user["role"] in {"teacher", "admin"} else []
                homework_runs = db.homework_runs(user['id']) if user['role'] == 'student' else []
                return reply({"user": user, "lessons": lessons, "practiceRuns": [progress(row,user) for row in owned], 'homeworkRuns': [{**progress(row,user), 'homeworkTitle': row['homework_title'], 'lessonTitle': row['lesson_title']} for row in homework_runs], "runs": [{**progress(row,user), "studentName": row["student_name"], "studentEmail": row["student_email"], "homeworkTitle": row["homework_title"], "lessonTitle": row["lesson_title"]} for row in submitted], **({"courses": [], "topics": [], "groups": []} if user["role"] == "interviewer" else structure_view(db, user))})

        from app.services.statistics import StatisticsService
        statistics_result=StatisticsService(db).handle(request,path)
        if statistics_result is not None:
            return statistics_result

        if path == 'review-queue' and request.method == 'GET':
            user = require_staff(request,db,now=now)
            status = request.query_params.get('status','submitted')
            if status not in {'all','draft','submitted','changes_requested','accepted'}:
                raise APIError(400,'Неизвестный статус проверки.')
            def page_number(name,default,maximum,minimum):
                value=request.query_params.get(name,str(default))
                if not re.fullmatch(r'[0-9]{1,6}',value) or not minimum<=int(value)<=maximum:
                    raise APIError(400,'Некорректные параметры страницы очереди.')
                return int(value)
            limit,offset=page_number('limit',50,100,1),page_number('offset',0,100000,0)
            with db.transaction():
                db.read_only_snapshot()
                user=require_staff(request,db,now=now)
                rows=db.review_queue(user['role'],user['id'],status,limit+1,offset)
                items=[{**progress(row,user),'studentName':row['student_name'],'studentEmail':row['student_email'],'homeworkTitle':row['homework_title'],'lessonTitle':row['lesson_title']} for row in rows[:limit]]
            return reply({'items':items,'limit':limit,'offset':offset,'hasMore':len(rows)>limit})

        from app.services.submissions import SubmissionService
        submission_result = SubmissionService(db).handle(request,path)
        if submission_result is not None:
            return submission_result

        structure = LearningStructureService(db).handle(request, path, now)
        if structure is not None:
            return structure

        match = re.fullmatch(r"lessons(?:/([a-f0-9-]+))?", path)
        if match and request.method in {"POST", "PUT"}:
            if user["role"] not in {"teacher", "admin"}:
                raise APIError(403, "Создавать уроки может преподаватель.")
            value = read_json(request, max_bytes=180000)
            lesson = lesson_input(value, db)
            lesson_id, update = match[1] or str(uuid.uuid4()), request.method == "PUT"
            if update != bool(match[1]) or not UUID.fullmatch(lesson_id):
                raise APIError(400, "Некорректный адрес урока.")
            with db.transaction():
                db.lock_access()
                db.lock_owner(user["id"])
                lesson_lock(db, lesson_id)
                user = require_staff(request, db, now=now, lock=True)
                old = db.lesson_for_update(lesson_id) if update else None
                if update and not old:
                    raise APIError(404, "Урок не найден.")
                if old and old["owner_id"] != user["id"] and user["role"] != "admin":
                    raise APIError(403, "Это урок другого преподавателя.")
                expected = value.get("expectedUpdatedAt")
                if update and (type(expected) is not int or abs(expected) > 9007199254740991 or old["updated_at"] != expected):
                    raise APIError(409, "Урок изменён в другой вкладке. Сохраните свой текст и обновите страницу.")
                if not update and db.owner_lesson_count(user["id"]) >= 100:
                    raise APIError(429, "Достигнут лимит уроков преподавателя.")
                if update and 'topicId' not in value:
                    lesson['topicId'] = old['topic_id']
                if lesson['topicId']:
                    from app.db.repositories.learning_structure import LearningStructureRepository
                    topic = LearningStructureRepository(db).topic(lesson['topicId'], lock=True)
                    if not topic:
                        raise APIError(404, 'Тема курса не найдена.')
                    if topic['owner_id'] != (old['owner_id'] if old else user['id']):
                        raise APIError(403, 'Урок и курс должны принадлежать одному преподавателю.')
                    if topic['course_archived'] and (not old or old['topic_id'] != lesson['topicId']):
                        raise APIError(409, 'Сначала восстановите курс из архива.')
                previous = db.homework_ids_for_update(lesson_id) if update else []
                previous_by_id = {item["id"]: item for item in previous}
                new_selections = []
                for item in lesson["homework"]:
                    found = db.homework_parent(item["id"])
                    if found and found["lesson_id"] != lesson_id:
                        raise APIError(403, "Домашнее задание принадлежит другому уроку.")
                    selection = canonical_selection(item["lab"], item["domainId"], item.get("exerciseId"), db)
                    prior = previous_by_id.get(item["id"])
                    previous_selection = canonical_selection(prior["lab"], prior["domain_id"], prior["exercise_id"], db) if prior and not prior["archived"] else None
                    if selection != previous_selection:
                        from app.core.deployment import ensure_lab_enabled
                        ensure_lab_enabled(request, item["lab"])
                        new_selections.append(selection)
                ensure_selections_visible(db, new_selections)
                kept = {item["id"] for item in lesson["homework"]}
                removed = [item for item in previous if item["id"] not in kept]
                for item in removed:
                    if db.homework_has_runs(item["id"]):
                        raise APIError(409, "Домашнее задание уже выполняют курсанты. Сохраните его в уроке; начатые работы сохраняют прежнее условие.")
                stamp, mutation = max(now, old["updated_at"] + 1 if old else 1), str(uuid.uuid4())
                if update:
                    db.update_lesson(lesson_id, lesson, stamp, mutation)
                else:
                    db.create_lesson(lesson_id, user["id"], lesson, stamp, mutation)
                for item in removed:
                    db.delete_homework(item["id"], lesson_id)
                for index, item in enumerate(lesson["homework"]):
                    db.upsert_homework(item, lesson_id, index, stamp)
                row = db.lesson_with_owner(lesson_id)
                result = lesson_view(db, row, user)
            return reply({"id": lesson_id, "lesson": result}, 200 if update else 201)

        start = re.fullmatch(r"homework/([a-f0-9-]+)/start", path)
        if (start or path == "practice") and request.method == "POST":
            if user["role"] not in ({"student"} if start else {"student", "interviewer"}):
                raise APIError(403, "Открыть личную практику может курсант или собеседующий.")
            value = read_json(request, max_bytes=180000)
            with db.transaction():
                db.lock_access(shared=True)
                if start:
                    parent = db.homework_parent(start[1])
                    if parent:
                        lesson_lock(db, parent["lesson_id"])
                user = require_user(request, db, now=now, lock=True)
                if user["role"] not in ({"student"} if start else {"student", "interviewer"}):
                    raise APIError(403, "Открыть личную практику может курсант или собеседующий.")
                token_hash = account_parent_session_hash(request, db, now=now)
                if start:
                    existing = db.homework_run(user["id"], start[1])
                    if existing:
                        return reply(run_url(existing["id"]))
                    item = db.published_homework_for_share(start[1])
                    if not item or not db.can_start_homework(start[1], user['id']):
                        raise APIError(404, "Домашнее задание не опубликовано или не назначено вашей группе.")
                    config = {"title": item["title"], "domainId": item["domain_id"], "stages": [{"id": "work", "title": item["title"], "description": item["description"], "lab": item["lab"], "level": item["level"], "minutes": item["minutes"], "exerciseId": item["exercise_id"]}]}
                    from app.core.deployment import ensure_config_enabled
                    ensure_config_enabled(request, config)
                    interview_id = create_account_interview(db.database, user_id=user["id"], account_token_hash=token_hash, config=config, now=now, teacher_user_id=item["owner_id"], homework_id=item["id"])
                    return reply(run_url(interview_id), 201)
                if not all(isinstance(value.get(key), str) for key in ("lab", "domainId", "level")):
                    raise APIError(400, "Выберите лабораторию, предметную область и грейд.")
                try:
                    exercise = get_exercise(value["lab"], value["domainId"], value["exerciseId"], database=db, include_archived=True) if value.get("exerciseId") else get_exercise(value["lab"], value["domainId"], value["level"], database=db, include_archived=True)
                except (KeyError, ValueError, TypeError):
                    raise APIError(400, "Упражнение не найдено.") from None
                if not exercise or exercise["level"] != value["level"]:
                    raise APIError(400, "Упражнение не найдено для выбранного грейда.")
                config = {"title": exercise["title"], "domainId": value["domainId"], "stages": [{**exercise, "id": "work", "lab": value["lab"], "exerciseId": exercise["id"], "minutes": 180}]}
                key = json_compact([value["lab"], value["domainId"], exercise["id"]])
                existing = db.practice_run(user["id"], key)
                if existing:
                    return reply(run_url(existing["id"]))
                from app.core.deployment import ensure_config_enabled
                ensure_config_enabled(request, config)
                interview_id = create_account_interview(db.database, user_id=user["id"], account_token_hash=token_hash, config=config, now=now, practice_key=key)
                return reply(run_url(interview_id), 201)

        if path == "claim" and request.method == "POST":
            if user["role"] != "student":
                raise APIError(403, "Сохранить личную работу может курсант.")
            value = read_json(request, max_bytes=180000)
            if not isinstance(value.get("id"), str) or not UUID.fullmatch(value["id"]) or not isinstance(value.get("token"), str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", value["token"]):
                raise APIError(400, "Нужна полная ссылка кандидата.")
            with db.transaction():
                user = require_user(request, db, now=now, lock=True)
                if user["role"] != "student":
                    raise APIError(403, "Сохранить личную работу может курсант.")
                changed = db.claim_interview(value["id"], user["id"], hash_token(value["token"]), now)
                if not changed:
                    raise APIError(403, "Эту работу нельзя перенести: проверьте ссылку кандидата и срок её действия.")
            return reply(run_url(value["id"]))

        return reply({"error": "Действие не найдено."}, 404)

"""PostgreSQL-backed interview API preserving the existing browser protocol."""
from __future__ import annotations

import copy
from app.schemas.interviews import session_view
import json
import logging
import re
import secrets
import uuid

from app.services.identity import get_account, require_interview_staff, hash_token, room_capability
from app.storages.catalog import get_exercise, build_exercise, get_rubric, get_materials, domain_known, domain_snapshot
from app.db.session import get_db
from app.db.repositories.interviews import InterviewRepository
from app.services.lab_visibility import config_selections, ensure_selections_visible
from app.core.http import APIError, reply, read_json, same_origin, client_ip, now_ms, json_compact
from app.interviews.domain import (
    UUID, DOMAINS, MAX_SAFE_INTEGER, CANDIDATE_ACTIONS, OBSERVER_ACTIONS,
    bounded_json, fail, get_stage, history_entry, initial_state, integer,
    identifier, mutation_signature, normalize_assessment, normalize_interview_config,
    record, stage_config, stage_deadline, string,
    nullish,
)

logger = logging.getLogger(__name__)
PATH = re.compile(r"^/api/interviews(?:/([a-f0-9-]+)(?:/(presence|history)(?:/([a-f0-9-]+))?)?)?/?$")
HEADERS = {"Cache-Control": "private, no-store", "Vary": "Authorization, Cookie", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"}


def response(value, status=200, headers=None):
    return reply(value, status, {**HEADERS, **(headers or {})})


def account_role(user, row):
    if not user:
        return None
    if user["id"] == row.get("owner_user_id"):
        return "candidate"
    if (user["role"] == "admin" or (user["role"] == "teacher" and user["id"] == row.get("teacher_user_id"))
            or (user["role"] == "interviewer" and not row.get("homework_id") and user["id"] == row.get("created_by_user_id"))):
        return "observer"
    return None


def _authorize(request, db, row, now, *, lock=True):
    """Called in a transaction; shared account locks form the revocation barrier."""
    if row.get("owner_user_id"):
        user = get_account(request, db, now=now, lock=lock)
        if not user:
            fail("Войдите в учётную запись, чтобы открыть работу.", 401)
        if request.method not in ("GET", "HEAD"):
            same_origin(request)
        role = account_role(user, row)
        row["_account_user_id"] = user["id"]
        row["_account_role"] = user["role"]
    else:
        capability = room_capability(request, "x-interview-access", db, now=now, lock=lock)
        digest = hash_token(capability)
        role = "candidate" if secrets.compare_digest(digest, row["candidate_hash"]) else "observer" if secrets.compare_digest(digest, row["observer_hash"]) else None
        if role == "observer":
            staff = require_interview_staff(request, db, now=now, lock=lock, room=row)
            same_origin(request)
            row["_account_user_id"] = staff["id"]
    if not role:
        fail("Эта ссылка не даёт доступа к собеседованию.", 403)
    return role


def public_session(db, row, role, now, include_state=True):
    config = json.loads(row["config_json"])
    owned = bool(row.get("owner_user_id"))
    expired = not owned and row["expires_at"] <= now
    result = {
        "id": row["id"], "role": role, "revision": row["revision"], "config": config,
        "createdAt": row["created_at"], "updatedAt": row["updated_at"],
        "expiresAt": None if owned else row["expires_at"],
        "reportExpiresAt": None if owned else row["report_expires_at"],
        "serverNow": now, "expired": expired, "readOnly": expired,
        "presence": {"candidateAt": row.get("candidate_seen_at"), "observerAt": row.get("observer_seen_at")},
    }
    if owned:
        from app.services.submissions import current_review
        actor = {"id":row.get("_account_user_id"),"role":row.get("_account_role", "student" if role=="candidate" else "teacher")}
        result.update(accountBound=True, accountUserId=row.get("_account_user_id"),review=current_review(db,row,actor))
        result["readOnly"] = result["readOnly"] or result["review"]["locked"]
    if include_state:
        result["state"] = json.loads(row["state_json"])
        result["history"] = [
            {"id": item["id"], "stageId": item["stage_id"], "attempt": item["attempt"], "reason": item["reason"], "createdAt": item["created_at"]}
            for item in db.history_for_session(row['id'])
        ]
        if role == "observer":
            result["assessment"] = json.loads(row["assessment_json"])
            result["rubrics"] = {stage["id"]: get_rubric(stage["lab"], config["domainId"], stage.get("exerciseId"), stage["level"], database=db) for stage in config["stages"]}
            result["materials"] = {stage["id"]: get_materials(stage["lab"], config["domainId"], stage.get("exerciseId"), stage["level"], database=db) for stage in config["stages"]}
    return session_view(result, role)


def create_account_interview(db, *, user_id, account_token_hash, config, now,
                             teacher_user_id=None, homework_id=None, practice_key=None):
    """Create an owned immutable assignment snapshot, or return its raced duplicate."""
    db = InterviewRepository(db)
    if not isinstance(account_token_hash, str) or not re.fullmatch(r"[a-f0-9]{64}", account_token_hash):
        fail("Войдите в учётную запись заново.", 401)
    normalized = normalize_interview_config(config, database=db)
    if practice_key:
        for stage in normalized["stages"]:
            stage["untimed"] = True
    interview_id = str(uuid.uuid4())
    with db.transaction():
        db.lock_scope('analyst:work-owner:' + user_id)
        actor = (db.lock_active_practice_owner(account_token_hash, now, user_id)
                 if practice_key and not homework_id else db.lock_active_student(account_token_hash, now, user_id))
        if not actor:
            fail("Сессия или права изменились. Войдите в учётную запись заново.", 403)
        existing = db.find_owned_work(user_id, homework_id, practice_key)
        if existing:
            return existing["id"]
        if practice_key:
            ensure_selections_visible(db, config_selections(normalized,db), domains=[normalized["domainId"]])
        count = db.count_owned_works(user_id)
        if count["count"] >= 2000:
            fail("Достигнут лимит сохранённых работ.", 429)
        db.insert_owned_work(interview_id, json_compact(normalized), json_compact(initial_state(normalized)), hash_token(secrets.token_urlsafe(32)), hash_token(secrets.token_urlsafe(32)), now, now, now, now, user_id, teacher_user_id, homework_id, practice_key)
        row = db.find_created_owned_work(user_id, homework_id, practice_key, interview_id)
        if not row:
            fail("Сессия или права изменились. Войдите в учётную запись заново.", 403)
        return row["id"]


def _collection(request, db, now):
    if request.method != "POST":
        return response({"error": "Используйте POST."}, 405, {"Allow": "POST"})
    require_interview_staff(request, db, now=now)
    same_origin(request)
    value = record(read_json(request, max_bytes=200000), "Запрос")
    config = normalize_interview_config(value.get("config") if value.get("config") is not None else value, database=db)
    from app.core.deployment import ensure_config_enabled
    ensure_config_enabled(request, config)
    ttl = integer(nullish(value, "ttlSeconds", 10800), 300, 604800, "Срок действия ссылки")
    expires, report_expires = now + ttl * 1000, now + ttl * 1000 + config["reportRetentionDays"] * 86400000
    with db.transaction():
        # Serialize the global COUNT + INSERT across independent client IPs.
        db.lock_scope('analyst:interview-global-limit')
        staff = require_interview_staff(request, db, now=now, lock=True)
        ensure_selections_visible(db, config_selections(config,db), domains=[config["domainId"]])
        db.delete_expired_invitation_history(now)
        db.delete_expired_invitations(now)
        db.delete_expired_limits(now)
        day = now // 86400000
        key = hash_token(f"interview:{day}:{client_ip(request)}")
        quota = db.increment_daily_quota(key, (day + 1) * 86400000)
        if quota["hits"] > 60:
            fail("Лимит создания собеседований на сегодня достигнут.", 429)
        if db.count_active_invitations(now)["count"] >= 2000:
            fail("Сейчас создано слишком много собеседований. Повторите позже.", 429)
        interview_id, candidate, observer = str(uuid.uuid4()), secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        db.insert_invitation(interview_id, json_compact(config), json_compact(initial_state(config)), hash_token(candidate), hash_token(observer), now, expires, report_expires, now, staff["id"])
        row = db.find_session(interview_id)
        return response({**public_session(db, row, "observer", now), "candidateToken": candidate, "observerToken": observer}, 201)


def _choice(config, state, value, db):
    if state["everStarted"] or any(stage["startedAt"] is not None or stage["attempt"] > 1 for stage in state["stages"].values()):
        fail("Выбор доступен только до начала собеседования.", 409)
    domain_id = nullish(value, "domainId", config["domainId"])
    if not isinstance(domain_id, str) or not domain_known(domain_id,db,include_archived=domain_id==config["domainId"]):
        fail("Неизвестная предметная область.")
    domain_changed = domain_id != config["domainId"]
    if domain_changed and not config["allowDomainChoice"]:
        fail("Интервьюер закрепил предметную область.", 403)
    choices = record(value.get("choices", {}), "Выбор заданий")
    if choices and not config["allowTaskChoice"]:
        fail("Интервьюер закрепил задания.", 403)
    for stage_id in choices:
        get_stage(config, state, stage_id)
    changed, stages, new_selections = [], [], []
    for previous in config["stages"]:
        if not domain_changed and previous["id"] not in choices:
            stages.append(previous)
            continue
        exercise_id = identifier(choices[previous["id"]], "Задание") if previous["id"] in choices else None
        if not domain_changed and exercise_id == previous.get("exerciseId"):
            stages.append(previous)
            continue
        exercise = get_exercise(previous["lab"], domain_id, exercise_id, database=db) if exercise_id else build_exercise(previous["lab"], domain_id, previous["level"], database=db)
        if not exercise or (exercise_id and exercise.get("id") != exercise_id and exercise.get("exerciseId") != exercise_id):
            fail("Выберите существующее задание из каталога.")
        old_exercise = get_exercise(previous["lab"], config["domainId"], previous.get("exerciseId"), database=db, include_archived=True) if previous.get("exerciseId") else None
        if domain_changed or not old_exercise or old_exercise["id"] != exercise["id"]:
            new_selections.append((previous["lab"], domain_id, exercise["id"]))
        stage = stage_config({**previous, "exerciseId": exercise.get("id", exercise.get("exerciseId")), "title": exercise["title"], "description": exercise["description"], "level": exercise.get("level", previous["level"])})
        if exercise['id'].startswith('custom-'):
            from app.schemas.catalog import public_exercise
            stage['exerciseSnapshot']=public_exercise(exercise)
        if domain_changed or previous != stage:
            changed.append(previous["id"])
        stages.append(stage)
    ensure_selections_visible(db, new_selections, domains=[domain_id] if domain_changed else [])
    config["domainId"], config["stages"] = domain_id, stages
    snapshot=domain_snapshot(domain_id,db)
    if snapshot is not None: config['domainSnapshot']=snapshot
    else: config.pop('domainSnapshot',None)
    for stage in state["stages"].values():
        stage["artifact"], stage["version"] = None, 0
    return changed


def _mutate(request, db, row, role, value, now):
    if not row.get("owner_user_id") and row["expires_at"] <= now:
        fail("Срок редактирования истёк. Отчёт доступен только для чтения.", 410)
    record(value, "Изменение")
    bounded_json(value, 650000, "Изменение")
    revision = integer(nullish(value, "revision", value.get("baseRevision")), 0, MAX_SAFE_INTEGER, "Версия")
    mutation_id = value.get("mutationId")
    if not isinstance(mutation_id, str) or not UUID.fullmatch(mutation_id):
        fail("Некорректный идентификатор изменения.")
    action = value.get("action")
    if not isinstance(action, str) or action not in (CANDIDATE_ACTIONS if role == "candidate" else OBSERVER_ACTIONS):
        fail("По этой ссылке действие недоступно.", 403)
    from app.services.submissions import require_mutable_work
    signature = mutation_signature({key: child for key, child in value.items() if key not in ("revision", "baseRevision")})
    mutations = json.loads(row["mutation_log_json"])
    previous = next((item for item in mutations if item["id"] == mutation_id), None)
    if previous:
        if previous["role"] != role or previous["signature"] != signature:
            fail("Идентификатор уже использован для другого изменения.", 409)
        return response({**public_session(db, row, role, now), "duplicate": True})
    require_mutable_work(db,row,action=action,role=role)
    if revision != row["revision"]:
        fail("Собеседование изменилось. Обновите состояние и повторите изменение.", 409, public_session(db, row, role, now))
    config, state, assessment = json.loads(row["config_json"]), json.loads(row["state_json"]), json.loads(row["assessment_json"])
    entries = []
    needs_stage = action in ("start", "finish", "reset", "resume", "save", "current-stage", "checkpoint", "set-time", "extend-time")
    definition, current = get_stage(config, state, value.get("stageId")) if needs_stage else (None, None)
    if current is not None and "expectedAttempt" in value:
        integer(value["expectedAttempt"], 1, MAX_SAFE_INTEGER, "Номер попытки")
        if value["expectedAttempt"] != current["attempt"]:
            fail("Попытка уже изменена. Сохраните локальный черновик и откройте текущую попытку.", 409, public_session(db, row, role, now))
    if current is not None and "expectedStageVersion" in value:
        integer(value["expectedStageVersion"], 0, MAX_SAFE_INTEGER, "Версия этапа")
        if value["expectedStageVersion"] != current.get("version", 0):
            fail("Решение этапа изменилось. Сохраните локальный черновик и проверьте актуальную версию.", 409, public_session(db, row, role, now))
    deadline = stage_deadline(definition, current) if current is not None else None
    if role == "candidate" and deadline is not None and now >= deadline and action in ("save", "reset", "resume"):
        fail("Время задания вышло. Попросите интервьюера добавить время. Черновик остаётся на устройстве.", 423, {**public_session(db, row, role, now), "code": "STAGE_TIME_EXPIRED"})
    if action == "set-time":
        if definition.get("untimed"):
            fail("В личной практике нет ограничения времени.", 409)
        if current["startedAt"] is not None:
            fail("Задание уже начато. Используйте добавление времени.", 409)
        definition["minutes"] = integer(value.get("minutes"), 1, 180, "Время задания")
        entries.append(history_entry(config, state, value["stageId"], "set-time", now))
    elif action == "extend-time":
        if definition.get("untimed"):
            fail("В личной практике нет ограничения времени.", 409)
        if current["startedAt"] is None or current["finishedAt"] is not None:
            fail("Добавить время можно только начатому и незавершённому заданию.", 409)
        minutes = integer(value.get("minutes"), 1, 180, "Дополнительные минуты")
        grants = current.get("timeGrants") or []
        if len(grants) >= 100:
            fail("Достигнут лимит продлений задания.")
        extended = max(now, deadline) + minutes * 60000
        current["deadlineAt"] = extended if row.get("owner_user_id") else min(row["expires_at"], extended)
        current["timeGrants"] = grants + [{"at": now, "minutes": minutes, "previousDeadlineAt": deadline, "deadlineAt": current["deadlineAt"]}]
        entries.append(history_entry(config, state, value["stageId"], "extend-time", now))
    elif action == "start":
        if current["startedAt"] is not None:
            fail("Этап уже начат.", 409)
        if any(stage_id != value["stageId"] and stage["startedAt"] is not None and stage["finishedAt"] is None for stage_id, stage in state["stages"].items()):
            fail("Сначала завершите текущий этап.", 409)
        current.update(startedAt=now, finishedAt=None, version=current.get("version", 0) + 1, timeGrants=[])
        current["deadlineAt"] = None if definition.get("untimed") else now + definition["minutes"] * 60000 if row.get("owner_user_id") else min(row["expires_at"], now + definition["minutes"] * 60000)
        state["everStarted"], state["currentStageId"] = True, value["stageId"]
        entries.append(history_entry(config, state, value["stageId"], "start", now))
    elif action == "save":
        if current["startedAt"] is None or current["finishedAt"] is not None:
            fail("Нажмите «Начать задание», чтобы изменить решение.", 409)
        artifact = record(value.get("artifact"), "Решение")
        bounded_json(artifact, 250000, "Решение")
        current.update(artifact=copy.deepcopy(artifact), updatedAt=now, version=current.get("version", 0) + 1)
        checkpoint = value.get("checkpoint")
        reason = "manual" if checkpoint is True else "run" if checkpoint == "run" else "autosave"
        latest = db.latest_history_time(row['id'], value['stageId'])
        if checkpoint or not latest or now - latest["created_at"] >= 30000:
            entries.append(history_entry(config, state, value["stageId"], reason, now))
    elif action == "finish":
        if current["startedAt"] is None or current["finishedAt"] is not None:
            fail("Нет активного этапа для завершения.", 409)
        if "artifact" in value and (deadline is None or now < deadline):
            artifact = record(value["artifact"], "Решение")
            bounded_json(artifact, 250000, "Решение")
            current["artifact"] = copy.deepcopy(artifact)
        current.update(finishedAt=now, updatedAt=now, version=current.get("version", 0) + 1)
        entries.append(history_entry(config, state, value["stageId"], "finish", now))
    elif action == "resume":
        if current["startedAt"] is None or current["finishedAt"] is None:
            fail("Этап ещё не завершён.", 409)
        if any(stage_id != value["stageId"] and stage["startedAt"] is not None and stage["finishedAt"] is None for stage_id, stage in state["stages"].items()):
            fail("Сначала завершите текущий этап.", 409)
        current.update(finishedAt=None, version=current.get("version", 0) + 1)
        state["currentStageId"] = value["stageId"]
        entries.append(history_entry(config, state, value["stageId"], "resume", now))
    elif action == "reset":
        entries.append(history_entry(config, state, value["stageId"], "reset", now))
        current.update(attempt=current["attempt"] + 1, startedAt=None, finishedAt=None, updatedAt=now, version=current.get("version", 0) + 1, deadlineAt=None, timeGrants=[])
    elif action == "current-stage":
        state["currentStageId"] = value["stageId"]
    elif action == "choose":
        changed = _choice(config, state, value, db)
        for stage_id in changed:
            if isinstance(assessment.get("stages"), dict):
                assessment["stages"].pop(stage_id, None)
    elif action == "checkpoint":
        if current["startedAt"] is None:
            fail("Начните этап перед сохранением версии.", 409)
        entries.append(history_entry(config, state, value["stageId"], "manual", now))
    elif action == "question":
        if len(state["questions"]) >= 100:
            fail("В сессии уже 100 вопросов.")
        stage_id = nullish(value, "stageId", state["currentStageId"])
        get_stage(config, state, stage_id)
        state["questions"].append({"id": str(uuid.uuid4()), "stageId": stage_id, "text": string(value.get("text"), "Вопрос", 4000, True).strip(), "createdAt": now, "answer": None, "answeredAt": None})
    elif action == "answer":
        question = next((item for item in state["questions"] if item["id"] == value.get("questionId")), None)
        if not question:
            fail("Вопрос не найден.", 404)
        question.update(answer=string(value.get("text"), "Ответ", 6000, True).strip(), answeredAt=now)
    elif action in ("hint", "condition"):
        key = "hints" if action == "hint" else "conditions"
        if len(state[key]) >= 100:
            fail("Достигнут лимит сообщений.")
        stage_id = nullish(value, "stageId", state["currentStageId"])
        get_stage(config, state, stage_id)
        state[key].append({"id": str(uuid.uuid4()), "stageId": stage_id, "text": string(value.get("text"), "Сообщение", 6000, True).strip(), "createdAt": now})
    elif action == "assessment":
        assessment = normalize_assessment(value.get("assessment"), config)
    state_json, config_json = bounded_json(state, 1500000, "Сессия"), bounded_json(config, 180000, "Настройки")
    mutations = (mutations + [{"id": mutation_id, "role": role, "signature": signature}])[-100:]
    column = "candidate_seen_at" if role == "candidate" else "observer_seen_at"
    affected = db.compare_and_save(config_json, state_json, json_compact(assessment), json_compact(mutations), mutation_id, now, now, row['id'], revision, row.get('owner_user_id'), now, column=column)
    if not affected:
        fail("Собеседование изменилось. Ваше изменение не применено.", 409, public_session(db, row, role, now))
    for entry in entries:
        snapshot_json = bounded_json(entry["snapshot"], 430000, "Версия")
        db.insert_history(entry['id'], row['id'], entry['stageId'], entry['attempt'], entry['reason'], snapshot_json, now, row['report_expires_at'])
    if entries:
        db.trim_history(row['id'], row['id'])
    fresh = db.find_session(row['id'])
    fresh["_account_user_id"] = row.get("_account_user_id")
    fresh["_account_role"] = row.get("_account_role")
    return response(public_session(db, fresh, role, now))


def handle_interview_request(request, repository=None):
    try:
        shell = re.fullmatch(r"^/api/interviews/([a-f0-9-]+)/shell-access/?$", request.url.path)
        if shell:
            if not UUID.fullmatch(shell[1]):fail("Сессия не найдена.",404)
            from app.services.guest_shell import handle_shell_access
            with _repository_scope(request, repository) as database:
                return handle_shell_access(request,database,"interview",shell[1])
        match = PATH.fullmatch(request.url.path)
        if not match:
            fail("Собеседование не найдено.", 404)
        origin = request.headers.get("origin")
        configured = request.app.state.settings.public_origin
        if (origin and origin != configured) or request.headers.get("sec-fetch-site") == "cross-site":
            fail("Откройте собеседование на сайте лаборатории.", 403)
        now = now_ms(request)
        interview_id, resource, history_id = match.groups()
        with _repository_scope(request, repository) as db:
            if not interview_id:
                return _collection(request, db, now)
            if not UUID.fullmatch(interview_id):
                fail("Собеседование не найдено.", 404)
            # Read bounded input before holding database locks. Authorization is
            # always refreshed inside the transaction that consumes this input.
            value = None
            if resource == "presence" and request.method == "POST":
                value = read_json(request, max_bytes=1024)
            elif resource is None and request.method in ("PUT", "PATCH"):
                value = read_json(request, max_bytes=650000)
            with db.transaction():
                # Per-interview row lock also serializes expiry cleanup / claim
                # with reads, so a stale observer cannot cross an ownership change.
                row = db.lock_session(interview_id)
                if not row:
                    fail("Собеседование не найдено или срок хранения истёк.", 404)
                role = _authorize(request, db, row, now)
                if not row.get("owner_user_id") and row["report_expires_at"] <= now:
                    db.delete_session_history(interview_id)
                    db.delete_expired_invitation(interview_id, now)
                    # Return rather than raise so the retention cleanup commits.
                    return response({"error": "Срок хранения собеседования истёк."}, 410)
                if not row.get("owner_user_id") and role == "candidate" and row["expires_at"] <= now:
                    return response({"error": "Срок ссылки кандидата истёк."}, 410)
                if resource == "presence":
                    if history_id:
                        fail("Страница не найдена.", 404)
                    if request.method != "POST":
                        return response({"error": "Используйте POST."}, 405, {"Allow": "POST"})
                    column = "candidate_seen_at" if role == "candidate" else "observer_seen_at"
                    db.mark_presence(now, interview_id, column=column)
                    row[column] = now
                    return response({"serverNow": now, "presence": {"candidateAt": row.get("candidate_seen_at"), "observerAt": row.get("observer_seen_at")}})
                if resource == "history":
                    if request.method != "GET":
                        return response({"error": "Используйте GET."}, 405, {"Allow": "GET"})
                    if not history_id or not UUID.fullmatch(history_id):
                        fail("Версия не найдена.", 404)
                    entry = db.find_history_entry(interview_id, history_id)
                    if not entry:
                        fail("Версия не найдена.", 404)
                    return response({"id": entry["id"], "stageId": entry["stage_id"], "attempt": entry["attempt"], "reason": entry["reason"], "createdAt": entry["created_at"], "snapshot": json.loads(entry["snapshot_json"])})
                if request.method == "GET":
                    since = request.query_params.get("since", "")
                    unchanged = bool(re.fullmatch(r"[0-9]+", since)) and int(since) == row["revision"]
                    return response(public_session(db, row, role, now, not unchanged))
                if request.method not in ("PUT", "PATCH"):
                    return response({"error": "Используйте GET, PUT или PATCH."}, 405, {"Allow": "GET, PUT, PATCH"})
                return _mutate(request, db, row, role, value, now)
    except APIError:
        raise
    except Exception as error:
        logger.error("interview request failed: %s", type(error).__name__)
        raise APIError(503, "Хранилище временно недоступно. Сохраните локальный черновик и повторите.") from None


from contextlib import contextmanager

@contextmanager
def _repository_scope(request, repository=None):
    if repository is not None:
        yield repository
    else:
        with get_db(request) as database:
            yield InterviewRepository(database)


class InterviewService:
    def __init__(self, repository: InterviewRepository):
        self.repository = repository

    def handle(self, request):
        return handle_interview_request(request, self.repository)

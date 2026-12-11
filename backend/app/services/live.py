"""Legacy live-room protocol, independently persisted in PostgreSQL."""
from __future__ import annotations

import copy
from app.schemas.live import room_view
import json
import logging
import math
import re
import secrets
import uuid

from app.services.identity import hash_token, require_interview_staff, room_capability
from app.db.session import get_db
from app.db.repositories.live import LiveRepository
from app.core.http import APIError, reply, read_json, same_origin, client_ip, now_ms, json_compact
from app.interviews.domain import UUID, DOMAINS, MAX_SAFE_INTEGER, integer, js_length, nullish, record
from app.storages.catalog import domain_known,domain_snapshot
from app.services.lab_visibility import canonical_selection, ensure_selections_visible
from app.storages.catalog import is_grade

logger = logging.getLogger(__name__)
PATH = re.compile(r"^/api/live/rooms(?:/([a-f0-9-]+)(/presence)?)?/?$")
IDENTIFIER = re.compile(r"[A-Za-z0-9_-]+\Z")
KINDS = {"er": ("task", "answer"), "sql": ("sql-task", "sql-answer"), "api": ("api-task", "api-answer")}
HEADERS = {"Cache-Control": "private, no-store", "Vary": "Authorization, Cookie", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"}


def fail(message, status=400, details=None):
    raise APIError(status, message, details)


def response(value, status=200, headers=None):
    return reply(value, status, {**HEADERS, **(headers or {})})


def text(value, label, maximum, required=False):
    if not isinstance(value, str) or js_length(value) > maximum or (required and not value.strip()):
        fail(f"{label}: недопустимый текст или превышен лимит {maximum} символов.")
    return value


def stamp(value):
    if value is None:
        return None
    return integer(value, 1, 4133980800000, "Время работы")


def bounded_json(value, limit, label):
    pending, nodes = [(value, 0)], 0
    while pending:
        child, depth = pending.pop()
        nodes += 1
        if nodes > 50000 or depth > 32:
            fail(f"{label}: слишком сложная структура.")
        if isinstance(child, dict):
            pending.extend((item, depth + 1) for item in child.values())
        elif isinstance(child, list):
            pending.extend((item, depth + 1) for item in child)
    try:
        serialized = json_compact(value)
        size = len(serialized.encode("utf-8"))
    except (ValueError, UnicodeError, OverflowError):
        fail(f"{label}: недопустимое значение.")
    if size > limit:
        fail(f"{label}: превышен размер передаваемых данных.", 413)
    return serialized


def finite_number(value):
    if type(value) not in (int, float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def normalize_task(lab, value, database=None):
    if not isinstance(lab, str) or lab not in KINDS:
        fail("Лаборатория не поддерживается.")
    payload = record(value, "Задание")
    if type(payload.get("version")) not in (int, float) or payload["version"] != 1 or payload.get("kind") != KINDS[lab][0]:
        fail("Ожидается ссылка на задание, без решения.")
    source = record(payload.get("task"), "Условие")
    task_id = text(source.get("id"), "Идентификатор", 120, True)
    if not IDENTIFIER.fullmatch(task_id):
        fail("Некорректный идентификатор задания.")
    title = text(source.get("title"), "Название", 100, True).strip()
    description = text(source.get("description"), "Условие", 6000, True).strip()
    duration = integer(source.get("duration") if lab == "er" else source.get("minutes"), 1, 180, "Время задания")
    domain = nullish(source, "domainId", "bookstore")
    if lab == "sql":
        if not isinstance(payload.get("dataset"), str) or not payload["dataset"].endswith("-v1"):
            fail("Учебная база не поддерживается.")
        domain = payload["dataset"][:-3]
    if not isinstance(domain, str) or (domain not in DOMAINS if lab == "sql" else not domain_known(domain,database)):
        fail("Предметная область не поддерживается.")
    exercise_id = source.get("exerciseId")
    if exercise_id is not None and (not isinstance(exercise_id, str) or js_length(exercise_id) > 100 or not IDENTIFIER.fullmatch(exercise_id)):
        fail("Некорректное упражнение.")
    if lab == "er":
        task = {"id": task_id, "title": title, "description": description, "duration": duration, "domainId": domain}
        if "exerciseId" in source:
            task["exerciseId"] = exercise_id
        snapshot=domain_snapshot(domain,database)
        if snapshot is not None:task["domainSnapshot"]=snapshot
        if "level" in source:
            if not isinstance(source["level"], str) or not is_grade(source["level"]):
                fail("Неизвестный грейд задания.")
            task["level"] = source["level"]
        return {"version": 1, "kind": "task", "task": task}
    task = {"id": task_id, "title": title, "description": description, "minutes": duration, "exerciseId": exercise_id}
    if lab == "api":
        snapshot=domain_snapshot(domain,database)
        if snapshot is not None:task["domainSnapshot"]=snapshot
        return {"version": 1, "kind": "api-task", "task": {**task, "domainId": domain}}
    dialect = nullish(payload, "dialect", "sqlite")
    if dialect not in ("sqlite", "postgres"):
        fail("Диалект SQL не поддерживается.")
    return {"version": 1, "kind": "sql-task", "dataset": payload["dataset"], "domain": domain, "dialect": dialect, "task": task}


def normalize_extra(lab, extra):
    if lab != "sql" or extra is None:
        return None
    record(extra, "Результаты SQL")
    if extra.get("lastRun") is None:
        return {"lastRun": None}
    run = record(extra["lastRun"], "Запуск SQL")
    if run.get("kind") not in ("query", "check", "preview") or run.get("status") not in ("running", "success", "error"):
        fail("Некорректное состояние SQL-запуска.")
    if not isinstance(run.get("results"), list) or len(run["results"]) > 3:
        fail("Можно передать до трёх наборов результатов SQL.")
    results = []
    for result in run["results"]:
        record(result, "Таблица результата")
        if not isinstance(result.get("columns"), list) or len(result["columns"]) > 40 or not isinstance(result.get("values"), list) or len(result["values"]) > 100:
            fail("Результат трансляции ограничен 100 строками и 40 столбцами.")
        columns = [text(name, "Имя столбца", 500) for name in result["columns"]]
        values = []
        for row in result["values"]:
            if not isinstance(row, list) or len(row) != len(columns):
                fail("Строка результата не соответствует столбцам.")
            cells = []
            for cell in row:
                if cell is None or type(cell) is bool or finite_number(cell):
                    cells.append(cell)
                else:
                    cells.append(text(cell, "Ячейка результата", 2000))
            values.append(cells)
        count = integer(result.get("rowCount"), len(values), MAX_SAFE_INTEGER, "Размер результата")
        if type(result.get("truncated")) is not bool:
            fail("Некорректный размер результата.")
        results.append({"columns": columns, "values": values, "rowCount": count, "truncated": result["truncated"]})
    normalized = {"lastRun": {"kind": run["kind"], "sql": text(run.get("sql"), "Выполненный SQL", 100000), "status": run["status"], "results": results}}
    target = normalized["lastRun"]
    if "sqlTruncated" in run:
        if type(run["sqlTruncated"]) is not bool:
            fail("Некорректный признак сокращения SQL.")
        target["sqlTruncated"] = run["sqlTruncated"]
    if "modified" in run:
        target["modified"] = integer(run["modified"], 0, MAX_SAFE_INTEGER, "Число изменённых строк")
    if "error" in run:
        target["error"] = text(run["error"], "Ошибка SQL", 6000)
    if "durationMs" in run:
        if not finite_number(run["durationMs"]) or not 0 <= run["durationMs"] <= 86400000:
            fail("Некорректная длительность запроса.")
        target["durationMs"] = run["durationMs"]
    if "finishedAt" in run:
        target["finishedAt"] = stamp(run["finishedAt"])
    bounded_json(normalized, 400000, "Результаты SQL")
    return normalized


def normalize_state(lab, value, task_payload):
    bounded_json(value, 1000000, "Состояние сессии")
    state = record(value, "Состояние")
    snapshot = record(state.get("snapshot"), "Ответ")
    if type(snapshot.get("version")) not in (int, float) or snapshot["version"] != 1 or snapshot.get("kind") != KINDS[lab][1]:
        fail("Тип ответа не соответствует лаборатории.")
    incoming = normalize_task(lab, {**snapshot, "kind": KINDS[lab][0]})
    if incoming != task_payload:
        fail("Задание, область и SQL-диалект внутри сессии менять нельзя.")
    source = record(snapshot.get("answer"), "Решение")
    answer = {"notes": text(nullish(source, "notes", ""), "Комментарий", 4000), "startedAt": stamp(source.get("startedAt")), "finishedAt": stamp(source.get("finishedAt"))}
    if answer["finishedAt"] and (not answer["startedAt"] or answer["finishedAt"] < answer["startedAt"]):
        fail("Некорректные отметки времени.")
    if lab == "er":
        answer["code"] = text(source.get("code"), "Код модели", 100000)
        positions = record(nullish(source, "positions", {}), "Позиции таблиц")
        if len(positions) > 100:
            fail("Слишком много позиций таблиц.")
        answer["positions"] = {}
        for name, point in positions.items():
            text(name, "Имя таблицы", 1000, True)
            record(point, "Позиция")
            for axis in ("x", "y"):
                if not finite_number(point.get(axis)) or abs(point[axis]) > 10000:
                    fail("Некорректные координаты таблицы.")
            answer["positions"][name] = {"x": point["x"], "y": point["y"]}
    elif lab == "sql":
        answer["sql"] = text(source.get("sql"), "SQL", 100000)
    else:
        answer["source"] = text(source.get("source"), "Контракт API", 100000)
        answer["format"] = nullish(source, "format", "yaml")
        if answer["format"] not in ("yaml", "json"):
            fail("Формат API — YAML или JSON.")
    return {"snapshot": {**task_payload, "kind": KINDS[lab][1], "answer": answer}, "extra": normalize_extra(lab, state.get("extra"))}


def public_room(row, role, now, include_state=True):
    result = {"id": row["id"], "lab": row["lab"], "role": role, "taskPayload": json.loads(row["task_json"]), "revision": row["revision"],
              "createdAt": row["created_at"], "expiresAt": row["expires_at"], "updatedAt": row["updated_at"], "serverNow": now,
              "presence": {"candidateAt": row.get("candidate_seen_at"), "observerAt": row.get("observer_seen_at")}}
    if include_state:
        result["state"] = json.loads(row["state_json"]) if row.get("state_json") else None
    return room_view(result)


def _collection(request, db, now):
    if request.method != "POST":
        return response({"error": "Используйте POST."}, 405, {"Allow": "POST"})
    require_interview_staff(request, db, now=now)
    same_origin(request)
    value = record(read_json(request, max_bytes=110000), "Запрос")
    from app.core.deployment import ensure_lab_enabled
    ensure_lab_enabled(request, value.get("lab"))
    ttl = integer(value.get("ttlSeconds", 10800), 300, 604800, "Срок действия ссылки")
    bounded_json(value.get("taskPayload"), 100000, "Задание")
    payload = normalize_task(value.get("lab"), value.get("taskPayload"), db)
    lab = value["lab"]
    domain = payload.get("domain") if lab == "sql" else payload["task"]["domainId"]
    # Missing reference remains a custom/legacy task; explicit references cannot
    # bypass curation by posting an old share payload directly.
    selection = canonical_selection(lab, domain, value["taskPayload"]["task"].get("exerciseId"), db)
    with db.transaction():
        db.lock_scope('analyst:live-global-limit')
        staff = require_interview_staff(request, db, now=now, lock=True)
        ensure_selections_visible(db, [selection], domains=[domain])
        db.delete_expired_rooms(now)
        db.delete_expired_limits(now)
        day = now // 86400000
        key = hash_token(f"{day}:{client_ip(request)}")
        quota = db.increment_daily_quota(key, (day + 1) * 86400000)
        if quota["hits"] > 60:
            fail("Лимит создания сессий на сегодня достигнут. Откройте уже созданную сессию.", 429)
        if db.count_active_rooms(now)["count"] >= 2000:
            fail("Сейчас создано слишком много активных сессий. Повторите позже.", 429)
        room_id, candidate, observer = str(uuid.uuid4()), secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        payload["task"]["id"] = str(uuid.uuid4())
        db.insert_room(room_id, value['lab'], json_compact(payload), hash_token(candidate), hash_token(observer), now, now + ttl * 1000, now, staff["id"])
        return response({"id": room_id, "lab": value["lab"], "taskPayload": payload, "createdAt": now, "expiresAt": now + ttl * 1000, "candidateToken": candidate, "observerToken": observer}, 201)


def handle_live_request(request, repository=None):
    try:
        shell = re.fullmatch(r"^/api/live/rooms/([a-f0-9-]+)/shell-access/?$", request.url.path)
        if shell:
            if not UUID.fullmatch(shell[1]):fail("Сессия не найдена.",404)
            from app.services.guest_shell import handle_shell_access
            with _repository_scope(request, repository) as database:
                return handle_shell_access(request,database,"live",shell[1])
        match = PATH.fullmatch(request.url.path)
        if not match:
            fail("Сессия не найдена.", 404)
        origin = request.headers.get("origin")
        if (origin and origin != request.app.state.settings.public_origin) or request.headers.get("sec-fetch-site") == "cross-site":
            fail("Откройте сессию на сайте лаборатории.", 403)
        now = now_ms(request)
        room_id, presence = match.groups()
        with _repository_scope(request, repository) as db:
            if not room_id:
                return _collection(request, db, now)
            if not UUID.fullmatch(room_id):
                fail("Сессия не найдена.", 404)
            value = None
            if presence and request.method == "POST":
                value = read_json(request, max_bytes=1024)
            elif not presence and request.method == "PUT":
                value = read_json(request, max_bytes=1050000)
            with db.transaction():
                capability = room_capability(request, "x-live-access", db, now=now, lock=True)
                digest = hash_token(capability)
                row = db.lock_room(room_id)
                if not row:
                    fail("Сессия не найдена или срок ссылки истёк.", 404)
                role = "candidate" if secrets.compare_digest(digest, row["candidate_hash"]) else "observer" if secrets.compare_digest(digest, row["observer_hash"]) else None
                if not role:
                    fail("Эта ссылка не даёт доступа к сессии.", 403)
                if role == "observer":
                    require_interview_staff(request, db, now=now, lock=True, room=row)
                if row["expires_at"] <= now:
                    db.delete_expired_room(room_id, now)
                    return response({"error": "Срок ссылки истёк. Создайте новое собеседование."}, 410)
                if presence:
                    if request.method != "POST":
                        return response({"error": "Используйте POST."}, 405, {"Allow": "POST"})
                    column = "candidate_seen_at" if role == "candidate" else "observer_seen_at"
                    db.mark_presence(now, room_id, column=column)
                    row[column] = now
                    return response({"serverNow": now, "presence": public_room(row, role, now, False)["presence"]})
                if request.method == "GET":
                    since = request.query_params.get("since", "")
                    unchanged = bool(re.fullmatch(r"[0-9]+", since)) and int(since) == row["revision"]
                    return response(public_room(row, role, now, not unchanged))
                if request.method != "PUT":
                    return response({"error": "Используйте GET или PUT."}, 405, {"Allow": "GET, PUT"})
                if role != "candidate":
                    fail("Ссылка наблюдателя разрешает только просмотр.", 403)
                record(value, "Запрос")
                revision = integer(value.get("baseRevision"), 0, MAX_SAFE_INTEGER, "Версия изменения")
                mutation_id = value.get("mutationId")
                if not isinstance(mutation_id, str) or not UUID.fullmatch(mutation_id):
                    fail("Некорректная версия изменения.")
                if row.get("last_mutation_id") == mutation_id:
                    return response({"revision": row["revision"], "serverNow": now})
                if revision != row["revision"]:
                    fail("В другой вкладке уже сохранено более новое решение. Ваш черновик сохранён локально.", 409, public_room(row, role, now))
                normalized = normalize_state(row["lab"], value.get("state"), json.loads(row["task_json"]))
                serialized = bounded_json(normalized, 1000000, "Состояние сессии")
                affected = db.compare_and_save(serialized, mutation_id, now, now, room_id, revision, now)
                if not affected:
                    latest = db.find_room(room_id)
                    if not latest or latest["expires_at"] <= now:
                        fail("Срок ссылки истёк.", 410)
                    if latest.get("last_mutation_id") == mutation_id:
                        return response({"revision": latest["revision"], "serverNow": now})
                    fail("Решение изменилось в другой вкладке. Ваш черновик сохранён локально.", 409, public_room(latest, role, now))
                return response({"revision": row["revision"] + 1, "serverNow": now})
    except APIError:
        raise
    except Exception as error:
        logger.error("live-room request failed: %s", type(error).__name__)
        raise APIError(503, "Не удалось связаться с хранилищем сессий. Черновик остаётся на устройстве; повторите позже.") from None


from contextlib import contextmanager

@contextmanager
def _repository_scope(request, repository=None):
    if repository is not None:
        yield repository
    else:
        with get_db(request) as database:
            yield LiveRepository(database)


class LiveService:
    def __init__(self, repository: LiveRepository):
        self.repository = repository

    def handle(self, request):
        return handle_live_request(request, self.repository)

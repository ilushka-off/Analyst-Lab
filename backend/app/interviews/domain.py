"""Interview normalization and transitions; imported catalog lookup uses caller DB scope."""
from __future__ import annotations

import copy
import hashlib
import json
import math
import re
import uuid
from decimal import Decimal

from app.core.http import APIError, json_compact
from app.core.catalog import get_exercise, is_grade, domain_known, domain_snapshot

LABS = frozenset(("er", "sql", "api", "sequence", "requirements", "review", "integration", "state", "bpmn", "architecture", "debug", "test-design", "change-impact", "customer", "observability", "data-flow", "broker"))
DOMAINS = frozenset(("bookstore", "booking", "delivery", "learning", "warehouse"))
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\Z")
IDENTIFIER = re.compile(r"[A-Za-z0-9_-]{1,120}\Z")
MAX_SAFE_INTEGER = 9007199254740991
MAX_ARTIFACT_BYTES = 250000
MAX_STATE_BYTES = 1500000
CANDIDATE_ACTIONS = frozenset(("start", "finish", "reset", "resume", "save", "current-stage", "choose", "question", "checkpoint"))
OBSERVER_ACTIONS = frozenset(("assessment", "answer", "hint", "condition", "checkpoint", "set-time", "extend-time"))


def fail(message, status=400, details=None):
    raise APIError(status, message, details)


def record(value, label):
    if not isinstance(value, dict):
        fail(f"{label}: ожидается объект.")
    return value


def js_length(value):
    return len(value.encode("utf-16-le", "surrogatepass")) // 2


def string(value, label, maximum=6000, required=False):
    if not isinstance(value, str) or js_length(value) > maximum or (required and not value.strip()):
        fail(f"{label}: ожидается текст до {maximum} символов.")
    return value


def identifier(value, label):
    if not isinstance(value, str) or not IDENTIFIER.fullmatch(value) or value in ("__proto__", "constructor", "prototype"):
        fail(f"{label}: некорректный идентификатор.")
    return value


def integer(value, low, high, label):
    if type(value) not in (int, float) or value < low or value > high or (type(value) is float and (not math.isfinite(value) or int(value) != value)):
        fail(f"{label}: допустимо целое число от {low} до {high}.")
    return int(value)


def nullish(value, key, default):
    return default if value.get(key) is None else value[key]


def bounded_json(value, limit, label, max_depth=24):
    pending, nodes = [(value, 0)], 0
    while pending:
        nested, depth = pending.pop()
        nodes += 1
        if nodes > 40000 or depth > max_depth:
            fail(f"{label}: слишком сложная структура.")
        if isinstance(nested, dict):
            for key, child in nested.items():
                if key in ("__proto__", "constructor", "prototype"):
                    fail(f"{label}: недопустимое имя поля.")
                if not isinstance(key, str):
                    fail(f"{label}: недопустимое имя поля.")
                pending.append((child, depth + 1))
        elif isinstance(nested, list):
            pending.extend((child, depth + 1) for child in nested)
        elif nested is not None and type(nested) not in (str, int, float, bool):
            fail(f"{label}: недопустимое значение.")
        elif type(nested) in (int, float):
            try:
                if not math.isfinite(nested):
                    fail(f"{label}: некорректное число.")
            except OverflowError:
                fail(f"{label}: некорректное число.")
    try:
        serialized = json_compact(value)
        size = len(serialized.encode("utf-8"))
    except (ValueError, UnicodeError, OverflowError):
        fail(f"{label}: недопустимое значение.")
    if size > limit:
        fail(f"{label}: превышен размер данных.", 413)
    return serialized


def stage_config(value):
    record(value, "Этап")
    lab = value.get("lab")
    if not isinstance(lab, str) or lab not in LABS:
        fail("Лаборатория не поддерживается.")
    legacy = lab in ("er", "sql", "api")
    result = {
        "id": identifier(nullish(value, "id", str(uuid.uuid4())), "Этап"),
        "lab": lab,
        "exerciseId": None if value.get("exerciseId") is None else identifier(value["exerciseId"], "Упражнение"),
        "title": string(value.get("title"), "Название этапа", 100 if legacy else 160, True).strip(),
        "description": string(value.get("description"), "Условие", 6000 if legacy else 12000, True).strip(),
        "minutes": integer(nullish(value, "minutes", 20), 1, 180, "Время этапа"),
        "level": nullish(value, "level", "middle"),
    }
    if not isinstance(result["level"], str) or not is_grade(result["level"]):
        fail("Неизвестный грейд задания. Выберите Junior, Middle, Middle+ или Senior.")
    if "dialect" in value:
        if value["dialect"] not in ("postgres", "sqlite"):
            fail("Неизвестный диалект SQL.")
        result["dialect"] = value["dialect"]
    return result


def normalize_interview_config(value, database=None):
    record(value, "Настройки собеседования")
    if not isinstance(value.get("domainId"), str) or not domain_known(value["domainId"],database):
        fail("Предметная область не найдена или архивирована.")
    if not isinstance(value.get("stages"), list) or not 1 <= len(value["stages"]) <= 10:
        fail("Добавьте от 1 до 10 этапов.")
    stages = [stage_config(stage) for stage in value["stages"]]
    for stage in stages:
        if value["domainId"] not in DOMAINS and stage["lab"] in {"sql","customer"}:
            fail("SQL и Customer Lab работают только со встроенными предметными областями.")
        exercise = get_exercise(stage["lab"], value["domainId"], stage["exerciseId"], database=database) if stage["exerciseId"] else None
        if exercise:
            stage["level"] = exercise["level"]
            if exercise['id'].startswith('custom-'):
                from app.schemas.catalog import public_exercise
                stage['exerciseSnapshot'] = public_exercise(exercise)
    if len({stage["id"] for stage in stages}) != len(stages):
        fail("Идентификаторы этапов должны быть различны.")
    for key in ("allowDomainChoice", "allowTaskChoice"):
        if key in value and type(value[key]) is not bool:
            fail("Настройки выбора должны быть логическими значениями.")
    retention = nullish(value, "reportRetentionDays", 7)
    if type(retention) not in (int, float) or retention not in (0, 1, 7, 30):
        fail("Хранение отчёта: 0, 1, 7 или 30 дней.")
    result = {
        "title": string(nullish(value, "title", "Собеседование системного аналитика"), "Название", 160, True).strip(),
        "domainId": value["domainId"],
        "allowDomainChoice": nullish(value, "allowDomainChoice", False),
        "allowTaskChoice": nullish(value, "allowTaskChoice", False),
        "reportRetentionDays": int(retention),
        "stages": stages,
    }
    snapshot=domain_snapshot(result['domainId'],database)
    if snapshot is not None: result['domainSnapshot']=snapshot
    bounded_json(result, 180000, "Настройки")
    return result


def initial_state(config):
    return {"currentStageId": config["stages"][0]["id"], "everStarted": False,
            "stages": {stage["id"]: {"artifact": None, "attempt": 1, "version": 0, "startedAt": None, "finishedAt": None, "updatedAt": None} for stage in config["stages"]},
            "questions": [], "hints": [], "conditions": []}


def get_stage(config, state, stage_id):
    identifier(stage_id, "Этап")
    definition = next((stage for stage in config["stages"] if stage["id"] == stage_id), None)
    if not definition or stage_id not in state["stages"]:
        fail("Этап не найден.", 404)
    return definition, state["stages"][stage_id]


def stage_deadline(definition, current):
    if definition.get("untimed") is True or current.get("startedAt") is None:
        return None
    if type(current.get("deadlineAt")) in (int, float) and math.isfinite(current["deadlineAt"]):
        return current["deadlineAt"]
    return current["startedAt"] + definition["minutes"] * 60000


def history_entry(config, state, stage_id, reason, now):
    definition, current = get_stage(config, state, stage_id)
    return {"id": str(uuid.uuid4()), "stageId": stage_id, "attempt": current["attempt"], "reason": reason,
            "createdAt": now, "snapshot": {"domainId": config["domainId"], **({"domainSnapshot":copy.deepcopy(config["domainSnapshot"])} if config.get("domainSnapshot") else {}), "task": copy.deepcopy(definition), "stage": copy.deepcopy(current)}}


def normalize_assessment(value, config):
    record(value, "Лист оценки")
    stages = record(nullish(value, "stages", {}), "Оценки этапов")
    result = {"stages": {}, "summary": string(nullish(value, "summary", ""), "Итоговый комментарий", 12000)}
    if "decision" in value:
        result["decision"] = string(value["decision"], "Заключение интервьюера", 3000)
    for stage_id, assessment in stages.items():
        if not any(stage["id"] == stage_id for stage in config["stages"]):
            fail("Оценка относится к неизвестному этапу.")
        record(assessment, "Оценка этапа")
        scores, evidence = record(nullish(assessment, "scores", {}), "Баллы"), record(nullish(assessment, "evidence", {}), "Основания оценки")
        if len(scores) > 30 or len(evidence) > 30:
            fail("Слишком много критериев.")
        stage = {"scores": {}, "evidence": {}, "notes": string(nullish(assessment, "notes", ""), "Заметки интервьюера", 12000)}
        for criterion_id, score in scores.items():
            identifier(criterion_id, "Критерий")
            if score is not None:
                integer(score, 0, 3, "Оценка")
            stage["scores"][criterion_id] = score
        for criterion_id, note in evidence.items():
            identifier(criterion_id, "Критерий")
            stage["evidence"][criterion_id] = string(note, "Основание оценки", 4000)
        result["stages"][stage_id] = stage
    bounded_json(result, 100000, "Лист оценки", 12)
    return result


def _js_number(value):
    if type(value) is int and abs(value) <= MAX_SAFE_INTEGER:
        return str(value)
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("non-finite JSON number")
    if number == 0:
        return "0"
    token = repr(number).lower()
    absolute = abs(number)
    if 1e-6 <= absolute < 1e21:
        token = format(Decimal(token), "f")
        if "." in token:
            token = token.rstrip("0").rstrip(".")
        return token
    if "e" in token:
        coefficient, exponent = token.split("e")
        coefficient = coefficient.removesuffix(".0")
        power = int(exponent)
        return coefficient + "e" + ("+" if power >= 0 else "-") + str(abs(power))
    return token.removesuffix(".0")


def canonical_json(value):
    """Match legacy JS canonical JSON signatures, including exponent thresholds."""
    if value is None:
        return "null"
    if type(value) is bool:
        return "true" if value else "false"
    if type(value) in (int, float):
        return _js_number(value)
    if isinstance(value, str):
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        return "".join(f"\\u{ord(char):04x}" if 0xD800 <= ord(char) <= 0xDFFF else char for char in text)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value, key=lambda key: key.encode("utf-16-be", "surrogatepass"))
        # Object construction/JSON.stringify enumerates array-index keys first.
        indices = sorted((key for key in keys if re.fullmatch(r"(?:0|[1-9][0-9]*)", key) and int(key) < 4294967295), key=int)
        keys = indices + [key for key in keys if key not in indices]
        return "{" + ",".join(canonical_json(key) + ":" + canonical_json(value[key]) for key in keys) + "}"
    raise ValueError("invalid JSON value")


def mutation_signature(operation):
    return hashlib.sha256(canonical_json(operation).encode("utf-8")).hexdigest()

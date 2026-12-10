"""Lab-scoped assignments and admin curation; permissions remain uncached."""
from __future__ import annotations

import json

from fastapi import Request

from app.core.http import APIError, now_ms, read_json, reply, same_origin
from app.db.repositories.lab_visibility import LabVisibilityRepository
from app.interviews.domain import UUID
from app.services.identity import require_user
from app.services.interviews import _authorize
from app.services.lab_visibility import canonical_selection, visibility_view
from app.storages.catalog import domain_known,room_exercise_snapshots
from app.interviews.domain import LABS


class LabCatalogService:
    def __init__(self, repository):
        self.repository = repository

    def _authorize(self, request, lab, domain):
        db, now = self.repository, now_ms(request)
        room = request.query_params.get("room")
        if room is None:
            require_user(request, db, now=now)
            return domain
        if not UUID.fullmatch(room):
            # Invalid room addresses must not turn Bearer into an unscoped login.
            raise APIError(400, "Некорректный адрес собеседования.")
        with db.transaction():
            row = db.find_session(room)
            if not row:
                raise APIError(404, "Собеседование не найдено.")
            role = _authorize(request, db, row, now, lock=True)
            if not row.get("owner_user_id") and row["report_expires_at"] <= now:
                raise APIError(410, "Срок доступа к собеседованию истёк.")
            config = json.loads(row["config_json"])
            request.state.catalog_room_config=config
            if lab not in {stage["lab"] for stage in config["stages"]}:
                raise APIError(403, "Эта лаборатория не входит в собеседование.")
            if role == "candidate" and not config["allowDomainChoice"]:
                if domain is not None and domain != config["domainId"]:
                    raise APIError(403, "Интервьюер закрепил предметную область.")
                return config["domainId"]
        return domain

    def handle(self, request: Request, lab: str, exercise_id: str | None = None):
        # Authenticate every read before querying even a previously cached catalogue.
        domain = request.query_params.get("domain")
        domain = self._authorize(request, lab, domain)
        from app.core.deployment import ensure_lab_enabled
        if not getattr(request.state, "catalog_room_config", None):
            ensure_lab_enabled(request, lab)
        if request.method not in {"GET", "HEAD"}:
            same_origin(request)
            return reply({"error": "Используйте GET."}, 405, {"Allow": "GET, HEAD"})
        catalog = request.app.state.catalog
        if lab not in LABS:
            raise APIError(404, "Лаборатория не найдена.")
        if domain is not None and not domain_known(domain,self.repository,include_archived=True):
            raise APIError(400, "Предметная область не поддерживается.")
        grade = request.query_params.get("grade")
        if grade is not None and grade not in {item["id"] for item in catalog.data["grades"]}:
            raise APIError(400, "Неизвестный грейд задания.")
        exercises = catalog.public_exercises(lab, domain, grade, database=self.repository)
        include_hidden = request.query_params.get("includeHidden")
        if include_hidden is not None:
            user = require_user(request, self.repository, now=now_ms(request))
            if user["role"] != "admin":
                raise APIError(403, "Управлять видимостью заданий может администратор.")
            if include_hidden != "1":
                raise APIError(400, "Для управления заданиями укажите includeHidden=1.")
        flags = {(row["domain_id"], row["exercise_id"]): row for row in LabVisibilityRepository(self.repository).for_lab(lab)}
        if include_hidden:
            managed = []
            for item in exercises:
                visibility = visibility_view(lab, item["domainId"], item["id"], flags.get((item["domainId"], item["id"])))
                managed.append({**item, "hidden": visibility["hidden"], "visibilityVersion": visibility["visibilityVersion"], "visibilityUpdatedAt": visibility["visibilityUpdatedAt"]})
            exercises = managed
        else:
            exercises = [item for item in exercises if not flags.get((item["domainId"], item["id"]), {}).get("hidden")]
        # Frozen selected exercises remain available only to their authorized room.
        room_config=getattr(request.state,'catalog_room_config',None)
        if room_config:
            for snapshot in room_exercise_snapshots(room_config):
                if snapshot['lab']==lab and (domain is None or snapshot['domainId']==domain) and (grade is None or snapshot['level']==grade):
                    exercises=[e for e in exercises if (e['domainId'],e['id'])!=(snapshot['domainId'],snapshot['id'])]
                    exercises.append(snapshot)
        if exercise_id is not None:
            matches = [item for item in exercises if item["id"] == exercise_id]
            if not matches:
                raise APIError(404, "Упражнение не найдено в выбранной лаборатории.")
            if len(matches) > 1:
                raise APIError(400, "Укажите предметную область упражнения.")
            exercise = matches[0]
            value = {"lab": lab, "domainId": exercise["domainId"], "fingerprint": catalog.fingerprint, "exercise": exercise}
        else:
            value = {"lab": lab, "domainId": domain, "grade": grade, "fingerprint": catalog.fingerprint, "exercises": exercises}
        return reply(value, headers={"Vary": "Authorization, Cookie"})

    def visibility(self, request: Request, lab: str, exercise_id: str):
        same_origin(request)
        user = require_user(request, self.repository, now=now_ms(request))
        if user["role"] != "admin":
            raise APIError(403, "Управлять видимостью заданий может администратор.")
        if request.method != "PATCH":
            return reply({"error": "Используйте PATCH."}, 405, {"Allow": "PATCH"})
        value = read_json(request, allowed={"domainId", "hidden", "expectedVersion"}, max_bytes=2048)
        domain = value.get("domainId")
        catalog = request.app.state.catalog
        if lab not in LABS:
            raise APIError(404, "Лаборатория не найдена.")
        if not isinstance(domain, str) or not domain_known(domain,self.repository,include_archived=True):
            raise APIError(400, "Предметная область не поддерживается.")
        if type(value.get("hidden")) is not bool or type(value.get("expectedVersion")) is not int or not 0 <= value["expectedVersion"] < 9007199254740991:
            raise APIError(400, "Укажите состояние видимости и текущую версию задания.")
        selection = canonical_selection(lab, domain, exercise_id, self.repository)
        repository = LabVisibilityRepository(self.repository)
        with repository.transaction():
            repository.lock(shared=False)
            user = require_user(request, self.repository, now=now_ms(request), lock=True)
            if user["role"] != "admin":
                raise APIError(403, "Управлять видимостью заданий может администратор.")
            row = repository.get(*selection)
            current = visibility_view(*selection, row)
            if value["expectedVersion"] != current["visibilityVersion"]:
                raise APIError(409, "Видимость изменена в другой вкладке. Обновите список заданий.", {"visibility": current})
            if value["hidden"] != current["hidden"]:
                row = repository.save(*selection, value["hidden"], current["visibilityVersion"] + 1, user["id"], max(now_ms(request), (row["updated_at"] + 1) if row else 1))
            result = visibility_view(*selection, row)
        return reply(result, headers={"Vary": "Authorization, Cookie"})

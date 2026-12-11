"""Curation rules shared by catalogue reads and every new-work admission."""
import re
from app.core.http import APIError
from app.db.repositories.lab_visibility import LabVisibilityRepository
from app.storages.catalog import get_exercise


def visibility_view(lab, domain, exercise_id, row=None):
    return {"lab": lab, "domainId": domain, "exerciseId": exercise_id,
            "hidden": row["hidden"] if row else False,
            "visibilityVersion": row["version"] if row else 0,
            "visibilityUpdatedAt": row["updated_at"] if row else None}


def canonical_selection(lab, domain, exercise_id, database=None):
    """Resolve grade aliases before consulting the composite mutable key."""
    if exercise_id is None:
        return None  # Author-supplied custom assignment, not a catalogue choice.
    if not isinstance(exercise_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,120}", exercise_id):
        raise APIError(400, "Некорректный идентификатор упражнения.")
    exercise = get_exercise(lab, domain, exercise_id, database=database, include_archived=True)
    if not exercise:
        raise APIError(400, "Упражнение не найдено в выбранной лаборатории.")
    return (lab, domain, exercise["id"])


def ensure_selections_visible(database, selections, *, domains=()):
    """Call inside the transaction that creates/changes a new assignment.

    Existing snapshots deliberately do not call this admission check. The shared
    advisory lock is held until the outer transaction commits, even when this
    helper is reached through nested application services.
    """
    keys = {key for key in selections if key is not None}
    custom_domains={domain for domain in domains if isinstance(domain,str)and domain.startswith("custom-")}
    if not keys and not custom_domains:
        return
    from app.db.repositories.catalog_imports import CatalogImportsRepository
    imports=CatalogImportsRepository(database)
    imports.lock(shared=True)
    for domain in sorted(custom_domains):
        if not imports.domain(domain):
            raise APIError(409,"Предметная область архивирована. Начатая работа сохранена.",{"code":"DOMAIN_ARCHIVED"})
    for lab, domain, exercise_id in sorted(keys):
        if exercise_id.startswith('custom-') and not imports.exercise(lab,domain,exercise_id):
            raise APIError(409,'Пакет задания или его область архивированы. Начатая работа сохранена.',{'code':'EXERCISE_ARCHIVED'})
    repository = LabVisibilityRepository(database)
    repository.lock(shared=True)
    for lab, domain, exercise_id in sorted(keys):
        row = repository.get(lab, domain, exercise_id)
        if row and row["hidden"]:
            raise APIError(409, "Задание скрыто администратором. Выберите другое задание; начатые работы сохранены.", {"code": "EXERCISE_HIDDEN", "lab": lab, "domainId": domain, "exerciseId": exercise_id})


def config_selections(config, database=None):
    return [canonical_selection(stage["lab"], config["domainId"], stage.get("exerciseId"), database) for stage in config["stages"]]

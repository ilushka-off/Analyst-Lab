from __future__ import annotations

from collections import OrderedDict
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import threading
import time
import redis

from app.schemas.catalog import public_exercise

_active = None


class Catalog:
    """Redis caches only immutable catalog entries; PostgreSQL owns user state."""

    def __init__(self, settings):
        raw = Path(settings.catalog_path).read_bytes()
        self.data = json.loads(raw)
        self.fingerprint = hashlib.sha256(raw).hexdigest()
        self.prefix = settings.redis_prefix + self.fingerprint + ":"
        self.ttl = settings.cache_ttl_seconds
        self.maximum = settings.cache_max_entries
        self.fallback = OrderedDict()
        self.lock = threading.Lock()
        self.hits = self.misses = self.failures = 0
        self.redis = redis.Redis.from_url(settings.redis_url, decode_responses=True,
                                         socket_timeout=0.25, socket_connect_timeout=0.25,
                                         max_connections=20, retry_on_timeout=False)

    def cached(self, namespace, args, build):
        name = self.prefix + namespace + ":" + hashlib.sha256(json.dumps(args, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
        failed = False
        try:
            cached = self.redis.get(name)
            if cached is not None:
                result = json.loads(cached)
                with self.lock:
                    self.hits += 1
                return result
        except (redis.RedisError, ValueError, UnicodeError):
            failed = True
            with self.lock:
                self.failures += 1
                found = self.fallback.get(name)
                if found and found[0] > time.monotonic():
                    self.fallback.move_to_end(name)
                    return deepcopy(found[1])
        value = build()
        if value is None:
            return None
        with self.lock:
            self.misses += 1
        if not failed:
            try:
                self.redis.set(name, json.dumps(value, ensure_ascii=False, separators=(",", ":")), ex=self.ttl)
            except redis.RedisError:
                failed = True
                with self.lock:
                    self.failures += 1
        # Bounded deterministic fallback keeps assignments available if Redis restarts.
        with self.lock:
            self.fallback[name] = (time.monotonic() + self.ttl, deepcopy(value))
            self.fallback.move_to_end(name)
            while len(self.fallback) > self.maximum:
                self.fallback.popitem(last=False)
        return deepcopy(value)

    def close(self):
        self.redis.close()

    def public_exercises(self, lab, domain=None, grade=None, database=None, *, include_archived=False):
        """Cache immutable public data by lab and filters, never by actor/session."""
        def build():
            domains = [domain] if domain else [item["id"] for item in self.data["domains"]]
            return [public_exercise(item)
                    for domain_id in domains
                    for item in self.data["exercisesByLabDomain"].get(f"{lab}:{domain_id}", [])
                    if item.get("lab") == lab and item.get("domainId") == domain_id
                    and (grade is None or item["level"] == grade)]
        rows = self.cached("public-exercises", [lab, domain, grade], build)
        if database is not None:
            from app.db.repositories.catalog_imports import CatalogImportsRepository
            rows.extend(public_exercise(json.loads(row['definition_json'])) for row in CatalogImportsRepository(database).exercises(lab,domain,grade,include_archived=include_archived))
        return rows


def initialize_catalog(settings):
    global _active
    _active = Catalog(settings)
    return _active


def is_grade(value):
    return value in {"junior", "middle", "middle_plus", "senior"}


def _catalog():
    if _active is None:
        raise RuntimeError("Catalog not initialized")
    return _active


def get_exercise(lab, domain, exercise_id, level=None, database=None, *, include_archived=False):
    catalog = _catalog()
    if exercise_id in {"junior", "middle", "middle_plus", "senior"}:
        grade = exercise_id
        exercise_id = catalog.data["defaults"].get(f"{lab}:{domain}:{grade}")
        if exercise_id is None and database is not None:
            from app.db.repositories.catalog_imports import CatalogImportsRepository
            rows = CatalogImportsRepository(database).exercises(lab,domain,grade,include_archived=include_archived)
            return json.loads(rows[0]['definition_json']) if rows else None
    def build():
        return next((deepcopy(item) for item in catalog.data["exercisesByLabDomain"].get(f"{lab}:{domain}", []) if item["id"] == exercise_id), None)
    result = catalog.cached("exercise", [lab, domain, exercise_id], build)
    if result is not None or database is None:
        return result
    from app.db.repositories.catalog_imports import CatalogImportsRepository
    row=CatalogImportsRepository(database).exercise(lab,domain,exercise_id,include_archived=include_archived)
    return json.loads(row['definition_json']) if row else None


def build_exercise(lab, domain, level, database=None):
    catalog = _catalog()
    exercise_id = catalog.data["defaults"].get(f"{lab}:{domain}:{level}")
    return get_exercise(lab, domain, exercise_id or level, level, database=database)


def _assessment(kind, lab, domain, exercise_id, level, database=None):
    catalog = _catalog()
    exercise = get_exercise(lab, domain, exercise_id, database=database, include_archived=True)
    if exercise is None:
        return None
    level = level if is_grade(level) else exercise["level"]
    return catalog.cached(kind, [lab, domain, exercise["id"], level], lambda: deepcopy(catalog.data["assessments"].get(f"{lab}:{domain}:{exercise['id']}:{level}", {}).get(kind)))


def get_rubric(lab, domain, exercise_id, level, database=None):
    return _assessment("rubric", lab, domain, exercise_id, level, database)


def get_materials(lab, domain, exercise_id, level, database=None):
    return _assessment("materials", lab, domain, exercise_id, level, database)


def domain_metadata(database=None, *, include_archived=False):
    result=[{**deepcopy(d),'archived':False,'origin':'builtin'} for d in _catalog().data['domains']]
    if database is not None:
        from app.db.repositories.catalog_imports import CatalogImportsRepository
        result.extend({**json.loads(r['definition_json']),'archived':r['archived'],'origin':'import','packageId':r['package_id']} for r in CatalogImportsRepository(database).domains(include_archived=include_archived))
    return result


def domain_known(domain, database=None, *, include_archived=False):
    if not isinstance(domain,str): return False
    if _active is None and database is None:
        return domain in {'bookstore','booking','delivery','learning','warehouse'}
    if domain in {d['id']for d in _catalog().data['domains']}: return True
    if database is None: return False
    from app.db.repositories.catalog_imports import CatalogImportsRepository
    return CatalogImportsRepository(database).domain(domain,include_archived=include_archived) is not None


def domain_snapshot(domain, database=None):
    if database is None: return None
    return next(({k:deepcopy(d[k])for k in ('id','title','summary','entities','rules')if k in d}for d in domain_metadata(database,include_archived=True)if d['id']==domain and d.get('origin')=='import'),None)


def room_exercise_snapshots(config):
    result=[]
    for stage in config.get('stages',[]):
        snapshot=stage.get('exerciseSnapshot')
        if isinstance(snapshot,dict):
            result.append(public_exercise(snapshot))
    return result

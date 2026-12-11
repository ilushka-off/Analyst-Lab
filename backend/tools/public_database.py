"""Read-only compatibility contract for the public C-only PostgreSQL image."""
from __future__ import annotations

import hashlib
from pathlib import Path

SUPPORTED_LOCALES = {"C", "POSIX", "C.UTF-8", "C.utf8", "en_US.utf8", "en_US.UTF-8"}
DATABASES = {"analyst", "postgres", "template0", "template1"}

COMPATIBILITY_SQL = r"""
WITH RECURSIVE xml_types(oid) AS (
  SELECT 'pg_catalog.xml'::regtype::oid
  UNION
  SELECT t.oid FROM pg_catalog.pg_type t JOIN xml_types x
    ON t.typelem=x.oid OR t.typbasetype=x.oid
)
SELECT pg_catalog.json_build_object(
 'serverVersionNum', current_setting('server_version_num')::integer,
 'encoding', current_setting('server_encoding'),
 'databases', (SELECT json_agg(json_build_object(
   'name', datname, 'provider', datlocprovider, 'collate', datcollate,
   'isTemplate', datistemplate, 'allowConnections', datallowconn,
   'ctype', datctype, 'version', datcollversion,
   'actualVersion', pg_database_collation_actual_version(oid)) ORDER BY datname)
   FROM pg_catalog.pg_database),
 'extensions', (SELECT json_agg(extname ORDER BY extname) FROM pg_catalog.pg_extension),
 'icuDependencyCount', (SELECT count(*) FROM pg_catalog.pg_depend d
   JOIN pg_catalog.pg_collation c ON d.refclassid='pg_catalog.pg_collation'::regclass AND d.refobjid=c.oid
   WHERE c.collprovider='i'),
 'xmlColumnCount', (SELECT count(*) FROM pg_catalog.pg_attribute a
   JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
   JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
   WHERE a.attnum>0 AND NOT a.attisdropped AND a.atttypid IN (SELECT oid FROM xml_types)
     AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'),
 'settings', json_build_object('io_method',current_setting('io_method'),
   'shared_preload_libraries',current_setting('shared_preload_libraries'),
   'session_preload_libraries',current_setting('session_preload_libraries'),
   'local_preload_libraries',current_setting('local_preload_libraries')),
 'hbaUnsupportedCount', (SELECT count(*) FROM pg_catalog.pg_hba_file_rules
   WHERE error IS NOT NULL OR type NOT IN ('local','host','hostssl','hostnossl')
     OR auth_method NOT IN ('trust','reject','scram-sha-256','md5','password','peer','cert')),
 'externalProcedureCount', (SELECT count(*) FROM pg_catalog.pg_proc p
   JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
   JOIN pg_catalog.pg_language l ON l.oid=p.prolang
   WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND l.lanname NOT IN ('sql','plpgsql')),
 'foreignServerCount', (SELECT count(*) FROM pg_catalog.pg_foreign_server),
 'tablespaces', (SELECT json_agg(spcname ORDER BY spcname) FROM pg_catalog.pg_tablespace),
 'builtinUnicode', EXISTS (SELECT 1 FROM pg_catalog.pg_collation
   WHERE collname='pg_unicode_fast' AND collprovider='b'),
 'casefold', to_regprocedure('pg_catalog.casefold(text)') IS NOT NULL,
 'migrations', (SELECT json_object_agg(version,checksum) FROM public.schema_migrations)
);
"""


def require(value, message):
    if not value:
        raise RuntimeError(message)


def validate_inventory(root, inventory):
    require(isinstance(inventory, dict), "Public PostgreSQL compatibility inventory is invalid")
    require(type(inventory.get("serverVersionNum")) is int and inventory["serverVersionNum"] == 180007 and inventory.get("encoding") == "UTF8",
            "Public PostgreSQL requires an existing PostgreSQL 18.7 UTF8 database")
    databases = inventory.get("databases")
    require(isinstance(databases, list) and len(databases) == 4
            and all(isinstance(item, dict) for item in databases)
            and {item.get("name") for item in databases} == DATABASES,
            "Public PostgreSQL supports only the four managed databases; finish temporary restore work first")
    for item in databases:
        require(item.get("provider") == "c" and item.get("collate") in SUPPORTED_LOCALES
                and item.get("ctype") in SUPPORTED_LOCALES,
                "Existing database locale/provider is unsupported by the public PostgreSQL image")
        require(item.get("isTemplate") is (item["name"] in {"template0", "template1"})
                and item.get("allowConnections") is (item["name"] != "template0"),
                "Managed database template/connection flags differ")
        pristine_template = (item["name"] == "template0" and item.get("version") is None)
        require(pristine_template or item.get("version") == item.get("actualVersion"),
                "Existing database collation version differs; resolve it before the public transition")
    require(inventory.get("extensions") == ["plpgsql"],
            "Existing database has extensions unavailable in the public PostgreSQL image")
    for field in ["icuDependencyCount", "xmlColumnCount", "hbaUnsupportedCount", "externalProcedureCount", "foreignServerCount"]:
        require(type(inventory.get(field)) is int and inventory[field] == 0,
                "Existing database requires an excluded native feature; public transition refused")
    settings = inventory.get("settings", {})
    require(isinstance(settings, dict) and settings.get("io_method") in {"worker", "sync"}
            and all(settings.get(name) == "" for name in ["shared_preload_libraries", "session_preload_libraries", "local_preload_libraries"]),
            "Existing database requires unsupported native preloads or io_uring")
    require(inventory.get("tablespaces") == ["pg_default", "pg_global"], "Existing database has unmanaged tablespaces")
    require(inventory.get("builtinUnicode") is True and inventory.get("casefold") is True,
            "Existing database lacks required PostgreSQL 18 builtin Unicode support")
    directory = Path(root) / "backend/migrations"
    files = sorted(directory.glob("*.sql"))
    require(files and not directory.is_symlink() and all(not path.is_symlink() for path in files),
            "Public PostgreSQL migration sources are unavailable")
    expected = {path.stem: hashlib.sha256(path.read_bytes()).hexdigest() for path in files}
    require(inventory.get("migrations") == expected,
            "Existing database migration checksums differ from the current public source")
    return inventory

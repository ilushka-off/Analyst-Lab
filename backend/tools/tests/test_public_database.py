"""Reject incompatible database transitions before replacing the server image."""
import copy
import hashlib
import importlib.util
from pathlib import Path

import pytest

SPEC = importlib.util.spec_from_file_location('public_database_under_test', Path(__file__).resolve().parents[1] / 'public_database.py')
compat = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(compat)


@pytest.fixture
def existing(tmp_path):
    path = tmp_path / 'backend/migrations/001_initial.sql'
    path.parent.mkdir(parents=True)
    path.write_text('CREATE TABLE ordinary(id integer PRIMARY KEY);\n')
    value = {
        'serverVersionNum': 180007, 'encoding': 'UTF8',
        'databases': [{'name': name, 'provider': 'c', 'collate': 'en_US.utf8',
                       'ctype': 'en_US.utf8', 'version': '2.36', 'actualVersion': '2.36',
                       'isTemplate': name in {'template0','template1'}, 'allowConnections': name != 'template0'}
                      for name in sorted(compat.DATABASES)],
        'extensions': ['plpgsql'], 'icuDependencyCount': 0, 'xmlColumnCount': 0,
        'builtinUnicode': True, 'casefold': True, 'hbaUnsupportedCount': 0, 'externalProcedureCount': 0, 'foreignServerCount': 0,
        'settings': {'io_method': 'worker', 'shared_preload_libraries': '', 'session_preload_libraries': '', 'local_preload_libraries': ''},
        'tablespaces': ['pg_default','pg_global'],
        'migrations': {'001_initial': hashlib.sha256(path.read_bytes()).hexdigest()},
    }
    return tmp_path, value


def test_original_libc_en_us_database_is_accepted_without_rewriting_locale(existing):
    root, value = existing
    original = copy.deepcopy(value)
    assert compat.validate_inventory(root, value) == original
    assert value == original


def test_fresh_c_utf8_cluster_is_also_supported(existing):
    root, value = existing
    for database in value['databases']:
        database.update(collate='C.UTF-8', ctype='C.UTF-8', version=None, actualVersion=None)
    assert compat.validate_inventory(root, value) == value


@pytest.mark.parametrize('mutation', [
    'old-major', 'different-minor', 'encoding', 'extra-db', 'missing-db', 'icu-provider',
    'unsupported-locale', 'collation-drift', 'extension', 'icu-dependency', 'xml-column',
    'hba', 'preload', 'io-uring', 'external-procedure', 'foreign-server', 'tablespace', 'malformed-count', 'no-builtin-unicode', 'no-casefold', 'missing-migration', 'changed-migration',
])
def test_incompatible_state_is_refused(existing, mutation):
    root, value = existing
    if mutation == 'old-major': value['serverVersionNum'] = 170007
    if mutation == 'different-minor': value['serverVersionNum'] = 180008
    if mutation == 'encoding': value['encoding'] = 'SQL_ASCII'
    if mutation == 'extra-db': value['databases'].append({**value['databases'][0], 'name': 'other'})
    if mutation == 'missing-db': value['databases'].pop()
    if mutation == 'icu-provider': value['databases'][0]['provider'] = 'i'
    if mutation == 'unsupported-locale': value['databases'][0]['ctype'] = 'ru_RU.utf8'
    if mutation == 'collation-drift': value['databases'][0]['actualVersion'] = '2.41'
    if mutation == 'extension': value['extensions'].append('citext')
    if mutation == 'icu-dependency': value['icuDependencyCount'] = 1
    if mutation == 'xml-column': value['xmlColumnCount'] = 1
    if mutation == 'hba': value['hbaUnsupportedCount'] = 1
    if mutation == 'preload': value['settings']['shared_preload_libraries'] = 'pg_stat_statements'
    if mutation == 'io-uring': value['settings']['io_method'] = 'io_uring'
    if mutation == 'external-procedure': value['externalProcedureCount'] = 1
    if mutation == 'foreign-server': value['foreignServerCount'] = 1
    if mutation == 'tablespace': value['tablespaces'].append('other')
    if mutation == 'malformed-count': value['xmlColumnCount'] = False
    if mutation == 'no-builtin-unicode': value['builtinUnicode'] = False
    if mutation == 'no-casefold': value['casefold'] = False
    if mutation == 'missing-migration': value['migrations'] = {}
    if mutation == 'changed-migration': value['migrations']['001_initial'] = '0' * 64
    with pytest.raises(RuntimeError): compat.validate_inventory(root, value)


def test_new_migration_requires_matching_actual_database(existing):
    root, value = existing
    (root / 'backend/migrations/002_next.sql').write_text('SELECT 1;\n')
    with pytest.raises(RuntimeError, match='checksums'): compat.validate_inventory(root, value)


def test_pristine_nonconnectable_template0_has_no_recorded_collation_version(existing):
    root, value = existing
    template = next(row for row in value['databases'] if row['name'] == 'template0')
    template['version'] = None
    assert compat.validate_inventory(root, value) == value
    template['allowConnections'] = True
    with pytest.raises(RuntimeError, match='flags differ'): compat.validate_inventory(root, value)


def test_missing_user_database_collation_version_is_not_a_template_exception(existing):
    root, value = existing
    next(row for row in value['databases'] if row['name'] == 'analyst')['version'] = None
    with pytest.raises(RuntimeError, match='version differs'): compat.validate_inventory(root, value)

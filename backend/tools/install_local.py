"""Explicit, idempotent native installation into a fresh private profile."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import sys

from local_services import ROOT, binary, create_services, ensure_running, ensure_databases, grant_runtime, private_json, private_text
from installation import create_installation, load_installation, apply_profile_environment


def executable(value, name):
    found = value or shutil.which(name)
    if not found or not Path(found).is_file() or not os.access(found, os.X_OK):
        raise RuntimeError(f'Required executable {name} is missing; install it explicitly and add it to PATH or pass its installer option')
    return str(Path(found).expanduser().resolve())


def prerequisites(args):
    for name in ('initdb', 'pg_ctl', 'nginx', 'redis-server'):
        binary(name)
    executable(None, 'node')
    import subprocess, re
    version = subprocess.run([binary("pg_ctl"), "--version"], capture_output=True, text=True, timeout=5)
    if version.returncode or not re.search(r"\b(?:1[89]|[2-9][0-9])\.", version.stdout):
        raise RuntimeError("PostgreSQL 18+ executables are required")
    if args.core_only:
        return {}
    from media_services import load_media_config
    saved = load_media_config(optional=True)
    minio = executable(args.minio_binary or (saved or {}).get('binary'), 'minio')
    client = executable(args.mc_binary or (saved or {}).get('client'), 'mc')
    for name in ('ffmpeg', 'ffprobe'):
        binary(name)
    from antivirus_services import binary as av_binary, database_files
    for name in ('clamd', 'clamscan', 'sigtool', 'freshclam'):
        av_binary(name)
    previous = load_installation()
    if args.clamav_database:
        files = database_files(args.clamav_database.resolve())
        if any(path.suffix != '.cvd' for path in files.values()):
            raise RuntimeError('Cached definitions must be three signed official CVD files; CLD input is not trusted')
    elif not args.download_av and not (previous and (Path(previous['data_directory'])/'clamav/definitions').exists()):
        raise RuntimeError('Supply --clamav-database PATH with three signed CVD files, or explicitly choose --download-av')
    return {'minio': minio, 'mc': client}


def setup_media(args, profile, binaries):
    from media_services import create_media_config, provision, MEDIA_FILE
    os.environ['MINIO_BINARY'] = binaries['minio']; os.environ['MINIO_CLIENT_BINARY'] = binaries['mc']
    config = create_media_config()
    expected_endpoint = f'http://127.0.0.1:{profile["ports"]["minio"]}'
    if config['environment']['S3_ENDPOINT_INTERNAL'] != expected_endpoint or config['directory'] != str(Path(profile['data_directory'])/'minio'):
        raise RuntimeError('Saved media configuration belongs to another profile; nothing overwritten')
    provision(config)
    from antivirus_services import prepare, install_databases, exclusive_lock, ensure_running as ensure_av, inspect_database
    root, _, _ = prepare(config)
    if args.clamav_database:
        # Every cached CVD is copied, signature-verified and loaded in this profile.
        from antivirus_services import database_files
        with exclusive_lock(root/'database-update.lock', blocking=True):
            install_databases(root, database_files(args.clamav_database.resolve()), provenance={'kind':'explicit-signed-cache'})
    elif args.download_av:
        from antivirus_services import update
        update(config)
    inspect_database(root)
    ensure_av(config)
    config['environment'].update(MEDIA_CLAMD_SOCKET=str(root/'clamd.sock'), MEDIA_AV_MAX_DB_AGE_SECONDS='604800',
                                 MEDIA_HLS_ENABLED='1', MEDIA_FFMPEG_BINARY=binary('ffmpeg'), MEDIA_FFPROBE_BINARY=binary('ffprobe'))
    private_json(MEDIA_FILE, config)
    return config


def write_connection_guide(settings, profile, media):
    public = profile['public_origin']
    text = ['# Приватные подключения этой установки', '', f'Профиль: {profile["profile"]}', f'Приложение: {public}',
            f'Данные: {profile["data_directory"]}', '', '## PostgreSQL и Redis', '',
            f'Runtime: `{settings["database_url"]}`', f'Миграции: `{settings["migration_database_url"]}`',
            f'Redis: `{settings["redis_url"]}`', '', '## Учётные записи', '',
            'Демонстрационные пароли хранятся отдельно в `demo-credentials.md` и `demo-credentials.json`, если выбран --demo.',
            'Повторный запуск не меняет пароли и роли существующих пользователей. При потере файла восстановите его из своей резервной копии.']
    if media:
        env = media['environment']; admin = json.loads(Path(media['admin_file']).read_text())
        text += ['', '## MinIO', '', f'API: {env["S3_ENDPOINT_INTERNAL"]}', f'Консоль: http://127.0.0.1:{profile["ports"]["minio_console"]}',
                 f'Администратор: `{admin["access_key"]}` / `{admin["secret_key"]}`',
                 f'Приложение: `{env["S3_ACCESS_KEY_ID"]}` / `{env["S3_SECRET_ACCESS_KEY"]}`',
                 f'Карантин: `{env["S3_BUCKET_QUARANTINE"]}`, материалы: `{env["S3_BUCKET_MEDIA"]}`',
                 'AV и HLS включены. Публикация допускается только после проверки файла и антивируса.']
    private_text(ROOT/'.local/connection-credentials.md', '\n'.join(text)+'\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--profile', required=True)
    parser.add_argument('--data-dir', type=Path)
    parser.add_argument('--http-port', type=int, default=8088)
    parser.add_argument('--api-port', type=int, default=3008)
    parser.add_argument('--postgres-port', type=int, default=55542)
    parser.add_argument('--redis-port', type=int, default=56489)
    parser.add_argument('--minio-port', type=int, default=9028)
    parser.add_argument('--minio-console-port', type=int, default=9029)
    parser.add_argument('--model-port', type=int, default=11438)
    parser.add_argument('--minio-binary')
    parser.add_argument('--mc-binary')
    parser.add_argument('--clamav-database', type=Path)
    parser.add_argument('--download-av', action='store_true', help='Explicitly download official signatures, subject to CDN cooldown')
    parser.add_argument('--core-only', action='store_true', help='Diagnostic core-only setup; not the full UAT installation')
    parser.add_argument('--demo', action='store_true', help='Explicitly create private demo credentials and lessons only in an empty profile')
    args = parser.parse_args()
    private = ROOT/'.local'; private.mkdir(exist_ok=True, mode=0o700)
    from antivirus_services import exclusive_lock
    with exclusive_lock(private/'installation.lock', blocking=False):
        binaries = prerequisites(args)
        ports = {'http':args.http_port,'api':args.api_port,'postgres':args.postgres_port,'redis':args.redis_port,
                 'minio':args.minio_port,'minio_console':args.minio_console_port,'model':args.model_port}
        profile = create_installation(args.profile, ports, args.data_dir)
        apply_profile_environment(profile)
        settings = create_services()
        if settings.get('installation_id') != profile['installation_id']:
            raise RuntimeError('Saved services belong to a different installation; restore this profile metadata')
        ensure_running(settings); ensure_databases(settings)
        from doctor import postgres_requirements
        postgres_requirements(settings["migration_database_url"])
        from init_db import initialize
        from upgrade_db import upgrade
        import psycopg
        with psycopg.connect(settings['migration_database_url']) as conn:
            exists = conn.execute("SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='schema_migrations'").fetchone()
        if exists: upgrade(settings['migration_database_url'])
        else: initialize(settings['migration_database_url'])
        grant_runtime(settings)
        media = None if args.core_only else setup_media(args, profile, binaries)
        if args.demo:
            from seed_demo import seed_demo
            seed_demo(settings, profile, ROOT/'.local/demo-credentials.json')
        write_connection_guide(settings, profile, media)
        print(f'Installation ready: {profile["public_origin"]}')
        print('Private connection guide: .local/connection-credentials.md (0600)')
        if args.demo: print('Private demo credentials: .local/demo-credentials.md and .json (0600)')
        print('Start with: uv run --project backend --locked python backend/tools/run_local.py')


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, ValueError) as error:
        raise SystemExit('Installation refused: '+str(error)) from None
    except Exception as error:
        raise SystemExit('Installation failed: '+type(error).__name__+'; inspect private service logs; existing credentials were not reset') from None

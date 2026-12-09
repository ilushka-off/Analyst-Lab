"""Per-installation native profiles; never infer or reuse another install's keys."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import secrets
import socket
import uuid

ROOT = Path(__file__).resolve().parents[2]
FILE = ROOT / '.local/installation.json'


def load_installation():
    if not FILE.exists():
        return None
    if FILE.is_symlink() or FILE.stat().st_mode & 0o077:
        raise RuntimeError('Installation metadata must be a private regular file')
    value = json.loads(FILE.read_text())
    if value.get('kind') != 'native-profile-v1' or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,40}', value.get('profile', '')):
        raise RuntimeError('Invalid installation profile metadata')
    return value


def assert_available(ports):
    for port in ports:
        with socket.socket() as connection:
            try:
                connection.bind(('127.0.0.1', port))
            except OSError:
                raise RuntimeError(f'Port {port} is already occupied; choose separate profile ports') from None


def create_installation(profile, ports, data_directory=None):
    from local_services import private_json
    if not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,40}', profile):
        raise RuntimeError('Profile must use 1–41 lowercase letters, digits, - or _')
    if len(set(ports.values())) != len(ports) or any(type(p) is not int or not 1024 <= p <= 65535 for p in ports.values()):
        raise RuntimeError('Choose distinct unprivileged ports for all profile services')
    previous = load_installation()
    if previous:
        if previous['profile'] != profile or previous['ports'] != ports or (data_directory and Path(previous['data_directory']) != Path(data_directory).expanduser().resolve()):
            raise RuntimeError('Profile already initialized with other paths/ports; existing credentials were not changed')
        return previous
    if (ROOT / '.local/services.json').exists() or (ROOT / '.local/media-services.json').exists():
        raise RuntimeError('Existing private service metadata found; use its current installation or extract a fresh archive')
    assert_available(port for name, port in ports.items() if name != 'model')
    installation_id = uuid.uuid4().hex
    directory = Path(data_directory).expanduser().resolve() if data_directory else Path.home() / 'Library/Application Support/AnalystLab' / installation_id[:12]
    if directory.exists() and any(directory.iterdir()):
        raise RuntimeError('Selected profile data directory is not empty; restore its saved installation metadata')
    if max(len(os.fsencode(str(directory / 'clamav/clamd.sock'))), len(os.fsencode(str(directory / f'postgres/.s.PGSQL.{ports["postgres"]}')))) > 100:
        raise RuntimeError('Data directory is too long for a private Unix socket; choose a shorter --data-dir')
    directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    directory.chmod(0o700)
    value = {'kind': 'native-profile-v1', 'profile': profile, 'installation_id': installation_id,
             'data_directory': str(directory), 'ports': ports,
             'public_origin': f'http://127.0.0.1:{ports["http"]}',
             'customer_model_endpoint': f'http://127.0.0.1:{ports["model"]}'}
    private_json(FILE, value)
    return value


def apply_profile_environment(profile):
    # Explicit profile metadata wins over inherited shell DSNs and S3 credentials.
    # The runner rebuilds all of these values from this install's private files.
    os.environ['ANALYST_DATA_DIR'] = profile['data_directory']
    os.environ['POSTGRES_PORT'] = str(profile['ports']['postgres'])
    os.environ['REDIS_PORT'] = str(profile['ports']['redis'])
    os.environ['MINIO_PORT'] = str(profile['ports']['minio'])
    os.environ['MINIO_CONSOLE_PORT'] = str(profile['ports']['minio_console'])
    os.environ['PUBLIC_ORIGIN'] = profile['public_origin']
    os.environ['NGINX_PORT'] = str(profile['ports']['http'])
    os.environ['API_PORT'] = str(profile['ports']['api'])
    os.environ['CUSTOMER_MODEL_ENDPOINT'] = profile['customer_model_endpoint']
    for key in list(os.environ):
        if key in {'DATABASE_URL', 'MIGRATION_DATABASE_URL', 'REDIS_URL', 'MEDIA_RELAY_TOKEN'} or key.startswith(('S3_', 'MEDIA_')):
            os.environ.pop(key)

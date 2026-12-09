"""Stage job logs reflect real worker outcomes without job identifiers or bytes."""
import json
from pathlib import Path
from types import SimpleNamespace
import threading

import pytest
from app.workers import media


@pytest.mark.parametrize('published', [True, False])
def test_stage_worker_reports_finish_result_without_job_data(monkeypatch, capsys, published):
    monkeypatch.setenv('ANALYST_ENV', 'stage')
    monkeypatch.setenv('ANALYST_TELEMETRY_ENABLED', '1')
    private_asset = 'PRIVATE-ASSET-ID'
    private_key = 'private/user-email@example.test/source.txt'
    content = b'PRIVATE FILE CONTENT'
    job = {'id': 'PRIVATE-JOB-ID', 'asset_id': private_asset, 'lease_token': 'PRIVATE-LEASE',
           'source_kind': 'quarantine', 'upload_key': private_key, 'upload_version': 'PRIVATE-VERSION',
           'expected_size': len(content), 'mime_type': 'text/plain'}
    monkeypatch.setattr(media, '_claim', lambda *_args: job)
    monkeypatch.setattr(media, '_phase', lambda *_args: None)
    monkeypatch.setattr(media, 'antivirus_scan', lambda *_args: SimpleNamespace())
    monkeypatch.setattr(media, '_validate', lambda *_args: (None, 'clean'))
    monkeypatch.setattr(media, '_finish', lambda *_args: published)

    class Lease:
        def __init__(self, *_args, **_kwargs): self.cancelled = threading.Event()
        def __enter__(self): return self
        def __exit__(self, *_args): pass
    monkeypatch.setattr(media, '_Lease', Lease)

    class Store:
        settings = SimpleNamespace(hls_enabled=False)
        deleted = []
        def download(self, _key, _version, path, _expected):
            Path(path).write_bytes(content)
            return len(content)
        def upload_verified(self, *_args): return 'PRIVATE-OUTPUT-VERSION'
        def delete_object(self, key, *, version): self.deleted.append((key, version))
    store = Store()
    assert media.process_next(object(), store, now=123456)
    output = capsys.readouterr().out
    rows = [json.loads(line) for line in output.splitlines()]
    assert [row['event'] for row in rows] == ['worker.job.started', 'worker.job.published' if published else 'worker.job.not_published']
    assert all(row['service'] == 'worker' and row['env'] == 'stage' for row in rows)
    assert rows[-1]['duration_ms'] >= 0
    assert all(set(row) <= {'timestamp', 'event', 'service', 'env', 'level', 'duration_ms'} for row in rows)
    assert all(value not in output for value in (private_asset, private_key, content.decode(), job['id'], job['lease_token']))
    assert bool(store.deleted) is not published  # Failed fencing cleans uploaded versions; logs do not claim publish.


def test_empty_queue_does_not_invent_job_events(monkeypatch, capsys):
    monkeypatch.setenv('ANALYST_ENV', 'stage')
    monkeypatch.setenv('ANALYST_TELEMETRY_ENABLED', '1')
    monkeypatch.setattr(media, '_claim', lambda *_args: None)
    assert media.process_next(object(), object(), now=123456) is False
    assert capsys.readouterr().out == ''


def test_native_and_disabled_telemetry_do_not_add_output(monkeypatch, capsys):
    monkeypatch.delenv('ANALYST_ENV', raising=False)
    monkeypatch.setenv('ANALYST_TELEMETRY_ENABLED', '1')
    media._stage_job_event('worker.job.started')
    monkeypatch.setenv('ANALYST_ENV', 'stage')
    monkeypatch.setenv('ANALYST_TELEMETRY_ENABLED', '0')
    media._stage_job_event('worker.job.started')
    assert capsys.readouterr().out == ''


def test_stage_event_is_closed_and_logging_failure_is_best_effort(monkeypatch, capsys):
    monkeypatch.setenv('ANALYST_ENV', 'stage')
    monkeypatch.setenv('ANALYST_TELEMETRY_ENABLED', '1')
    for value in ('PRIVATE-TOKEN', [], {}, None): media._stage_job_event(value)
    assert capsys.readouterr().out == ''
    from app.core import telemetry
    def unavailable(*_args, **_kwargs): raise OSError('private diagnostic')
    monkeypatch.setattr(telemetry, 'emit', unavailable)
    media._stage_job_event('worker.job.started')
    assert capsys.readouterr().out == ''

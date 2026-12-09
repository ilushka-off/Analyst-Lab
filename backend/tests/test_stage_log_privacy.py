"""Stage log spools expose fixed diagnostics, never raw bodies, SQL or secrets."""
import importlib.util
import json
from pathlib import Path

import pytest

SPEC = importlib.util.spec_from_file_location("stage_entrypoint", Path(__file__).resolve().parents[2] / "configs/stage/entrypoint.py")
stage = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(stage)
CANARY = "A" * 43
TRACE = "ab" * 16


def clean(value, service="api"):
    return json.loads(stage.sanitize(json.dumps(value).encode(), service))


def test_known_http_and_browser_diagnostics_keep_correlation_without_payload():
    value = clean({"event": "browser.fetch", "service": "frontend", "level": "warn", "method": "POST", "path": "/api/learning/works/private-id/submit", "status": 403, "duration_ms": 1.25, "trace_id": TRACE, "body": CANARY, "cookie": CANARY, "authorization": CANARY})
    assert value["event"] == "browser.fetch" and value["service"] == "frontend"
    assert value["path"] == "/api/learning/works/:id/submit"
    assert value["status"] == 403 and value["duration_ms"] == 1.25 and value["trace_id"] == TRACE
    assert CANARY not in json.dumps(value)


def test_unknown_free_form_fields_cannot_store_a_url_safe_secret():
    value = clean({key: CANARY for key in ("event", "service", "method", "error_type", "error_code", "path", "level", "message", "body", "statement", "password")})
    assert CANARY not in json.dumps(value)
    assert value["event"] == "service_output" and value["error_type"] == "OtherError"
    assert value["path"] == "/:unknown"


@pytest.mark.parametrize("value", [{"service": []}, {"path": {}}, {"event": []}, {"error_code": {}}, {"duration_ms": []}, {"level": {}}, [], None, "raw"])
def test_malformed_child_json_cannot_crash_the_capture_runner(value):
    assert clean(value)["env"] == "stage"


def test_postgres_only_retains_sqlstate_duration_and_valid_trace():
    data = ("STAGEPG|2026-12-08 12:00:00|42601|analyst_api trace=" + TRACE + "|ERROR: statement SELECT '" + CANARY + "' password=" + CANARY).encode()
    value = json.loads(stage.sanitize(data, "postgres"))
    assert value["error_code"] == "42601" and value["trace_id"] == TRACE
    assert value["event"] == "postgres_event" and value["level"] == "error"
    assert CANARY not in json.dumps(value)
    duration = json.loads(stage.sanitize(b"STAGEPG|timestamp|00000|arbitrary app|LOG: duration: 12.35 ms statement: SECRET", "postgres"))
    assert duration["event"] == "postgres_duration" and duration["duration_ms"] == 12.35
    assert "SECRET" not in json.dumps(duration)


def test_plain_nginx_errors_signed_queries_and_invalid_utf8_are_not_retained():
    for payload in (("upstream error http://minio:9000/private?X-Amz-Signature=" + CANARY).encode(), b"error \xff\xfe" + CANARY.encode()):
        assert CANARY not in stage.sanitize(payload, "nginx").decode()


def test_worker_retry_and_ready_have_fixed_events_and_do_not_retain_raw_details():
    ready = json.loads(stage.sanitize(b"Lesson media worker ready\n", "worker"))
    assert ready["event"] == "worker.ready" and ready["level"] == "info"
    retry = json.loads(stage.sanitize(b"Media worker retry: OperationalError\n", "worker"))
    assert retry["event"] == "worker.retry" and retry["level"] == "error"
    assert retry["error_type"] == "OperationalError"
    for payload in (("Media worker retry: " + CANARY).encode(), ("Media worker retry: OperationalError: password=" + CANARY).encode()):
        assert CANARY not in stage.sanitize(payload, "worker").decode()


@pytest.mark.parametrize("event", ["worker.job.started", "worker.job.published", "worker.job.not_published"])
def test_actual_worker_job_events_keep_duration_without_file_or_owner_metadata(event):
    value = clean({"event": event, "service": "worker", "level": "info", "duration_ms": 124.5, "asset_id": CANARY, "object_key": CANARY, "file_name": CANARY, "owner_id": CANARY}, "worker")
    assert value["event"] == event and value["duration_ms"] == 124.5
    assert CANARY not in json.dumps(value)

"""One stage identity must reach logs, SDK resources and browser OTLP resources."""
import json
import pytest
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from app.core.telemetry import Telemetry, emit


def test_stage_environment_reaches_real_sdk_logs_and_browser_resource(monkeypatch, capsys):
    monkeypatch.setenv('ANALYST_ENV', 'stage')
    monkeypatch.setenv('OTEL_RESOURCE_ATTRIBUTES', 'deployment.environment.name=foreign,password=PRIVATE')
    sink = InMemorySpanExporter()
    telemetry = Telemetry(enabled=True, exporter=sink)
    telemetry.start()
    try:
        with telemetry.tracer.start_as_current_span('stage-check'):
            emit('http.request', status=200)
        telemetry.provider.force_flush()
        assert sink.get_finished_spans()[0].resource.attributes['deployment.environment.name'] == 'stage'
        assert 'password' not in sink.get_finished_spans()[0].resource.attributes
        record = json.loads(capsys.readouterr().out)
        assert record['env'] == 'stage'
    finally: telemetry.close()
    browser = Telemetry(enabled=False)
    assert browser.enqueue_browser([])
    attributes = browser.browser_queue.get_nowait()['resourceSpans'][0]['resource']['attributes']
    assert {item['key']: item['value']['stringValue'] for item in attributes} == {'service.name': 'frontend', 'deployment.environment.name': 'stage'}


def test_unknown_environment_fails_closed_and_default_local_remains(monkeypatch):
    monkeypatch.setenv('ANALYST_ENV', 'PRIVATE-INVALID')
    with pytest.raises(ValueError, match='ANALYST_ENV must be'): Telemetry(enabled=False)
    monkeypatch.delenv('ANALYST_ENV')
    assert Telemetry(enabled=False).environment == 'local'

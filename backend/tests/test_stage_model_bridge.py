"""Fixed stage relays never forward caller-selected destinations or credentials."""
from contextlib import contextmanager
import http.client
import importlib.util
import json
from pathlib import Path
import threading

import httpx
import pytest

SPEC = importlib.util.spec_from_file_location("stage_model_bridge", Path(__file__).resolve().parents[2] / "configs/stage/model_bridge.py")
bridge = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bridge)


@contextmanager
def running(monkeypatch, mode="gateway", response=None):
    seen, options = [], []
    real_client = httpx.Client
    def upstream(request):
        seen.append(request)
        return response(request) if response else httpx.Response(200, stream=httpx.ByteStream(b'{"models":[]}'))
    def factory(**kwargs):
        options.append(kwargs)
        return real_client(**kwargs, transport=httpx.MockTransport(upstream))
    monkeypatch.setattr(bridge.httpx, "Client", factory)
    server = bridge.Server(("127.0.0.1", 0), mode)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=.01), daemon=True)
    thread.start()
    try:
        yield server, seen, options
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def request(server, method="GET", path="/api/tags", body=None, headers=None):
    client = http.client.HTTPConnection(*server.server_address, timeout=3)
    try:
        client.request(method, path, body=body, headers=headers or {})
        response = client.getresponse()
        return response.status, response.read()
    finally:
        client.close()


@pytest.mark.parametrize("mode,expected", [("loopback", "http://model-gateway:11435/api/chat"), ("gateway", "http://host.docker.internal:11434/api/chat")])
def test_modes_fix_upstream_and_strip_credentials_trace_and_proxy_environment(monkeypatch, mode, expected, capsys):
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
    monkeypatch.setenv("MODEL_UPSTREAM", "http://attacker.invalid")
    payload = json.dumps({"model": "qwen3:4b-instruct", "messages": [{"role": "user", "content": "PRIVATE_PROMPT_CANARY"}]}).encode()
    with running(monkeypatch, mode) as (server, seen, options):
        status, _ = request(server, "POST", "/api/chat", payload, {"Content-Type": "application/json", "Authorization": "Bearer PRIVATE_AUTH_CANARY", "Cookie": "PRIVATE_COOKIE_CANARY", "traceparent": "PRIVATE_TRACE_CANARY", "Host": "attacker.invalid"})
    assert status == 200 and len(seen) == 1
    assert str(seen[0].url) == expected and seen[0].content == payload
    assert not {"authorization", "cookie", "traceparent", "baggage", "forwarded", "x-forwarded-for"} & set(seen[0].headers)
    assert seen[0].headers["host"] != "attacker.invalid"
    assert options[0]["trust_env"] is False and options[0]["follow_redirects"] is False
    captured = capsys.readouterr()
    assert not captured.out and not captured.err


@pytest.mark.parametrize("method,path", [("POST", "/api/pull"), ("GET", "/api/chat"), ("POST", "/api/chat?url=http://attacker.invalid"), ("PUT", "/api/chat"), ("CONNECT", "attacker.invalid:443"), ("GET", "http://attacker.invalid/api/tags")])
def test_unknown_methods_routes_queries_or_absolute_urls_never_reach_upstream(monkeypatch, method, path):
    with running(monkeypatch) as (server, seen, _):
        status, _ = request(server, method, path)
    assert status == 404 and seen == []


def test_ambiguous_length_chunked_oversize_or_non_json_input_is_rejected(monkeypatch):
    with running(monkeypatch) as (server, seen, _):
        for body, headers, expected in ((b"{}", {"Content-Type": "text/plain"}, 415), (b"[]", {"Content-Type": "application/json"}, 400), (b'{"value":NaN}', {"Content-Type": "application/json"}, 400), (None, {"Content-Length": str(bridge.MAX_BODY + 1), "Content-Type": "application/json"}, 413), (b"{}", {"Content-Length": "2", "Transfer-Encoding": "chunked", "Content-Type": "application/json"}, 400)):
            assert request(server, "POST", "/api/chat", body, headers)[0] == expected
        client = http.client.HTTPConnection(*server.server_address, timeout=3)
        try:
            client.putrequest("POST", "/api/chat")
            client.putheader("Content-Type", "application/json")
            client.putheader("Content-Length", "2")
            client.putheader("Content-Length", "2")
            client.endheaders(b"{}")
            assert client.getresponse().status == 400
        finally:
            client.close()
    assert seen == []


@pytest.mark.parametrize("status,extra", [(302, {"Location": "http://attacker.invalid"}), (500, {}), (200, {"Content-Encoding": "gzip"})])
def test_redirect_error_or_encoded_response_is_generic_and_not_followed(monkeypatch, status, extra):
    def upstream(_request):
        return httpx.Response(status, headers=extra, stream=httpx.ByteStream(b"PRIVATE_UPSTREAM_CANARY"))
    with running(monkeypatch, response=upstream) as (server, seen, _):
        code, body = request(server)
    assert code == 502 and b"PRIVATE" not in body and len(seen) == 1


def test_saturated_inference_returns_busy_without_upstream_call(monkeypatch):
    with running(monkeypatch) as (server, seen, _):
        assert server.inference_slots.acquire(False) and server.inference_slots.acquire(False)
        try:
            assert request(server)[0] == 503
        finally:
            server.inference_slots.release(); server.inference_slots.release()
        assert seen == []
        assert request(server)[0] == 200


def test_response_limit_closes_stream_without_forwarding_excess_bytes(monkeypatch):
    def upstream(_request):
        return httpx.Response(200, stream=httpx.ByteStream(b"x" * (bridge.MAX_RESPONSE + 16384)))
    with running(monkeypatch, response=upstream) as (server, _, _):
        client = http.client.HTTPConnection(*server.server_address, timeout=3)
        try:
            client.request("GET", "/api/tags")
            response = client.getresponse()
            assert response.status == 200
            with pytest.raises(http.client.IncompleteRead) as caught:
                response.read()
            assert len(caught.value.partial) <= bridge.MAX_RESPONSE
        finally:
            client.close()

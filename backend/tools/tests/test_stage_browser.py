"""The browser exception must never launch before a strict fixed-origin preflight."""
import importlib.util
import json
from pathlib import Path
import ssl

import pytest

SPEC = importlib.util.spec_from_file_location("stage_browser_cli", Path(__file__).resolve().parents[1] / "stage.py")
stage = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(stage)


def test_unknown_or_modified_origin_refused_before_any_socket(monkeypatch):
    monkeypatch.setattr(stage.socket, "create_connection", lambda *_a, **_kw: pytest.fail("must not connect"))
    altered = dict(stage.ORIGINS, app="https://attacker.invalid")
    with pytest.raises(RuntimeError, match="origins"):
        stage.browser_tls_preflight({"origins": altered, "ports": stage.PORTS})


def test_tls_failure_prevents_any_browser_process_or_profile(monkeypatch, tmp_path):
    monkeypatch.setattr(stage, "DIRECTORY", tmp_path)
    def fail(_data):
        raise ssl.SSLCertVerificationError("certificate verify failed")
    monkeypatch.setattr(stage, "browser_tls_preflight", fail)
    monkeypatch.setattr(stage.subprocess, "Popen", lambda *_a, **_kw: pytest.fail("must not launch"))
    with pytest.raises(ssl.SSLCertVerificationError):
        stage.browser({}, "app")
    assert list(tmp_path.iterdir()) == []


def test_insecure_or_symlink_certificate_file_refused_before_socket(monkeypatch, tmp_path):
    monkeypatch.setattr(stage, "DIRECTORY", tmp_path)
    monkeypatch.setattr(stage.socket, "create_connection", lambda *_a, **_kw: pytest.fail("must not connect"))
    pki = tmp_path / "pki"; pki.mkdir()
    ca = pki / "ca.crt"; ca.write_text("public"); ca.chmod(0o644)
    leaf = pki / "stage.crt"; leaf.write_text("public"); leaf.chmod(0o600)
    data = {"origins": stage.ORIGINS, "ports": stage.PORTS}
    with pytest.raises(RuntimeError, match="Unsafe"):
        stage.browser_tls_preflight(data)
    ca.unlink(); ca.symlink_to(leaf)
    with pytest.raises(RuntimeError, match="Unsafe"):
        stage.browser_tls_preflight(data)


def test_different_served_der_refused_after_strict_sni_handshake(monkeypatch, tmp_path):
    monkeypatch.setattr(stage, "DIRECTORY", tmp_path)
    pki = tmp_path / "pki"; pki.mkdir()
    for name in ("ca.crt", "stage.crt"):
        path = pki / name; path.write_text("public"); path.chmod(0o600)
    monkeypatch.setattr(ssl, "PEM_cert_to_DER_cert", lambda _v: b"expected-leaf")
    class Socket:
        def __enter__(self): return self
        def __exit__(self, *_a): pass
        def getpeercert(self, binary_form): return b"different-leaf"
    class Context:
        def wrap_socket(self, _raw, server_hostname):
            assert self.check_hostname and self.verify_mode == ssl.CERT_REQUIRED
            assert server_hostname == "stage.localhost"
            return Socket()
    monkeypatch.setattr(ssl, "create_default_context", lambda cafile: Context())
    def connect(address, timeout):
        assert address == ("127.0.0.1", 8443) and timeout == 5
        return Socket()
    monkeypatch.setattr(stage.socket, "create_connection", connect)
    with pytest.raises(RuntimeError, match="differs"):
        stage.browser_tls_preflight({"origins": stage.ORIGINS, "ports": stage.PORTS})


def test_invalid_page_refused_before_preflight(monkeypatch):
    monkeypatch.setattr(stage, "browser_tls_preflight", lambda _d: pytest.fail("must not preflight"))
    with pytest.raises(RuntimeError, match="Unknown"):
        stage.browser({}, "https://attacker.invalid")

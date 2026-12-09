"""Fail-closed source pinning for the defensive native package builder."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path

import pytest

RECIPE = Path(__file__).parents[3] / "configs/dependencies/libxml2"
spec = importlib.util.spec_from_file_location("libxml2_source_builder", RECIPE / "build.py")
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


def row(data=b"ordinary source archive"):
    return {"name": "libxml2_2.9.14+dfsg.orig.tar.xz",
            "url": "https://deb.debian.org/debian/pool/main/libx/libxml2/libxml2_2.9.14+dfsg.orig.tar.xz",
            "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def test_committed_vendor_patch_matches_locked_upstream_identity():
    lock = json.loads((RECIPE / "sources.lock.json").read_text())
    patch = RECIPE / lock["vendorPatch"]["path"]
    assert builder.sha256(patch) == lock["vendorPatch"]["sha256"]
    assert patch.read_text().startswith("From " + lock["vendorPatch"]["upstreamCommit"] + " ")
    assert all(value["packageVersion"] == value["sourceVersion"] + "+analyst1"
               for value in lock["suites"].values())


@pytest.mark.parametrize("change", [
    {"name": "../source.tar.xz"},
    {"url": "https://unreviewed.invalid/libxml2_2.9.14+dfsg.orig.tar.xz"},
    {"bytes": 4 * 1024 * 1024 + 1},
])
def test_unreviewed_source_location_or_budget_refused_before_network(tmp_path, monkeypatch, change):
    def network_must_not_run(*args, **kwargs):
        raise AssertionError("Rejected source reached the network")
    monkeypatch.setattr(builder.urllib.request, "urlopen", network_must_not_run)
    with pytest.raises(RuntimeError):
        builder.checked_download(row() | change, tmp_path)
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("delivered", [b"ordinary source archivf", b"ordinary source archive extra"])
def test_changed_or_oversized_download_never_becomes_build_input(tmp_path, monkeypatch, delivered):
    monkeypatch.setattr(builder.urllib.request, "urlopen", lambda *a, **k: io.BytesIO(delivered))
    with pytest.raises(RuntimeError, match="Pinned source size/SHA-256 differs"):
        builder.checked_download(row(), tmp_path)
    assert not list(tmp_path.iterdir())


def test_only_exact_pinned_source_is_written(tmp_path, monkeypatch):
    data = b"ordinary source archive"
    monkeypatch.setattr(builder.urllib.request, "urlopen", lambda *a, **k: io.BytesIO(data))
    output = builder.checked_download(row(data), tmp_path)
    assert output.parent == tmp_path and output.read_bytes() == data

"""Public-only XLSX exclusion must reject before any XML consumer is imported."""
from types import SimpleNamespace
import pytest
from app.core.http import APIError
from app.services import catalog_imports, catalog_uploads


def request(profile, *, method="GET", kind="xlsx"):
    return SimpleNamespace(method=method, query_params={"format": kind},
        app=SimpleNamespace(state=SimpleNamespace(settings=SimpleNamespace(deployment_profile=profile))))


def service():
    value = object.__new__(catalog_imports.CatalogImportsService)
    value.admin = lambda _request: None
    return value


def test_public_upload_is_refused_before_decoder_or_xml_parser(monkeypatch):
    # Deliberately not a file: the profile guard must run before decoding.
    monkeypatch.setattr(catalog_imports, "read_json", lambda *a, **k: {"format": "xlsx", "content": "ordinary-input"})
    touched = []
    monkeypatch.setattr(catalog_uploads, "parse_catalog_upload", lambda *_: touched.append("parser"))
    with pytest.raises(APIError) as error:
        service().parse(request("public", method="POST"))
    assert error.value.status == 503
    assert error.value.details == {"code": "FEATURE_DISABLED", "feature": "xlsx"}
    assert touched == []


def test_public_xlsx_template_is_refused_before_openpyxl(monkeypatch):
    touched = []
    monkeypatch.setattr(catalog_uploads, "template_bytes", lambda *_: touched.append("openpyxl"))
    with pytest.raises(APIError) as error:
        service().template(request("public"))
    assert error.value.status == 503
    assert touched == []


@pytest.mark.parametrize("profile", ["full", "pilot"])
def test_private_xlsx_route_policy_is_preserved(profile):
    catalog_imports.ensure_upload_enabled(request(profile), "xlsx")


@pytest.mark.parametrize("kind", ["json", "csv"])
def test_public_json_and_csv_templates_and_package_roundtrip(kind):
    catalog_imports.ensure_upload_enabled(request("public", kind=kind), kind)
    name, media, content = catalog_uploads.template_bytes(kind)
    import base64
    parsed = catalog_uploads.parse_catalog_upload({"format": kind, "content": base64.b64encode(content).decode()})
    assert parsed == catalog_uploads.example_package()
    assert name.endswith("." + kind)
    assert media

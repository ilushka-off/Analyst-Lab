"""Public API ordinary compatibility and native C++ exclusion checks."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import sysconfig

from native_cpp import audit_cpp, strip_cpp, require


def strip_protobuf_extensions():
    require(os.environ.get("ANALYST_PUBLIC_IMAGE") == "1" and os.environ.get("PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION") == "python",
            "Public protobuf exclusion requires the explicit public Python backend")
    site = Path(sysconfig.get_paths()["purelib"])
    removed = []
    for relative in ("google/_upb", "google/protobuf/pyext"):
        directory = site / relative
        if directory.exists():
            require(not directory.is_symlink(), "Unexpected protobuf extension directory")
            for path in sorted(directory.glob("*.so")):
                require(path.is_file() and not path.is_symlink(), "Unexpected protobuf extension entry")
                removed.append({"path": str(path), "sha256": hashlib.sha256(path.read_bytes()).hexdigest()})
                path.unlink()
    return removed


def ordinary_smoke():
    require(os.environ.get("ANALYST_PUBLIC_IMAGE") == "1", "Only the public API image uses this check")
    require(os.environ.get("PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION") == "python", "The public protobuf backend must remain Python")
    from google.protobuf.internal import api_implementation
    require(api_implementation.Type() == "python", "A native protobuf backend was selected")
    for name in ("google._upb._message", "google.protobuf.pyext._message"):
        try:
            available = importlib.util.find_spec(name)
        except ModuleNotFoundError:
            available = None
        require(available is None, "A native protobuf extension remains")
    from google.protobuf.timestamp_pb2 import Timestamp
    timestamp = Timestamp(seconds=1735689600, nanos=123000000)
    timestamp_bytes = timestamp.SerializeToString()
    require(Timestamp.FromString(timestamp_bytes) == timestamp, "Ordinary protobuf roundtrip differs")
    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    message = ExportTraceServiceRequest()
    span = message.resource_spans.add().scope_spans.add().spans.add()
    span.name = "Учебная проверка API"
    span.trace_id = b"\x01" * 16; span.span_id = b"\x02" * 8
    encoded = message.SerializeToString()
    require(ExportTraceServiceRequest.FromString(encoded) == message, "Ordinary OTLP roundtrip differs")
    require(OTLPSpanExporter.__name__ == "OTLPSpanExporter", "OTLP exporter import failed")
    from pydantic import BaseModel
    class Sample(BaseModel):
        title: str
        count: int
    sample = Sample(title="Заказ", count=3)
    require(Sample.model_validate_json(sample.model_dump_json()) == sample, "Pydantic/Rust validation differs")
    import psycopg
    require(psycopg.pq.version() > 0, "The native PostgreSQL client failed to load")
    import app.main
    from app.core.config import Settings
    import asyncio
    import httpx
    # ASGITransport deliberately does not start the database/media lifespan.
    # These real public HTTP boundaries must work before touching a database.
    async def api_boundaries():
        settings = Settings(database_url="postgresql://unused:unused@127.0.0.1:9/unused", redis_url="redis://127.0.0.1:9/0",
                            deployment_profile="public", registration_enabled=False, public_origin="https://analyst-lab.ru")
        app = app_module.create_app(settings)
        from app.api.v1.accounts import get_service
        from app.services.accounts import AccountService
        # The production dependency opens a database before dispatch. Override
        # only that provider; these three service branches must not use a repository.
        app.dependency_overrides[get_service] = lambda: AccountService(None)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=settings.public_origin) as client:
            configuration = await client.get("/api/account/config")
            require(configuration.status_code == 200 and configuration.json()["deploymentProfile"] == "public"
                    and configuration.json()["registrationEnabled"] is False, "Public API configuration differs")
            registration = await client.post("/api/account/register", json={}, headers={"Origin": settings.public_origin})
            require(registration.status_code == 403 and registration.json().get("code") == "REGISTRATION_DISABLED", "Public registration is not closed")
            rejected = await client.post("/api/account/login", json={}, headers={"Origin": "https://other.invalid"})
            require(rejected.status_code == 403, "Foreign Origin was not rejected before account processing")
            require(not hasattr(app.state, "database"), "An ordinary boundary smoke unexpectedly opened database resources")
        return True
    app_module = app.main
    boundaries = asyncio.run(api_boundaries())
    maps = Path("/proc/self/maps").read_text()
    require("libstdc++" not in maps, "A C++ runtime was loaded by ordinary API imports")
    return {"protobufImplementation": api_implementation.Type(), "protobufRoundtripBytes": len(timestamp_bytes),
            "otlpRoundtripBytes": len(encoded), "pydanticValidation": True, "psycopgImport": True,
            "applicationImport": True, "publicHttpBoundaries": boundaries, "inProcessDatabaseDependencyStub": True, "databaseLifespanStarted": False, "nativeCppMapped": False, "libgccRetained": "libgcc_s" in maps,
            "externalRequestsPerformed": False}


def verify_api():
    result = audit_cpp()
    result.update(scope="public-api-native-cpp-exclusion-and-ordinary-smoke", ordinarySmoke=ordinary_smoke())
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--strip", action="store_true")
    parser.add_argument("--smoke-only", action="store_true", help="Run ordinary API imports/serialization as the unprivileged runtime user")
    arguments = parser.parse_args()
    require(not (arguments.strip and arguments.smoke_only), "Strip and smoke-only modes cannot be combined")
    if arguments.smoke_only:
        print(json.dumps({"schemaVersion": 1, "scope": "public-api-ordinary-smoke", "accepted": True,
                          "ordinarySmoke": ordinary_smoke(), "effectiveUid": os.geteuid(), "cppFilesystemAuditPerformed": False}, sort_keys=True))
        raise SystemExit(0)
    removed = strip_protobuf_extensions() if arguments.strip else []
    native = strip_cpp() if arguments.strip else None
    result = verify_api()
    if native is not None:
        result.update(removedProtobufExtensions=removed, removedNativeFiles=native["removedNativeFiles"], packageMetadataPreserved=True)
    print(json.dumps(result, sort_keys=True))

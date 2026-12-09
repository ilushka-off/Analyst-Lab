"""Independent dependency/ownership checks for the backend's requested layers."""
import ast
from pathlib import Path
import re

APP = Path(__file__).resolve().parents[1] / "app"
SQL = re.compile(r"^\s*(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|WITH\s+\w+\s+AS)\b", re.I)


def tree(path):
    return ast.parse(path.read_text(), filename=str(path))


def sql_constants(path):
    return [node.value for node in ast.walk(tree(path))
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and SQL.match(node.value)]


def test_query_ownership_is_in_repositories_not_api_services_workers_or_storage():
    checked = 0
    for package in ("api", "services", "workers", "storages"):
        for path in (APP / package).rglob("*.py"):
            assert not sql_constants(path), "Raw SQL leaked into " + str(path.relative_to(APP))
            checked += 1
    assert checked >= 15
    for name in ("accounts", "learning", "interviews", "live", "media"):
        path = APP / "db/repositories" / (name + ".py")
        assert sql_constants(path), name + " must own actual persistence queries"
        classes = [node for node in tree(path).body if isinstance(node, ast.ClassDef)]
        assert classes and sum(isinstance(node, ast.FunctionDef) for node in classes[0].body) >= 3
    base = tree(APP / "db/repositories/base.py")
    assert not any(isinstance(node, ast.FunctionDef) and node.name == "__getattr__" for node in ast.walk(base)), "A generic SQL passthrough is not a named repository"


def test_routes_have_request_scoped_services_and_main_uses_one_api_aggregator():
    modules = ("accounts", "learning", "interviews", "live", "media", "labs")
    for name in modules:
        parsed = tree(APP / "api/v1" / (name + ".py"))
        routes = [node for node in parsed.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
                  and any(isinstance(decorator, ast.Call) and isinstance(decorator.func, ast.Attribute)
                          and isinstance(decorator.func.value, ast.Name) and decorator.func.value.id == "router"
                          for decorator in node.decorator_list)]
        assert routes, name
        for route in routes:
            assert any(isinstance(default, ast.Call) and isinstance(default.func, ast.Name) and default.func.id == "Depends"
                       for default in route.args.defaults), name + ":" + route.name
    main = tree(APP / "main.py")
    assert any(isinstance(node, ast.ImportFrom) and node.module == "api.router"
               and any(item.name == "build_api_router" for item in node.names) for node in ast.walk(main))
    assert not any(isinstance(node, ast.ImportFrom) and node.module in {"accounts.router", "learning.router", "interviews.router", "live.router", "media.router"}
                   for node in ast.walk(main)), "Main must compose canonical API modules"
    aggregator = (APP / "api/router.py").read_text()
    for name in modules:
        assert ".v1." + name in aggregator


def test_models_schemas_and_storage_are_real_contracts_and_adapter():
    models = tree(APP / "db/models/rows.py")
    typed = [node for node in models.body if isinstance(node, ast.ClassDef)
             and any(isinstance(base, ast.Name) and base.id == "TypedDict" for base in node.bases)]
    assert len(typed) >= 3
    for row in typed:
        assert len([node for node in row.body if isinstance(node, ast.AnnAssign)]) >= 5
    schemas = []
    for path in (APP / "schemas").glob("*.py"):
        schemas += [node for node in tree(path).body if isinstance(node, ast.ClassDef)
                    and any(isinstance(base, ast.Name) and base.id == "BaseModel" for base in node.bases)]
    assert len(schemas) >= 5
    storage = tree(APP / "storages/s3.py")
    adapter = next(node for node in storage.body if isinstance(node, ast.ClassDef) and node.name == "S3MediaStore")
    methods = {node.name for node in adapter.body if isinstance(node, ast.FunctionDef)}
    assert {"create_post", "head", "download", "upload_verified", "internal_redirect"} <= methods
    assert any(isinstance(node, ast.Import) and any(item.name == "boto3" for item in node.names) for node in ast.walk(adapter))


def test_media_compatibility_preserves_canonical_identity_without_duplicate_runtime():
    import app.media.router as old_router
    import app.api.v1.media as api
    import app.media.worker as old_worker
    import app.workers.media as worker
    import app.media.storage as old_storage
    import app.storages.s3 as storage
    assert old_router is api and old_worker is worker and old_storage is storage

"""Composition root for version-one API modules and compatible public paths."""
from fastapi import APIRouter
from .v1.accounts import router as accounts
from .v1.learning import router as learning
from .v1.interviews import router as interviews
from .v1.live import router as live
from .v1.labs import router as labs
from .v1.customer import router as customer
from .v1.telemetry import router as telemetry
from .v1.catalog_imports import router as catalog_imports


def build_api_router():
    from .v1.media import router as media
    router = APIRouter()
    for module in (accounts,learning,interviews,live,media,labs,customer,telemetry,catalog_imports):
        router.include_router(module)
    return router

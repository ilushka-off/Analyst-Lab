"""Thin HTTP routes with request-scoped service and repository dependencies."""
from fastapi import APIRouter, Depends, Request
from app.db.session import get_db
from app.db.repositories.learning import LearningRepository
from app.services.learning import LearningService

router = APIRouter(prefix="/api/learning", tags=["learning"])


def get_service(request: Request):
    with get_db(request) as database:
        yield LearningService(LearningRepository(database))


@router.api_route("", methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])
@router.api_route("/{path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])
def learning_api(request: Request, path: str = "", service: LearningService = Depends(get_service)):
    return service.handle(request, path)

"""Catalogue routes and admin visibility scoped to one selected laboratory."""
from fastapi import APIRouter, Depends, Request

from app.db.repositories.interviews import InterviewRepository
from app.db.session import get_db
from app.services.labs import LabCatalogService

router = APIRouter(prefix="/api/labs", tags=["labs"])
METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]


def get_service(request: Request):
    with get_db(request) as database:
        yield LabCatalogService(InterviewRepository(database))


@router.api_route("/{lab}/exercises/{exercise_id}/visibility", methods=METHODS)
def visibility(request: Request, lab: str, exercise_id: str,
               service: LabCatalogService = Depends(get_service)):
    return service.visibility(request, lab, exercise_id)


@router.api_route("/{lab}/exercises", methods=METHODS)
@router.api_route("/{lab}/exercises/{exercise_id}", methods=METHODS)
def exercises(request: Request, lab: str, exercise_id: str | None = None,
              service: LabCatalogService = Depends(get_service)):
    return service.handle(request, lab, exercise_id)

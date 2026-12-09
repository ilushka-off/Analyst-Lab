"""Thin HTTP routes with request-scoped service and repository dependencies."""
from fastapi import APIRouter, Depends, Request
from app.db.session import get_db
from app.db.repositories.accounts import AccountsRepository
from app.services.accounts import AccountService

router = APIRouter(prefix="/api/account", tags=["accounts"])


def get_service(request: Request):
    with get_db(request) as database:
        yield AccountService(AccountsRepository(database))


@router.api_route("", methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])
@router.api_route("/{path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])
def account_api(request: Request, path: str = "", service: AccountService = Depends(get_service)):
    return service.handle(request, path)

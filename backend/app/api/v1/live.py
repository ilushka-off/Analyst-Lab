from fastapi import APIRouter, Depends, Request
from app.db.session import get_db
from app.db.repositories.live import LiveRepository
from app.services.live import LiveService

router = APIRouter(prefix='/api/live/rooms', tags=['live'])
METHODS = ['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']

def service_dependency(request: Request):
    with get_db(request) as database:
        yield LiveService(LiveRepository(database))

@router.api_route('', methods=METHODS)
@router.api_route('/{path:path}', methods=METHODS)
def endpoint(request: Request, path: str = '', service: LiveService = Depends(service_dependency)):
    return service.handle(request)

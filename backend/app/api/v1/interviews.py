from fastapi import APIRouter, Depends, Request
from app.db.session import get_db
from app.db.repositories.interviews import InterviewRepository
from app.services.interviews import InterviewService

router = APIRouter(prefix='/api/interviews', tags=['interviews'])
METHODS = ['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']

def service_dependency(request: Request):
    with get_db(request) as database:
        yield InterviewService(InterviewRepository(database))

@router.api_route('', methods=METHODS)
@router.api_route('/{path:path}', methods=METHODS)
def endpoint(request: Request, path: str = '', service: InterviewService = Depends(service_dependency)):
    return service.handle(request)

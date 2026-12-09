"""Thin HTTP routes with a request-scoped media service/repository dependency."""
from fastapi import APIRouter,Depends,Request
from pydantic import ValidationError

from app.db.session import get_db
from app.db.repositories.media import MediaRepository
from app.schemas.media import UploadRequest
from app.services.media import MediaService,asset_view,content_disposition,identifier,lesson_access,upload_input
from app.core.http import APIError,read_json,same_origin

router=APIRouter(prefix="/api/media",tags=["media"])


def service_dependency(request:Request):
    with get_db(request) as database:
        yield MediaService(MediaRepository(database),getattr(request.app.state,"media_store",None))


@router.get("/lessons/{lesson_id}")
def list_assets(request:Request,lesson_id:str,service:MediaService=Depends(service_dependency)):
    return service.list_assets(request,lesson_id)


@router.post("/uploads")
def create_upload(request:Request,service:MediaService=Depends(service_dependency)):
    same_origin(request)
    value=read_json(request,allowed=["lessonId","name","size","mimeType"],max_bytes=8192)
    try:
        value=UploadRequest.model_validate(value).model_dump()
    except ValidationError:
        raise APIError(400,"Укажите урок, имя, размер и тип файла.") from None
    return service.create_upload(request,value)


@router.post("/uploads/{asset_id}/complete")
def complete_upload(request:Request,asset_id:str,service:MediaService=Depends(service_dependency)):
    same_origin(request)
    read_json(request,allowed=[],max_bytes=1024)
    return service.complete_upload(request,asset_id)


@router.delete("/{asset_id}")
def delete_asset(request:Request,asset_id:str,service:MediaService=Depends(service_dependency)):
    return service.delete_asset(request,asset_id)


@router.api_route("/{asset_id}/content",methods=["GET","HEAD"])
def content(request:Request,asset_id:str,service:MediaService=Depends(service_dependency)):
    return service.content(request,asset_id)


@router.api_route("/{asset_id}/hls/{path:path}",methods=["GET","HEAD"])
def hls_content(request:Request,asset_id:str,path:str,service:MediaService=Depends(service_dependency)):
    return service.hls_content(request,asset_id,path)

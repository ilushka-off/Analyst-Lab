from fastapi import APIRouter,Depends,Request
from app.db.session import get_db
from app.services.catalog_imports import CatalogImportsService

router=APIRouter(prefix='/api/catalog',tags=['catalog'])
METHODS=['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']
def service(request:Request):
    with get_db(request)as db:yield CatalogImportsService(db)
@router.api_route('',methods=METHODS)
def metadata(request:Request,s:CatalogImportsService=Depends(service)):return s.metadata(request)
@router.api_route('/imports/validate',methods=METHODS)
def validate(request:Request,s:CatalogImportsService=Depends(service)):return s.validate(request)
@router.api_route('/imports/template',methods=METHODS)
def template(request:Request,s:CatalogImportsService=Depends(service)):return s.template(request)
@router.api_route('/imports',methods=METHODS)
def collection(request:Request,s:CatalogImportsService=Depends(service)):return s.collection(request)
@router.api_route('/imports/{package_id}',methods=METHODS)
def archive(request:Request,package_id:str,s:CatalogImportsService=Depends(service)):return s.archive(request,package_id)

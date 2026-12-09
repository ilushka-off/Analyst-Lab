"""Local customer roleplay endpoint; generation never receives a room capability."""
from fastapi import APIRouter, Depends, Request

from app.services.customer import CustomerConversationService

router = APIRouter(prefix="/api/labs/customer", tags=["customer"])


def get_service():
    return CustomerConversationService()


@router.post("/conversation")
async def conversation(request: Request, service: CustomerConversationService = Depends(get_service)):
    return await service.handle(request)

from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, ConfigDict
from .interviews import PresenceView


class LiveRoomView(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str
    lab: Literal['er','sql','api']
    role: Literal['candidate','observer']
    taskPayload: dict[str, Any]
    revision: int
    createdAt: int
    expiresAt: int
    updatedAt: int
    serverNow: int
    presence: PresenceView
    state: dict[str, Any] | None = None


def room_view(value):
    return LiveRoomView.model_validate(value).model_dump(exclude_unset=True)

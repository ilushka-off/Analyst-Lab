"""Explicit public DTOs separate candidate data from closed staff assessment."""
from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, ConfigDict


class PresenceView(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    candidateAt: int | None
    observerAt: int | None


class HistoryEntryView(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str
    stageId: str
    attempt: int
    reason: str
    createdAt: int


class CandidateSessionView(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str
    role: Literal['candidate','observer']
    revision: int
    config: dict[str, Any]
    createdAt: int
    updatedAt: int
    expiresAt: int | None
    reportExpiresAt: int | None
    serverNow: int
    expired: bool
    readOnly: bool
    presence: PresenceView
    review: dict[str, Any] | None = None
    accountBound: bool | None = None
    accountUserId: str | None = None
    state: dict[str, Any] | None = None
    history: list[HistoryEntryView] | None = None


class ObserverSessionView(CandidateSessionView):
    assessment: dict[str, Any] | None = None
    rubrics: dict[str, Any] | None = None
    materials: dict[str, Any] | None = None


def session_view(value, role):
    schema = ObserverSessionView if role == 'observer' else CandidateSessionView
    return schema.model_validate(value).model_dump(exclude_unset=True)

"""Candidate-safe catalogue DTOs; closed assessment fields are never serialized."""
from __future__ import annotations

from pydantic import BaseModel, ConfigDict


class PublicMaterial(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    id: str | None = None
    title: str
    source: str
    format: str | None = None


class PublicExercise(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    id: str
    lab: str
    domainId: str
    title: str
    description: str
    minutes: int
    level: str
    starter: str
    format: str
    checklist: list[str]
    changeRequest: str
    reviewMaterials: list[PublicMaterial] | None = None
    caseMaterials: list[PublicMaterial] | None = None
    customerIntroduction: str | None = None


def public_exercise(value):
    return PublicExercise.model_validate(value).model_dump(exclude_unset=True)

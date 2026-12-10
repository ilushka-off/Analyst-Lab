"""Validated account values after legacy-compatible error normalization."""
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field


class PublicAccountSchema(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    id: str
    email: str
    name: str
    role: Literal["student", "teacher", "interviewer", "admin"]


class RegistrationSchema(BaseModel):
    model_config = ConfigDict(strict=True)
    email: str
    name: str
    password: str = Field(repr=False)


class LoginSchema(BaseModel):
    model_config = ConfigDict(strict=True)
    email: str
    password: str = Field(repr=False)


class AccountRoleSchema(BaseModel):
    role: Literal["student", "teacher", "interviewer", "admin"]

"""Persisted learning structure rows; integer flags retain the legacy DB style."""
from typing import NotRequired, TypedDict


class CourseRow(TypedDict):
    id: str
    owner_id: str
    title: str
    description: str
    published: int
    archived: int
    created_at: int
    updated_at: int
    owner_name: NotRequired[str]


class TopicRow(TypedDict):
    id: str
    course_id: str
    title: str
    position: int
    created_at: int
    updated_at: int


class GroupRow(TypedDict):
    id: str
    owner_id: str
    name: str
    description: str
    archived: int
    created_at: int
    updated_at: int
    owner_name: NotRequired[str]

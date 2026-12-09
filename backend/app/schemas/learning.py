"""Normalised lesson schemas; HTTP validation keeps established 400 messages."""
from pydantic import BaseModel, ConfigDict


class HomeworkSchema(BaseModel):
    model_config = ConfigDict(strict=True)
    id: str
    title: str
    description: str
    lab: str
    domainId: str
    level: str
    minutes: int
    exerciseId: str | None = None


class LessonInputSchema(BaseModel):
    model_config = ConfigDict(strict=True)
    title: str
    body: str
    videoUrl: str
    published: bool
    homework: list[HomeworkSchema]
    topicId: str | None = None


class CourseInputSchema(BaseModel):
    model_config = ConfigDict(strict=True)
    title: str
    description: str
    published: bool
    archived: bool = False


class TopicInputSchema(BaseModel):
    model_config = ConfigDict(strict=True)
    courseId: str
    title: str
    position: int


class GroupInputSchema(BaseModel):
    model_config = ConfigDict(strict=True)
    name: str
    description: str
    archived: bool = False


class GroupMembershipSchema(BaseModel):
    model_config = ConfigDict(strict=True)
    email: str
    active: bool


class GroupActivationSchema(BaseModel):
    model_config = ConfigDict(strict=True)
    active: bool

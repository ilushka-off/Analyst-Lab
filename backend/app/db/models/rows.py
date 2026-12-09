from typing import NotRequired, TypedDict


class AccountRow(TypedDict):
    id: str
    email: str
    name: str
    role: str
    password_hash: str
    auth_version: int
    created_at: int
    updated_at: int


class LessonRow(TypedDict):
    id: str
    owner_id: str
    title: str
    body: str
    video_url: str
    published: int
    created_at: int
    updated_at: int
    last_mutation_id: str
    owner_name: NotRequired[str]
    topic_id: str | None
    course_id: NotRequired[str | None]


class InterviewRow(TypedDict):
    id: str
    config_json: str
    state_json: str
    assessment_json: str
    mutation_log_json: str
    revision: int
    owner_user_id: str | None
    teacher_user_id: str | None
    homework_id: str | None
    candidate_hash: str
    observer_hash: str
    created_at: int
    updated_at: int
    expires_at: int
    report_expires_at: int

"""PostgreSQL media row contracts; SQL and locks live in the repository."""
from typing import NotRequired,TypedDict


class MediaAssetRow(TypedDict):
    id:str
    lesson_id:str
    owner_id:str
    name:str
    kind:str
    mime_type:str
    status:str
    expected_size:int
    upload_key:str
    upload_version:str|None
    object_key:str|None
    object_version:str|None
    verified_size:int|None
    sha256:str|None
    scan_status:str
    hls_generation:str|None
    processing_phase:str|None
    deleted_at:int|None


class MediaRenditionRow(TypedDict):
    asset_id:str
    generation:str
    path:str
    mime_type:str
    object_key:str
    object_version:str
    size:int
    sha256:str


class MediaJobRow(TypedDict):
    id:str
    asset_id:str
    status:str
    attempts:int
    scan_retries:int
    source_kind:str
    run_after:int
    lease_token:str|None
    lease_until:int|None
    upload_key:NotRequired[str]
    upload_version:NotRequired[str|None]

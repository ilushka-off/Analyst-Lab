"""Validated upload transport contract; file semantics belong to MediaService."""
from pydantic import BaseModel, ConfigDict, StrictInt, StrictStr


class UploadRequest(BaseModel):
    model_config=ConfigDict(extra="forbid")
    lessonId: StrictStr
    name: StrictStr
    size: StrictInt
    mimeType: StrictStr=""

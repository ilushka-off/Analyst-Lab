from __future__ import annotations

from dataclasses import dataclass, field
import os
import re
import shutil
from urllib.parse import urlsplit

MAX_DOCUMENT_BYTES = 25 * 1024 * 1024
MAX_VIDEO_BYTES = 200 * 1024 * 1024
MAX_LESSON_FILES = 50
ALLOWED_TYPES = {
    ".pdf": ("application/pdf", "document"),
    ".txt": ("text/plain", "document"),
    ".md": ("text/markdown", "document"),
    ".mp4": ("video/mp4", "video"),
    ".webm": ("video/webm", "video"),
}


@dataclass(frozen=True)
class MediaSettings:
    enabled: bool = False
    endpoint_internal: str = "http://127.0.0.1:9000"
    endpoint_public: str = "http://localhost:9000"
    access_key: str = field(default="", repr=False)
    secret_key: str = field(default="", repr=False)
    relay_token: str = field(default="", repr=False)
    region: str = "us-east-1"
    bucket_quarantine: str = "analyst-quarantine"
    bucket_media: str = "analyst-media"
    ffprobe_binary: str = ""
    clamscan_binary: str = ""
    clamd_socket: str = ""
    clamd_host: str = ""
    clamd_port: int = 3310
    av_max_db_age_seconds: int = 604800
    ffmpeg_binary: str = ""
    hls_enabled: bool = True

    def __post_init__(self):
        for endpoint in (self.endpoint_internal, self.endpoint_public):
            parsed = urlsplit(endpoint)
            if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password or parsed.path not in {"", "/"} or parsed.query or parsed.fragment:
                raise ValueError("Invalid S3 endpoint")
            parsed.port
        for bucket in (self.bucket_quarantine, self.bucket_media):
            if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", bucket):
                raise ValueError("Invalid media bucket")
        if self.bucket_quarantine == self.bucket_media:
            raise ValueError("Media and quarantine buckets must differ")
        if self.enabled and (not self.access_key or not self.secret_key):
            raise ValueError("S3 application credentials are required")
        if self.enabled and not re.fullmatch(r"[A-Za-z0-9_-]{43}", self.relay_token):
            raise ValueError("A private media relay token is required")
        if not 1<=self.clamd_port<=65535 or not 3600<=self.av_max_db_age_seconds<=30*86400:
            raise ValueError("Invalid antivirus configuration")

    @classmethod
    def from_env(cls):
        return cls(
            enabled=os.environ.get("MEDIA_ENABLED", "0") == "1",
            endpoint_internal=os.environ.get("S3_ENDPOINT_INTERNAL", "http://127.0.0.1:9000").rstrip("/"),
            endpoint_public=os.environ.get("S3_UPLOAD_ENDPOINT_PUBLIC", "http://localhost:9000").rstrip("/"),
            access_key=os.environ.get("S3_ACCESS_KEY_ID", ""),
            secret_key=os.environ.get("S3_SECRET_ACCESS_KEY", ""),
            relay_token=os.environ.get("MEDIA_RELAY_TOKEN", ""),
            region=os.environ.get("S3_REGION", "us-east-1"),
            bucket_quarantine=os.environ.get("S3_BUCKET_QUARANTINE", "analyst-quarantine"),
            bucket_media=os.environ.get("S3_BUCKET_MEDIA", "analyst-media"),
            ffprobe_binary=os.environ.get("MEDIA_FFPROBE_BINARY") or shutil.which("ffprobe") or "",
            clamscan_binary=os.environ.get("MEDIA_CLAMSCAN_BINARY", ""),
            clamd_socket=os.environ.get("MEDIA_CLAMD_SOCKET", ""),
            clamd_host=os.environ.get("MEDIA_CLAMD_HOST", ""),
            clamd_port=int(os.environ.get("MEDIA_CLAMD_PORT", "3310")),
            av_max_db_age_seconds=int(os.environ.get("MEDIA_AV_MAX_DB_AGE_SECONDS", "604800")),
            ffmpeg_binary=os.environ.get("MEDIA_FFMPEG_BINARY") or shutil.which("ffmpeg") or "",
            hls_enabled=os.environ.get("MEDIA_HLS_ENABLED", "1")=="1",
        )


def limits():
    return {"maxDocumentBytes": MAX_DOCUMENT_BYTES, "maxVideoBytes": MAX_VIDEO_BYTES,
            "maxLessonFiles": MAX_LESSON_FILES, "allowedTypes": [value[0] for value in ALLOWED_TYPES.values()]}

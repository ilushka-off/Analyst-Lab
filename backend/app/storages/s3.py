"""The only S3 adapter. Read signatures are never returned to the browser."""
from __future__ import annotations

from pathlib import Path
import time
from urllib.parse import urlsplit

from app.media.config import MediaSettings


class StorageError(Exception):
    def __init__(self, code="unavailable"):
        super().__init__(code)
        self.code = code


class S3MediaStore:
    def __init__(self, settings: MediaSettings):
        import boto3
        from botocore.config import Config
        self.settings = settings
        config = Config(signature_version="s3v4", s3={"addressing_style": "path"},
                        connect_timeout=3, read_timeout=15, retries={"max_attempts": 2},
                        request_checksum_calculation="when_required", response_checksum_validation="when_required")
        values = {"aws_access_key_id": settings.access_key, "aws_secret_access_key": settings.secret_key,
                  "region_name": settings.region, "config": config}
        self.client = boto3.client("s3", endpoint_url=settings.endpoint_internal, **values)
        self.public_client = boto3.client("s3", endpoint_url=settings.endpoint_public, **values)

    def close(self):
        self.client.close()
        self.public_client.close()

    @staticmethod
    def _error(error):
        code = getattr(error, "response", {}).get("Error", {}).get("Code", "unavailable")
        return StorageError("missing" if code in {"NoSuchKey", "NoSuchVersion", "NotFound", "404"} else "unavailable")

    def create_post(self, key, mime_type, size):
        try:
            result = self.public_client.generate_presigned_post(
                Bucket=self.settings.bucket_quarantine, Key=key,
                Fields={"Content-Type": mime_type, "success_action_status": "201"},
                Conditions=[{"Content-Type": mime_type}, {"success_action_status": "201"},
                            ["content-length-range", size, size]], ExpiresIn=300)
            return {"url": result["url"], "method": "POST", "fields": result["fields"]}
        except Exception as error:
            raise self._error(error) from None

    def head(self, key, *, quarantine=True, version=None):
        params = {"Bucket": self.settings.bucket_quarantine if quarantine else self.settings.bucket_media, "Key": key}
        if version:
            params["VersionId"] = version
        try:
            result = self.client.head_object(**params)
            version = result.get("VersionId")
            if not version or version == "null":
                raise StorageError("versioning_required")
            return {"size": result["ContentLength"], "version": version,
                    "contentType": result.get("ContentType", ""), "etag": result.get("ETag", "")}
        except StorageError:
            raise
        except Exception as error:
            raise self._error(error) from None

    def download(self, key, version, path, max_bytes, *, quarantine=True):
        body = None
        try:
            result = self.client.get_object(Bucket=self.settings.bucket_quarantine if quarantine else self.settings.bucket_media, Key=key, VersionId=version)
            if result.get("VersionId") != version or result["ContentLength"] > max_bytes:
                raise StorageError("size_mismatch")
            body = result["Body"]
            size = 0
            deadline = time.monotonic() + 120
            with Path(path).open("wb") as handle:
                while chunk := body.read(1024 * 1024):
                    if time.monotonic() >= deadline:
                        raise StorageError("unavailable")
                    size += len(chunk)
                    if size > max_bytes:
                        raise StorageError("size_mismatch")
                    handle.write(chunk)
            if size != result["ContentLength"]:
                raise StorageError("size_mismatch")
            return size
        except StorageError:
            raise
        except Exception as error:
            raise self._error(error) from None
        finally:
            if body is not None:
                body.close()

    def upload_verified(self, path, key, mime_type, size, sha256):
        try:
            with Path(path).open("rb") as handle:
                result = self.client.put_object(Bucket=self.settings.bucket_media, Key=key, Body=handle,
                                                ContentLength=size, ContentType=mime_type,
                                                Metadata={"sha256": sha256})
            version = result.get("VersionId")
            if not version or version == "null":
                raise StorageError("versioning_required")
            return version
        except StorageError:
            raise
        except Exception as error:
            raise self._error(error) from None

    def internal_redirect(self, key, version, *, head=False, mime_type=None, disposition=None):
        params = {"Bucket": self.settings.bucket_media, "Key": key, "VersionId": version}
        if not head:
            params.update(ResponseContentType=mime_type, ResponseContentDisposition=disposition,
                          ResponseCacheControl="private, no-store")
        try:
            url = self.client.generate_presigned_url("head_object" if head else "get_object",
                                                       Params=params, ExpiresIn=30)
            parsed = urlsplit(url)
            # A fixed nginx upstream strips this prefix and supplies the signed Host.
            return "/_media" + parsed.path + "?" + parsed.query
        except Exception as error:
            raise self._error(error) from None

    def delete_object(self, key, *, quarantine=False, version=None):
        params = {"Bucket": self.settings.bucket_quarantine if quarantine else self.settings.bucket_media, "Key": key}
        if version:
            params["VersionId"] = version
        try:
            self.client.delete_object(**params)
        except Exception as error:
            raise self._error(error) from None

    def remove_versions(self, key, *, quarantine=True):
        """Remove only this server-generated exact key, including replayed versions."""
        bucket = self.settings.bucket_quarantine if quarantine else self.settings.bucket_media
        try:
            pages = self.client.get_paginator("list_object_versions").paginate(Bucket=bucket, Prefix=key)
            for page in pages:
                for item in page.get("Versions", []) + page.get("DeleteMarkers", []):
                    if item["Key"] == key:
                        self.client.delete_object(Bucket=bucket, Key=key, VersionId=item["VersionId"])
        except Exception as error:
            raise self._error(error) from None

    def remove_verified_orphans(self, asset_id, keep_key=None, keep_prefix=None):
        prefix = "verified/" + asset_id + "/"
        try:
            pages = self.client.get_paginator("list_object_versions").paginate(Bucket=self.settings.bucket_media, Prefix=prefix)
            for page in pages:
                for item in page.get("Versions", []) + page.get("DeleteMarkers", []):
                    if item["Key"].startswith(prefix) and item["Key"] != keep_key and not (keep_prefix and item["Key"].startswith(keep_prefix)):
                        self.client.delete_object(Bucket=self.settings.bucket_media, Key=item["Key"], VersionId=item["VersionId"])
        except Exception as error:
            raise self._error(error) from None

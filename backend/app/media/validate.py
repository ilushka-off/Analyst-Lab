"""Bounded format inspection, invoked in a separate short-lived worker process."""
from __future__ import annotations

import json
import math
from pathlib import Path
import subprocess
import sys


class Rejected(Exception):
    def __init__(self, code="invalid_file"):
        super().__init__(code)
        self.code = code


def inspect_pdf(path):
    from pypdf import PdfReader
    from pypdf.generic import ArrayObject, DictionaryObject, IndirectObject
    try:
        with Path(path).open("rb") as handle:
            if handle.read(8)[:5] != b"%PDF-":
                raise Rejected()
            handle.seek(0)
            reader = PdfReader(handle, strict=True)
            if reader.is_encrypted:
                raise Rejected("encrypted_pdf")
            if not 1 <= len(reader.pages) <= 500:
                raise Rejected()
            forbidden = {"/JavaScript", "/JS", "/OpenAction", "/AA", "/Launch", "/EmbeddedFiles",
                         "/XFA", "/RichMedia", "/AcroForm", "/GoToR", "/SubmitForm", "/ImportData",
                         "/Rendition", "/Movie", "/Sound"}
            actions = {"/JavaScript", "/Launch", "/GoToR", "/SubmitForm", "/ImportData", "/URI",
                       "/Rendition", "/Movie", "/Sound"}
            stack, visited, nodes = [reader.trailer], set(), 0
            while stack:
                item = stack.pop()
                nodes += 1
                if nodes > 100000:
                    raise Rejected()
                if isinstance(item, IndirectObject):
                    marker = (item.idnum, item.generation)
                    if marker in visited:
                        continue
                    visited.add(marker)
                    stack.append(item.get_object())
                elif isinstance(item, DictionaryObject):
                    if forbidden.intersection(map(str, item.keys())) or str(item.get("/S", "")) in actions or str(item.get("/Type", "")) == "/Filespec" or str(item.get("/Subtype", "")) == "/FileAttachment":
                        raise Rejected("active_pdf")
                    stack.extend(item.values())
                elif isinstance(item, (ArrayObject, list, tuple)):
                    stack.extend(item)
            expanded = 0
            for page in reader.pages:
                contents = page.get_contents()
                if contents:
                    expanded += len(contents.get_data())
                    if expanded > 64 * 1024 * 1024:
                        raise Rejected()
    except Rejected:
        raise
    except Exception:
        raise Rejected() from None


def inspect_video(path, mime_type, ffprobe):
    if not ffprobe:
        raise Rejected("validator_unavailable")
    try:
        # No network protocols, arbitrary ffmpeg inputs, or decoding/transcoding.
        result = subprocess.run([ffprobe, "-v", "error", "-max_alloc", "67108864", "-probesize", "8388608",
                                 "-analyzeduration", "5000000", "-protocol_whitelist", "file", "-show_entries",
                                 "format=format_name,duration:stream=codec_type,codec_name,width,height",
                                 "-of", "json", str(path)], capture_output=True, timeout=20, check=True)
        if len(result.stdout) > 1024 * 1024:
            raise Rejected("video_invalid")
        value = json.loads(result.stdout)
        format_name = value["format"]["format_name"]
        duration = float(value["format"]["duration"])
        if not math.isfinite(duration) or not 0 < duration <= 6 * 3600:
            raise Rejected("video_invalid")
        if mime_type == "video/mp4":
            valid = "mp4" in format_name.split(",")
            codecs = {"h264", "av1", "hevc"}
        else:
            valid = "webm" in format_name.split(",")
            codecs = {"vp8", "vp9", "av1"}
        streams = value.get("streams", [])
        video = [stream for stream in streams if stream.get("codec_type") == "video"]
        if not valid or not video or len(streams) > 8:
            raise Rejected("video_invalid")
        for stream in video:
            width, height = stream.get("width", 0), stream.get("height", 0)
            if stream.get("codec_name") not in codecs or not 1 <= width <= 4096 or not 1 <= height <= 4096:
                raise Rejected("video_invalid")
        return {"durationMs": int(duration * 1000)}
    except Rejected:
        raise
    except Exception:
        raise Rejected("video_invalid") from None


def inspect_file(path, mime_type, ffprobe=""):
    path = Path(path)
    if mime_type == "application/pdf":
        inspect_pdf(path)
        return {}
    if mime_type in {"text/plain", "text/markdown"}:
        try:
            value = path.read_bytes().decode("utf-8-sig", errors="strict")
            if not value.strip() or any(ord(char) < 32 and char not in "\n\r\t\f" for char in value):
                raise Rejected()
        except (UnicodeError, ValueError):
            raise Rejected() from None
        return {}
    if mime_type in {"video/mp4", "video/webm"}:
        return inspect_video(path, mime_type, ffprobe)
    raise Rejected()


def main():
    try:
        import resource
        resource.setrlimit(resource.RLIMIT_CPU, (20, 25))
        if sys.platform == "darwin":
            # macOS rejects finite DATA/AS limits. The parent must enforce the
            # aggregate RSS of this process and ffprobe before format inspection.
            if "--memory-guarded" not in sys.argv:
                raise Rejected("validator_unavailable")
        else:
            resource.setrlimit(resource.RLIMIT_AS, (768 * 1024**2, 768 * 1024**2))
        resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
        result = inspect_file(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "")
        print(json.dumps({"ok": True, **result}))
    except Rejected as error:
        print(json.dumps({"ok": False, "code": error.code}))
    except Exception:
        print(json.dumps({"ok": False, "code": "invalid_file"}))


if __name__ == "__main__":
    main()

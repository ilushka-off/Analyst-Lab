"""Run inside the real Linux worker image; use only a generated own MP4."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import uuid

from app.workers.media import _bounded_process

with tempfile.TemporaryDirectory(prefix="analyst-docker-budget-") as temporary:
    folder = Path(temporary)
    source = folder / "own-720p.mp4"
    subprocess.run([
        "/usr/bin/ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "1",
        "-c:v", "libx264", "-threads", "2", "-pix_fmt", "yuv420p", "-c:a", "aac", "-y", str(source),
    ], check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
    output = folder / "hls"
    output.mkdir(mode=0o700)
    result = _bounded_process(
        [sys.executable, "-m", "app.media.transcode", str(source), "video/mp4", str(output),
         os.environ["MEDIA_FFMPEG_BINARY"], "/usr/bin/ffprobe", str(uuid.uuid4())],
        {"PATH": os.environ.get("PATH", ""), "PYTHONPATH": "/app/backend"},
        timeout=60, memory_bytes=1024**3, output_directory=output,
    )
    value = json.loads(result)
    assert value["ok"] is True
    files = [p for p in output.rglob("*") if p.is_file()]
    assert value["count"] == len(files) == 5
    assert (output / "master.m3u8").read_text().count("#EXT-X-STREAM-INF:") == 2
    assert all(p.stat().st_size > 0 and not p.is_symlink() for p in files)
    print(json.dumps({"passed": True, "input": "own720p1second", "files": len(files),
                      "rssBudgetBytes": 1024**3, "linuxASBudgetBytes": 1024**3}))

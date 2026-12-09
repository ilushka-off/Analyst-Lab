"""Keep FFmpeg input decoder and output encoder independently bounded."""
from pathlib import Path
import uuid
from app.media import transcode


def test_video_input_and_output_have_independent_thread_budgets(tmp_path, monkeypatch):
    commands = []

    def fake_run(command, timeout=30):
        commands.append(command)
        split = command.index("-i")
        before, after = command[:split], command[split + 2:]
        assert before[before.index("-threads") + 1] == "2"
        assert after[after.index("-threads") + 1] == "2"
        assert after[after.index("-filter_threads") + 1] == "1"
        playlist = Path(command[-1])
        (playlist.parent / "seg000000.ts").write_bytes(b"owned-segment")
        playlist.write_text("#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:1.0,\nseg000000.ts\n#EXT-X-ENDLIST\n")
        return b""

    monkeypatch.setattr(transcode, "_run", fake_run)
    monkeypatch.setattr(transcode, "_probe", lambda *_args: (1280, 720))
    result = transcode.build(tmp_path / "owned.mp4", "video/mp4", tmp_path / "output", "ffmpeg", "ffprobe", str(uuid.uuid4()))
    assert len(commands) == 2
    assert len(result["files"]) == 5

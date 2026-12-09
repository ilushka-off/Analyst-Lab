"""Isolated FFmpeg VOD encoding. All output names and playlist URIs are server-owned."""
from __future__ import annotations

import json
import math
from pathlib import Path
import re
import subprocess
import sys

MAX_OUTPUT_BYTES=2*1024**3
MAX_FILES=10000


def _run(command,timeout=30):
    result=subprocess.run(command,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL,timeout=timeout,check=True)
    if len(result.stdout)>1024*1024:
        raise ValueError("Excessive metadata")
    return result.stdout


def _probe(path,ffprobe):
    value=json.loads(_run([ffprobe,"-v","error","-protocol_whitelist","file","-show_entries",
                           "stream=codec_type,width,height","-of","json",str(path)]))
    videos=[s for s in value.get("streams",[]) if s.get("codec_type")=="video"]
    if not videos:
        raise ValueError("Missing video")
    return int(videos[0]["width"]),int(videos[0]["height"])


def _inspect_variant(folder,path):
    text=path.read_text(encoding="utf-8")
    if len(text)>2*1024*1024 or not text.startswith("#EXTM3U\n") or "#EXT-X-ENDLIST" not in text:
        raise ValueError("Invalid HLS output")
    files=[]
    for line in text.splitlines():
        if not line:
            continue
        if line.startswith("#"):
            if not line.startswith(("#EXTM3U","#EXT-X-VERSION:","#EXT-X-TARGETDURATION:","#EXT-X-MEDIA-SEQUENCE:",
                                    "#EXT-X-PLAYLIST-TYPE:VOD","#EXT-X-INDEPENDENT-SEGMENTS","#EXTINF:","#EXT-X-ENDLIST")) or "URI=" in line:
                raise ValueError("Unsupported HLS tag")
            if line.startswith("#EXTINF:"):
                duration=float(line.split(":",1)[1].split(",",1)[0])
                if not math.isfinite(duration) or not 0<duration<=12:
                    raise ValueError("Invalid segment duration")
        else:
            if not re.fullmatch(r"seg\d{6}\.ts",line):
                raise ValueError("Unsafe HLS segment")
            segment=path.parent/line
            if not segment.is_file() or segment.is_symlink() or segment.stat().st_size<=0:
                raise ValueError("Missing HLS segment")
            files.append(segment.relative_to(folder).as_posix())
    if not files:
        raise ValueError("Missing HLS segments")
    return files


def build(path,mime,folder,ffmpeg,ffprobe,generation):
    if not re.fullmatch(r"[a-f0-9-]{36}",generation):
        raise ValueError("Invalid generation")
    folder=Path(folder)
    folder.mkdir(mode=0o700,parents=True,exist_ok=True)
    _width,height=_probe(path,ffprobe)
    top=max(2,min(720,height//2*2))
    heights=sorted({min(360,top),top})
    manifest=["#EXTM3U","#EXT-X-VERSION:3","#EXT-X-INDEPENDENT-SEGMENTS"]
    files=[]
    for target in heights:
        rendition=folder/('v'+str(target));rendition.mkdir(mode=0o700)
        rate=900 if target<=360 else 2500
        # Input decoder threads are separate from the encoder threads below.
        # Linux reserves decoder thread arenas; keep the existing 1 GiB AS cap.
        command=[ffmpeg,"-hide_banner","-nostdin","-loglevel","error","-max_alloc","67108864",
                 "-protocol_whitelist","file","-f","mov" if mime=="video/mp4" else "matroska",
                 "-threads","2","-i",str(path),"-map","0:v:0","-map","0:a:0?","-sn","-dn","-map_metadata","-1",
                 "-filter_threads","1","-vf",f"scale=-2:{target}:flags=bicubic","-c:v","libx264",
                 "-threads","2","-preset","veryfast","-profile:v","main","-pix_fmt","yuv420p",
                 "-b:v",str(rate)+"k","-maxrate",str(int(rate*1.25))+"k","-bufsize",str(rate*2)+"k",
                 "-force_key_frames","expr:gte(t,n_forced*6)","-sc_threshold","0","-c:a","aac",
                 "-b:a","128k","-ac","2","-ar","48000","-f","hls","-hls_time","6",
                 "-hls_playlist_type","vod","-hls_list_size","0","-hls_flags","independent_segments",
                 "-hls_segment_filename",str(rendition/"seg%06d.ts"),"-y",str(rendition/"index.m3u8")]
        _run(command,timeout=890)
        segments=_inspect_variant(folder,rendition/"index.m3u8")
        width,encoded_height=_probe(folder/segments[0],ffprobe)
        # A conservative peak bandwidth is used for automatic player selection.
        manifest += [f"#EXT-X-STREAM-INF:BANDWIDTH={(int(rate*1.25)+160)*1000},RESOLUTION={width}x{encoded_height}",
                     generation+"/"+rendition.name+"/index.m3u8"]
        files += [rendition.name+"/index.m3u8",*segments]
        if len(files)>MAX_FILES or sum((folder/name).stat().st_size for name in files)>MAX_OUTPUT_BYTES:
            raise ValueError("HLS budget exceeded")
    (folder/"master.m3u8").write_text("\n".join(manifest)+"\n",encoding="ascii")
    return {"files":["master.m3u8",*files]}


def main():
    try:
        import resource
        resource.setrlimit(resource.RLIMIT_CPU,(900,910))
        resource.setrlimit(resource.RLIMIT_FSIZE,(MAX_OUTPUT_BYTES,MAX_OUTPUT_BYTES))
        resource.setrlimit(resource.RLIMIT_NOFILE,(64,64))
        if sys.platform!="darwin":
            resource.setrlimit(resource.RLIMIT_AS,(1024**3,1024**3))
        result=build(sys.argv[1],sys.argv[2],sys.argv[3],sys.argv[4],sys.argv[5],sys.argv[6])
        # The parent validates generated files itself; keep IPC bounded for long VOD.
        print(json.dumps({"ok":True,"count":len(result["files"])}))
    except Exception:
        print(json.dumps({"ok":False,"code":"transcode_failed"}))


if __name__=="__main__":
    main()

#!/bin/sh
# Keep glibc's per-thread virtual arenas bounded under the existing 1 GiB AS
# limit. This does not change RSS/AS/time/disk limits or expose any app env.
set -eu
export MALLOC_ARENA_MAX=2
exec /usr/bin/ffmpeg "$@"

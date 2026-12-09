#!/bin/sh
# Private relay material is rendered only in tmpfs at runtime, never an image layer.
set -eu
umask 077
token=${MEDIA_RELAY_TOKEN:-}
case "$token" in *[!A-Za-z0-9_-]*|'') echo "Invalid media relay configuration" >&2; exit 1;; esac
[ "${#token}" -eq 43 ] || { echo "Invalid media relay configuration" >&2; exit 1; }
mkdir -p /srv/analyst/nginx/runtime
for name in proxy-api guest-shell-auth-proxy; do
  sed "s/__MEDIA_RELAY_TOKEN__/$token/g" "/srv/analyst/$name.conf.template" > "/srv/analyst/nginx/runtime/$name.conf"
  chmod 600 "/srv/analyst/nginx/runtime/$name.conf"
done
unset MEDIA_RELAY_TOKEN token
exec python3 -u /srv/analyst/nginx_runner.py

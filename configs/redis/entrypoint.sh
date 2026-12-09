#!/bin/sh
set -eu
password=${REDIS_PASSWORD:?REDIS_PASSWORD is required}
case "$password" in *[!A-Za-z0-9_-]*|'') echo "Use a URL-safe generated Redis secret." >&2; exit 1;; esac
[ "${#password}" -ge 32 ] || { echo "Redis secret must be at least 32 characters." >&2; exit 1; }
umask 077
{
  printf 'user default off\n'
  printf 'user analyst_cache on >%s ~analyst:catalog:v1:* -@all +ping +get +set +del +expire +ttl +pttl +exists +hello +client|setinfo +client|setname\n' "$password"
} > /tmp/analyst-users.acl
unset password
exec redis-server --bind 0.0.0.0 --protected-mode yes --save "" --appendonly no \
  --maxmemory 64mb --maxmemory-policy allkeys-lru --aclfile /tmp/analyst-users.acl

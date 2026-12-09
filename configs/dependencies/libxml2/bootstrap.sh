#!/bin/sh
# Disposable source builder only. Never invoke this in a runtime container.
set -eu
suite=${1:?native Debian suite required}
revision=${2:-working-tree}
case "$suite" in bookworm|trixie) ;; *) exit 1 ;; esac
. /etc/os-release
test "$ID" = debian && test "$VERSION_CODENAME" = "$suite"
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  build-essential debhelper dpkg-dev pkg-config liblzma-dev zlib1g-dev rename \
  libicu-dev ca-certificates gnupg gpgv debian-keyring python3 binutils
native_version=$(python3 -c 'import json,sys; print(json.load(open("/build/recipe/sources.lock.json"))["suites"][sys.argv[1]]["sourceVersion"])' "$suite")
apt-get install -y --no-install-recommends "libxml2-dev=$native_version"
rm -rf /var/lib/apt/lists/*
exec python3 /build/recipe/build.py --suite "$suite" --source-revision "$revision"

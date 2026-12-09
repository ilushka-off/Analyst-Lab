#!/bin/sh
# Install only the matching reviewed native package, then check a legacy ELF.
set -eu
directory=${1:?artifact directory required}
suite=${2:?native Debian suite required}
. /etc/os-release
test "$ID" = debian
test "$VERSION_CODENAME" = "$suite"
case "$suite" in
  bookworm) original='2.9.14+dfsg-1.3~deb12u6' ;;
  trixie) original='2.12.7+dfsg+really2.9.14-2.1+deb13u3' ;;
  *) echo 'Unreviewed Debian suite refused' >&2; exit 1 ;;
esac
target=$original+analyst1
test "$(dpkg-deb --field "$directory/libxml2.deb" Package)" = libxml2
test "$(dpkg-deb --field "$directory/libxml2.deb" Version)" = "$target"
test "$(dpkg-deb --field "$directory/libxml2.deb" Architecture)" = "$(dpkg --print-architecture)"
installed=$(dpkg-query -W -f='${Version}' libxml2)
if [ "$installed" != "$original" ] && [ "$installed" != "$target" ]; then
  echo 'Native libxml2 changed; review source lock instead of downgrading' >&2
  exit 1
fi
awk 'BEGIN { required["libxml2.deb"]=1; required["legacy-xml-probe"]=1; required["COPYRIGHT"]=1; required["provenance.json"]=1 } NF != 2 || $1 !~ /^[0-9a-f]+$/ || length($1) != 64 || !($2 in required) || seen[$2]++ { exit 1 } END { if (NR != 4) exit 1 }' "$directory/SHA256SUMS"
(cd "$directory" && sha256sum --check SHA256SUMS)
dpkg --install "$directory/libxml2.deb"
ldconfig
mkdir -p /usr/share/analyst-parser
cp "$directory/provenance.json" "$directory/COPYRIGHT" /usr/share/analyst-parser/
install -m 755 "$directory/legacy-xml-probe" /usr/local/bin/analyst-xml-probe
/usr/local/bin/analyst-xml-probe
test "$(dpkg-query -W -f='${Version}' libxml2)" = "$target"

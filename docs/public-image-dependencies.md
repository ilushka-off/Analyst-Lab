# Dependency evidence for the reduced public image

The public API uses `configs/docker/backend-reduced.Dockerfile`, target `public`.
The intermediate target `reduced` retains private-pilot XLSX compatibility. The
full media image continues to use `configs/docker/backend.Dockerfile`.

The reduced image omits FFmpeg/FFprobe and native libxml2 entirely; this is a
feature-specific image, not a replacement media sandbox. Both images still
require their corresponding runtime policy. The public target additionally
removes native `pyexpat` and `_elementtree` extensions and any installed system
`libexpat1`, and checks that no native Expat library remains. It requires the
public profile through `ANALYST_PUBLIC_IMAGE=1`.
The public target also removes unused global pip/ensurepip, the build-only uv
manager and the native server SQLite extension/library. It starts the existing
virtual-environment Python interpreter directly. Browser SQL laboratories are
unaffected; private `reduced` and full images retain their previous tools.
Debian package metadata for SQLite remains because essential util-linux depends
on liblastlog2. The public image excludes the inactive SQLite library bytes and
Python extension, rather than forcing package removal. OS login/lastlog2 tools
are outside the immutable API runtime; they are not a supported maintenance
interface inside this image. Inventory records both metadata and file absence.

Public XLSX upload/validation and XLSX template routes reject with
`FEATURE_DISABLED` before decoding the file or importing an XML consumer. JSON
and CSV import/templates remain available. Full/private profiles retain XLSX.
The approved exclusion is temporary while upstream Expat issue
[#1076](https://github.com/libexpat/libexpat/issues/1076) and
[#1160](https://github.com/libexpat/libexpat/issues/1160) lack reviewed complete
fixes. DTD/entity restrictions and bounded workers are useful guards but do not
prove these confidential issues inapplicable.

The PostgreSQL image preserves PostgreSQL 18.7 and the existing PGDATA format.
Its base and native package-builder base are pinned to immutable multi-platform
indexes. Supported Debian package updates run before the existing reviewed
libxml2 backport. The installer still refuses a changed libxml2 baseline rather
than downgrading it. An exact image build and ordinary PostgreSQL XML check are
required after the update; a Dockerfile is not closure evidence.

## Collect exact image evidence

Use a new output directory and **exact local image IDs**, never mutable tags:

```sh
python3 scripts/qa/public-images.py --execute \
  --api-id sha256:EXACT_API_IMAGE_ID \
  --postgres-id sha256:EXACT_POSTGRES_IMAGE_ID \
  --nginx-id sha256:EXACT_NGINX_IMAGE_ID \
  --redis-id sha256:EXACT_REDIS_IMAGE_ID \
  --output /tmp/NEW_PUBLIC_DEPENDENCY_EVIDENCE
```

Without `--execute`, only the public identifiers are validated. With it, each
inventory container is read-only, network-isolated, bounded to 256 MiB/0.5 CPU,
and has no host port, installation volume or application credential. Declared
image volumes are masked by new bounded tmpfs. Docker Scout indexes local images
and performs dated advisory lookups; it may require its normal online service.
The script does not pull application images or restart services.

`inventory.json` records image identity/architecture, source labels, runtime
packages, full SPDX/SARIF SHA-256 and every finding with status `UNKNOWN`.
`releaseAccepted` deliberately remains false. Perform individual applicability
review against actual runtime features and primary vendor records. A scan alone
cannot prove absence, and ARM64 results cannot approve an amd64 VPS rebuild.
Scout does not expose a database-version identifier here; its tool version,
lookup timestamps and exact report bytes are retained instead.

Gosu is not automatically vulnerable to every advisory for its Go compiler:
upstream [SECURITY.md](https://github.com/tianon/gosu/blob/master/SECURITY.md)
requires checking whether the affected functionality is actually used. Do not
blanket-suppress Go findings or infer closure from package versions alone.

## Historical vendor triage before runtime reduction — 2026-12-10

The preliminary public native-runtime gate stayed **OPEN**, with no accepted platform package
inventories and no public release waiver. The accepted remediation is recorded below. XML/PlantUML exclusions and passing
functional tests do not close this gate.

The full current Debian vendor feed adds source-package candidates beyond the
initial Scout report. The durable follow-up records 163 role/source/advisory
candidates; 14 remain `UNKNOWN` across API/PostgreSQL, representing eight unique
CVE IDs. These are unresolved applicability candidates, not eight demonstrated
exploitable public vulnerabilities. Seven concern libstdc++ implementations and
compiled consumers; the eighth concerns glibc `tdelete`. The observed ncurses
consumer has a source-based terminal-interface exclusion candidate, but complete
exact amd64 consumer coverage has not been established.

Primary implementation paths, official security/backports index hashes, actual
ARM64 API ELF dependencies and architecture limitations are retained in:

- [Additional vendor-feed review](evidence/public-vendor-feed-review-2026-12-10.json)
- [Compiler/runtime component review](evidence/public-compiler-component-review-2026-12-10.json)
- [Unaccepted native readiness record](evidence/public-native-readiness-2026-12-10.json)

The checked stable security/backports indexes provide no reviewed fixed
libstdc++6 replacement for these candidates. Deleting the library unchanged
would break the API's compiled protobuf extension; Pydantic also needs libgcc_s.
The GCC source-group match does not imply every binary in that group is affected.

To close the P0 release gate, obtain a reviewed supported vendor update/backport,
or complete exact-consumer implementation/call-path evidence for every remaining
candidate on the target architecture. A separately maintained replacement image
is another implementation project: it requires its own dependency review,
ordinary API/database acceptance, dump/restore, locale/collation and rollback
checks. Moving stable runtime packages to testing/unstable is not an accepted
substitute. Full/media gates and external backup acceptance remain separate.

## Accepted public C-only remediation

The new public API uses protobuf's supported Python implementation and excludes
the compiled UPB backend, libstdc++ and unused package-owned APT ELF consumers.
Essential package metadata is preserved honestly; no forced APT purge occurs.
Pydantic/Rust retains libgcc_s. The full/private API target is unchanged.

The public PostgreSQL recipe is separate: locked upstream18.7 source, same
Debian bookworm/glibc family, both C.UTF8 and the historical en_US.utf8 locale.
It excludes ICU/LLVM/readline/GSS/LDAP and native SQL/XML; application database
queries use the retained C/core SQL/PLpgSQL/OpenSSL/zlib/LZ4/Zstd features and
builtin pg_unicode_fast. Browser SQL laboratories continue to use their existing
PGLite runtime. The private/full PostgreSQL recipe and its XML backport remain.

Merged-runtime byte/ELF audits verify exclusion; retained dpkg metadata alone is
not a claim that the corresponding native files remain. Existing-PGDATA catalogs,
roles, credentials, data/schema/ACL, physical rollback and cross-image archives
are checked. Before public image replacement the operator also validates actual
locale/provider, collation versions (including pristine template0 semantics),
extensions, ICU/XML usage, preloads, authentication methods and migration hashes.
A stopped existing database is resumed with application writers fenced.

Native amd64 and arm64 CI passed: each656frontend and452backend/operator tests, actual PGDATA transition/rollback and gzip/LZ4/Zstd restores. Complete target-platform ELF/component review and exact package/compiled-PostgreSQL fingerprints are accepted in public-native-readiness-2026-12-10.json. The three public-profile dependency gates are closed; full/private gates remain independent. C++ source-group CVEs are not claimed fixed in Debian. The final closure [CI48582455413](https://github.com/ilushka-off/Analyst-Lab/actions/runs/48582455413) exercised the real accepted admission contract on both platforms; accepted/exercised are true and all package/compiled-PostgreSQL fingerprints match the reviewed candidate.

The accepted fourteen former source/advisory matches are documented in [native remediation](evidence/public-native-remediation-2026-12-10.json). Thirteen matches have vulnerable C++ implementation code absent in the merged runtime; the glibc tdelete match has a source-bound supported-interface exclusion, retaining its vendor-vulnerable status. No blanket OS remediation or risk waiver is claimed.

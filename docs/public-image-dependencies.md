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

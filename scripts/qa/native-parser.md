# Offline native parser candidates

Run this lane sequentially after the renderer/browser checks and the native
package matrix succeed. It only uses public build artifacts and exact image IDs
already present in the local Docker daemon. It never pulls an image, mounts a
running installation's data, opens a host port, uses an application credential,
or updates antivirus signatures over the network.

```sh
python3 -B scripts/qa/native-parser.py \
  --backend-base-id sha256:EXACT_CACHED_BACKEND_IMAGE_ID \
  --postgres-base-id sha256:EXACT_CACHED_POSTGRES_IMAGE_ID \
  --clamav-base-id sha256:EXACT_CACHED_CLAMAV_IMAGE_ID \
  --gateway-base-id sha256:EXACT_CACHED_GATEWAY_IMAGE_ID \
  --bookworm-artifacts PUBLIC_BOOKWORM_ARTIFACT_DIRECTORY \
  --trixie-artifacts PUBLIC_TRIXIE_ARTIFACT_DIRECTORY \
  --installer configs/dependencies/libxml2/install.sh \
  --output NEW_TEMPORARY_EVIDENCE_DIRECTORY
```

Without `--execute`, only the public inputs are checked and no Docker operation
is performed. Both package artifacts must come from the same source revision
and match the exact cached native architecture. Each artifact's complete unique
checksum manifest and ordinary source/ABI proof are verified before execution.
Add `--execute` only after confirming the host resource budget and serial test
order. Use an unused output path; no directory is overwritten.

The legacy Docker builder (`DOCKER_BUILDKIT=0`) resolves `FROM` by immutable local
image ID and applies the tiny native package without apt, network access or a
base-image update. The native entrypoint/command and runtime user are retained.
Backend and gateway IDs are explicit: an older running gateway can use a
different cached base from the API even if future releases share an image.

Candidate consumers run sequentially with 512 MiB RAM, one CPU, at most 96 PIDs,
no network and a read-only root filesystem. Only generated public fixtures are
mounted read-only; image-declared volumes are masked by new small tmpfs mounts.
The script checks:

- Native installed package version, architecture, library SHA-256 and the
  original-header ordinary XML executable in all four candidates.
- PostgreSQL XMLTABLE/document round trip on new temporary PGDATA; the actual
  running postmaster's libxml2 mapping and its file hash.
- Clean ordinary DOCX scanning and detection of a harmless custom marker inside
  another DOCX; the libxml2 path loaded by clamscan and its file hash.
- A real H.264 MP4-to-HLS conversion and FFprobe output with the unchanged
  production FFmpeg wrapper; FFprobe's loaded libxml2 path and its file hash.

The custom marker database is an isolated parser/consumer smoke check. It does
**not** certify loaded production signature freshness or replace the full AV/HLS
lane in [README.md](README.md). That lane still needs fresh candidate PostgreSQL
and clamd services using a verified copy of trusted signed signatures, with new
data resources and no writes to the original signature cache.

`candidate-evidence.json` records exact base/candidate IDs, package/provenance and
loaded-library hashes plus hashes of the public logs. Candidate images remain
available for full Python acceptance. Ephemeral containers are removed only
when their exact run ownership label matches. No global pruning or image
cleanup is performed. Failed evidence is retained with `accepted: false`.

This lane does not validate every accepted source codec, arbitrary public-struct
ABI consumers, model inference, all OS findings or external production setup.
Report its exact scope and architectures with the separate package, application
and residual-inventory results.

# Dependency acceptance

These helpers never reuse an old test count, a user browser profile, an old QA
registry, or an existing stage data directory as writable test storage. Run them
sequentially after candidate artifacts are installed and resource budgets permit.

## Browser renderer

```sh
node --test tests/qa-renderer-harness.test.mjs tests/qa-python-harness.test.mjs
node scripts/qa/renderer-browser.mjs --run
node scripts/qa/capture-product.mjs --run
```

Chrome is launched with a new temporary profile through the installed QA
Playwright module. Set `--playwright-module` and `--browser-executable` for other
hosts. A new private directory under the OS temporary directory holds the report,
eight screenshots, SVG files, source and answer exports. No model is called.

The optional product capture helper saves the real catalogue, ER, SQLite query
result and OpenAPI editor screens with public synthetic examples, for a product
presentation. It also uses a fresh temporary profile and never calls the model.

The API identity and public exercise routes are synthetic local stubs. The test
proves real Chrome/Wasm rendering, both themes, Russian labels, export, local
draft reload, cancellation/recovery and detached sanitizer behavior. It does not
prove backend authentication, persistence, grading or teacher/student ACLs.
Only `frontend/src` is served, on a loopback ephemeral port. Other origins are
blocked. The report records hashes of the actual tested renderer/XML/Wasm assets.

## Bounded Python regression

```sh
python3 -B scripts/qa/dependency-python.py plan
python3 -B scripts/qa/dependency-python.py prepare --execute \
  --backend-image CANDIDATE_IMAGE_ID \
  --postgres-container EXACT_PG_CONTAINER_ID --pg-network EXACT_PG_NETWORK \
  --minio-container EXACT_MINIO_CONTAINER_ID --object-network EXACT_OBJECT_NETWORK \
  --clamav-container EXACT_CLAMD_CONTAINER_ID --scan-network EXACT_SCAN_NETWORK \
  --redis-image EXACT_CACHED_REDIS_IMAGE_ID \
  --pytest-libs PINNED_PYTEST_LIB_DIRECTORY --secrets-dir PRIVATE_STAGE_SECRET_DIRECTORY
python3 -B scripts/qa/dependency-python.py run --execute --directory NEW_TMP_DIRECTORY
python3 -B scripts/qa/dependency-python.py cleanup --execute --directory SAME_TMP_DIRECTORY
```

`prepare` prints the private temporary directory before creating QA resources so
failed preparations remain reviewable and cleanable. It creates a UUID database
and nonprivileged role, a 64 MiB disposable Redis, and an internal network.
The disposable Redis disables the default user and authenticates a named
`analyst_qa` user. Its command allowlist matches production, plus `SCAN` only for
fixture cleanup and inspection on this whole isolated disposable instance. Keys
are restricted to `analyst:qa:*` and `analyst:catalog:v1:*`; configuration commands
and keys outside those namespaces are denied. The production ACL is unchanged. The
controller creates only missing empty `.local`/`.sites-runtime` mountpoints in
the clean worktree, records their device/inode, and mounts private tmpfs over
them. Cleanup uses only `rmdir` after matching identity and proving emptiness;
any content is left untouched. The
existing production DB must already deny CONNECT to the new QA role; the helper
does not change global privileges. For a fresh candidate PostgreSQL service with
no production database, pass `--production-database ''` explicitly.

The candidate backend image runs the current complete backend and tool suites
against its actual runtime libraries, source mounted read-only and private
profiles masked. Actual collected/passed/skipped counts come from fresh JUnit.
The HLS ACL source fixture is created in the owned QA database; its random schema
owner is checked before use. The model endpoint is an unused loopback address.
Configuration and all raw evidence are mode 0600; credentials are not placed in
Docker Config.Env, command arguments, or public output.

Start requires at least 2 GiB available host RAM and 13 GiB disk; the outer guard
stops only its runner below 1.5 GiB RAM/11 GiB disk, on a 60-second active case,
90-second output stall, or 900-second suite deadline. Runner memory is 1280 MiB,
with one CPU and no host ports. This controller requires `psutil` on the host and
the pinned pytest libraries selected by `--pytest-libs`.

Before preparation, confirm bucket versioning is Enabled through an authorized
read-only admin check. The application S3 policy deliberately does not grant
GetBucketVersioning, and this helper does not change that policy.

Cleanup is independent of test success. It stops only containers labelled with
this run UUID and drops only the matching owned database/role. Before the first
real S3 mutation, every registered asset UUID is proved to have empty upload and
verified prefixes. Cleanup inventories versioned buckets, validates the whole
exact Key/VersionId plan before deletion, deletes only registered versions and
checks that unregistered versions did not change during cleanup. Never use a
bucket purge, unversioned deletion or a global database connection kill.

## Candidate PostgreSQL and ClamAV

See [Offline native parser candidates](native-parser.md) for the bounded package
overlay and independent PostgreSQL/AV/FFmpeg smoke lane.

The full backend lane against existing services does not validate new PostgreSQL
or ClamAV images. Create separate candidate services with new labelled volumes
and an isolated network; do not attach existing stage data volumes. Repeat the
runner with their exact IDs/networks, `--lane av-hls`, and an explicit empty
production guard DB if appropriate. A trusted signature snapshot may be copied
to a new ClamAV volume; never write into the running stage signature directory.
The AV suite requires a real fresh signature database; a tiny custom EICAR-only
database is insufficient. Verify candidate PG XML queries/migrations/dump restore
and `/usr/local/bin/analyst-xml-probe` separately. Report each image's evidence
separately instead of treating old services as proof for a new image.

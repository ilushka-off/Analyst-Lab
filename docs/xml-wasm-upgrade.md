# XML/Wasm layout update — 2026-12-09

The checked-in PlantUML layout now uses Viz.js 3.31.0, Graphviz 16.1.0 and
Expat 2.11.0. The official PlantUML parser, themes, icons, C4 and XML DOM package
versions remain unchanged. The old layout embedded Viz 3.24.0, Graphviz 14.1.1
and Expat 2.7.3; changing an npm version alone would not have replaced that Wasm.

## Build and installation evidence

The [successful GitHub Actions run 48307648688](https://github.com/ilushka-off/Analyst-Lab/actions/runs/48307648688)
built the artifact from recipe commit
`5d70a48` (full commit recorded in `frontend/src/vendor/plantuml/layout-build-proof.json`).
The shipped `viz-global.js` is 1,550,818 bytes with SHA-256:

```text
f95a01b62fa92df724c84a5daa0a9507c164e2bd165e3b0dbc5debd190449160
```

`scripts/plantuml-layout/sources.lock.json` pins the archive URLs, sizes and
SHA-256 values for the [official Viz 3.31.0 source](https://github.com/mdaines/viz-js/releases/tag/release-viz-3.31.0),
[Expat 2.11.0 release](https://github.com/libexpat/libexpat/releases/tag/R_2_11_0)
and Graphviz 16.1.0 release. The lock also pins the Emscripten 6.0.10 image by
linux/amd64 digest, Node 26.10.0 and esbuild 0.28.1. Action revisions are pinned
by commit SHA. Builds run on the public CI runner without deployment secrets.

The recipe verifies source bytes, extracts a minimal build context, builds the
libraries, exports an Expat C version function and bundles the existing
`Viz.instance()` / `renderString()` API. The browser bundle embeds its own Wasm,
limits its linear-memory growth to 256 MiB and checks actual compiled library
versions at instance initialization. The normal-render verifier denies network
APIs and renders Unicode Graphviz HTML-table labels to SVG.

`prepare.py` collects notices from the same three source trees. The artifact
contains those notices, source pins, recipe hashes, CI source commit and compiled
version proof. Build metadata and notices are gathered before smoke tests so a
failed test still leaves inspectable evidence. A failed CI run is not an accepted
release artifact.

To rebuild, dispatch `.github/workflows/wasm-layout.yml` on the reviewed branch.
Download the successful `plantuml-layout-expat-2.11` artifact, then run:

```sh
node scripts/plantuml-layout/install.mjs /path/to/artifact https://github.com/ilushka-off/Analyst-Lab/actions/runs/RUN_ID
node scripts/sync-plantuml.mjs --check-layout
```

The installer requires a matching local source lock and recipe hashes, verifies
all current vendor hashes and reads every replacement before writing. It reruns
the real compiled-version/render check. Complete files are staged before atomic
per-file renames; provenance is written last. This avoids partial installation
from missing notices or input validation failures. It does not provide a
multi-file filesystem transaction against a power loss during renames.

Normal vendor synchronization preserves this reviewed custom layout and proof;
it refuses unknown or modified custom layouts. After successful copies and XML
DOM bundling it records hashes of the actual outputs and the actual esbuild
version. It does not download or silently restore the old npm Wasm layout.

## Validation

The CI run passed the compiled C version check and actual PlantUML runtime tests.
After installing its exact artifact locally, the same version/render check
passed, as did 16 targeted runtime/diagram-format tests, including the actual
worker for Sequence, C4, generated State diagrams and syntax-error recovery.
The build fixture checks that the IIFE exports `globalThis.Viz` when imported as
an ES module, without shadowing the native `globalThis` binding. Sync fixtures
verify preservation of the reviewed layout and refusal of altered provenance;
installer fixtures verify that a missing final license or mismatched recipe
leaves every vendor byte unchanged.

A real normal vendor sync then passed with the installed custom layout. The
layout SHA above and proof SHA
`8a589b217a71a141915ea5a3ea7a59ac80466679c89f5e5f54c223a716d6e18a`
remained byte-exact. The XML DOM bundle was rebuilt by actual esbuild 0.28.1,
recorded with SHA
`9a6e4893be2624002cac1cde1f5ad85bbe5f8523bad57256c1d4e7cae7048783`;
all vendor hashes matched provenance afterwards. The five targeted test files
passed again (26 tests) after that real sync.

This report covers targeted layout validation. Broader frontend/backend and
browser acceptance evidence belongs in the dated dependency remediation report.
No exploit payload was generated or used to validate the update.

## Residual upstream risk

As of 2026-12-09, Expat upstream still lists unresolved security issues in
[#1160](https://github.com/libexpat/libexpat/issues/1160), including the open
[CVE-2025-66382 denial-of-service issue #1076](https://github.com/libexpat/libexpat/issues/1076)
and non-public/TBA cases. Version 2.11.0 updates the old embedded implementation;
it is not evidence that every XML vulnerability is fixed.

The reviewed Graphviz `lib/common/htmllex.c` path wraps label input in an HTML
root and registers element/character-data callbacks with Expat. It registers no
external-entity or unknown-encoding callbacks. That observation does not exclude
all of the non-public issues. The application still limits source to 50,000
characters / 1,200 lines, rejects unsupported resource directives, denies worker
network/local-file loading, limits output and terminates the worker after the
20-second render timeout. SVG sanitization is still mandatory. The Wasm heap
ceiling adds a bound; these controls do not establish non-applicability.

Independent rebuild byte equivalence has not yet been measured. The production
security gate requires a separate residual-risk decision or a verified future
upstream fix; this dependency update does not close it automatically.

## Public-profile review — 2026-12-10

The primary upstream issues were checked again while preparing the public VPS
profile. [#1076](https://github.com/libexpat/libexpat/issues/1076) remains open
with an unfixed, non-public denial-of-service issue.
[#1160](https://github.com/libexpat/libexpat/issues/1160) still includes that
validated case and additional non-public/TBA cases. Published fixes in that list
do not establish that all remaining issues are resolved. No risk acceptance is
inferred from a request to remediate dependencies.

A fresh ordinary compiled-version and Unicode HTML-table render check passed
against the unchanged vendored asset. This confirms Graphviz 16.1.0 / Expat
2.11.0 and the asset hash, not absence of the remaining upstream issues. The
[dated machine-readable review](evidence/xml-wasm-public-review-2026-12-10.json)
records `accepted: false` for `embedded-layout`; the normal-smoke result is
separately scoped. No exploit or crash payload was created or run.

A public release preserving the current renderer remains blocked until there is
a verified applicable fix or an explicit reviewed decision on the residual
risk. A separate public build can instead omit the renderer after a product
decision: that boundary must remove `plantuml-worker.js` and the complete
`vendor/plantuml/` tree from both root output and every retained immutable asset
graph. Hiding a button or removing only the newest copy is insufficient. Editing,
saving and source export can remain available. Such exclusion narrows only the
public build; it does not remediate or close the full-profile layout gate.

## Agreed public-only renderer exclusion — 2026-12-10

The operator chose to temporarily exclude the PlantUML renderer from the public
profile while preserving source editing, saving and source/answer export.
`frontend/build.mjs --profile public` removes `plantuml-worker.js` and the entire
`vendor/plantuml/` tree from root and immutable-versioned output. Prior full
asset graphs are discarded during the transition; previously public graphs
remain byte-identical. The public build writes a hard-disabled build capability,
and the renderer also checks the runtime account capability before creating a
worker. A runtime policy reset to `full` cannot override the public build.

Affected previews show an explicit availability notice. Existing Mermaid
diagrams still render. State-model validation/simulation remains available, and
PlantUML formatting can adjust indentation without claiming render validation.
The full and private pilot builds keep their original renderer.

The [public exclusion proof](evidence/public-layout-exclusion-2026-12-10.json)
records an actual public artifact, fail-before-worker smoke and 17 passing
targeted tests, including native-nginx 404 checks for root, current and former
full asset URLs and a guest asset alias. It accepts only the narrowed public
profile boundary. The original `embedded-layout` gate remains open for profiles
that still ship the engine. Upstream issue details remain non-public; no
non-applicability claim or exploit reproduction is made.

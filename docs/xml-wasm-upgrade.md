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

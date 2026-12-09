# PlantUML browser runtime

These pinned, self-hosted browser assets render diagrams locally. `provenance.json`
records the actual checked-in file hashes; `layout-build-proof.json` records the
compiled layout version check and its CI source/build identity.

- `plantuml.js`, `themes.js`, `openiconic.js`, `LICENSE`: unchanged official
  `@plantuml/core@1.2026.10` npm assets.
- `viz-global.js`: reviewed custom Viz.js 3.31.0 wrapper with Graphviz 16.1.0 and
  Expat 2.11.0, built from pinned official source archives. Expat's actual C
  `XML_ExpatVersion()` result and Graphviz's runtime version are checked when the
  layout instance starts. The embedded Wasm heap has a 256 MiB maximum.
  `viz.LICENSE`, `graphviz.LICENSE` and `expat.LICENSE` come from those same sources.
- `xmldom.js`: `@xmldom/xmldom@0.9.12`, bundled with the esbuild version recorded
  in `provenance.json`; original `xmldom.LICENSE`. The inert DOM is used only in
  the worker with OffscreenCanvas. This layout upgrade does not claim a separate
  xmldom vulnerability fix.
- `c4.min.js`: PlantUML browser standard-library snapshot downloaded from
  `https://plantuml.github.io/plantuml/js-plantuml/c4.min.js` on 2026-12-05.
  Its metadata identifies C4-PlantUML 2.14.0; `C4.LICENSE` is from that release tag.

Run `node scripts/sync-plantuml.mjs --check-layout` to check layout integrity
without changing assets. Normal `node scripts/sync-plantuml.mjs` verifies the
reviewed custom profile, source lock and build proof first, preserves its layout
and proof bytes, then copies the pinned npm assets and builds the XML DOM bundle.
It records the actual esbuild version and output hashes after a successful sync.
Unknown layouts and altered proof files require review before synchronization.
C4 remains separately pinned; normal sync verifies it without a network download.

The build recipe, CI evidence, installation and review steps are documented in
[`docs/xml-wasm-upgrade.md`](../../../../docs/xml-wasm-upgrade.md). Inputs are
pinned, but independent rebuild byte equivalence has not been measured.

The worker allows only built-in C4, themes and OpenIconic bundles, disables
network/local-file loading, enforces source/output limits and runs behind a
cancellable client with a render timeout. Application SVG sanitization remains
required before insertion into the page. These boundaries were retained.

Expat still has upstream unresolved issues, including
[CVE-2025-66382 / #1076](https://github.com/libexpat/libexpat/issues/1076) and
[non-public/TBA cases in #1160](https://github.com/libexpat/libexpat/issues/1160).
Graphviz HTML labels use Expat with element and character-data callbacks and
without external-entity or unknown-encoding callbacks. This narrows certain
paths but does not prove that the unresolved issues are inapplicable. Updating
the embedded library does not automatically close the production security gate.

The PlantUML parser remains the stable JavaScript build. The experimental
PlantUML Wasm GC build and optional large sprite collections are not shipped.

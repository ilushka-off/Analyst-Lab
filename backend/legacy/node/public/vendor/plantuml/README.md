# PlantUML browser runtime

These are pinned, self-hosted browser assets. Rendering sends no diagram source
to a remote PlantUML server. `provenance.json` records upstream versions and
SHA-256 hashes of the checked-in assets.

- `plantuml.js`, `viz-global.js`, `themes.js`, `openiconic.js`, `LICENSE`:
  official `@plantuml/core@1.2026.10` npm distribution, copied without changes.
- `xmldom.js`: `@xmldom/xmldom@0.9.12`, bundled with esbuild 0.28.0 using
  `--bundle --platform=browser --format=esm --minify`; original `xmldom.LICENSE`.
  The inert XML DOM is used only in the worker, together with OffscreenCanvas.
- `c4.min.js`: official PlantUML browser standard-library bundle, downloaded
  from `https://plantuml.github.io/plantuml/js-plantuml/c4.min.js` on 2026-12-05.
  Its built-in metadata identifies C4-PlantUML 2.14.0. `C4.LICENSE` is copied
  from the upstream `release/v2.14.0` tag.
- `viz.LICENSE`, `graphviz.LICENSE`, `expat.LICENSE`: upstream notices for
  Viz.js 3.24.0, Graphviz 14.1.1 and Expat 2.7.3, the components identified by
  the bundled Viz.js header and upstream build provenance.

Run `node scripts/sync-plantuml.mjs` at the project root to reproduce the npm
asset copies and the XML DOM bundle. C4 is a separately pinned source snapshot;
normal synchronization verifies its checksum and never downloads a newer
floating version. An intentional C4 upgrade must update its version, license,
checksum and runtime checks together.

The host worker only allows the C4, themes and OpenIconic bundles. It disables
network APIs and local-file loading, limits source and output sizes, and runs
behind a cancellable client with a render timeout. SVG is still sanitized by
the application before being inserted in the page.

The experimental PlantUML Wasm GC build and large optional sprite collections
are intentionally not shipped. The bundled Viz.js layout uses its own embedded
WebAssembly; the PlantUML parser itself is the stable JavaScript build.

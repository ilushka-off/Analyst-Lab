# UI audit — web PlantUML migration

Date: 2026-12-05. Scope: all ten Analyst Lab modules, the lab catalog, interview builder, and the initial embedded editors. This audit accompanies the PlantUML migration; no mobile product requirements are implemented here.

## Changes

Shared `public/ui-consistency.css` is loaded by the five page shells (`index.html`, `sql.html`, `api.html`, `lab.html`, `interview.html`). It preserves the existing palette and layout and fixes specific interface issues:

- Desktop ER/SQL/API headers size to their action rows. The live-interview button previously wrapped inside a fixed 76px header: at a 1363px viewport the first action row began at **y = −9px** and was clipped. After the fix the first row begins at **y = 12px**, the header is 118px tall, and the ER workspace occupies the remaining 818px of a 936px viewport.
- ER, SQL, API, and generic code editors have a visible inset focus ring around the editor container. Syntax-highlight overlays no longer hide the only focus indication.
- Primary small actions and diagnostic text use a consistent 14px desktop size. Secondary explanatory text and validation warnings have stronger contrast.
- Long document names and preview headings can wrap. Editor actions, preview actions, and result actions wrap inside their toolbar; SQL/API/result toolbars can grow vertically.
- Generic diagrams preserve their intrinsic SVG dimensions. Wide diagrams scroll within their preview rather than shrinking all labels to the panel width. Small diagrams remain centered. The preview is a keyboard-focusable region with an accessible name.
- Modal content can scroll when it is taller than the viewport, and long modal headings do not displace the close button.
- `lab.html` initially identifies Sequence source as `sequence.puml`, and the format action exposes its existing Alt+Shift+F shortcut through `aria-keyshortcuts`.

These changes do not insert starter answers, change timers, alter task selection, or bypass the start lock. HTML retains blank, readonly answer fields.

## Browser environment and method

Checks used the managed preview at `http://127.0.0.1:4173/`, through the supported CUA browser API. Production tabs and user drafts were not edited.

- Main desktop viewport: **1363 × 936 CSS px**. All ten modules were opened and visually inspected. New attempts in the learning domain confirmed blank and readonly answer fields before starting.
- Medium web viewport: **1024 × 900 CSS px**, using a temporary same-origin iframe fixture. All ten modules were loaded to their module-specific filename before geometry checks. Available document widths were 1024px or 1009px when a vertical scrollbar was present. No module had horizontal document overflow. Generic code/preview panels each had 362.5px of width; BPMN source and canvas had 253.75px and 471.23px respectively.
- Additional lower-bound web check: Architecture at a 901px iframe viewport, with 886px available document width and two 301px panels, had no horizontal document overflow.
- Embedded mode: all ten module URLs loaded with `embed=1` in the same 1024px iframe. The embedded class activated, duplicate navigation was hidden, answer fields remained blank and readonly, and document width did not exceed the available viewport. These were **initial embedded states before an interview parent sends configuration**. Role permissions, live synchronization, expiration, and server round trips belong to the separate application regression suite, not this UI audit.
- The temporary viewport fixture was removed after inspection and is not part of the deliverable.

## Module coverage

| Module | Format shown | Desktop check | Medium web and embedded check |
| --- | --- | --- | --- |
| ER Lab | `schema.dbml` / DBML | Fresh learning task empty and locked; start enables editing; entered DBML renders; syntax dialog opens; fixed header remains fully visible. | No horizontal document overflow; editor/diagram toolbar fits; embedded editor empty, readonly, header hidden. |
| SQL Lab | `query.sql` / PostgreSQL | Fresh query empty and readonly; dialect/file labels correct; schema visible; ER-model dialog opens with 5 tables and 6 relations for learning. The 1308px-wide dialog fits in the desktop viewport. | No horizontal document overflow; editor actions remain within their row; embedded schema/editor layout fits and query stays readonly. SQL execution was not retested in this styling audit. |
| API Lab | `openapi.yaml` / YAML, with JSON selector | Fresh contract empty and readonly; format selector and mutation actions disabled before start; preview and model tabs visible; OpenAPI help scrolls (840px client height, 1290px content). | No horizontal document overflow; editor toolbar and format guidance fit; embedded answer empty and readonly with navigation hidden. |
| Sequence Lab | `sequence.puml` / PlantUML | Fresh editor empty and locked; PlantUML help and example correct; start and formatting work; eight-participant diagram renders; SVG export becomes available. Focus ring measured as a 2px inset outline. | Correct filename after module load; actions wrap; no horizontal document overflow in regular or embedded mode. |
| Requirements Lab | `requirements.md` / Markdown | Fresh editor empty and locked; after start, headings, numbered steps, bullets, table, and validation message render at readable sizes. | Correct filename, wrapping actions, empty readonly embedded editor; no horizontal document overflow. |
| Review Lab | `review.md` / Markdown | Fresh review and corrected-fragment fields empty and readonly; source materials distinguish task text from deliberately flawed material; code blocks wrap inside the preview. | Correct filename and readable source blocks; empty readonly embedded editor; no horizontal document overflow. |
| Integration Lab | `asyncapi.yaml` / AsyncAPI 3 | Fresh contract, JSON example, and failure-scenario fields empty and readonly; disabled schema/example actions are consistent before start. | Correct filename, wrapping toolbars and tool cards; empty readonly embedded editor; no horizontal document overflow. |
| State Lab | `states.json` / JSON; preview labeled PlantUML | Fresh model empty and locked; help distinguishes JSON input from PlantUML rendering; JSON formatting works after start; guard checkbox and event buttons appear for the entered model. | Correct filename and preview label; simulator sections fit; empty readonly embedded editor; no horizontal document overflow. |
| BPMN Lab | `process.bpmn` / BPMN XML | Blank XML and empty visual canvas before start; readonly palette is hidden; start enables the palette while the XML stays empty until an action. | Source/canvas columns fit; action headings wrap; empty readonly embedded editor; no horizontal document overflow. |
| Architecture Lab | `architecture.puml` / PlantUML | Fresh editor empty and locked; PlantUML/C4 help matches the format; entered component diagram renders and formats. | Correct filename; wrapping actions; 1024px and 901px geometry checks pass; initial embedded editor empty and readonly. |

## Diagram readability evidence

At 1363px desktop width the Sequence preview was 529px wide and the rendered SVG was **1062 × 435px**, with 14px labels. Its scroll width was 1102px including preview padding, while the document remained within 1348px available width. The Architecture example was 937px wide in the same 529px preview. Both therefore scroll inside their own panel without horizontal page overflow or unreadable scaling.

## Catalog and builder

The catalog displayed ten lab cards with the expected domain, grade, exercise, and duration metadata. Applying the “Все лаборатории” profile produced ten builder rows. At the desktop viewport, every select, minutes input, and row action remained within its row bounds. The catalog and builder also loaded at the medium iframe width without horizontal document overflow.

## Boundaries

This is a focused visual/source audit in the provided Chromium environment, not cross-browser accessibility certification. Native iOS/Android behavior and new mobile interaction requirements remain separate work. Print has a containment override for large SVGs but was not validated through a browser print dialog. Backend, synchronization, semantic validators, and import/export round trips are covered by the main task's functional checks; this document does not claim those were repeated by the UI agent.

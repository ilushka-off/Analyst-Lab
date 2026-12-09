# Server catalogue data

`catalog.json` is exported deterministically from the current authoritative JavaScript exercise catalogue and private assessor modules. The new backend reads this file as data; serving APIs does not require JavaScript or a Node subprocess.

Regenerate from the project root:

```sh
node backend/tools/export_catalog.mjs
node backend/tools/export_catalog.mjs --check
```

The file includes **13 labs × 5 domains × 4 grades**, with **268 exercises**, **260 default selections** and **1072 rubric/material combinations**. SQL has multiple exercises in some grades, so its exercise count exceeds the minimum product of lab/domain/grade counts.

Schema version 1:

- `modules`, `domains`, `grades`: neutral metadata. Grade identifiers are `junior`, `middle`, `middle_plus`, `senior`.
- `exercisesByLabDomain["lab:domain"]`: ordered complete exercise arrays. Each exercise keeps its original ID, `lab`, `domainId`, title, description, minutes, level, format, checklist, change request and case materials when present.
- `defaults["lab:domain:grade"]`: the first/default exercise ID for that selection.
- `assessments["lab:domain:exerciseId:grade"]`: `{rubric, materials}` generated with that assigned grade override. Keeping all four grade overrides preserves old sessions whose assigned grade differs from the current catalogue classification.
- `fingerprint`: SHA-256 of compact JSON of the other fields, in their emitted order. It is stable across exports and suitable for namespacing Redis keys after catalogue changes. It is not a user credential.

Lookup compatibility:

1. A concrete exercise ID is looked up only within the requested lab/domain array.
2. The old server also treats a grade identifier used as `exerciseId` as an alias for `defaults["lab:domain:grade"]`.
3. Null or unknown exercise IDs yield `null` rubric/materials, preserving custom-task behaviour. Do not silently substitute a default rubric for a custom task.
4. A valid assigned grade override selects that grade's assessment; otherwise use the exercise's own `level`.
5. Candidate DTOs must omit `assessment`, `rubrics`, and `materials` entirely. These objects are returned only after current observer authorization.

**Private server data:** never copy this directory into frontend assets or provide an unauthenticated catalogue endpoint that returns assessor material. Redis may cache these deterministic objects, but every request still requires fresh database authorization before they can be returned.

# P2 browser acceptance

## Current installation audit

Audited the running installation at `http://localhost:8080` using a separate headless Chrome context. Logged in as the QA teacher. API requests were guarded: only GET/HEAD/OPTIONS and login/logout POST were permitted. The audit made no study-data writes and attempted no blocked mutations.

Captured the ER page and `/interview.html#builder` in light/dark themes at 1440, 1280 and 390 CSS pixels: 12 screenshots in `.sites-runtime/p2-ui-qa/current/`.

Observed defects:

- Neither authenticated ER nor interview header offered logout.
- The direct builder hash opened at the page hero, leaving the form below the complete laboratory catalog. The initial active header item remained “Лаборатории”.
- The ER desktop header occupied 125px in two rows, with two competing interview links and several equally prominent actions.
- At 1280px, the ER source editor narrowed to 384px while the preview retained more space.
- At 390px, the ER header occupied 312px and the editor began at y=521. The document actions wrapped into three rows; the task brief required finding a small “Условие” control.
- At 390px, the interview header occupied 222px, with its theme selector stranded on a separate row. Builder module selectors collapsed to roughly 63px, clipping their labels while other fields had available width.
- No page-wide horizontal overflow occurred in these 12 states.

## Isolated preview acceptance

The acceptance script is `scripts/p2-ui-qa.mjs`. It permits only local loopback installations. Default target: `http://localhost:8083`. Port 8080 accepts only the explicit `main` mode: a request guard permits reads, authentication and interview presence; it blocks study mutations. The API request helper additionally rejects primary writes.

Provide a private password through `QA_PASSWORD_FILE` (a file with mode 0600) or `QA_PASSWORD`. Cookies, interview tokens and full interview URLs remain in memory. The script does not generate HAR files, traces, storage-state files or link-dialog screenshots.

The script exercises representative cases, not every task/domain/grade combination:

- Customer, Observability and Data Flow standalone editing, start/finish locks, reload, three widths, both themes, answer JSON export/import.
- Customer scenario questions, revealed facts, an explicitly unknown question and persistence within the answer artifact.
- Data Flow source and its separate JSON schema editor.
- Student account practice, saved answer reload and a visible progress entry.
- An isolated QA course, lesson, group and three assigned homework tasks, followed through save, finish and student progress.
- A three-stage interview built through the UI, sequential candidate edits and finishes, observer read-only synchronization, and three separate one-stage interviews with actual one-minute deadline locks. The server requires finishing the active stage before starting another.
- Student/teacher/admin role boundaries and visible logout from ER and interview headers.
- All 16 laboratory headers and editors at 1440/390 CSS pixels in light/dark themes, including menu, help and create/share dialog interactions; learning pages for three roles. These are narrow browser-window checks, not a separate phone product.
- Three print documents, including the customer transcript and Data Flow JSON; one free-form release question.
- Loading-state completion on all 13 generic laboratories and restoration of a valid local draft.

Run only against the isolated preview, for example:

```sh
QA_BASE=http://localhost:8083 QA_PASSWORD_FILE=/private/tmp/p2-qa-password node scripts/p2-ui-qa.mjs
```

`QA_MODES` can select `standalone,practice,assignment,interview,smoke,accounts,closure,status`. Screenshots and sanitized results go to `.sites-runtime/p2-ui-qa/accepted/` by default. For guarded primary verification use `QA_BASE=http://localhost:8080 QA_MODES=main`; `QA_ROLES=student` narrows this check to one role. No fixture mode can run on port 8080.

## Results

Accepted evidence is restricted to `.sites-runtime/p2-ui-qa/accepted/latest/allowlist.txt`: 64 distinct passed checks (60 isolated-preview checks and 4 primary read-only checks), 150 selected screenshots, no unresolved failures, no JavaScript page errors and no HTTP 500 responses. Raw and intermediate runs are kept separately in `.sites-runtime/p2-ui-qa/attempts/`. Functional checks were followed by final header regression and the focused loading-status regression; only affected checks were repeated.

Three separate CLI checks proved that fixture modes on port 8080, mixed main/fixture modes, and port 8081 are rejected before credential loading or browser launch. These checks are not added to the 64 browser-check total.

Final build: `e94e6f764a6b745e2271423a`. The primary installation showed 16 laboratory cards, correct scoped P2 API responses for all three roles, visible logout, and the teacher/admin builder with the student builder hidden. Both themes and 1440/390 browser widths fit without page-wide horizontal overflow. The main audit attempted no study mutations; two presence POSTs were allowed while opening an existing read-only answer.

The pre-existing 75-character student answer remained read only and retained SHA-256 `68b879d9efec1ee123e28874ec9f5c2a883fca95e20e04bba40b6a1848e8b85f` after reload. Primary authentication sessions were the only other permitted writes. No primary course, assignment, answer, checkpoint or timer changes were made.

This is representative browser acceptance, not an exhaustive run of every domain, grade and exercise. Print evidence verifies the rendered print document; no PDF file was generated by this harness.

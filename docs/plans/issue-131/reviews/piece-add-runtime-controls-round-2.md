# Piece review: `add-runtime-controls` (round 2)

## Verdict

Approved. The runtime presentation and URL-backed native filter satisfy the scoped behavior, accessibility, composition, and clearing requirements. Round 2 adds matching 1280x720 before/after PNGs from the same fixture plus descriptive captions in the visual-evidence manifest; the after image shows the Runtime column and a selected GitHub filter.

Focused browser tests passed all 27 tests, and `npm run check` completed with zero errors or warnings. The broader `npm test` and coverage runs each reached 3,205 passing tests but failed one unrelated portal hydration test because the installed `playwright-core` lacks `lib/vite/traceViewer/index.html`; the frontend production bundle compiled successfully, after which the artifact script failed because `node` is unavailable on Bash's PATH in this Windows environment.

```json
{
  "schemaVersion": 2,
  "pieceId": "add-runtime-controls",
  "round": 2,
  "headSha": "47bcb923d761814bb675b429f57547da2d1c9994",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "RunsPage.svelte renders scope=\"col\" Runtime headers and text badges in active and finished tables; ActiveRuns.svelte renders the normalized badge in connection-list rows."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "runtimeText maps missing and unknown values to Unknown, and runtime filtering compares only normalized matches so Unknown appears solely under All."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "The labeled native select exposes All, GitHub, software-factory, and BYOC; browser tests cover focus, ArrowDown selection, and clearing to the full list."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "The runtime predicate intersects scoped runs with search, stage, and facets before the existing sort; the resulting list is then partitioned by the existing grouping logic."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "setRuntimeFilter replaces only runtime in the current URL and deletes only that key for All; tests preserve repo and view parameters and verify navigation notification."
    },
    {
      "index": 6,
      "status": "pass",
      "evidence": "Focused component tests cover every known label, Unknown, active/finished tables, filter composition, sorting coexistence, URL initialization, keyboard input, and clearing."
    },
    {
      "index": 7,
      "status": "pass",
      "evidence": "Round 2 adds captioned before/after manifest entries and valid 1280x720 PNGs of the same fixture; after shows the Runtime column, GitHub badge, and GitHub filter selected."
    }
  ],
  "findings": []
}
```

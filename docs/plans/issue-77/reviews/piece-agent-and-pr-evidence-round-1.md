# Review: Enforce screenshots in agent runs and pull requests, round 1

The guidance and readiness checks are present, but label propagation and
changed-file classification leave gaps in frontend enforcement and alter
backend-only readiness.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/phases/planning.ts",
      "line": 52,
      "summary": "The planner receives the issue title and body but not its labels. When frontend classification is conveyed by a live label alone, the planner cannot apply its label-based screenshot guidance or preserve that context in the relevant piece.",
      "suggestion": "Pass the live issue labels or a safely derived frontend classification into the planner prompt and preserve the applicable context in the generated piece."
    },
    {
      "severity": "high",
      "path": "src/server/runs/pull-checks.ts",
      "line": 58,
      "summary": "For a piece PR, the piece issue replaces the parent issue as the label source. Filed piece issues have no inherited labels, so adding a frontend label to the parent can leave a frontend piece unclassified and allow its PR through without screenshots when the file heuristic also misses the change.",
      "suggestion": "Preserve the relevant parent frontend context for each frontend piece and re-evaluate live labels at its readiness boundary without imposing screenshots on unrelated backend-only pieces."
    },
    {
      "severity": "high",
      "path": "src/server/runs/pull-checks.ts",
      "line": 39,
      "summary": "The changed-file heuristic misses UI behavior changes in ordinary JavaScript or TypeScript outside its named directories, such as src/client/navigation.ts. With no qualifying label, such a frontend PR can become ready without any visual evidence.",
      "suggestion": "Use a sufficiently reliable UI-change signal for supported repository layouts, including client-side JavaScript and TypeScript, and cover an unlabeled UI change outside the current directory list."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/pull-checks.ts",
      "line": 39,
      "summary": "Every HTML or SVG file outside the excluded directories is treated as a UI change. A backend-only change to a server-side invoice HTML template or an SVG processing fixture therefore requires screenshots despite changing no UI/UX behavior.",
      "suggestion": "Distinguish frontend UI assets from non-UI server files when deriving the behavior signal, and test backend-only HTML and SVG changes."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/pull-checks.ts",
      "line": 54,
      "summary": "An incomplete file listing blocks readiness before frontend classification, even for backend-only PRs. GitHub listings reaching 3,000 files are always marked incomplete, so an otherwise ready backend-only PR of that size remains in visual-evidence attention indefinitely.",
      "suggestion": "Provide a reliable way to resolve incomplete listings or otherwise preserve backend-only readiness without silently bypassing validation for frontend changes."
    }
  ]
}
```

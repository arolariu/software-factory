# Review: Enforce screenshots in agent runs and pull requests, round 2

The planner now receives live labels, and common client and server paths are
covered. Readiness still misses frontend context and some UI changes, while
other non-frontend or complete-evidence runs can remain blocked.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/pull-checks.ts",
      "line": 59,
      "summary": "A piece issue replaces its parent as the label source. Piece issues are filed without inherited labels, so adding a frontend label to the parent does not activate the rule for an applicable piece whose changed files do not match the heuristic.",
      "suggestion": "Preserve and re-evaluate the parent frontend context for applicable pieces while avoiding a screenshot requirement for unrelated backend-only pieces."
    },
    {
      "severity": "high",
      "path": "src/server/runs/pull-checks.ts",
      "line": 39,
      "summary": "The unconditional server and backend directory exclusion also skips rendered UI files, such as a server-rendered src/server/views/dashboard.html. An unlabeled PR changing that page can become ready without screenshots.",
      "suggestion": "Distinguish rendered UI paths from backend-only templates and fixtures, including server-rendered pages, and add an unlabeled frontend regression."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/pull-checks.ts",
      "line": 40,
      "summary": "HTML and SVG files outside the excluded directories are still all classified as UI changes. For example, a backend-only templates/invoice.html or test-data/diagram.svg change requires screenshots even if it changes no UI behavior.",
      "suggestion": "Use a more discriminating UI-change signal for HTML and SVG assets and test backend-only templates and processing data outside the named exclusions."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/pull-checks.ts",
      "line": 55,
      "summary": "An incomplete file listing blocks readiness before classification or evidence validation. GitHub listings reaching 3,000 files are always marked incomplete, so backend-only PRs and frontend PRs with valid evidence can remain blocked indefinitely.",
      "suggestion": "Provide a reliable way to resolve incomplete listings or preserve readiness for verified backend-only and valid-evidence PRs without silently bypassing frontend enforcement."
    },
    {
      "severity": "high",
      "path": "src/server/runs/github-managed/pull.ts",
      "line": 25,
      "summary": "A merged PR transitions directly to completed from any live state without checking visual evidence. If an owner merges a frontend PR on GitHub while the run is waiting for missing screenshots, the next poll accepts the run as completed despite the missing evidence.",
      "suggestion": "Revalidate the merged PR's live labels, changed files, and description before accepting run completion, and retain an actionable attention path when the evidence is invalid."
    }
  ]
}
```

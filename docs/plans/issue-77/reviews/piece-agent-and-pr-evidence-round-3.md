# Review: Enforce screenshots in agent runs and pull requests, round 3

The merged-PR check and several path cases are now covered. Classification
and incomplete listings still leave acceptance gaps.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/pull-checks.ts",
      "line": 70,
      "summary": "Parent frontend labels apply to a piece only when its title or scope contains one of the policy's UI keywords. A frontend piece titled 'Improve navigation' that changes src/lib/router.ts matches neither this text heuristic nor the file heuristic, so adding the parent frontend label still lets it become ready without screenshots.",
      "suggestion": "Preserve an explicit, piece-specific frontend classification from planning and combine it with the live parent label at readiness, without applying that label to unrelated backend pieces."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/pull-checks.ts",
      "line": 70,
      "summary": "The same keyword heuristic treats exclusions as positive UI signals. A backend piece whose scope says 'No UI changes' inherits a frontend parent label and is blocked for screenshots even though its changed files are backend-only.",
      "suggestion": "Use a piece-specific positive UI signal that respects exclusions, and cover a backend-only piece with an explicit no-UI scope."
    },
    {
      "severity": "high",
      "path": "src/server/runs/pull-checks.ts",
      "line": 42,
      "summary": "The templates exclusion misses server-rendered UI when it is stored under a templates directory, such as src/server/templates/dashboard.html. An unlabeled PR changing that page is classified as backend-only and may become ready without visual evidence.",
      "suggestion": "Derive a reliable UI-change signal that covers rendered page templates while distinguishing backend-only templates, and add an unlabeled template regression."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/pull-checks.ts",
      "line": 65,
      "summary": "A backend-only PR exceeding GitHub's 3,000-file listing limit still cannot become ready without screenshots, even though the piece requires non-frontend readiness to remain unchanged. Rechecking cannot recover while the listing stays truncated.",
      "suggestion": "Provide a complete changed-file source or another reliable way to establish backend-only classification without silently bypassing frontend enforcement."
    },
    {
      "severity": "high",
      "path": "src/server/runs/engine.ts",
      "line": 451,
      "summary": "The merge command immediately completes an already-merged PR before checking visual evidence. If a frontend label is added or screenshots are removed and the PR is externally merged before the watcher polls, the owner can invoke merge and complete the run without the required evidence.",
      "suggestion": "Revalidate the merged PR's current evidence before accepting completion on this path, and retain an actionable recovery path for invalid evidence."
    }
  ]
}
```

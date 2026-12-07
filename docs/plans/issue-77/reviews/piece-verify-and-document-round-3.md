# Review: Complete edge-case verification and cross-reference documentation

The worker now rechecks evidence holds, and migration assertions match the
current schema. The following acceptance gaps remain.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/pull-checks.ts",
      "line": 70,
      "summary": "Parent frontend labels apply to a piece only when its title or scope matches UI keywords. A navigation piece changing src/lib/router.ts can bypass evidence after a parent label is added, while a backend piece saying 'No UI changes' can be held incorrectly.",
      "suggestion": "Use a reliable piece-specific UI signal with live parent labels and test relevant and unrelated pieces, including negated UI mentions and UI changes outside recognized directories."
    },
    {
      "severity": "high",
      "path": "src/server/runs/pull-checks.ts",
      "line": 42,
      "summary": "The blanket server/templates exclusion classifies an unlabeled server-rendered page such as src/server/templates/dashboard.html as backend-only, allowing readiness without visual evidence.",
      "suggestion": "Distinguish rendered UI templates from backend-only templates and exercise their addition and removal at a readiness recheck."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/pull-checks.ts",
      "line": 65,
      "summary": "A backend-only pull request exceeding GitHub's 3,000-file limit remains blocked without screenshots because its listing is incomplete. Rechecking cannot make that listing complete, contrary to unchanged non-frontend readiness.",
      "suggestion": "Use a complete changed-file source or another reliable classification method and test frontend and backend-only pull requests above the provider listing limit."
    },
    {
      "severity": "high",
      "path": "src/server/runs/plan.ts",
      "line": 71,
      "summary": "The planner response text before the JSON block is accepted as the plan summary and persisted in a revision without checking for image data. If a planner copies a data-URL screenshot from the issue into that summary, screenshot bytes enter run storage despite the documented guarantee; the new test only puts its image marker in the prompt and its transcript marker after the block.",
      "suggestion": "Prevent screenshot bytes and other prohibited session content from entering persisted plan fields, and test the planner and reviewer response paths as well as emitted events with synthetic markers."
    },
    {
      "severity": "medium",
      "path": "vitest.config.ts",
      "line": 13,
      "summary": "The last full server coverage run passed its tests but reached only 93.93% branch coverage against the unchanged 95% threshold; a separate UI coverage run reported seven failures. The full coverage acceptance check is therefore not met.",
      "suggestion": "Resolve the coverage and UI suite failures in their appropriate scope and rerun the existing full coverage command without lowering thresholds."
    }
  ]
}
```

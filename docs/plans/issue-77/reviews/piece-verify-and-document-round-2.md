# Review: Complete edge-case verification and cross-reference documentation

The merged-PR bypass is fixed and the evidence count matrix and common rechecks
are covered. Classification, automatic recovery and complete coverage
verification still have gaps.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/pull-checks.ts",
      "line": 70,
      "summary": "Parent frontend labels apply to a piece only when its title or scope matches UI keywords. A navigation piece changing src/lib/router.ts can bypass evidence after a parent label is added, while a backend piece saying 'No UI changes' can be held incorrectly.",
      "suggestion": "Use a reliable piece-specific UI signal with live parent labels and cover both relevant and unrelated pieces, including negated UI mentions and UI changes outside recognized directories."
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
      "severity": "medium",
      "path": "src/server/persistence/run-store.ts",
      "line": 172,
      "summary": "The due-run query excludes VISUAL_EVIDENCE_INVALID holds, so the worker does not automatically recheck corrected evidence as the run spec promises. The recovery test calls refreshRun directly and does not exercise worker polling.",
      "suggestion": "Make the scheduler and documented recovery contract agree, and test recovery through runNext after the polling interval without an owner refresh."
    },
    {
      "severity": "medium",
      "path": "src/server/persistence/migrations.test.ts",
      "line": 306,
      "summary": "The pinned-Node coverage run still fails on two assertions expecting schema version 18 even though migration 19 is registered. The separate UI coverage run also reports seven failures, so coverage thresholds have not been verified.",
      "suggestion": "Resolve the failing suites in their appropriate scope and rerun the existing full coverage command without lowering thresholds."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/conflicts.test.ts",
      "line": 163,
      "summary": "The confidentiality test places all synthetic markers in a PR body and checks run tables and activity only. It does not exercise actual planner or reviewer prompts and transcripts, image content, or emitted events, so the broader no-sensitive-data acceptance check remains unverified.",
      "suggestion": "Exercise synthetic markers through the relevant drafting and run session/evidence paths and inspect persisted records and emitted events for leakage, including image-content and prompt/transcript markers."
    }
  ]
}
```

# Review: Complete edge-case verification and cross-reference documentation

The count matrix, common rechecks, drafting tests and documentation are present.
The verification does not yet establish the full readiness and persistence
contract; the previous coverage run also failed.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/engine.ts",
      "line": 451,
      "summary": "The owner merge path completes an already-merged pull request before applying the shared visual-evidence policy. A frontend label or missing evidence introduced after readiness can therefore be accepted without validation, despite the ready/merge acceptance check.",
      "suggestion": "Revalidate the live merged pull request before completing it and add an integration test invoking merge after an external merge with missing evidence, followed by recovery after correction."
    },
    {
      "severity": "high",
      "path": "src/server/runs/pull-checks.ts",
      "line": 70,
      "summary": "Piece classification still relies on UI keywords in its title or scope before applying the live parent label. A frontend navigation piece without those keywords can bypass evidence, while a backend piece saying 'No UI changes' can be incorrectly held. The new recheck tests exercise only a piece's own label and a recognized Svelte path.",
      "suggestion": "Cover parent-label changes for relevant and unrelated pieces, including negated UI mentions and UI changes outside recognized directories, and use a reliable piece-specific signal when applying the parent label."
    },
    {
      "severity": "high",
      "path": "src/server/runs/pull-checks.ts",
      "line": 42,
      "summary": "The changed-file heuristic excludes server templates, including rendered UI pages such as src/server/templates/dashboard.html. An unlabeled change to that page can pass readiness without screenshots, so the existing Svelte-file recheck does not verify UI-file classification generally.",
      "suggestion": "Distinguish rendered UI templates from backend-only templates and add readiness recheck coverage for both."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/pull-checks.ts",
      "line": 65,
      "summary": "An incomplete GitHub file listing blocks a backend-only pull request without screenshots, including listings exceeding the 3,000-file limit. Rechecking cannot resolve the truncated listing, contrary to unchanged non-frontend readiness.",
      "suggestion": "Use a complete changed-file source or another reliable classification method and test both frontend and backend-only pull requests above the provider listing limit."
    },
    {
      "severity": "medium",
      "path": "src/server/persistence/migrations.test.ts",
      "line": 306,
      "summary": "The reported full coverage run fails before producing a server coverage report: two migration tests expect schema version 18 although migration 19 is registered. The separate UI coverage run also reported six failing tests, so the required coverage verification is not complete.",
      "suggestion": "Resolve the failing suites in their appropriate scope and rerun the existing full coverage command on the pinned Node version without lowering thresholds."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/conflicts.test.ts",
      "line": 94,
      "summary": "The new confidentiality assertions inspect only an image URL in the run projection and activity. They do not verify other run persistence or events, or detect copied captions, prompts, transcripts, or image content, leaving the piece's no-sensitive-data acceptance check unproven.",
      "suggestion": "Add integration assertions using synthetic markers across the evidence flow and inspect the relevant persisted run records and emitted events for absence of provider text and image content."
    }
  ]
}
```

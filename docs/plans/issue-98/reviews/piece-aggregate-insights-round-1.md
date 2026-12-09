# Aggregate Insights review

Reviewed `74382de` against the approved piece, its plan and ADR, and the pull request's merge-base diff. Bucket totals and measured-run averages share the per-run projection, but attribution, reused-source accounting and scoped query bounds need correction before this piece is complete.

```json
{
  "schemaVersion": 2,
  "pieceId": "aggregate-insights",
  "round": 1,
  "headSha": "74382de741a6290b605960c8c734c8a27c65d30b",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "fail",
      "evidence": "Model attribution uses a mutable session model for every source; a pre-window creation time can also suppress cumulative coverage from in-window observations."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "Each measured run contributes its projected total to exactly one shared-classifier bucket; bucket counts and credits use the same per-run totals as the summary."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "merge counts runs with non-null credits and returns null for a zero measured-run denominator; tests cover measured, zero-credit and empty populations."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "Blank and unsupported attribution are normalized, but unresolved automatic model selection is reported as the model auto instead of Unknown."
    },
    {
      "index": 5,
      "status": "fail",
      "evidence": "The forced time-index candidate scan is not bounded by requester or repository; the final sort also materializes the complete selected histories before yielding."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/server/runs/insights.ts",
      "line": 53,
      "summary": "Checkpoints for earlier tasks are attributed to the session's current model after a task switch.",
      "suggestion": "Preserve or recover source-specific model provenance, and attribute checkpoints whose original model cannot be established to Unknown. Add a test where one session observes two tasks with different models and both retain measured checkpoints."
    },
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/server/runs/insights.ts",
      "line": 58,
      "summary": "Reused-source coverage is dropped when a contributing session was created before the window, even if all its observations are in the window.",
      "suggestion": "Apply the specified observation-time window to coverage safely without dropping in-window cumulative usage. Test an earlier-created session observed in-window with 2 credits followed by a reused session observed in-window with cumulative coverage of 5 and an unknown delta; the projection currently reports 2 instead of 5."
    },
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "src/server/runs/insights.ts",
      "line": 53,
      "summary": "Unresolved automatic model selection is reported as auto rather than Unknown.",
      "suggestion": "Normalize an unresolved auto model to Unknown, including when a GitHub-managed task has usage but the provider did not supply its actual model. Add a regression test for that case."
    },
    {
      "severity": "medium",
      "criterionIndex": 5,
      "path": "src/server/persistence/run-store.ts",
      "line": 104,
      "summary": "Candidate selection scans every session in the time window before applying requester, connection and repository scope.",
      "suggestion": "Use a scope-aware indexed selection strategy and test a narrow authorized repository against a large population of unrelated in-window sessions. The existing empty-connection shortcut does not bound non-empty narrow scopes."
    },
    {
      "severity": "medium",
      "criterionIndex": 5,
      "path": "src/server/persistence/run-store.ts",
      "line": 122,
      "summary": "The global ORDER BY materializes all selected session and checkpoint histories before the generator yields its first run.",
      "suggestion": "Retrieve selected histories in bounded run-grouped batches or an index-supported order without a full-result temporary sort. Exercise the query plan with many matching runs and long histories, not just ten matching sessions."
    }
  ]
}
```

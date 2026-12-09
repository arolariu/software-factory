# Review: `refresh-feedback` round 1

The Runs page calls the existing refresh endpoint for filtered conflict-held
rows with a four-request concurrency bound, and reloads the overview. The
detail page uses the same endpoint, preserves guided relaunch for a held run,
and offers merge from the server's action DTO. The focused browser tests pass
(73 tests), including a partial-failure scenario and the normal recovery path.

Four blocking feedback and recovery cases are not covered. The detail page
discards the returned run and silently retains the old projection if its
subsequent read fails; typed provider failures also show an unrecognized
reason instead of a meaningful check failure. The Runs page counts every
non-ready result as unchanged even when reconciliation changed the problem,
and identifies failed runs by issue number alone, which is ambiguous across
repositories.

```json
{
  "schemaVersion": 2,
  "pieceId": "refresh-feedback",
  "round": 1,
  "headSha": "c6c9da728f4da280a4c9b44828ff90c32989031f",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "RunsPage.svelte selects filtered conflict-held rows, calls refreshRun with at most four workers, and reloads the overview; RunsPage.test.ts exercises recovery and the concurrency bound."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "RunDetailPage.svelte discards the returned detail before reloading and maps typed PROVIDER_ERROR to an unrecognized reason; a failed reload leaves the old state displayed despite a successful refresh."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "ConflictRecovery.svelte keeps guided relaunch available for needs_attention conflict problems, and the detail browser test verifies it remains visible after an unchanged refresh."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "The merge control uses the server merge availability and merge-ready pending item, and the browser test verifies it appears after the recovered ready_for_review DTO is loaded."
    },
    {
      "index": 5,
      "status": "fail",
      "evidence": "A failed refresh is identified only by work-item number, so failures cannot be distinguished when displayed repositories have the same issue number."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 207,
      "summary": "A successful reconciliation is used only for the notice, not the displayed detail; if the following GET fails, the page silently shows the old conflict state and no merge action despite saying the run was updated.",
      "suggestion": "Apply the returned run detail to the displayed state while handling concurrent reads safely, or otherwise ensure the reconciled result is displayed and reload failures are visible. Add a test where POST returns ready_for_review and the subsequent GET fails."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 209,
      "summary": "Typed GitHub refresh failures such as PROVIDER_ERROR are sent to reasonText, which renders 'Unavailable · reason not recognized' instead of explaining that the check failed.",
      "suggestion": "Map refresh provider and transient errors to clear check-failure feedback while preserving actionable access errors; test a typed PROVIDER_ERROR response rather than only an empty 503."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/RunsPage.svelte",
      "line": 160,
      "summary": "Every successful response other than ready_for_review is counted as unchanged, including a conflicted PR that replaces the timeout problem with CONFLICT_RESOLUTION_FAILED.",
      "suggestion": "Compare the returned reconciliation state with the original row and report changed-but-held outcomes accurately rather than labeling them unchanged. Cover a timeout-to-conflict transition in the browser test."
    },
    {
      "severity": "medium",
      "criterionIndex": 5,
      "path": "src/web/runs/RunsPage.svelte",
      "line": 163,
      "summary": "The failure list contains only the issue number, which is not unique across repositories and can leave the owner unable to identify which run failed.",
      "suggestion": "Identify each failed run unambiguously, for example with its repository and issue number or a run link, and test two displayed repositories with the same issue number."
    }
  ]
}
```

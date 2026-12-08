# Review: document guided conflict re-launch

The lifecycle and persistence documentation covers the intended recovery flow,
and the focused suites passed. Full verification and parts of the requested
documentation evidence remain incomplete.

## Verdict

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/hydrate-costs.test.ts",
      "line": 19,
      "summary": "The pinned-Node check fails because this NewRun fixture lacks merger. Server coverage also fails 16 tests using the fixture and two main.test.ts tests with stale migration-version expectations, so full verification does not pass.",
      "suggestion": "Update the affected fixtures and migration expectations, then rerun the pinned-Node check and full server coverage."
    },
    {
      "severity": "medium",
      "path": "src/web/work/WorkPages.test.ts",
      "summary": "The separately run UI coverage suite reports six failures across WorkPages.test.ts, RunLaunch.test.ts, and type-floor.test.ts. The required full verification therefore does not pass even though the focused browser tests pass.",
      "suggestion": "Investigate and resolve the failing UI tests, then rerun the full coverage command and record the results."
    },
    {
      "severity": "medium",
      "path": "docs/plans/issue-76/plan.md",
      "line": 341,
      "summary": "The PR description identifies the PR #47 conflict files and baseline failure but still describes a proposed design rather than the actual fixes. It also omits the touched ADRs and verification evidence required by the plan ADR.",
      "suggestion": "Update the PR description to summarize the implemented fixes, name the affected ADRs, and report verification results and any remaining failures accurately."
    },
    {
      "severity": "low",
      "path": "docs/architecture/diagrams/s5-github-managed-run.md",
      "line": 138,
      "summary": "The sequence emits ready_for_review unconditionally after the optional re-launch block, including after its failure branch reported needs_attention. The message label states a condition, but the drawn path contradicts the retryable-failure lifecycle.",
      "suggestion": "Place readiness in an explicit success or skipped branch and end the failure path at needs_attention."
    }
  ]
}
```

# Recover timed-out conflict resolution from live pull-request state

## Problem

Software Factory copies a 30-minute deadline into
`run_conflict_stages`. When that deadline is exhausted, the run engine's
`expireConflict` path records `CONFLICT_RESOLUTION_TIMEOUT` on both the active
attempt and the conflict stage, retires the resolver session, and moves the run
to `needs_attention` (`src/server/runs/engine.ts`). The same terminal failure
is recorded by the conflict orchestrator when validation itself crosses the
deadline (`src/server/runs/github-managed/conflicts.ts`). This fail-safe is
appropriate for an unattended pass, but the resulting attention state is not
currently a live-state reconciliation input.

The two visible Refresh controls do not remove the inconsistency. The Runs
page Refresh only reloads `GET /api/runs`, which projects persisted rows and
does not advance any run. The in-run **Check GitHub status** control calls
`POST /api/runs/:id/refresh`, and that advances the engine immediately, but
the GitHub-managed phase map has no conflict phase for `needs_attention`.
Consequently, a timed-out run is loaded without calling
`githubConflicts`, even when GitHub now reports a clean, mergeable pull
request. The existing conflict **Recheck** command is separate: it resets the
stage and changes the run back to `resolving_conflicts`, which is why some
recovery is possible only after that action.

This matters because merge availability follows the run state. `merge` is
offered only in `ready_for_review`, ADR 0026 requires the conflict stage to
finish as `skipped` or `resolved`, and the merge endpoint independently
rejects a failed stage. A stage timeout therefore blocks merge even when the
latest provider evidence shows that the resolver's work succeeded. Existing
stuck rows need reconciliation on refresh without a schema migration.

## Goals

- Make explicit run refresh reconcile a timeout-held conflict stage against
  the current GitHub pull-request head, mergeability, required checks and the
  existing marker and lineage validation.
- Treat a valid clean pull request as authoritative evidence that resolution
  completed: resolve the conflict stage, clear attention, enter
  `ready_for_review`, and enable the same owner-controlled merge action.
- Keep real conflicts or validation failures in `needs_attention` with an
  accurate safe message and the existing owner-guided re-launch action.
- Reconcile the latest conflict attempt and stage outcome together so refresh
  cannot leave a resolved attempt paired with a failed stage or the reverse.
- Make the Runs page Refresh recheck affected runs as well as reload their
  projections, while keeping the in-run refresh path authoritative in the
  backend.
- Give both controls explicit success, unchanged and failure feedback, and
  leave persisted state untouched when a GitHub read fails.
- Cover clean recovery, still-conflicted PRs, stale resolved-attempt evidence,
  API failure safety, repeated refreshes and merge activation.

## Non-goals

- Changing conflict timeout durations, automatic-attempt limits, the resolver
  prompt or the resolver's model.
- Automatically merging, retrying an uncertain external write or falling back
  to a different runtime.
- Replacing the owner-guided **Re-launch with instructions** path.
- Changing repository Sync, polling unrelated runs, adding feature switches
  or introducing a database migration.

## Approach

### Reconcile in the run engine

Add one narrowly scoped, idempotent refresh reconciliation path for a
GitHub-managed run whose attention is a conflict-stage problem. It will read
the current open pull request before changing the timeout-held state. If the
read fails, the run refresh will surface the typed error and retain the prior
stage, attempt, attention and merge state.

Successful evidence uses the existing conflict classifier and validation
pipeline rather than a UI copy of mergeability rules. For a clean PR, the
reconciliation path reopens only transient conflict validation, verifies the
head has not moved during the read, required checks have passed, lineage and
marker scans are complete, and visual-evidence gates remain satisfied. It
then atomically records the current head, marks the latest attempt and stage
as resolved, clears conflict attention and enters `ready_for_review`.
No resolver request is posted when validation can be settled from live
evidence.

For a PR that is still conflicted, the path leaves it in `needs_attention`
and records one accurate conflict-stage problem for the current head. The
latest attempt cannot remain `resolved` for that same evidence if the stage
is failed. A refresh with indeterminate GitHub mergeability is a safe no-op
with an unchanged result, not a guess that the PR is clean.

The original copied deadline continues to stop the automatic resolver.
Reconciliation is an explicit owner refresh, so it does not extend the
automatic stage clock or exceed attempt limits. Re-running it after a
successful recovery is harmless because the run has already left the
timeout-held state and no new external write is created. Existing
ledger/effect uncertainty, request-id and Stop behavior stay unchanged.

```mermaid
flowchart TD
  refresh["Owner chooses Refresh or Check GitHub status"] --> read["Refresh live pull request"]
  read -->|GitHub error| preserve["Keep persisted stage and attempts<br/>show an error"]
  read -->|still computing| unchanged["Keep needs_attention<br/>say no new evidence"]
  read --> conflict{"Live mergeability?"}
  conflict -->|conflicted| attention["Keep needs_attention<br/>attempt and stage agree"]
  conflict -->|clean| validate["Re-run checks, head, lineage,<br/>markers and visual gate"]
  validate -->|not valid yet or failed| attention
  validate -->|valid| commit["Atomically resolve latest attempt<br/>and stage, clear attention"]
  commit --> ready["ready_for_review<br/>owner merge enabled"]
  attention --> relaunch["Re-launch with instructions stays available"]
```

### Refresh every affected control through the same result

The in-run control continues to call the run refresh endpoint; it compares
the returned run with the refresh snapshot and reports that state changed,
no new reconciliation evidence was available, or the request failed. The
Runs page uses the same endpoint for timeout-held conflict rows in the
displayed overview before loading the overview again. It reports how many
runs recovered, remained unchanged or could not be checked, while retaining
partial list data when one run refresh fails.

Both paths wait for backend state rather than interpreting GitHub pull data in
Svelte. Merge presentation and action availability remain projections of the
returned `ready_for_review` state and server action DTO; the final merge
endpoint keeps its live head, conflict-stage and mergeability guards.

### Regression evidence and documentation

Backend tests will construct already-stuck runs with expired deadlines and
then change the fake GitHub pull to clean or dirty. They will assert idempotent
recovery, consistent attempt/stage outcomes, no state mutation on API failure,
and merge availability only after success. Frontend browser tests will cover
both Refresh controls and unchanged/error notices. Existing conflict retry
tests continue to prove that genuinely conflicted PRs can be relaunched with
guidance.

The final implementation piece updates only directly affected run-engine and
S5/M1 lifecycle wording and diagrams. It records the timeout location, why the
old refresh dispatch missed `needs_attention`, and the reconciled merge gate
in the pull-request description.

## Risks

- **A stale or partial GitHub read could make a conflicted PR look recoverable.**
  Reconcile only a head-bound complete read; re-read after validation and
  retain fail-closed lineage, check, marker and visual-evidence gates.
- **Refresh could silently reset or extend the copied timeout.**
  Keep automatic expiry unchanged. The reconciliation state is entered only
  by an explicit refresh and is bounded by that request, not by a new
  resolver timeout or attempt.
- **A provider failure could overwrite the useful attention state.**
  Read first and commit reconciliation only from complete successful
  evidence; preserve prior rows on failure and surface a typed error.
- **The Runs page could fan out too many provider calls.**
  Limit the refresh fan-out to visible runs held specifically by a conflict
  problem, execute with bounded concurrency, and use each run's existing
  single-flight serialization.
- **Attempt history could be rewritten inaccurately.**
  Only reconcile the active/latest unresolved evidence for the bound head;
  older completed attempts remain historical, and the latest outcome and
  stage commit in one transaction.
- **A recovered run could still be merged on stale data.**
  Recovery only enables the action; `executeMerge` continues to re-read the
  live pull, head, conflict evidence and checks before marking ready or
  merging.

## Pieces

The pieces below are implemented and reviewed independently in dependency
order within this pull request. The implementation PR remains a draft until
all evidence is complete.

```json
{
  "schemaVersion": 2,
  "issueNumber": 105,
  "summary": "Reconcile conflict-resolution timeouts from authoritative GitHub pull-request state during explicit refresh, keep failed and successful attempt/stage records consistent, and make both portal refresh controls report the backend result without weakening live merge guards.",
  "goal": "Recover a clean mergeable run from a stale CONFLICT_RESOLUTION_TIMEOUT while preserving needs-attention and guided relaunch for genuine conflicts.",
  "nonGoals": [
    "Do not change conflict timeout durations, attempt limits, resolver prompts or model selection.",
    "Do not redesign automatic conflict resolution, add runtime fallback or retry uncertain external writes.",
    "Do not make merge automatic or replace the owner-guided conflict relaunch action.",
    "Do not add feature flags, a migration or unrelated repository Sync behavior."
  ],
  "constraints": [
    "Use the run engine as the source of truth and preserve the effect ledger, request idempotency and single-flight guarantees.",
    "Re-read and fail closed on GitHub head, mergeability, checks, lineage, markers and visual evidence before enabling merge.",
    "Keep the automatic conflict deadline and attempt limits unchanged; reconciliation is an explicit owner refresh.",
    "Preserve current state and return a typed error when a required GitHub read fails.",
    "Keep portal rendering as a thin projection of reconciled server state and server action availability.",
    "Implement colocated Vitest tests and preserve clean npm run check, build and 95% coverage."
  ],
  "risks": [
    {
      "risk": "A stale or partial GitHub read could clear a real conflict.",
      "mitigation": "Use the existing bound-head validation pipeline, re-read the pull after validation and fail closed on incomplete or indeterminate evidence."
    },
    {
      "risk": "Refreshing a timeout could accidentally extend or reset the automatic resolver deadline.",
      "mitigation": "Keep automatic expiry unchanged and make reconciliation request-scoped; never reserve or post a new resolver effect."
    },
    {
      "risk": "A GitHub failure during refresh could damage a useful needs-attention state.",
      "mitigation": "Read required provider evidence before committing, preserve prior stage and attempt rows on failure and surface the typed error."
    },
    {
      "risk": "Runs-page refresh fan-out could create excessive provider requests.",
      "mitigation": "Refresh only visible conflict-held runs, use bounded concurrency and rely on the engine's per-run serialization."
    },
    {
      "risk": "Merge could be offered from stale recovered data.",
      "mitigation": "Enable the action only from ready_for_review and retain executeMerge's live head, stage, check and mergeability validation."
    }
  ],
  "pieces": [
    {
      "id": "reconcile-timeout",
      "title": "Reconcile timed-out conflict stages on backend refresh",
      "scope": "In the run engine and GitHub-managed conflict orchestrator, add an explicit refresh-only reconciliation for timeout-held runs. Read the live PR first, reuse clean validation for checks, lineage, markers and visual evidence, atomically align the latest attempt and stage outcome, transition valid runs to ready_for_review, preserve real conflicts and all state on provider failure. Re-run safely and leave automatic deadlines, external effects and merge enforcement unchanged. Add focused engine, command/store and conflict tests.",
      "targetPaths": [
        "src/server/runs/engine.ts",
        "src/server/runs/engine.test.ts",
        "src/server/runs/github-managed/conflicts.ts",
        "src/server/runs/github-managed/conflicts.test.ts",
        "src/server/runs/github-managed/pull.ts",
        "src/server/runs/github-managed/pull.test.ts",
        "src/server/runs/commands.ts",
        "src/server/runs/commands.test.ts",
        "src/server/runs/states.ts",
        "src/server/runs/states.test.ts",
        "src/server/runs/module.ts",
        "src/server/runs/module.test.ts"
      ],
      "acceptanceChecks": [
        "An expired CONFLICT_RESOLUTION_TIMEOUT with a clean, mergeable, validated PR becomes resolved and ready_for_review after POST refresh",
        "A still-conflicted or indeterminate PR stays needs-attention or reports unchanged without starting a new resolver attempt",
        "The latest attempt and conflict stage have consistent outcomes for the bound head after every reconciliation",
        "Repeated refreshes are idempotent and GitHub API failure leaves persisted conflict state unchanged",
        "Merge remains unavailable until reconciliation succeeds, while the final merge revalidates live evidence"
      ],
      "verification": [
        "npx vitest run src/server/runs/github-managed/conflicts.test.ts",
        "npx vitest run src/server/runs/engine.test.ts src/server/runs/commands.test.ts src/server/runs/github-managed/pull.test.ts",
        "npm run check"
      ],
      "dependsOn": [],
      "visualEvidenceRequired": false
    },
    {
      "id": "refresh-feedback",
      "title": "Wire both portal refresh controls to reconciliation feedback",
      "scope": "Keep RunDetailPage's refresh as a thin call to the backend endpoint and add state-diff feedback for recovered, unchanged and failed reconciliation. Update RunsPage Refresh to invoke that endpoint only for displayed conflict-held runs with bounded concurrency, then reload the overview and report recovered, unchanged and failed counts. Preserve the conflict relaunch action and derive merge availability only from reconciled DTO state. Add focused Svelte browser-mode tests for both controls, partial failures and merge activation.",
      "targetPaths": [
        "src/web/runs/RunsPage.svelte",
        "src/web/runs/RunsPage.test.ts",
        "src/web/runs/RunDetailPage.svelte",
        "src/web/runs/RunDetailPage.test.ts",
        "src/web/runs/RunView.svelte",
        "src/web/runs/RunView.test.ts",
        "src/web/runs/run-api.ts",
        "src/web/runs/run-api.test.ts"
      ],
      "acceptanceChecks": [
        "Runs page Refresh recovers displayed timeout-held runs through the run refresh endpoint and reloads the overview",
        "Check GitHub status recovers the same run and exposes visible updated, unchanged or error feedback",
        "A genuinely conflicted run retains needs-attention and Re-launch with instructions",
        "The Merge action appears only after the returned reconciled state is ready_for_review",
        "A partial Runs page refresh failure preserves existing rows and clearly identifies failures"
      ],
      "verification": [
        "npx vitest run --config vitest.ui.config.ts src/web/runs/RunsPage.test.ts src/web/runs/RunDetailPage.test.ts src/web/runs/RunView.test.ts",
        "npm run check",
        "npm run build"
      ],
      "dependsOn": [
        "reconcile-timeout"
      ],
      "visualEvidenceRequired": true
    },
    {
      "id": "verify-document",
      "title": "Verify and document conflict-timeout recovery",
      "scope": "Update only architecture, run-engine and S5/M1 wording directly changed by explicit timeout reconciliation, preserving ADR 0026's owner merge rule and ADR 0018's ledger/state-machine guarantees. Record the root cause, automatic-refresh distinction, actual fixes and command evidence in the pull-request description. Run the complete required checks under the pinned toolchain and add before/after portal screenshots to the PR.",
      "targetPaths": [
        "docs/architecture/README.md",
        "docs/architecture/diagrams/m1-run-states.md",
        "docs/architecture/diagrams/s5-github-managed-run.md",
        "docs/adr/README.md",
        "docs/superpowers/specs/2026-11-29-run-engine-design.md",
        "docs/superpowers/specs/2026-11-29-github-native-runs-design.md"
      ],
      "acceptanceChecks": [
        "Documentation explains where timeout is recorded, why it became terminal and why each old refresh missed it",
        "State and sequence documentation show owner refresh reconciling timeout-held live evidence without automatic merge or resolver retry",
        "Full test, coverage, typecheck, Svelte-check and build evidence passes on Node 24.22.3",
        "The PR is draft, contains Closes #105 and includes relevant ADR references plus before/after screenshots",
        "The implementation remains limited to conflict reconciliation, refresh feedback and directly affected documentation"
      ],
      "verification": [
        "npm test",
        "npm run coverage",
        "npm run check",
        "npm run build"
      ],
      "dependsOn": [
        "refresh-feedback"
      ],
      "visualEvidenceRequired": true
    }
  ]
}
```

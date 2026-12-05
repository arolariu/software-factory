# Add an optional automatic conflict-resolution stage

## Problem

Software Factory can recognize a GitHub pull request's live `mergeable` and
`mergeable_state` values, but the run lifecycle has no stage between completed
review work and the existing owner-initiated merge action. A pull request whose
head conflicts with the default branch therefore remains `ready_for_review`,
shows "Merge conflicts", and can only be repaired by the owner outside the
factory.

This change is for the existing GitHub-managed pull-request lifecycle. Azure
DevOps and non-default target branches are not added by this issue.

## Goals

- Detect a pull request conflict separately from blocked or failing checks.
- Add a conditional `resolve-conflicts` stage immediately before the Merge
  station, with durable `skipped`, `running`, `resolved`, and `failed` outcomes.
- Resolve a conflicted pull request automatically through the bound runtime
  capability, without changing the final merge into an automatic write.
- Merge the current default branch into the pull-request branch, never
  force-push, preserve unrelated work, and push only after the resolver has
  checked that the merge index is complete and no conflict markers remain.
- Re-read mergeability and the required checks on the new head before exposing
  **Merge pull request**.
- Bound automatic resolution to three attempts and one 30-minute stage
  deadline, including mergeability and check revalidation.
- Make the stage and its outcome visible in run state, activity, control-room
  summaries, and the run-detail lifecycle strip.
- Keep conflicts outside merge itself: the merge endpoint must fail closed when
  live mergeability is conflicted, unknown, or stale.

## Non-goals

- Redesigning the owner-confirmed merge operation or making merging automatic.
  [ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md)
  remains authoritative: only the owner can merge the pull request.
- Automatic fallback from one runtime to another when resolution is unavailable.
- Resolution for Azure DevOps, forks, or non-default target branches that the
  current pipeline does not already support.
- A generic shell exposed to factory-managed or GitHub-managed agents. The
  resolver uses the runtime's existing declared capability.
- Storing prompts, transcripts, conflict contents, tokens, or provider error
  bodies in run state or activity.

## Approach

### Stage contract and state

Add one shared run state, `resolving_conflicts`, and one run-owned stage record
containing the outcome, attempt count, expected base and head SHAs, start time,
deadline, and a safe problem code. The record is append-free operational state;
the run activity stream records transitions and safe, actionable notes.

After implementation and review complete, the engine performs the same
pre-merge gate for every runtime:

1. Read the live pull request.
2. Treat `mergeable === false` or `mergeable_state === 'dirty'` as a conflict.
3. Treat clean/mergeable PRs as a skipped stage and enter `ready_for_review`.
4. Treat a computed or unknown value as neither success nor conflict; re-poll
   until the stage deadline rather than guessing.
5. When conflicts exist, require a runtime capability that can resolve them.
   The GitHub-managed adapter runs the resolver. A runtime that declares no
   resolver enters the clear failure/escalation path instead of falling back.
6. A resolver attempt updates the PR head. Its result is accepted only when the
   new head is based on the expected default-branch lineage, GitHub reports it
   mergeable, the new head passes the existing check policy, and no tracked
   changed file contains an unresolved conflict-marker sequence.

The pure conflict classifier and the resolver orchestration stay separate, so
both can be tested without a network or a real repository.

### Automatic resolution

The GitHub-managed resolver is a dedicated, bounded pass on the existing pull
request. Through the existing `@copilot` effect path, it instructs Copilot to
merge the latest default-branch commit into the pull-request branch, resolve
only the resulting conflicts, preserve both sides' intended behavior, run the
repository's available checks, remove all conflict markers, and push without
force. The instruction explicitly forbids editing the approved plan documents
unless they are themselves conflicted, and requires the resolver to stop
without pushing if conflicts or markers remain.

Every resolver request is a distinct ledger effect whose subject binds the
attempt, pull request, and expected base/head pair. Uncertain effects are
reconciled under [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md);
they are never blindly re-posted. A completed resolver pass that leaves the PR
dirty or failed may consume the next of at most three attempts. The third
unsuccessful attempt or the hard deadline ends the stage in `needs_attention` with
`CONFLICT_RESOLUTION_FAILED`, `CONFLICT_RESOLUTION_TIMEOUT`, or a check-specific
code and an actionable, token-free note. No path from this state enters the
merge action.

The owner merge endpoint performs an additional live conflict/head check before
marking a draft ready or calling GitHub's merge API. That closes the race where
the default branch moves after the stage passes.

```mermaid
flowchart LR
  review["Review complete"] --> inspect["Read live PR mergeability"]
  inspect -->|mergeable| skipped["Stage: skipped"]
  inspect -->|dirty / mergeable=false| resolving["Stage: resolving-conflicts"]
  skipped --> ready["ready_for_review<br/>Merge station"]
  resolving -->|resolver has a new head| validate["Verify base lineage, no markers,<br/>mergeable and required checks"]
  validate -->|valid| resolved["Stage: resolved"]
  validate -->|still conflicted and attempts remain| resolving
  validate -->|attempts or deadline exhausted| failed["needs_attention<br/>conflict-resolution failed"]
  resolved --> ready
  failed --> halt["Merge action unavailable"]
  ready --> owner["Explicit owner merge"]
  owner --> completed["completed"]
```

### Reporting

The run-detail stations become:

1. Plan
2. Approve
3. Build
4. Review
5. Resolve conflicts
6. Merge

The resolver station remains visible. A clean pull request says `Skipped · no
conflicts`; a successful repair says `Resolved`; an active pass says which
attempt is running; and a failed pass names the safe problem code with a link
to the PR. Activity records the same transitions. The Control Room continues
to offer no merge decision until `ready_for_review`; failed resolution creates
an attention item, not a merge-ready item.

## Risks and mitigations

- **A resolver can make the PR clean but introduce a semantic regression.**
  The resolver prompt restricts it to conflict integration, and the stage
  re-runs the existing required checks before merge.
- **GitHub mergeability can be `null` while computing.** The stage polls with a
  hard deadline and fails safely; it never interprets unknown as clean.
- **A branch can change during resolution or immediately before merge.**
  Effects, reconciliation, and the final merge guard bind to expected base and
  head SHAs.
- **A write outcome can be lost.** The effect ledger reconciles the pull-request
  head; it does not create duplicate resolution comments.
- **Resolution can loop after repeated conflicts.** Three attempts and a
  30-minute overall deadline bound both provider work and revalidation.
- **A resolver may leave markers.** The resolver must inspect the index and
  tracked changed content before pushing; the factory independently scans the
  resulting complete, bounded changed-file set and keeps the merge unavailable
  if scanning is incomplete or markers remain.
- **A runtime lacks safe resolution capability.** The shared stage records a
  clear capability failure; the engine never changes runtimes or performs an
  unguarded host git operation.

## Verification strategy

The implementation pieces will keep unit tests beside their modules and use the
existing Vitest suites and fake ports:

- pure classification: clean, dirty, `mergeable: false`, unknown, blocked, and
  checks-failing cases;
- no-conflict transition: stage outcome is skipped and merge remains unchanged;
- resolvable conflict: the resolver request is automatic, a new head is
  validated, checks pass, and `ready_for_review` follows;
- unresolvable conflict: attempt exhaustion produces attention and no merge;
- deadline and unknown-mergeability timeout: no infinite loop or merge;
- uncertain resolver write: no duplicate request, then reconciles by head/base
  evidence;
- stale-head race at merge: `PULL_HEAD_CHANGED` or a conflict refusal never
  calls `mergePull`;
- marker, partial file-list, and unsafe base-branch cases fail closed;
- state, control-room, run-detail, lifecycle strip, activity, and API rendering
  expose skipped, running, resolved, and failed outcomes.

The pieces will run their focused Vitest suites, then the repository's existing
type checks, coverage command, and Svelte checks. Documentation and diagram
changes will be reviewed against ADRs 0010, 0011, 0018, 0023, and 0026.

## Pieces

```json
{
  "summary": "Add a durable, capability-driven resolve-conflicts stage after review and before owner-initiated merge. The stage detects GitHub conflicts separately, skips clean PRs, automatically resolves dirty PRs with a bounded agent pass, validates the new head and checks, and exposes every outcome without permitting a conflicted merge.",
  "pieces": [
    {
      "id": "model-conflict-stage",
      "title": "Model conflict detection and the optional pre-merge stage",
      "scope": "Add the shared resolving_conflicts state, a run-owned conflict-stage record and migration, copied limits (three attempts and a 30-minute deadline), a pure GitHub mergeability classifier, state-machine transitions, and capability-gated stage selection. Record skipped, running, resolved, and failed outcomes in run status/activity. Do not implement the resolver or alter the merge action in this piece; update state and adapter contract tests plus the affected state-model docs.",
      "acceptanceChecks": [
        "Clean and checks-only states skip the stage and reach ready_for_review without changing the PR head",
        "dirty or mergeable=false is represented distinctly from blocked, failing checks, and unknown mergeability",
        "Unknown mergeability and a missing resolution capability cannot be treated as success",
        "The forward-only migration preserves existing run/effect rows and tests the new stage record"
      ],
      "dependsOn": []
    },
    {
      "id": "resolve-and-revalidate",
      "title": "Implement bounded automatic resolution and revalidation",
      "scope": "Add the GitHub-managed resolver capability and dedicated agent pass, ledger subject/effect handling, no-force/no-markers/expected-base prompt rules, head reconciliation, marker and complete-file-list validation, check revalidation, and final merge conflict guards. Enforce at most three resolution attempts and the 30-minute stage deadline, fail closed on uncertainty, and never fall back or call merge from a failed stage. Leave reporting and final documentation cross-links to the next piece.",
      "acceptanceChecks": [
        "A dirty main-target PR automatically receives a resolver request immediately before merge with no human trigger",
        "A resolved new head is mergeable, marker-free, check-validated, and then reaches ready_for_review",
        "An unresolvable conflict, timeout, incomplete marker scan, or exhausted attempts halts with an actionable conflict-resolution error",
        "Uncertain effects reconcile without duplicate resolver comments, and stale or conflicted merge attempts never call mergePull",
        "Mocked unit and integration tests cover no conflict, resolvable conflict, unresolvable conflict, retry, uncertainty, and timeout"
      ],
      "dependsOn": [
        "model-conflict-stage"
      ]
    },
    {
      "id": "report-stage-outcome",
      "title": "Expose conflict-stage outcomes in the portal and pipeline docs",
      "scope": "Add stage DTO/control-room projection fields and a Resolve conflicts station between Review and Merge. Show skipped, running, resolved, and failed facts in the Run page and activity, keep merge-ready decisions absent until resolution passes, and add actionable failure copy. Update the run engine/runtime specs, capability matrix, M1 state diagram, affected architecture overview, and ADR references. Do not redesign merge or add unrelated reporting.",
      "acceptanceChecks": [
        "Run status, Control Room, and the lifecycle strip show the conflict stage and its durable outcome",
        "A skipped stage visibly says no conflicts while a failed stage never shows a merge-ready action",
        "Activity/log copy is safe and contains no prompt, transcript, token, conflict text, or raw provider error",
        "Portal and model tests cover skipped, running, resolved, and failed rendering",
        "Pipeline/state diagrams and related architecture documentation match the implemented ordering and ADR 0026 owner-merge rule"
      ],
      "dependsOn": [
        "resolve-and-revalidate"
      ]
    }
  ]
}
```

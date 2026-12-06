# Re-launch conflict resolution with requester guidance

## Problem

The `resolve-conflicts` stage can exhaust its automatic attempts, time out, or
stop on an agent result that does not satisfy its validation. The run then
enters `needs_attention`, but the portal offers only **Recheck**. Recheck asks
the same fixed resolver path to observe the pull request again; it cannot give
the resolver semantic guidance or start a fresh, owner-requested attempt.
That leaves a deterministic dead end when the resolver needs a human decision.

Planning and implementation retries establish the useful patterns for this
work: an owner action is idempotently applied to the existing run, guidance is
bounded and trimmed, and untrusted guidance is fenced before it reaches an
agent. The current portal has an inline optional-guidance form for a failed
piece rather than a reusable dialog. This change should reuse that interaction
and request pattern without changing the planner or reviewer behavior.

The merged merger-model work is already part of the base contract. A run now
has a start-time-pinned `merger` choice, with the implementer as the fallback
for unset or historical runs. The internal resolver role maps directly to
`run.merger.model`, and a later provider-reported task model can replace the
initial configured attribution. Guided retries must consume that existing pin
instead of resolving global Settings again or inventing another model path.

### PR #47 root-cause analysis

PR #47 was not an example of a resolver failing to remove conflict markers.
Merging its head `b7d8965` into then-current `main` `f25e016` had real content
conflicts in:

- `src/web/work/IssuesPage.svelte`, where the PR's immediate-description
  rendering overlapped with create-and-start UI work on `main`; and
- `src/web/work/WorkPages.test.ts`, where both sides changed the same
  issue-creation browser coverage.

The resolver could produce a complete merge, but its required integration
check still failed. The failing assertion was the create-and-start test that
expected every form button to be disabled while a creation request was held.
The same nine-pass/one-fail result reproduced in an isolated worktree at the
exact `main` commit, proving that the failure was on the target branch rather
than in the conflict choices. The resolver then followed its stop-without-
pushing rule, and three unchanged requests reached the same baseline failure.

The root causes are therefore:

1. ordinary overlapping edits in the issue-creation UI and its browser tests;
2. a target-branch test failure, not an unresolved Git index or conflict
   marker;
3. failure reporting that described the exhaustion generically and did not
   retain a requester-visible explanation of the validation result; and
4. no owner-guided phase retry, so repeating the fixed request could not change
   either the semantic decision or the test strategy.

The implementation PR description will repeat this analysis and record the
eventual fixes. No change here repairs that unrelated baseline test.

## Goals

- Add an explicit owner action that re-launches only conflict resolution on
  the existing run and pull request.
- Accept the same bounded, trimmed, optional guidance behavior used by
  existing retry actions and validate it with the shared wire-schema style.
- Persist one immutable record for every resolver request, including its
  guidance, pinned merger model, observed provider model when available,
  expected base/head SHAs, source, outcome, and safe failure reason. Initial
  automatic requests and owner re-launches use the same history.
- Include owner guidance in the resolver request as clearly delimited,
  inert untrusted data after the non-overridable conflict-resolution rules.
- Start a fresh resolver session on the current live PR head without restarting
  planning, implementation, review, or the earlier run phases.
- Disable a launch while a resolver is active and reject stale, stopped,
  cancelled, closed-PR, or missing-target operations safely.
- Clean retry state deterministically without force-pushing or silently
  discarding commits already published to the pull request.
- Keep the action available after another failure, with the new attempt and
  its guidance visible in run history.
- Use the merged owner-facing merger control: every re-launch reserves the
  resolver from the run's pinned `merger`, including the implementer fallback
  already applied to older or unset runs. It never selects from current global
  Settings, planner, implementer-attempt or reviewer values.
- Improve conflict-stage failure notes without storing prompts, transcripts,
  tokens, raw provider bodies, or conflict contents in activity.

## Non-goals

- Changing plan approval, planner retries, implementation retries, review
  retries, or their current guidance validation.
- Restarting completed review or implementation phases.
- Adding a merge strategy, force-push, fallback runtime, generic shell, or
  host-side git operation.
- Adding a new runtime or extending conflict resolution to Azure DevOps or
  forks.
- Making the final pull-request merge automatic; ADR 0026 remains in force.
- Fixing the unrelated PR #47 target-branch browser failure as part of the
  retry feature.
- Adding feature flags, retries for arbitrary terminal runs, or a new model
  setting in this issue.

## Approach

### Owner action and lifecycle

Extend the existing `/api/runs/:id/actions` contract with a
`retry_conflicts` action and optional guidance. Reuse the existing
request-id receipt and HMAC fingerprint mechanism, so duplicate submissions
do not create duplicate resolver attempts. The guidance field follows the
existing 4,000-character `retry_piece` contract: absent or whitespace-only
input has no guidance and is allowed.

The action is available only for a GitHub-managed run held in
`needs_attention` for a conflict-stage problem and with a recorded open pull
request. It is unavailable while the conflict stage or resolver session is
running, while the run is stopping, and for stopped/cancelled/closed or
terminal runs. The command itself rechecks these preconditions inside the
same transaction that records the request; state DTO checks never replace
server authorization.

On acceptance, the command:

1. retires the failed resolver row and releases only failed ledger effects;
2. records an ordered conflict-resolution attempt with normalized guidance;
3. resets transient conflict-stage validation evidence while preserving the
   stage deadline/accounting policy and all prior attempts;
4. transitions only this stage from `needs_attention` to
   `resolving_conflicts`; and
5. schedules the existing run immediately.

It does not create pieces, plan revisions, reviews, or earlier-phase effects.
The adapter performs a live pull-request and branch read before posting the
new request. A missing or closed PR or branch produces an actionable failure
and no blind new resolver comment. A provider write that cannot be confirmed
continues through the effect ledger's recovery path.

```mermaid
flowchart LR
  failed["Conflict stage in needs_attention"] --> action["Owner selects<br/>Re-launch with instructions"]
  action --> guard["Validate run, PR, idle resolver<br/>and idempotent request"]
  guard -->|accepted| history["Append conflict attempt<br/>with bounded guidance"]
  history --> fresh["Read live base and PR head<br/>reset transient evidence"]
  fresh --> resolver["Fresh resolver request<br/>same run, branch and PR"]
  resolver -->|passes validation| ready["ready_for_review"]
  resolver -->|fails| failed
  guard -->|stopped, closed, missing or active| safe["No write<br/>actionable error"]
```

### Durable attempt history

Add a forward-only, timestamped migration for a run-owned
`run_conflict_attempts` append-only table. Each row identifies the run and
monotonic attempt, the automatic/owner trigger, bounded optional guidance, the
`run.merger.model` pinned when the resolver was reserved, expected base/head
SHAs, state/outcome, safe problem code/note, and timestamps. An optional
observed provider-model field is updated by the existing resolver-session
attribution path if GitHub later reports the model actually used; it does not
replace the configured pin. The existing `run_conflict_stages` row remains the
single mutable stage cursor; other modules access attempt writes only through
the run-store owner.

An automatic attempt is also recorded, so a later manual retry is not the only
visible history. Re-launches increment the attempt number and receive distinct
effect subjects. The append-only shape means repeated retries can each be
displayed and never overwrite why an earlier request failed.

Run detail includes an owner-scoped attempt summary: attempt number, source,
instructions, pinned merger model, provider-observed model when available,
state, and safe note. Activity contains metadata such as "Conflict resolution
retry 4 requested with owner guidance", never the raw request body. This
satisfies visible history without turning trusted events or logs into a second
copy of prompt text.

### Resolver request and deterministic workspace

Keep `conflictResolutionMention` as the one prompt-construction location.
After the fixed merge, validation, no-force, marker, plan-document, and
stop-on-failure rules, append an `owner-guidance` untrusted fence only when
guidance exists. Inert/escape the content and retain the existing 4,000-character
limit; guidance may shape conflict choices but cannot replace those rules.

Resolver model selection is not duplicated. The existing mention path already
maps the internal `resolver` role to `run.merger.model` and marks that initial
value as configured; the retry path reserves through that same function. The
attempt records the same pinned model, and its optional observed-model update
follows the existing provider attribution rule. A retry therefore remains on
the merger selected at run start, including the merger implementation's
historical implementer fallback, and never rereads Settings or falls back to a
planner/reviewer model at retry time.

Every retry starts a new resolver request rather than sending a follow-up to
a failed or waiting session. It binds to the current live PR head and base
SHA immediately before posting. The prompt requires a fresh local branch at
that head, discarding uncommitted/partial local resolution state, and refuses
to force-push. Already-pushed commits are preserved as the new starting head.
The factory's existing lineage, conflict-marker, changed-file, and required-
check validation remains authoritative. A dirty or partially resolved local
working tree therefore cannot leak from one resolver attempt to the next,
and a published head is never silently rewritten.

The resulting error path records a precise safe problem category and note:
for example, failed required checks are distinct from leftover markers,
unsupported targets, missing base/PR, resolver waiting, timeout, and provider
failure. A failed retry returns to `needs_attention` and leaves
`retryConflicts` available again.

### Portal

Replace the conflict-failure **Recheck** action with a failure card that keeps
the safe note and presents **Re-launch with instructions**. The action opens
or expands an inline guidance control matching the existing failed-piece
retry form: optional text, explicit submit, cancel, validation, and disabled
state while busy. The existing `RunView` and detailed run page share the
derived action/command behavior rather than duplicating submission rules.

The run stage remains **Resolve conflicts** while active and names the current
attempt. While `resolving_conflicts`, the action is shown disabled or absent,
not submit-able. A stopped or cancelled run has no action. A missing/closed
pull request presents the existing closure/missing-target state and offers
only safe navigation or Stop as applicable.

The attempt history is shown in the run's Sessions/Activity area without a
prompt dump. Owner guidance may be displayed in the same owner-authenticated
run detail view where other retry guidance is visible, because the owner
supplied it and it is not a provider transcript.

## Risks and mitigations

- **Guidance is prompt injection.** It is normalized, bounded, inert, and
  fenced after fixed rules; it is never copied as instructions into an
  activity label or log.
- **A duplicate click can post two resolver requests.** The existing request
  receipt, transaction, unique active resolver, and attempt-bound ledger
  subjects make admission and effect execution idempotent.
- **A retry can race a running resolver or Stop.** Availability and command
  validation are checked again in the write transaction, and the active
  session plus current run state decide whether work is allowed.
- **A previous agent may have left local changes.** Retries use a new request,
  bind to a live published head, and require a clean checkout there; no
  uncommitted workspace is carried forward.
- **A previous resolver may have pushed incomplete work.** The new attempt
  starts from and validates that published head, then remains subject to
  lineage, marker, complete-file, and check gates.
- **The PR or base can disappear between admission and execution.** The
  adapter reads both again and fails with a stable missing-target code
  instead of posting or retrying blindly.
- **Attempt history grows.** One bounded row per resolver request is retained;
  guidance is fixed at 4,000 characters and normal run retention continues to
  apply.
- **A retry could drift from the merger selected for the run.** The action and
  resolver reservation both use `run.merger`, not the current global default;
  attempt history records the requested pin separately from any later
  provider-reported attribution.
- **More retries can consume time and credits.** Only the failed
  resolve-conflicts phase is manually re-launched, with one fresh attempt per
  owner action; existing automatic stage limits remain visible and no
  background retry loop is added.

## Verification strategy

Each implementation piece includes colocated tests and preserves the existing
95% coverage thresholds. Focused coverage will include:

- schema validation and trimming for present, absent, whitespace, and
  over-limit guidance;
- idempotent duplicate request handling and transaction-time availability;
- denial while resolving, stopping, stopped, closed, terminal, or without a
  PR, plus graceful missing base/branch cases;
- one new attempt per owner retry and unchanged earlier-phase state;
- persistence and DTO projection of repeated instructions, model, heads,
  source, and failure outcome;
- fenced and inert prompt injection, with fixed resolver rules remaining
  ahead of owner guidance;
- fresh-session/new-subject behavior and use of the run's pinned merger,
  including the implementer fallback for historical runs and later
  provider-reported model attribution;
- deterministic cleanup instructions and no reuse of a dirty local
  workspace, including a prior partial or pushed head;
- phase transitions after successful and repeatedly failed retries;
- a browser test for the failure message, guidance form, cancellation,
  submit request, busy/disabled state, and action returning after failure;
- regression tests proving planner, implementer, and review retry requests are
  unchanged; and
- the full existing `npm run check` and coverage commands on the repository's
pinned Node version.

The final piece updates the affected run-engine/runtime specifications, ADR
references, data-model description, runtime capability wording, and M1/S5
diagrams. The PR description documents the PR #47 root cause and all fixes
actually made.

## Pieces

```json
{
  "summary": "Make failed GitHub-managed conflict resolution explicitly recoverable on top of the merged merger-model control: persist every attempt and owner guidance, add an idempotent phase-only retry command, reserve each fresh resolver with the run's pinned merger and build a fenced prompt, then expose a matching failure-state UX without changing earlier phases.",
  "pieces": [
    {
      "id": "persist-conflict-relaunch",
      "title": "Persist conflict attempts and admit an idempotent re-launch action",
      "scope": "Add the forward-only run-owned conflict-attempt history migration and store/DTO projection. Record the run's pinned merger separately from an optional provider-observed model. Extend the existing run-action schema and command with retry_conflicts plus optional bounded guidance, transaction-time state/PR/resolver guards, request receipts, attempt ordering, and focused store/schema/command/read tests. Do not post a resolver request or change the portal in this piece.",
      "acceptanceChecks": [
        "Duplicate request ids create exactly one attempt, and a unique accepted retry creates an immutable attempt record",
        "Each attempt records normalized guidance, trigger, the run's pinned merger, optional observed provider model, expected heads, state, and safe outcome",
        "The action is rejected while resolving or stopping and for stopped, closed, terminal, or PR-less runs",
        "Run detail exposes repeated attempts without exposing an unbounded payload"
      ],
      "dependsOn": []
    },
    {
      "id": "run-guided-conflicts",
      "title": "Run a fresh resolver attempt from guided history",
      "scope": "Connect retry_conflicts to the existing conflict-stage orchestrator. Read live PR/base state, retire the failed resolver, start a distinct fresh request and ledger subject, reset transient validation state, consume the persisted guidance in conflictResolutionMention after fixed rules, and reserve through the existing resolver-to-run.merger mapping. Preserve later provider-reported attribution separately from the configured pin. Require a clean retry workspace at the bound live head, preserve published commits, surface precise safe failures, and add prompt/orchestrator tests. Do not alter earlier phases or the final merge.",
      "acceptanceChecks": [
        "A retry restarts only conflict resolution on the same run, branch, and PR",
        "Guidance is present once in an inert, delimited owner-guidance section after non-overridable rules",
        "A retry uses a fresh resolver session and the run's pinned merger, including its existing historical implementer fallback, without rereading Settings",
        "Missing PR/base, active resolver, and stale target cases fail safely without a duplicate external write",
        "A prior uncommitted partial workspace is not reused, published heads remain intact, and another failure reopens retry"
      ],
      "dependsOn": [
        "persist-conflict-relaunch"
      ]
    },
    {
      "id": "show-conflict-relaunch",
      "title": "Expose guided conflict re-launch and attempt history in the portal",
      "scope": "Reuse the existing inline retry-guidance interaction and action API pattern in the detailed run page and compact RunView. Show a clear conflict failure note and Re-launch with instructions form, submit retry_conflicts, disable it while busy/running/stopping, render repeated attempt history, and retain existing Recheck/navigation only where still valid. Add focused Svelte browser tests and leave planner/reviewer behavior unchanged.",
      "acceptanceChecks": [
        "A failed or unresolved conflict card has a working Re-launch with instructions action",
        "Submitting guidance posts only retry_conflicts and leaves earlier phases untouched",
        "Cancel, optional guidance, busy/running disablement, repeated failure, and stopped/missing-PR states render safely",
        "The UI shows each attempt and its guidance while activity contains no raw prompt, token, transcript, or provider body",
        "Existing planning and review retry tests continue to pass unchanged"
      ],
      "dependsOn": [
        "persist-conflict-relaunch"
      ]
    },
    {
      "id": "document-conflict-relaunch",
      "title": "Document guided conflict retry and verify the lifecycle",
      "scope": "Update the run engine/runtime specs, runtime capability matrix, data model, M1 and S5 diagrams, architecture overview, glossary/ADR references, and plan-to-implementation cross-links affected by the owner re-launch. Record the PR #47 root-cause analysis and actual fixes in the pull-request description; run focused suites plus check and coverage, and inspect the final diff for unrelated changes. No production behavior belongs in this piece.",
      "acceptanceChecks": [
        "The run lifecycle docs show failed conflict resolution, owner-guided re-launch, fresh attempt, and return to success or retryable failure",
        "Persistence docs distinguish the mutable conflict stage from append-only attempt history",
        "The PR description identifies the two PR #47 conflicting files, the baseline test failure, and the fixes made",
        "Documentation names the existing ADRs and does not contradict owner-controlled merge or effect-ledger rules",
        "Pinned-Node checks and focused/full verification pass with no unrelated documentation or architecture drift"
      ],
      "dependsOn": [
        "run-guided-conflicts",
        "show-conflict-relaunch"
      ]
    }
  ]
}
```

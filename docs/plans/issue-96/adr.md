---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: ["0012", "0018", "0023", "0026"]
amended_by: []
---

# Add a bounded additional Copilot pass before owner merge

At a GitHub-managed run’s merge stage, the owner may ask Copilot to make one
additional, explicitly described pass on the existing open pull request. The
factory records one idempotent pass request, dispatches it through the existing
`post_comment` effect and session-observation path, and returns the run to the
same `ready_for_review` merge gate after ordinary conflict/check revalidation.
AI prompt enhancement is a separate, transient helper with no run or platform
side effect.

## Context

- The merge stage is emitted only when the run is `ready_for_review` with an
  open pull request. ADR 0026 makes merge an explicit, expected-head-bound
  owner action and keeps automatic merging prohibited.
- GitHub-managed work already creates Copilot turns with a single
  reconciliation-marked `@copilot` pull-request comment. A `post_comment`
  ledger effect, a reserved session row and the Copilot task observer establish
  one-pass durability and visible progress.
- The run model already has bounded review rounds, implementation retry
  guidance and a separate conflict-resolution stage. Reusing any of those rows
  for arbitrary owner work would mix independent semantics and limits.
- Work-item drafting already runs a no-tools, local Copilot session for AI text
  generation, fences owner input and validates a complete response. This is a
  reusable execution pattern for prompt enhancement, not a platform-side
  request.
- ADR 0018 requires every external run write to go through the effect ledger,
  every owner command to be request-idempotent and state changes to remain under
  the run engine.
- ADR 0023 treats owner-supplied instructions as untrusted agent input even
  when the owner intentionally requests work. It must be fenced, bounded and
  kept out of untrusted effect-target decisions, telemetry and logs.
- A custom pass may change the pull-request head. Existing merge readiness
  evidence is therefore stale until the normal conflict and check validation
  finishes again.

## Decision

1. **One derived operation, not a run state.** The owner may submit an
   additional pass only while the run’s pass capability is available in
   `ready_for_review`. The durable run remains in that state; a run-owned pass
   record supplies `requested`, `running`, `completed` or `failed` status as a
   phase-local sub-operation. No runtime fallback is introduced.
2. **One active pass and no merge race.** The action projection makes
   additional-pass submission and merge unavailable while one additional pass
   is active. A completed or failed pass releases the gate. Merge is never
   performed as part of submitting, enhancing or completing a pass.
3. **Owner-command idempotency.** Pass submission uses the existing
   request-id receipt. A repeat returns the original operation; a distinct valid
   request creates a monotonically ordered pass only when no pass is active.
   Whitespace-only input is rejected and all instruction strings are limited
   to 4,000 characters.
4. **Durable minimum context.** A `run_additional_passes` row belongs only to
   the run store and binds the request to the prompt, pull request, expected
   head, status, session, safe result and timestamps. The prompt is retained
   only in this owner-authorized run data, never in `run_activity`, run events,
   logs, metrics, fixtures or snapshots. Once a pass no longer needs dispatch
   or recovery, the implementation may clear its prompt under the documented
   retention policy.
5. **Reuse the GitHub-managed mention contract.** The adapter dispatches one
   unique `mention:additional-pass:<number>` subject through the existing
   `post_comment` effect and adds an internal session role for task observation.
   The existing comment reconciliation rule prevents a duplicate uncertain
   write; GitHub still selects the Copilot model for the mention.
6. **Fixed rules before owner intent.** The single additional-pass prompt
   builder provides the run/PR/head context and says the owner request cannot
   override factory safety, marker, branch or output rules. It places the exact
   submitted instructions once in an `owner-instructions` untrusted-data fence.
   The factory does not parse the prompt into review or remediation steps.
7. **Return through validation.** Terminal task success records a safe pass
   outcome. If the head moved, all prior conflict and merge evidence is
   invalidated and the run uses the established `resolving_conflicts` validation
   before merge readiness is projected again. An unchanged head may return to
   the current merge gate directly.
8. **Pass failure is local.** A Copilot pass failure marks that pass failed
   with a stable, safe reason. It does not create a run blocker, consume a
   review round, alter plan-piece state or require a merge. After the effect
   and session settle, merge remains available at the verified head.
9. **Prompt enhancement has no effect.** A separate run-owned endpoint uses a
   tool-less local Copilot session with one deadline and one fixed system
   prompt. It accepts at most 4,000 characters and returns a bounded, validated
   `Goal / Context / Tasks / Constraints / Expected output` rewrite. It must
   preserve user intent and not add scope. It writes no pass, comment, event,
   run state or merge data.
10. **Preview is owned by the portal.** A successful enhancement replaces an
    editable textarea only after complete validation. The portal keeps the
    exact prior value for Undo, ignores stale or cancelled replies, and applies
    no enhancement until the owner deliberately submits the resulting text.
11. **Failure is non-destructive.** Timeout, cancellation, auth/provider
    failure, malformed AI output and a failed additional pass leave the
    owner’s text and the prior merge path usable. Errors contain a stable code
    and actionable message, never raw prompts, provider output or tokens.
12. **Merge remains explicit and current.** A later merge click still uses the
    existing live pull read, method selector, confirmation, effect ledger and
    expected head SHA. This decision does not amend ADR 0026 to permit automatic
    merge.

## Alternatives considered

### Reuse a piece retry

Rejected. A pass is not tied to an approved plan piece, may request read-only
or cross-cutting work, and must not consume or mutate a piece’s attempt,
review-round or blocker state.

### Encode the prompt as conflict-resolution guidance

Rejected. Conflict resolution is a bounded merger-model stage for conflict
evidence, not an arbitrary custom task. It would incorrectly consume the
three-attempt policy and route every request through resolver-only rules.

### Start a separate run for the pass

Rejected. A work item permits one active run. A separate run would not be
traceable in the existing merge stage and would contend for the same issue,
pull request and assignee.

### Add a new run state and phase for every pass

Rejected. The existing lifecycle already offers `ready_for_review` as the
owner’s merge gate. Adding `additional_pass` to the shared states would force
every runtime, control-room projection and stop/restart table to understand a
GitHub-managed-only operation. A run-owned derived record gives the needed
status without redefining the state machine.

### Post the prompt directly from the portal or route

Rejected. That would bypass command idempotency, the effect ledger, session
tracking, head binding and restart reconciliation. The existing mention path
already provides all four.

### Put enhancement and merge instructions in one command

Rejected. Enhancement is advisory and can fail without affecting a valid
merge. Treating the AI rewrite as part of an external effect would hide a
side-effect-free preview in the run ledger and make merge depend on the
Copilot enhancement service.

### Send owner text as a normal platform comment without fencing

Rejected. The owner’s request is intended agent input, but its text can still
quote issue, review or code content. ADR 0023 requires it to be source-fenced
and neutralized before it reaches Copilot.

## Consequences

### Positive

- The owner can ask Copilot to continue work without leaving the final run
  stage or starting an unrelated task.
- The existing mention, effect, session, conflict and merge mechanisms remain
  authoritative; this feature adds no second dispatch path.
- Enhancement is easy to use and safe to retry because it is transient and
  cannot post a comment or merge a pull request.
- Pass failures do not strand the run, and duplicate owner clicks cannot
  create duplicate comments.
- Every changed pull-request head gets fresh pre-merge validation before the
  owner can merge it.

### Costs and risks

- The factory needs one small run-owned history migration and extra pass
  projections in run detail and the portal.
- Owner instructions remain in run storage until the dispatch/recovery window
  is over. The implementation must document and test that they are omitted
  from all telemetry and cleared or retained only by the explicit run
  retention policy.
- A free-form pass can still make a semantically poor change that passes
  mechanical validation; the owner’s review and final merge decision remain
  the control.
- AI enhancement can consume Copilot quota and fail independently. It is
  bounded, optional and never gates an unchanged direct merge.
- GitHub-managed mention tasks continue to use the model GitHub selects. The
  pass records observed usage/model for cost attribution but adds no new model
  configuration.

## Follow-ups

The implementation must update the run lifecycle spec, data model, trust
boundary table/threat model, runtime capability wording and the M1/S5 diagrams.
Tests must prove prompt fencing, 4,000-character validation, strict enhancement
output, timeout/cancellation behavior, Undo, request idempotency, single
ledger dispatch, uncertain recovery, changed-head revalidation and pass
failure isolation. The existing in-portal merge tests must continue to prove
that an empty instructions field leaves merge behavior unchanged.

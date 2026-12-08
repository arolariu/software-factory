---
status: proposed
date: 2026-12-05
supersedes: []
superseded_by: []
amends: ["0012"]
amended_by: []
---

# Remediate completed Copilot reviews through the existing fix session

For GitHub-managed runs, a completed native Copilot code review is converted to
one bounded evidence snapshot. If the snapshot contains actionable review-body,
inline or reviewer-authored PR comment feedback, the round starts one
`@copilot` remediation through the existing fix pass on the same pull request
and branch. The remediation is idempotent by review, round, provider reference
and head SHA, is followed by existing agent-task observation, and remains inside
the review round.

## Context

- ADR 0012 defines one GitHub-managed pull request, a mention-first review, a
  native Copilot code review fallback and an existing `@copilot` fix pass.
- Issue #66 implemented the fallback and currently reads native inline review
  comments. Findings already become a fix mention through the run's normal
  ledger and session tracking.
- Issue #74 requires the completed review body and reviewer-authored PR
  comments to participate in the decision as well. It also requires explicit
  skip, started, success and failure reporting, duplicate-launch prevention,
  API failure handling and stop behavior.
- `GitHubPort` is the provider boundary. `mention`, `postComment`, the effect
  ledger, `copilot-sessions.ts` and per-session usage rows are the existing
  launch and observation mechanisms.
- ADR 0018 requires every external effect to be reserved and reconciled and
  forbids blind retry of an uncertain write.
- ADR 0023 requires review and agent text to remain untrusted data. ADR 0026
  reserves merge for an explicit owner action.
- The current native review request is already bounded by 30 minutes and is
  optional: a terminal provider-read failure records a warning and continues
  readiness. A remediation session failure is different: once a fix was
  required and requested, it follows the normal piece failure/retry path rather
  than falsely reporting the review as clean.

## Decision

1. Native review evidence MUST be collected inside `GitHubPort`. The port MUST
   read the completed review body, its inline comments and PR-level comments
   authored by a recognized Copilot reviewer before returning a completed
   review.
2. The result MUST be schema-checked, count- and length-bounded, completely
   paged and correlated with the captured pull request and head SHA. A
   provider-reported stale or superseded review MUST NOT become remediation
   input.
3. Dismissed reviews, resolved threads, and inline comments with no current
   position because they are outdated MUST be excluded when GitHub exposes
   those states. The adapter MUST NOT infer resolution from arbitrary natural
   language.
4. The normalized feedback MAY contain a path and line for inline findings;
   review-body and PR-level findings MAY have no source line. Their source and
   comment text MUST remain distinguishable in the remediation data.
5. Empty or non-actionable feedback MUST record `nothing to address` and MUST
   NOT post an `@copilot` remediation. The review round continues through the
   existing checks and readiness policy.
6. Actionable feedback MUST use the existing `fixMention`, `mention`,
   `post_comment`, implementer row and agent-task observation path. The prompt
   MUST require addressing each applicable finding, committing and pushing to
   the existing PR branch, and not opening a separate pull request.
7. A remediation effect and request row MUST be bound to the review round,
   pull request, native review provider reference and captured head. A repeat
   poll, restart, retry or resumed run MUST observe the existing effect or
   session and MUST NOT create a second remediation for that review.
8. An uncertain remediation comment MUST enter the existing recovery path and
   be reconciled from the ledger marker or provider evidence before another
   write is allowed.
9. Existing agent-task discovery and session rows MUST own remediation status,
   model and usage. A task with missing usage remains unmeasured. Activity MAY
   expose stable skipped/started/completed/failed labels and counts, but MUST
   NOT include review text, prompts, transcripts, tokens or provider bodies.
10. Remediation success is a terminal task on a new PR head and starts the
    standard mention review again. Failure or timeout uses the current piece
    failure and retry behavior. A session that waits for the requester remains
    visible through the existing waiting mechanism.
11. Review-data read failures keep the native fallback's existing bounded
    fail-open behavior. Rate limits defer with provider backoff inside the
    deadline; malformed, unavailable or ordinary provider failures end that
    optional review read with a safe warning. They MUST NOT crash the worker or
    blindly re-request the native review.
12. Stop MUST prevent new comments, requests and sessions immediately. An
    in-progress remediation follows the existing GitHub-managed task stop
    observation; if GitHub supplies no reliable cancellation operation, the
    run detaches cleanly and MUST NOT claim that cancellation succeeded.
13. This path remains GitHub-managed only. It adds no phase, runtime, feature
    flag, merge action or separate pull request.

## Alternatives considered

### Create a fresh Copilot task through another API

Rejected. The existing `@copilot` mention on the PR already launches and tracks
the remediation session, carries the run's approval and repository context,
and writes to the correct branch. A parallel launcher would duplicate task
discovery, idempotency and usage handling.

### Remediate only inline findings

Rejected. Issue #74 explicitly includes the review body and reviewer-authored
PR comments, and a body-only completed review would otherwise be incorrectly
reported as clean.

### Treat every reviewer comment as actionable

Rejected. Dismissed reviews, resolved threads and outdated inline positions
can no longer require a fix. Applying them would create unnecessary cost and
can regress newer work.

### Infer intent from comment wording

Rejected. Phrases such as "informational" or "resolved" are not provider state
and may be ambiguous or adversarial. This change filters only structured
GitHub evidence and leaves substantive natural-language review to the
remediation agent as fenced data.

### Store the full review transcript in the run

Rejected. ADR 0023 and the existing event rules exclude prompts, transcripts
and provider prose from operational logs. The round keeps bounded normalized
feedback only as long as needed for its existing fix pass, and status carries
counts/reason codes rather than review text.

### Blindly retry failed or uncertain launches

Rejected. ADR 0018 requires reconciliation because an uncertain comment may
already have started Copilot. Blind retry can duplicate fixes, pushes and cost.

### Fail the whole run on a review-data read error

Rejected for the optional review fallback. The established behavior records
the provider problem and continues to the normal readiness path. Remediation
session failures after actionable feedback are still handled as real piece
failures.

## Consequences

- **Good:** A completed Copilot review closes the loop through the same
  PR-scoped fix mechanism regardless of whether feedback came from its body,
  inline comments or PR conversation.
- **Good:** Review-scoped ledger subjects and existing session rows make retry,
  restart, stop and usage behavior consistent with other GitHub-managed
  sessions.
- **Good:** No duplicate phase or task model is introduced, and the one-PR/owner
  merge invariants remain intact.
- **Cost:** Observation reads more GitHub resources and may need a small typed
  persistence extension if existing round/session projections cannot expose
  every remediation status unambiguously.
- **Risk:** PR-level comments have weaker commit correlation than inline
  comments. Bounded reviewer/time-window filtering and a live-head guard
  reduce but do not eliminate that ambiguity.
- **Risk:** The provider may not expose thread resolution consistently.
  Structured state is used when present; unsupported state is treated
  conservatively and never inferred from text.
- **Security:** Review text is untrusted and is fenced in the existing
  `review-findings` prompt block; it cannot choose a repository, branch,
  effect, merge action or session target.
- **Follow-up:** Implementation updates the directly affected GitHub-managed
  runtime spec, capability matrix and sequence diagram. It keeps ADR 0018
  reconciliation and ADR 0026 owner merge authoritative.

## References

- [ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md)
- [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
- [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md)
- [Issue #66 plan](../issue-66/plan.md)
- [GitHub-managed runtime spec](../../superpowers/specs/2026-11-29-github-managed-runtime-design.md)

---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: ["0010", "0018"]
amended_by: []
---

# Resolve pull-request conflicts in one optional stage before owner merge

The run engine performs an automatic, bounded `resolve-conflicts` stage after
review and before `ready_for_review`. A clean pull request records the stage as
skipped. A dirty pull request is repaired by the runtime's declared conflict
resolution capability, then revalidated against the default branch and required
checks. The final merge remains an explicit owner action under ADR 0026.

## Context

- The current run stores GitHub `mergeable` and `mergeable_state` for live PR
  reads, and the portal already identifies `mergeable === false` or
  `mergeable_state === 'dirty'` as "Merge conflicts".
- Runs currently move from build/review work to `ready_for_review`; only then
  can the owner click **Merge pull request**. There is no durable state or
  lifecycle station for repairing the PR.
- ADR 0010 requires runtimes to sit behind one contract and allows the engine
  to branch on capabilities, not runtime names.
- ADR 0018 requires external writes to use the effect ledger and requires an
  uncertain result to reconcile from evidence rather than retry blindly.
- ADR 0026 makes merging an owner-initiated operation. This issue can automate
  preparation of the PR, but it cannot automate the merge.
- The GitHub-managed resolver runs in GitHub's agent environment, where it can
  integrate a base branch and run repository checks. A factory-owned generic
  shell would contradict the separation of agent execution from the host.

## Decision

1. `resolving_conflicts` is a shared run state. It sits between completed
   implementation/review and `ready_for_review`, which is the existing merge
   phase for an owner decision.
2. Conflict detection is a separate pure policy:
   - `mergeable === false` or `mergeable_state === 'dirty'` means conflicted;
   - `mergeable === true` with no conflict state means no conflicts;
   - `blocked` and `unstable` are not conflicts; they continue through existing
     review/merge rules;
   - `null` or `unknown` mergeability is indeterminate and is polled until the
     stage deadline.
3. Every pre-merge run gets a durable stage record. A non-conflicted PR records
   `skipped`; a conflicted PR records `running`, then `resolved` or `failed`.
   Safe transition data is also written to run activity.
4. Resolution is a runtime capability, `conflictResolution`, not a provider
   special case in merge code. The initial provider support is the
   GitHub-managed runtime. A capability declaration of unavailable produces an
   actionable failure; the run never falls back to another runtime.
5. Resolution is automatic and uses a distinct ledger effect subject bound to
   the pull request, attempt, expected base SHA, and expected head SHA. For
   GitHub-managed runs the effect asks Copilot to merge the current default
   branch into the PR branch, resolve the resulting conflicts, run available
   checks, reject unresolved conflict markers, and push without force.
6. The resolver may push only after its own complete index and conflict-marker
   check. The factory then independently requires a complete bounded changed
   file listing, reads every inspectable changed text file, verifies the new
   head/base lineage, and refuses incomplete or marked content.
7. A stage has at most three automatic attempts and a hard 30-minute deadline.
   Limits are copied when the run starts. Read failures may poll under existing
   backoff, but never create a fourth resolver effect or blindly repeat an
   uncertain write.
8. Successful resolution is not complete until GitHub reports the pull request
   mergeable and the existing required-check policy passes on the new head.
9. Exhaustion, timeout, unresolved markers, stale base lineage, missing
   capability, or revalidation/check failure moves the run to `needs_attention`
   with a stable code and an actionable note. Merge readiness and the merge
   command remain unavailable.
10. The merge command independently re-reads the pull request and checks the
    expected head and mergeability immediately before `mark_ready` or
    `merge_pull`. A race after successful resolution therefore cannot bypass the
    conflict gate.
11. The Control Room and run detail show a Resolve conflicts station with the
    stage outcome. Activity may contain stage names, attempt counts, SHAs, and
    stable problem codes, but no prompt, transcript, conflict content, token,
    or raw provider error.
12. This stage does not alter ADR 0026: after successful resolution the run is
    ready, and only an explicit owner merge moves it to completed.

## Alternatives considered

### Detect conflicts only when the owner clicks Merge

Rejected. It is late, requires manual intervention, and provides no durable
stage or automatic recovery in the run pipeline.

### Special-case the existing merge endpoint

Rejected. Conflict resolution is a lifecycle stage, not part of merge.
Special-casing would hide stage history, complicate retry and timeout behavior,
and violate the runtime-capability boundary.

### Let the stage retry the GitHub merge API until it succeeds

Rejected. A conflicting PR cannot be repaired by retrying the merge endpoint;
blind retries violate the effect-ledger rule and could merge after a future
head change without the owner's review of that head.

### Add unrestricted git and shell access to a factory-host session

Rejected. It would contradict the factory-managed runtime's file-tool-only
design and expose the host that holds the vault and grants to repository code.
The existing runtime environment must perform repository mutation.

### Force-push a rewritten pull-request branch

Rejected. A force-push can overwrite unrelated commits and break the expected
head evidence. Resolution uses a merge from the default branch with no force.

### Reuse an implementation or review session's state

Rejected. Resolution can happen after those phases and has its own attempts,
deadline, evidence, and outcome. A dedicated capability/pass keeps review and
implementation semantics unchanged.

## Consequences

### Positive

- Runs with no conflicts continue without an avoidable provider write, while
  the skip remains visible.
- Conflicts are repaired before the owner sees an actionable merge decision.
- The shared engine owns ordering and safety checks; runtime adapters own the
  actual resolution mechanism.
- Bounded attempts, one deadline, expected SHAs, and ledger reconciliation make
  the stage restart-safe and race-resistant.
- The merge endpoint remains owner-controlled and gains a second conflict
  guard.

### Costs and risks

- A new stage record and migration add persistence and DTO surface.
- Each conflicted run may consume another Copilot pass and trigger a new round
  of CI.
- Semantic correctness of conflict choices is not guaranteed by mechanical
  checks; a resolver can need escalation after check success. The prompt and
  no-marker/diff validation deliberately fail closed but do not replace owner
  review.
- GitHub mergeability is eventually computed, so unknown values can hold a run
  until the deadline even when no true conflict exists.
- The complete-file and conflict-marker gate can add API reads and rejects a
  resolution when evidence is incomplete, preferring safety to progress.
- Future Azure DevOps or BYOC support needs a capability implementation and its
  own runtime contract tests; this decision does not provide it implicitly.

## Follow-ups

The implementation must update the run engine and runtime contract specs,
runtime capability matrix, M1 state diagram, affected architecture overview,
glossary wording if needed, and the existing ADR references to this optional
pre-merge stage. The implementation's tests must cover clean, dirty,
resolvable, unresolvable, unknown, uncertain, stale-head, marker, attempt-limit,
and timeout paths.

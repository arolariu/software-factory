---
status: accepted
date: 2026-12-03
supersedes: []
superseded_by: []
amends: ["0011", "0012"]
amended_by: ["0034"]
---

# Owner-initiated in-portal pull request merge

The owner may explicitly merge a GitHub-managed run's pull request from inside Software Factory once the run reaches `ready_for_review`, through the effect ledger (`merge_pull`, preceded by `mark_ready` if still draft) and bound to the expected head SHA. Automatic merging without an explicit owner click remains prohibited.

## Context

- [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) rule 7 requires every write outside the factory to start from an explicit owner click and originally stated *"Merging stays on the platform."*
- [ADR 0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) rule 17 prohibited the factory from marking ready, approving, or merging a GitHub-managed pull request.
- In practice, the owner reviews live PR metadata, checks, plan documents, and pieces inside Software Factory's Control Room and wants to complete the **Plan → Approve → Build → Review → Merge** lifecycle without switching tabs, while preserving explicit owner consent and GitHub branch protections.

## Decision

1. **Explicit owner click only.** The factory MUST NOT merge a pull request automatically. Merging occurs only in response to an explicit owner click on **Merge pull request** (with confirmation and chosen merge method: `squash`, `merge`, or `rebase`) while the run is in `ready_for_review`.
2. **Effect ledger & head-SHA safety.** Every merge MUST execute through the run engine's single-flight mutex and effect ledger (`merge_pull`, subject `merge:<pullNumber>:<expectedHeadSha>`), verifying that the live GitHub head SHA matches `expectedHeadSha` before calling GitHub (`PUT /repos/{owner}/{repo}/pulls/{number}/merge`). If the pull request is still a draft, `mark_ready` runs first through the ledger.
3. **Uncertain outcome reconciliation.** An uncertain `merge_pull` holds the run in `needs_recovery` (`EFFECT_UNCERTAIN`) and reconciles against `pull.merged` on explicit **Recheck** (ADR 0018 rule 13) — never blindly retrying a merge. A clearly refused merge (missing permissions, failing required checks, conflicts, or head SHA moved) leaves the run in `ready_for_review` with an actionable error and a link to GitHub, allowing the owner to retry once resolved.
4. **Control Room visibility.** A run emits `merge_ready` (`Ready to merge`) only after it reaches `ready_for_review` with an open pull request. The optional conflict-resolution stage must finish as `skipped` or `resolved` before this state; failed or running resolution never emits the merge decision.

## Consequences

- **Good:** The owner completes the full run lifecycle inside Software Factory with transactional auditability in `run_effects` and `run_activity`, while GitHub branch rules and permissions remain enforced.
- **Cost:** Requires `pull_requests: write` on the owner's repository grant and adds one forward-only migration (`013-run-merge-effect.sql`) extending `run_effects.kind` with `'merge_pull'`.

## Amendments

- 2026-12-24, matching the code:
  - Rule 3: if the head moved, the evidence is stale or the pull request has conflicts, the run goes
    back to `resolving_conflicts`. A visual evidence problem holds it. Only a refusal by GitHub or
    Git leaves it in `ready_for_review`.
  - The merge also serves factory-managed runs ([ADR 0037](0037-two-execution-runtimes.md) rule 3) and
    Classic Git ([ADR 0034](0034-classic-git-local-repositories.md), proposed). Classic Git allows only
    the `merge` method and also checks the base commit.
  - Starting a run also needs `contents: write`.

## References

- [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
- [Run lifecycle and merge](../superpowers/specs/2026-11-29-run-engine-design.md#states-and-transitions)

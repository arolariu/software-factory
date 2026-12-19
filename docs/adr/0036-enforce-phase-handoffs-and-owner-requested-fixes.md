---
status: proposed
date: 2026-12-18
supersedes: []
superseded_by: []
amends: ["0012 point 17", "0018 point 9", "0019 points 9 and 13", "0030 point 1"]
amended_by: []
---

# Enforce phase handoffs and let the owner authorize further fixes

The factory checks what each pass delivered before advancing the run.
After at most two automatic fixes, a piece with actionable findings or failed
checks waits for the owner. The owner may authorize another fix and review or
accept the disclosed risk for that piece. Neither action approves a merge.

## Context

[ADR 0035](0035-author-run-instructions-in-poml.md) separates reusable
instructions from live facts. A clearer prompt cannot stop the factory
from [presenting a plan with unrelated changes](../../src/server/slices/runs/runtimes/github-managed/planning.ts)
or [advancing a piece with findings](../../src/server/slices/runs/review-policy.ts).
The latter behavior bounds automatic spending but can start dependent
work on a known defect. Increasing the limit merely postpones that decision.

## Decision

1. Each pass MUST have a shared phase contract for its permitted work,
   evidence, handoff and escalation. Adapters MUST supply the relevant
   capabilities and verify observable results. Instructions MUST NOT
   grant authority or substitute for a check.
2. A planner MUST change only the assigned plan and ADR. A reviewer MUST
   change only the assigned review. The factory MUST withhold advancement
   on unexpected changes or incomplete proof. An implementer MAY change
   unlisted supporting files necessary for the approved piece and MUST
   explain why. A resolver MAY repair a proven resolution mistake and
   MUST ask before deciding between incompatible intentions.
3. A piece MUST receive at most two automatic fix passes. The factory MUST
   NOT spend an automatic fix on a demonstrably unrelated failure. A
   completed fix with verified unchanged code MUST get one independent
   reassessment, not another automatic fix.
4. If blockers remain at the limit, after such a reassessment or only
   unrelated failures remain, the run MUST pause for a piece decision.
   The portal MUST show the evidence and consequences. The owner MAY
   recheck failures, authorize one fix followed by independent review,
   explicitly accept the disclosed risk for that piece, or stop.
5. Each extra cycle MUST require a fresh owner action. A clean result
   MUST resume normal progression. Another blocked result MUST return to
   the owner without replenishing the automatic budget.
6. Decisions MUST bind to the current piece, review, evidence and revision
   and be idempotent across retries and restarts. Acceptance MUST preserve
   the unresolved evidence. It MUST NOT waive phase checks, publication
   controls, required merge checks or [owner confirmation](0026-owner-initiated-in-portal-pull-request-merge.md).

## Considered options

- **Shared contracts with adapter-specific checks (chosen).** One rule
  governs advancement even when the factory can observe a push only after
  it happened.
- **Independent adapter rules.** Cheaper to change one runtime, harder to
  keep three runtimes and native GitHub review consistent.
- **Prompt changes only.** Leave existing approval and spending decisions
  unchanged; cannot implement a reliable hold.

## Consequences

- The owner controls further spending without losing the earlier reviews.
  An acceptance records risk, not successful validation.
- The runs module needs durable decision records, new action preconditions
  and recovery of active decisions. Snapshots and Classic Git checkpoints
  must preserve their meaning. A hosted agent's branch may already contain
  an invalid change when the factory detects it.
- This proposal revises the review limits and outcomes in proposed ADRs
  [0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md),
  [0019](0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md)
  and [0030](0030-factory-managed-local-sdk-orchestrator.md), and adds a
  piece decision to [0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md).
  The accepted runtime and merge decisions are unchanged.

## References

- [Phase contracts and owner decisions](../superpowers/specs/2026-12-18-run-phase-contracts-design.md)
- [Runtime contract](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
  and [owner intent](0011-one-owner-per-factory-and-every-capability-on.md)

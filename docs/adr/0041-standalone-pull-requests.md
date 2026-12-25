---
status: proposed
date: 2026-12-25
supersedes: []
superseded_by: []
amends: ["0011 point 7", "0026 points 1 and 2"]
amended_by: []
---

# The owner can review and merge a standalone pull request without a run

The owner can propose a change from a branch of the connected repository.
The portal shows the diff and asks for confirmation before moving the target.
This does not change the run engine's authority over its own pull requests.

## Context

[ADR 0026](0026-owner-initiated-in-portal-pull-request-merge.md) ties merge intent
to a reviewed run. A branch prepared outside the factory has no run or engine
decision. Classic Git has no native pull request service.

## Decision

1. Standalone commands MUST use a branch in the same repository and the configured
   local target or GitHub default branch. They MUST NOT mutate run-controlled PRs.
2. A merge MUST require explicit owner confirmation of the record revision and both
   commits. It MUST NOT delete the source. A draft must be marked ready separately.
3. Classic Git MUST keep a separate record type on the tracker and verify the source
   while updating the target and tracker together. No checked-out target may move.
4. GitHub writes MUST have durable receipts. Rechecking an uncertain request MUST
   read evidence rather than resend it. The merge request MUST supply the head SHA.

## Considered options

- **Invent a completed run:** rejected. It would falsely attribute execution and review.
- **Use the provider record and a separate command path:** chosen. Run policy stays intact.

## Consequences

- **Good:** owners can review work done outside the factory without starting paid work.
- **Cost:** GitHub has no atomic base precondition. The target may move between reading
  the diff and merging. Local two-parent merges do not have that gap.
- **Follow-ups:** keep run-only import checks separate when evolving tracker formats.

## Diagrams

[Repository operations](../architecture/diagrams/s2-connect-a-repository-and-sync.md)

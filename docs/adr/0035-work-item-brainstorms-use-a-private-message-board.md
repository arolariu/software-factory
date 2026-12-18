---
status: proposed
date: 2026-12-18
supersedes: []
superseded_by: []
amends: ["0004", "0014"]
amended_by: []
---

# Work-item brainstorms use a private message board and publish only on owner approval

**Brainstorm with AI** lets the owner shape a new work item with two or three
tool-free Copilot peers. Each peer contributes and reviews the same draft.
The factory stores the board locally, and the connector receives the reviewed
work item only when the owner approves it. A brainstorm is not an issue run.

## Context

[Today's composer](../architecture/diagrams/s4-draft-and-publish-a-work-item.md)
generates a draft or field suggestion. It does not host a conversation.
[ADR 0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
proposes one active session per draft. The owner wants live peer review,
steering and a resumable archive without turning unpublished ideas into
repository data. The [artifact branch](../architecture/data-model.md#artifact-branch)
is visible to repository readers.

## Decision

1. Brainstorming MUST remain in Issues. A factory-owned pool MUST lease the
   requested peers together for one discussion, with fresh tool-free
   [drafting sessions](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md).
   Idle capacity MUST NOT run model turns. Sessions MUST NOT use repository
   tools, customizations or a coding run's credentials or history.
2. The owner MUST choose the number of peers and the model and supported
   reasoning effort per selected family. Optional cross-family review MUST
   use two distinct known families. Every peer MUST contribute and vote;
   there is no separate judge or fallback to fewer peers.
3. The factory MUST bind consensus to one immutable candidate and the
   current owner guidance. All assigned peers MUST explicitly agree. Changed
   guidance invalidates existing votes. Automatic work MUST stop at consensus
   or after three rounds, even when the dialog is closed. Further rounds
   require explicit owner action.
4. Issues MUST persist bounded, intentionally shared board posts, versions,
   votes and publication receipts as protected local application data. This
   does not permit raw prompts, SDK transcripts, private reasoning or secrets.
   Events MUST be post-commit notices without discussion text. An archive
   MUST stay private to the factory and resumable without replaying a turn.
5. Only **Approve and create** on the current consensus version MAY authorize
   publication. Reserve the write before dispatch and confirm it from the
   GitHub issue or Classic Git tracker receipt. An uncertain outcome MUST
   be reconciled, never blindly repeated. Approval MUST NOT start a run.

## Considered options

- **One-shot generation.** Keep it for speed. It cannot expose disagreements
  or let the owner steer a group toward a specific version.
- **Factory-managed peers with a local board.** Chosen. One process retains
  authority for access, ordering, capacity, consent and recovery.
- **Repository-backed archives.** Rejected for the MVP. They would publish
  work before approval and introduce synchronization and ownership concerns.

## Consequences

- **Good:** the owner can inspect objections and return to a discussion
  without depending on a live model session.
- **Cost:** even a small group consumes multiple model calls and local
  resources. Recovery on a new installation requires the factory backup.
- **Follow-up:** before shipping, complete the [live proofs](../live-proofs.md#work-item-brainstorming).
  Simulated peers cannot establish account entitlement, quota or real concurrency.

## Diagrams

- [S4 · Drafting and publication](../architecture/diagrams/s4-draft-and-publish-a-work-item.md)
  and [M3 · Brainstorm states](../architecture/diagrams/m3-draft-states.md)
- [E1 · Data model](../architecture/diagrams/e1-data-model.md) and
  [T1 · Trust boundaries](../architecture/diagrams/t1-trust-boundaries-and-data-flows.md)

## References

- [Brainstorming design and evidence](../superpowers/specs/2026-12-18-work-item-brainstorming-design.md)
- [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md),
  [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md),
  [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
  and [ADR 0034](0034-classic-git-local-repositories.md).

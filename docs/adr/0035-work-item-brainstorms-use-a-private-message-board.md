---
status: proposed
date: 2026-12-18
supersedes: []
superseded_by: []
amends: ["0004", "0014"]
amended_by: []
---

# Work-item brainstorms use a private message board and publish only on owner approval

**Brainstorm with AI** lets the owner shape a new work item with 2 to 20
tool-free Copilot peers. Each contributes and judges the idea independently.
A rotating writer saves a recap and draft. The factory stores the discussion
locally and sends the work item to the connector only when the owner approves
the exact wording. A brainstorm is not an issue run.

## Context

[Today's composer](../architecture/diagrams/s4-draft-and-publish-a-work-item.md)
generates a draft or field suggestion. It does not host a conversation.
[ADR 0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
proposes one active session per draft. The owner wants live peer review,
steering and a resumable archive without turning unpublished ideas into
repository data. The [artifact branch](../architecture/data-model.md#artifact-branch)
is visible to repository readers.

## Decision

1. The Issues slice MUST own the session library and workspaces. A factory-owned
   pool MUST lease the processes for one discussion, with a fresh tool-free
   [drafting session](0037-two-execution-runtimes.md)
   per participating peer and stage. The pool MUST limit itself to three clients,
   each serving one board and account and dispatching one turn at a time.
   Each stage's sessions MUST open before that stage's first turn.
   Idle capacity MUST NOT run model turns. Sessions MUST NOT use repository
   tools, customizations or a coding run's credentials or history.
2. The owner MUST choose the number of peers and the model and supported
   reasoning effort per selected family. Optional cross-family review MUST
   use two distinct known families. Every peer MUST contribute and vote;
   there is no separate judge or fallback to fewer peers. A price-based
   suggestion MAY initialize the form but MUST NOT override the owner's
   choice or treat a missing price as zero.
3. Each peer MUST judge the idea under the same guidance after reading all
   other proposals, not its own or this round's verdicts. A writer MUST
   synthesize the proposals and verdicts into one recap and immutable draft
   in a single commit. Only unanimous idea verdicts and the corresponding
   saved draft MAY enable approval. Objections make a draft provisional.
   Changed guidance invalidates agreement. Automatic work MUST stop at
   consensus or after three rounds, even with no open view.
4. Issues MUST persist bounded, intentionally shared posts, versions, verdicts,
   checkpoints and receipts as protected local data. The server MUST check
   the owner and original repository binding before returning even a name
   or a count. A workspace link grants no authority. This
   does not permit raw prompts, SDK transcripts, private reasoning or secrets.
   Events MUST be post-commit notices without discussion text. An archive
   MUST stay private to the factory and resumable without replaying a turn.
5. A malformed reply MAY receive one correction, up to three per round.
   Timeouts, interrupted work, sensitive text and oversized responses MUST
   NOT trigger automatic resends. Recovery MUST wait for confirmed worker
   shutdown, disclose the remaining turns and require owner confirmation. It MUST
   preserve successful steps with unchanged inputs. Changed or unverifiable
   context requires fresh verdicts. Older proposals MUST NOT count as votes.
6. Only **Approve and create** on the current saved version MAY authorize
   publication. Reserve the write before dispatch and confirm it from the
   GitHub issue or Classic Git tracker receipt. An uncertain outcome MUST
   be reconciled, never blindly repeated. Legacy draft reviews retain their
   original version and guidance checks. Approval MUST NOT start a run.

## Considered options

- **One-shot generation.** Keep it for speed. It cannot expose disagreements
  or let the owner steer a group toward a specific version.
- **Factory-managed peers with a local board.** Chosen. One process retains
  authority for access, ordering, capacity, consent and recovery.
- **Reuse the proposing session.** Rejected. Removing the peer's own
  proposal from the next message cannot remove it from session history.
- **Also vote on the writer's wording.** Rejected. The owner reviews it;
  another ballot would add a model turn per peer.
- **One local process per peer.** Rejected for large groups. Independent
  sessions on three clients trade some latency for bounded host and provider
  concurrency without sharing conversations.
- **Repository-backed archives.** Rejected for the MVP. They would publish
  work before approval and introduce synchronization and ownership concerns.

## Consequences

- **Good:** the owner can inspect objections and return to a discussion
  without depending on a live model session.
- **Cost:** twenty peers normally use 123 model turns over three rounds,
  up to 132 with corrections. Opening fresh sessions adds latency.
  Recovery on a new installation requires the factory backup.
- **Follow-up:** brainstorms have shipped. The [remaining live checks](../live-proofs.md#work-item-brainstorming),
  such as packaged authentication and publication, are still open.

## Diagrams

- [S4 · Drafting and publication](../architecture/diagrams/s4-draft-and-publish-a-work-item.md)
  and [M3 · Brainstorm states](../architecture/diagrams/m3-brainstorm-states.md)
- [E1 · Data model](../architecture/diagrams/e1-data-model.md) and
  [T1 · Trust boundaries](../architecture/diagrams/t1-trust-boundaries-and-data-flows.md)

## Amendments

- 2026-12-22: Migration v56 gives a paused, discussing or archived round from before
  checkpoints a checkpoint, so the recovery in rule 5 applies to it. Its saved proposals become
  submitted steps. Its context is recorded as unknown, so it needs fresh verdicts. Two kinds
  of round are left alone: one that later guidance replaced, and one that already has a draft. An
  archived discussion stays archived until the owner resumes it. Votes on an earlier draft stay
  labelled as votes on that draft.

## References

- [Owner guide](../operations.md#brainstorm-a-work-item) and [records](../architecture/data-model.md#work-item-brainstorming)
- Original designs: [brainstorming](https://github.com/arolariu/software-factory/blob/a87f8565f26feeb97c33f5b6bf5a3583f12ef514/docs/superpowers/specs/2026-12-18-work-item-brainstorming-design.md) and
  [workspace, idea verdicts and recovery](https://github.com/arolariu/software-factory/blob/a87f8565f26feeb97c33f5b6bf5a3583f12ef514/docs/superpowers/specs/2026-12-20-brainstorming-workspace-design.md)
- [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md),
  [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md),
  [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
  and [ADR 0034](0034-classic-git-local-repositories.md).

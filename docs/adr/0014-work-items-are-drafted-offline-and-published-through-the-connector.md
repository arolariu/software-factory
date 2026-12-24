---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: ["0004"]
amended_by: ["0035"]
---

# Work items are drafted in offline sessions and published through the connector

> **Proposal.** “Offline” refers to the session having no repository tools, not to
> network access. [S4](../architecture/diagrams/s4-draft-and-publish-a-work-item.md)
> shows the current composer, including optional documentation reads and attachment
> writes before publication. Only [brainstorms](0035-work-item-brainstorms-use-a-private-message-board.md)
> currently persist a discussion, not ordinary drafts.

The owner writes a new work item in the factory with Copilot's help, as a draft that lives only in the factory. The draft talks to factory-managed offline local sessions that have no tools and no customizations; everything they know arrives in the prompt, from the sync snapshot and from the owner. Every accepted edit, by the owner or by the session, is a new version. When the owner clicks **Create**, the factory publishes that version through the connector as one effect in the effect ledger, so the work item is created exactly once, even across a restart.

## Context

- [ADR 0037](0037-two-execution-runtimes.md) keeps drafting tool-free and separate from owner customizations.
- [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) (accepted): publishing a work item starts from the owner's click (rule 7), and an action is unavailable only when a real precondition fails (rule 6).
- When this was written, `main` (d690a20) had no drafting and no create-issue route. Today the composer drafts in one shot, brainstorms keep a discussion ([ADR 0035](0035-work-item-brainstorms-use-a-private-message-board.md)), and the factory creates and edits GitHub and Classic Git issues. There are still no draft tables.
- PR #22 found that tool-less model sessions inside the factory work. Its planner ends with a JSON plan checked against a strict schema, with one correction turn; it marks issue text off as untrusted data and neutralizes agent text (`@` mentions, `<!--`, `&` references) before posting it.
- PR #20 offers a "New issue" action that uses the owner's grant, without Copilot. The skill and MCP server stores (PR #21) don't mention drafting.
- On 29 November 2026 the owner settled drafting's engine, that drafts live in the factory, that **Create** publishes through the connector, and that drafting gets no customizations.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

Effect kinds are proposed in ADR 0018, and notice kinds in ADR 0020.

### Sessions

1. Drafting MUST use factory-managed offline local sessions, which read from and write to no repository. _[settled]_
2. Drafting sessions MUST NOT receive skills, plugins or MCP servers. _[settled]_
3. A drafting session MUST have no tools at all. Its context is in the prompt: the connection's repository metadata (name, description, default branch, primary languages), the platform's work-item types, labels or tags, areas and iterations, and the repository's issue templates when the sync snapshot has them; the existing work items the owner selects (title and body, within a size limit); the draft's current fields and the conversation so far; and the owner's goal. Repository text and work items MUST be fenced as untrusted data. _[proposed]_
4. A draft MUST have at most one session at a time, and drafting sessions MUST NOT use the task-session slot. Up to 3 drafting sessions run at once (a tunable value); a session closes after 15 minutes idle, and a new one resumes from the stored conversation. A turn takes at most 3 minutes. The portal saves pending edits before a turn and refuses other edits during it. An interrupted message MUST NOT be sent again automatically. _[proposed]_

### Drafts

5. A draft MUST live only in the factory until the owner clicks **Create**, which publishes it through the connector. _[settled]_
6. Each turn MUST end with a structured draft (title, Markdown body, type, labels or tags, and on Azure DevOps area and iteration), validated against a schema, with one correction turn when it is invalid, as PR #22's planner does. A failed turn creates no version. _[proposed]_
7. Drafts MUST be stored in `drafts` (connection, platform, selected context, current version, state, published reference) and `draft_versions`, where every accepted edit by the owner or the session is a new version. The conversation MUST be stored with the draft, in `draft_messages`, not in the event log; draft events are change notices with ids only: `draft.changed`, `draft.published` and `draft.discarded` ([ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)). _[proposed]_
8. A draft's states MUST be `open` → `publishing` → `published`, `publishing` → `open` on failure with the reason, and `open` → `discarded`. Published and discarded drafts are read-only. _[proposed]_
9. Session text MUST be neutralized when it becomes a version, as PR #22 neutralizes agent text; the owner's own edits are kept as typed, and the connector neutralizes every field at publish ([ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) rule 8). _[proposed]_
10. Usage MUST be measured per draft and shown with it; unmeasured usage is never shown as zero. _[proposed]_

### Publishing

11. **Create** MUST reserve a `create_work_item` effect and move the draft to `publishing` in one transaction, create the work item through the connector with a hidden marker, confirm it with the platform's id and URL, then mark the draft `published`, link it and schedule a Sync. _[proposed]_
12. **Create** and every edit MUST name the version the owner saw; the factory MUST refuse a stale version. _[proposed]_
13. A restart or an unknown outcome during `publishing` MUST be reconciled by the marker: the factory MUST NOT create the work item twice, and the draft MUST NOT return to `open` while the outcome is unknown. _[proposed]_
14. Editing and publishing a draft MUST NOT need Copilot: when a Copilot precondition fails, only the conversation is unavailable, with the reason and the fix. _[proposed]_

## Considered options

- **Drafting with customizations.** Rejected: a drafting session proposes text without tools or owner packages (ADR 0037 rule 4).
- **Drafting on GitHub's Copilot cloud agent.** Not chosen: an agent task needs a repository and opens pull requests, and the agent doesn't serve Azure DevOps.
- **Drafts as platform drafts.** Not chosen: GitHub has no issue drafts, and anything created on a platform before **Create** would be a write the owner didn't start (ADR 0011 rule 7).
- **Read-only repository tools for the drafting session.** Better-grounded drafts. Not chosen: drafting is offline (settled); the snapshot carries the context instead.
- **The conversation in the event log.** Not chosen: drafts aren't runs, and events carry no transcripts or prompts (ADR 0005).
- **Resuming the SDK session of an idle draft.** Not chosen: resuming local sessions is unproven, and replaying the stored conversation into a new session needs nothing new.
- **Offline sessions with no tools, versions in the factory, and one ledger effect on Create.** Chosen.

## Consequences

- **Good:** drafting needs only tool-less sessions, which PR #22 found working inside the factory, so it needs no file tools.
- **Good:** nothing reaches a platform before **Create**, and the marker and the ledger make **Create** happen once.
- **Good:** the owner can still write and publish a work item by hand when Copilot is unavailable.
- **Cost:** the session sees the snapshot, not the code. Sync must start carrying repository metadata, work-item types, labels or tags, areas, iterations and issue templates (ADR 0015).
- **Cost:** three new tables, and a stored conversation whose retention ADR 0021 has to set.
- **Risk:** a hidden instruction in a selected work item can steer the draft. Fencing, neutralization and the owner's reading before **Create** are the mitigations; ADR 0023 reviews them.
- **Follow-ups:** for ordinary drafts, these are still open: the stored conversation and its sessions (rules 4 and 7), the owner's choice of context (rule 3), the tables, states and generic `/api/drafts` routes (rules 7 and 8), usage per draft (rule 10), naming the version to publish (rule 12) and one `create_work_item` effect with a marker (rules 11 and 13). The code is in [`issues/drafting/`](../../src/server/slices/issues/drafting/).

## Diagrams

- [S4 · Draft and publish a work item](../architecture/diagrams/s4-draft-and-publish-a-work-item.md) · [M3 · Brainstorm states](../architecture/diagrams/m3-brainstorm-states.md)

## Amendments

- 2026-12-18, proposed with [ADR 0035](0035-work-item-brainstorms-use-a-private-message-board.md):
  for **Brainstorm with AI** only, rules 4, 6, 7 and 8 allow concurrent
  tool-free peers within one round, individual contributions and votes,
  versioned consensus and resumable private archives. A board post is not
  itself a publishable version. The existing one-shot composer is unchanged.
- 2026-12-20, proposed under [ADR 0035](0035-work-item-brainstorms-use-a-private-message-board.md):
  in new rounds, peers judge the idea in fresh sessions before one writer
  drafts. The owner reviews and approves the exact saved version. A retry
  completes missing work; it does not authorize publication.

## References

- [Runtime capability matrix](../architecture/runtime-capability-matrix.md) · [Glossary](../../GLOSSARY.md)
- [ADR 0005](0005-how-the-parts-connect.md) · [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md) · [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md) · [issue runs](../architecture/README.md#plan-implement-review-and-merge)
- PR #20, the portal control room: https://github.com/arolariu/software-factory/pull/20 · PR #22, tool-less sessions and neutralization: https://github.com/arolariu/software-factory/pull/22

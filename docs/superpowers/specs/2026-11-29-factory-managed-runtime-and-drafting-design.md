# Persistent work-item drafting

**Proposal, not the current API.** [ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
describes a persistent conversation. The original file-only issue runtime from this
design has been replaced by [local orchestration](../../adr/0030-factory-managed-local-sdk-orchestrator.md).
Drafting and running an issue are separate operations.

## Today

The [composer and edit dialog](../../../src/web/slices/issues/) request a complete suggestion
or a single field from `POST /api/connections/:id/issues/draft` or `…/draft-field`.
The server can read bounded repository documentation over GitHub REST, or from the
local repository for Classic Git, and includes it as untrusted context. The [local drafting session](../../../src/server/slices/issues/drafting/drafter.ts)
has no tools. It still contacts Copilot. Invalid output must not replace the owner's
edits. Publishing uses separate create or update routes. An attachment upload can
write to the artifact branch first. [Brainstorms](../../adr/0035-work-item-brainstorms-use-a-private-message-board.md)
already store a discussion, versions and publication receipts; ordinary drafts do not. See [S4](../../architecture/diagrams/s4-draft-and-publish-a-work-item.md).

## Proposed conversation

- Persist a draft's connection, platform, selected context, current version and
  state. Store owner and agent edits as append-only versions and messages, ordered
  within the draft. Keep message content out of change notices and logs.
- Send the selected template, bounded related items, current fields and conversation
  to a tool-less session. Validate one structured result against platform fields;
  allow one correction. A failed turn does not create a version.
- Allow one active turn per draft. Save pending edits before starting it. The
  proposed bounds are three concurrent drafting sessions, a three-minute turn and
  a 15-minute idle lifetime. A new session reconstructs context from stored data.
  Never replay a message automatically after interruption.
- Refuse stale edits and saves during a turn. Losing Copilot access disables
  assistance, not manual editing or publication. Report measured usage separately.

## Proposed publication

The owner names the version to publish. Reserve `create_work_item` and enter
`publishing` atomically. A [connector](2026-11-29-connectors-and-azure-devops-design.md)
would write the work item with a marker, then confirm the platform ID and URL before
emitting a change notice and scheduling Sync. A known refusal returns to `open`;
an unknown result stays `publishing` until reconciliation. Discarded and published
versions become read-only. See [M3](../../architecture/diagrams/m3-draft-states.md).

The proposed `drafts`, `draft_versions` and `draft_messages` tables and generic
`/api/drafts` routes are not part of the [current schema](../../architecture/data-model.md).

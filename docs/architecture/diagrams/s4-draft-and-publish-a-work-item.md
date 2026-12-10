# S4 · Draft and publish a work item

**Question it answers:** how do an offline drafting session and the owner write a work item together, and how does **Create** publish it exactly once through the connector?

## Current AI draft endpoint

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant Portal
  participant Factory
  participant GitHub
  participant Session as Copilot runtime (offline drafting session)

  Owner->>Portal: Generate or enhance a work item
  Note over Portal: Client-only estimated loading stages; saved fields stay unchanged
  Portal->>Factory: POST /api/connections/{id}/issues/draft
  opt GitHub.com documentation retrieval
    Factory->>GitHub: Bounded default-branch documentation reads
    GitHub-->>Factory: Untrusted documentation for cached lexical selection
    Note over Factory: Missing, slow or failed retrieval falls back to idea-only
  end
  Note over Factory,Session: No tools. Selected repository excerpts are fenced as reference data.
  Factory->>Session: Send drafting prompt
  Session-->>Factory: Draft proposal (JSON), with at most one correction turn
  Factory->>Factory: Validate and neutralize proposal
  Factory-->>Portal: Validated title, body and labels, or an error
  Portal-->>Owner: Apply draft together or keep previous fields; clear loading cues
```

## Planned versioned drafting and publishing

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant Portal
  participant Drafts as Factory (drafts module)
  participant Session as Copilot runtime (offline drafting session)
  participant Connector
  participant Platform as Platform (GitHub or Azure DevOps)

  Owner->>Portal: New work item, with a goal, related work items and a template
  Portal->>Drafts: POST /api/connections/{id}/drafts
  Drafts->>Drafts: Store the draft as open, and the goal as message 1
  Drafts-->>Portal: 201, draft id
  Note over Drafts,Session: No tools and no customizations. Repository context is fenced as untrusted data.
  Drafts->>Session: Open a session and send the first turn
  Session-->>Drafts: Reply and a draft proposal (JSON)
  alt Proposal valid
    Drafts->>Drafts: Neutralize it, store version 1 by the session
  else Proposal invalid
    Drafts->>Session: One correction turn, with the errors
    Session-->>Drafts: A corrected proposal, or the reply is kept alone
  end
  Portal->>Drafts: GET /api/drafts/{id}
  Drafts-->>Portal: Conversation, current version, usage
  loop Each later turn
    Owner->>Portal: Message to Copilot
    Portal->>Drafts: POST /api/drafts/{id}/messages
    Drafts->>Session: Turn with the message
    Session-->>Drafts: Reply and proposal
    Drafts->>Drafts: Validate, neutralize, store a new version
  end
  opt The owner edits by hand
    Owner->>Portal: Edit the title, body, type or labels
    Portal->>Drafts: PATCH /api/drafts/{id} with the base version
    Drafts->>Drafts: New version by the owner, kept as typed
  end
  opt Idle for 15 minutes
    Drafts->>Session: Close the session
    Note over Drafts,Session: The next message opens a new session with the stored conversation and the current version.
  end
  Owner->>Portal: Create
  Portal->>Drafts: POST /api/drafts/{id}/publish with the version shown
  Drafts->>Drafts: In one transaction, reserve create_work_item and set publishing
  Drafts->>Connector: createWorkItem with the fields and a hidden marker
  Connector->>Platform: Create the issue or the work item
  alt Created
    Platform-->>Connector: Id and URL
    Connector-->>Drafts: Platform reference
    Drafts->>Drafts: Confirm the effect, set published, write the draft.published notice
    Drafts->>Connector: Queue a sync of the connection
    Connector->>Platform: Read the work items
    Connector-->>Drafts: Snapshot updated
  else Refused by the platform
    Platform-->>Connector: Error
    Connector-->>Drafts: Refused, with the reason
    Drafts->>Drafts: Effect failed, the draft goes back to open with the reason
  else No answer, or a factory restart
    Drafts->>Connector: Search the owner's work items created since the reservation
    Connector->>Platform: List the work items, open or closed
    Connector-->>Drafts: Marker found, proven absent, or unclear
    Note over Drafts: Found confirms. Proven absent creates again, at most 3 attempts in all. Unclear waits for the owner's Recheck. Never twice.
  end
  Portal->>Drafts: GET /api/drafts/{id}
  Drafts-->>Portal: Published, with the link to the work item
```

The current GitHub issue composer also supports the proposed
[issue #91 artifact-branch attachment decision](../../plans/issue-91/adr.md)
via `ArtifactStore`, independently of the planned draft service above:

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Store as Factory ArtifactStore (repositories)
  participant GitHub
  Owner->>Portal: Paste, drop or select screenshot
  Portal->>Store: POST /api/connections/:id/attachments (batchId, requestId)
  Store->>Store: Decode and validate PNG/JPEG/GIF/WebP + batch limits (10 MiB / 10)
  Store->>Store: Reserve put_artifact effect (attachments/<uuid>.<ext>) and check artifact_branches ready
  Store->>GitHub: CAS Git Data API commit (parents [last_factory_commit_sha], PATCH ref force false)
  alt Remote head moved externally (422)
    Store->>Store: Mark artifact_branches drifted (EXTERNAL_COMMITS_DETECTED) and pause writes
    Store-->>Portal: 409 ARTIFACT_BRANCH_DRIFTED (explicit owner recovery required)
  else Fast-forward succeeded
    Store->>GitHub: Re-read blob at commitSha and verify git-blob SHA and SHA-256 digest
    Store->>Store: Confirm artifact_effects row and advance last_factory_commit_sha
    Store-->>Portal: Commit-pinned GitHub URL (/raw/<commitSha>/attachments/<uuid>.<ext>) and preview receipt
  end
  Portal->>Store: GET /api/connections/:id/attachments/:key/preview (authenticated same-origin)
  Store->>GitHub: Read recorded blob at pinned commitSha
  Store->>Store: Verify blob SHA, SHA-256 digest and re-validate image bytes
  Store-->>Portal: Validated image (Cache-Control no-store, X-Content-Type-Options nosniff)
  Owner->>Portal: Remove references or create issue
  Portal->>Store: POST /api/connections/:id/issues (Markdown + referenced receipt ids)
  Store->>Store: Verify ownership, active batch and canonical attachments/ URLs after neutralization
  Store->>GitHub: Publish neutralized issue body
```

Uploads are stored on the owner-scoped orphan branch
`software-factory-artifacts-<owner-alias>` (rooted at `manifest.json`, zero
`.github/workflows/`) and limited to 10 MiB each and 10 per batch. Unknown
writes stay `uncertain` until provider evidence confirms them; orphaned uploads
are retained and history is never force-pushed or rewritten. GitHub must
authorize private-image viewers, and a live private-rendering and
zero-CI-trigger smoke proof remains required before acceptance. The planned
exactly-once draft publication above is separate from the current create-issue
route.

## Legend

| Look | Meaning |
|---|---|
| Solid arrow | A call or a message |
| Dashed arrow | A reply or a result |
| `alt`, `opt`, `loop` boxes | Branches, optional steps and repeated turns |

## Notes

- The versioned drafting and publishing flow is planned. The current AI draft endpoint reads `docs/`, `adr/`, `adrs/` and `docs/adr/` through the GitHub.com API, not a local checkout, before its offline turn. Its revision-keyed in-memory index is invalidated on repository refresh; selected excerpts are fenced as reference data.
- The portal's extracting, ranking and building stages are advisory client timers, not server events. Success applies the validated draft; failure or cancellation restores the unchanged fields and clears the cues.
- A turn runs one at a time per draft; during a turn, saves and **Create** return `409 TURN_IN_PROGRESS`. **Create** with a version that is no longer current returns `409 DRAFT_VERSION_CHANGED`.
- Up to 3 drafting sessions run at once, apart from the task-session slot ([ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) rule 4).
- When a Copilot precondition fails, the owner can still edit and publish by hand; only the messages are unavailable.
- Frontend drafts and owner-edited creates require labeled Before and After capture placeholders; real images replace them at PR completion. See the [visual-evidence decision](../../plans/issue-77/adr.md) (proposed).
- The marker's format and the Markdown rendering for Azure DevOps belong to the connector ([ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)). Sync carrying repository metadata, the vocabulary and templates is also the connectors design's.
- Draft events are change notices with ids only: `draft.changed`, `draft.published` and `draft.discarded` ([ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)); the conversation stays in `draft_messages`. Effect kinds are proposed in ADR 0018, notice kinds in ADR 0020; routes and codes are proposed.

## Sources

[ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [Factory-managed runtime and work-item drafting design](../../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md) · [M3 · Draft states](m3-draft-states.md) · [L4 · Draft to published work item](l4-draft-to-published-work-item.md)

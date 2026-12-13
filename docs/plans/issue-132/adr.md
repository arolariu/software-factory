---
status: proposed
date: 2026-12-13
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Persist one owner-and-connection Issues composer draft in SQLite

Issue #132 adds a lightweight, durable snapshot of the current **New work
item** composer. The snapshot is stored in `factory.sqlite`, scoped to the
authenticated owner and repository connection, saved through a small
connection-scoped API, and resolved through an explicit resume-or-start-new
choice before the composer opens. It is distinct from the versioned drafting
sessions and conversations proposed by ADR 0014.

## Context

- The current create flow lives in `src/web/work/IssuesPage.svelte`. Its
  `newTitle`, `newBody`, `newLabels`, `aiPrompt`, selected connection, and
  attachment batch/receipts are component state. Navigating away or reloading
  discards the unsubmitted values.
- The same component already supports host issue creation, per-field and
  whole-draft AI generation, labels, and confirmed screenshot receipts from the
  repositories-owned artifact system. Successful draft recovery therefore needs
  to preserve a small set of existing form/receipt references, not reproduce
  those subsystems.
- Accepted ADR 0002 keeps the portal on the factory origin, accepted ADR 0003
  uses one Fastify process, and accepted ADR 0004 stores durable factory state
  in embedded SQLite with prepared statements. ADR 0021 assigns each table to
  one owner module and requires a timestamped forward-only migration.
- ADR 0011 defines one owner per factory. Repository connections are already
  owner-scoped and are the natural project context for draft text and label
  choices.
- ADR 0014 proposes `drafts`, `draft_versions`, and `draft_messages` for offline
  drafting sessions, accepted edits, conversations, and publication. The issue
  described here is narrower: a current composer recovery snapshot before an
  explicit issue is published.
- Existing dialog components use native `<dialog>` with `showModal`, modal focus
  behavior, `oncancel`, labelled headings, and trigger-focus restoration.
  Existing routes centralize authentication and command CSRF/origin checks.
- Issue #91 established that screenshot bytes live on the owner-scoped artifact
  branch. Confirmed uploads also leave owner-, connection-, and batch-scoped
  effect receipts and attachment metadata in SQLite. The composer holds the
  active batch id, receipt DTOs, and stable URLs in the body. Resuming a draft
  therefore requires durable references to those records plus server-side
  rehydration, not a second copy of the image bytes or an untrusted browser blob.

## Decision

1. A new `issue_composer_drafts` table belongs to the `repositories` module.
   It has one current row per `(user_id, connection_id)` and no draft state
   machine, versions, messages, platform writes, or model session.
2. The row stores bounded title and Markdown body, bounded JSON arrays for
   labels and confirmed attachment receipt ids, the optional bounded AI prompt,
   the optional attachment batch id associated with the same owner and
   connection, and created/updated UTC millisecond times. IDs and bounds reuse
   the existing API/attachment constraints. Screenshot bytes, base64, preview
   bytes, and in-flight upload/recovery commands are excluded. Empty text,
   empty arrays, and absence of attachment references mean no draft; an upsert
   of that shape deletes the row.
3. Draft reads, saves, and deletes are scoped by the authenticated requester
   and an active owned connection. The store never accepts a connection id and
   then broadens access; unaffiliated and missing connections fail through the
   normal problem path. Draft text is never logged or emitted as an event.
4. The schema, store, and migration use the repository's plain better-sqlite3
   prepared-statement pattern. The migration is timestamped, forward-only, and
   registered in the existing runner with readiness coverage and upgrade
   coverage on an existing database.
5. The portal exposes one connection resource:
   `GET`, `PUT`, and `DELETE /api/connections/:id/issue-draft`.
   GET returns the saved DTO or `404 NOT_FOUND`; PUT upserts and returns the DTO,
   while an empty PUT and DELETE return `204`; mutations use the same origin,
   session and CSRF checks as other owner commands. A save validates that the
   batch is active and that every receipt is confirmed, owner/connection-scoped,
   and associated with that exact batch, and that its resolved URL is referenced
   by the saved body. No provider request is made. GET resolves the saved IDs
   through the existing receipt-to-DTO conversion and returns the same stable
   URL, authenticated preview URL, MIME type, size, and display-name data
   produced by a successful upload. It never returns image bytes. If an ID
   cannot be resolved safely, the response lists that ID as unavailable,
   retains the draft and body, and does not substitute or expose a foreign
   record.
6. Draft deletion is the cleanup boundary. It idempotently removes the row and
   abandons only the still-active attachment batch referenced by it. Published
   and already-abandoned batches are not changed, and image data remains on the
   artifact branch under the existing retention/recovery model. Navigation and
   ordinary unmount retain an active batch.
7. A frontend draft client owns debounce, empty normalization, and lifecycle
   flushing. Writes are serialized: one request may be in flight and the latest
   changed snapshot is queued behind it. Save and cleanup failures leave the
   live composer unchanged and surface a non-blocking retryable message.
8. Ordinary edits use a short debounce. Closing the composer, unmounting the
   Issues page, and `pagehide`/`beforeunload` flush the latest meaningful
   snapshot. The ordinary and close flushes are authoritative; unload is a
   best-effort keepalive fallback rather than a promise to complete after the
   document is destroyed.
9. A meaningful snapshot includes the selected connection identity, title,
   Markdown body, labels, AI prompt, and the existing confirmed attachment
   batch/receipt references. UI-only presentation, undo snapshots, generation
   timers, preview mode, upload bytes, placeholders, and uncertain upload
   recovery commands are not draft fields. On resume, confirmed receipt data is
   rehydrated from existing repositories-owned records into the same receipt
   collection and preview map used by a new upload. Unavailable receipt IDs
   remain explicit: the original body is retained, a warning is shown, and only
   publication depending on that reference is blocked.
10. **New work item** first reads the selected connection's draft. If no row
   exists, it opens the blank composer. If a row exists, it opens a native
   modal with **Resume draft** and **Start new**.
11. Resume applies every persisted field and the ordered resolved receipt DTOs.
    Start new deletes the snapshot and abandons its active batch, then opens a
    blank composer only after the owner chooses that action. Opening,
    pressing Escape, clicking the backdrop, or otherwise closing the dialog
    never deletes the row. The modal is labelled, starts with a sensible focus,
    traps focus through native modal behavior, is keyboard operable, and
    restores the trigger's focus.
12. Explicit Cancel/discard deletes the draft and keeps the current attachment
    abandonment behavior. A successful external issue creation also triggers
    draft deletion. Cleanup failure must be visible but must not transform a
    confirmed issue creation into a failure or cause the client to submit the
    issue a second time.
13. Draft persistence is local convenience state, not a new publishing
    authority. If load/save fails, the owner can still type and create a work
    item. The existing AI prompt fencing, attachment validation, text
    neutralization, provider request path, CSRF path, and issue-create response
    remain authoritative.
14. The directly affected data-model documentation names the table, owner, key,
    reference-only attachment contents, active-batch cleanup, and retention. The
    resume dialog and autosave behavior require focused browser tests and
    fixture-only before/after visual evidence, including screenshot preview
    restoration across reload.

## Alternatives considered

### Store the draft only in `localStorage` or session storage

Rejected. Browser storage survives some tab reloads but not a browser/profile
change and cannot provide the backend-restart and durable-factory behavior
requested by the issue. It also creates a second owner/data model with no
Fastify access checks.

### Use ADR 0014's proposed versioned drafting tables

Rejected for this issue. Versioned owner edits, drafting sessions, conversation
messages, states, and publication effects are useful for the future offline
drafting flow, but they are substantially larger than recovering one live
composer. The explicit `issue_composer_drafts` name and one-row replacement
semantics keep the two models separable; a future implementation may deliberately
migrate this snapshot into the accepted drafting model.

### One global draft row for the owner

Rejected. Labels and attachment receipts are connection-specific. A global row
could silently expose or apply values from one repository to another. The
owner/connection key preserves the existing one-owner model while preventing
cross-repository draft leakage.

### Resume automatically whenever a draft exists

Rejected. Automatic hydration would make the **New work item** action
unexpected and provide no clear moment to discard an old idea. The quick choice
lets the owner preserve or intentionally replace the snapshot and makes Escape
lossless.

### Send every save immediately without debounce or queuing

Rejected. Binding every keystroke to a synchronous SQLite write would create
needless request churn, and independent requests can finish out of order. A
short debounce plus one serialized writer gives durable recovery without a
database write on every keypress.

### Persist screenshot bytes, base64, or pending upload content

Rejected. Issue #91's artifact decision already stores image bytes on the bound
repository branch and keeps bounded receipt metadata in SQLite. Copying bytes
into the draft row would duplicate private data, bypass upload/publication
validation, and exceed the draft record's purpose and bounds. Persisting a
base64 recovery command would additionally duplicate transient upload state and
could replay an upload against a batch that has changed. The draft therefore
stores only a still-active batch id and confirmed receipt IDs; server-side GET
resolution reconstructs the receipt DTOs needed for preview and publication.

### Persist only the batch id and ask the browser to rediscover receipts

Rejected. The batch can own several confirmed receipts, while only some of
those receipts are still referenced by the draft body. The client also needs
stable URL, authenticated preview URL, MIME type, size, display name, and ID to
restore exactly and publish safely. Storing the ordered referenced receipt IDs
and resolving them on the repositories boundary is bounded, exact, and
owner-scoped; rediscovery by list or URL parsing would be ambiguous and could
couple the UI to internal artifact paths.

## Consequences

### Positive

- A typed title, body, label selection, AI prompt, and confirmed screenshots
  survive navigation, browser reload, and server restart. Draft rows stay
  small; image bytes remain in the existing artifact branch and receipt
  metadata remains authoritative in `artifact_effects`.
- Draft data stays behind authenticated, connection-scoped Fastify routes in
  the same SQLite durability boundary as the rest of factory state.
- The serialized client reduces write volume without allowing older requests to
  overtake newer content.
- The owner has an explicit, lossless decision point before an old draft is
  replaced.
- Create failure retains the snapshot; create success and explicit discard have
  a focused cleanup path.
- The table is intentionally separate from future versioned drafting, so this
  recovery feature does not preempt ADR 0014.

### Costs and risks

- A connection now has a small, long-lived local draft row until submit,
  discard, start-new deletion, or the existing connection lifetime removes it.
- Debounced writes can still lag the last keystroke before a hard process or
  device loss; flush hooks reduce but cannot guarantee completion after the
  browser destroys the document. Continuous autosave and close/unmount flush
  tests cover the supported lifecycle.
- A resumed label can be absent from current host choices and a receipt can
  require recovery or may no longer resolve. Exact state restoration plus
  explicit unavailable IDs and the existing unavailable-label/attachment
  controls is safer than silently rewriting the body or silently omitting an
  image.
- Navigation must retain the active attachment batch, while Start new,
  discard, and post-create cleanup must not leave it active accidentally.
  Reusing the existing idempotent batch-abandon operation in draft deletion
  makes those ownership boundaries testable without deleting artifact bytes.
- A draft-save or delete error needs visible client state even though it cannot
  block issue creation. Tests must distinguish successful issue creation from
  failed local cleanup so the owner cannot accidentally recreate the issue.
- Draft title, body, labels, and prompt are protected application state. They
  must remain bounded and out of logs/events; any later AI handoff continues to
  use the existing untrusted-data fences and strict response schemas.
- A later acceptance of the full ADR 0014 subsystem may require a deliberate
  migration or bridge. The row's explicit name, narrow API, and absence of a
  state machine make that future choice visible rather than implicit.

## References

- Issue #132: Persist new-issue drafts in SQLite and offer resume-or-start-fresh dialog.
- [ADR 0002: Svelte static app on the factory origin](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md)
- [ADR 0003: Fastify modular monolith](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md)
- [ADR 0004: Embedded SQLite and a separate vault](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md)
- [ADR 0011: One owner per factory](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)
- [ADR 0014: Offline work-item drafts](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
- [ADR 0021: Module-owned tables and timestamped migrations](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)
- [Issue #91 artifact-storage ADR](../issue-91/adr.md)
- [Issue #77 visual-evidence ADR](../issue-77/adr.md)
- [Data model](../../architecture/data-model.md)

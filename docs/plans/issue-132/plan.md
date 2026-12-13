# Persist new-work-item drafts and offer resume or start fresh

## Problem

`src/web/work/IssuesPage.svelte` keeps the create-work-item composer in Svelte
component state. Its title, description, labels, AI prompt, selected repository,
confirmed screenshot references, and attachment association disappear when the
component is unmounted by navigation or a reload. The screenshot bytes already
remain in the repositories-owned artifact branch, but the browser no longer
knows which receipts belong to the unfinished composer. The current **New work
item** action toggles the composer directly, so there is no durable read and no
opportunity to ask the owner whether to resume or discard an earlier draft.

The factory already keeps owner-scoped state in `factory.sqlite` through
better-sqlite3 and exposes typed, authenticated Fastify reads and commands.
There is no table or API for a lightweight composer snapshot. Implementing
browser-only recovery would not survive a reload or backend restart and would
duplicate the persistence boundary already used by the server.

## Goals

- Persist one current composer snapshot for the owner and selected repository
  connection in SQLite, including title, Markdown body, labels, the optional
  AI prompt, and the ordered IDs of the confirmed attachment batch and receipts.
- Rehydrate the attachment receipts from the existing owner-scoped artifact
  records on resume so screenshot previews and publication use the same
  authenticated bytes and URLs as a fresh upload.
- Add a forward-only timestamped migration, a repositories-owned store, and
  validated, authenticated get/upsert/delete endpoints.
- Remove the row when an upsert is empty, the owner explicitly discards the
  draft, **Start new** is chosen, or the work item is successfully created.
- Debounce ordinary edits, serialize saves to prevent stale writes from
  overtaking newer values, and flush the latest meaningful snapshot when the
  composer is closed or unmounted.
- Keep the saved snapshot and all in-memory values intact after an autosave or
  load failure; show a non-blocking, retryable error and do not prevent manual
  issue creation.
- On **New work item**, show a native modal resume-or-start-new choice only
  when a repository-scoped draft exists. Resume restores every persisted field,
  including confirmed screenshots; Start new clears the form, deletes the old
  snapshot, and abandons its still-active attachment batch.
- Meet keyboard, focus, Escape, and screen-reader expectations and cover the
  no-draft, resume, start-new, empty, failure, cleanup, navigation, and restart
  durability paths.

## Non-goals

- Draft version history, conversation history, collaborative editing, real-time
  sync, cross-device synchronization, or multiple drafts for the same owner
  and connection.
- Replacing or changing the versioned drafting subsystem proposed by ADR 0014;
  this issue stores only the current Issues composer snapshot.
- Changing platform issue creation, AI generation, label selection, screenshot
  upload, artifact-branch lifecycle, or provider semantics beyond binding draft
  metadata to those existing flows.
- Copying screenshot bytes or base64 upload payloads into SQLite, persisting
  unconfirmed upload/recovery payloads, retaining UI-only state such as preview
  mode or undo history, or introducing a new browser storage system, framework,
  or dependency.

## Approach

### Persist a bounded composer snapshot

Add a `repositories`-owned `issue_composer_drafts` table through a timestamped
migration registered in the current migration runner. Its primary key is
`(user_id, connection_id)`, with foreign keys to the existing owner and
connection records, bounded text columns, validated JSON for labels and
attachment receipt ids, an optional attachment batch id tied to the existing
batch table, and `created_at`/`updated_at` UTC millisecond columns. An upsert
replaces the one row for that connection rather than appending versions. The
repository store treats title, body, prompt, labels, and attachment references
as a draft only while at least one is meaningfully present; an empty upsert
deletes the row.

Screenshot persistence is deliberately split at the existing boundary. A
successful upload has already written validated image bytes to the
repository's artifact branch and created an owner/connection/batch-scoped
`artifact_effects` receipt plus `attachment_batches` row in SQLite. The composer
draft stores only the active `attachmentBatchId`, the ordered confirmed receipt
IDs, and the body whose image links point to those receipts. It never stores
image bytes, base64, preview bytes, or an in-flight upload/recovery command.
Attachments that are not yet confirmed are excluded until their existing
upload/recheck flow returns a receipt; upload placeholders are not persisted as
attachments.

The store must resolve only the authenticated owner and an owned, active
connection. Rows are removed through explicit delete semantics and by normal
connection/owner cleanup where existing foreign keys permit it. No draft text
is logged or added to events.

### Expose a narrow typed API

Add strict shared TypeBox contracts and these connection-scoped portal routes:

- `GET /api/connections/:id/issue-draft`: returns the current snapshot, or
  `404 NOT_FOUND` when no snapshot exists;
- `PUT /api/connections/:id/issue-draft`: validates and upserts a snapshot,
  returns the saved DTO, or deletes and returns `204` when the payload is
  empty; and
- `DELETE /api/connections/:id/issue-draft`: idempotently deletes the snapshot
  and returns `204`.

Mutation routes use the existing cookie, origin, and CSRF command path. The
portal module delegates to the repositories-owned store and performs no
provider request. Input limits match the create composer and attachment
contracts. On save, the repositories boundary verifies that the batch belongs
to the requester and connection, is active, every receipt is confirmed and
belongs to that exact batch in the persisted order, and the resolved receipt
URLs are the screenshot links referenced by the saved body. On read, it
resolves those IDs through the existing receipt-to-DTO conversion and returns full
`AttachmentUploadResponse` values (id, stable URL, authenticated preview URL,
MIME type, size, and display name) without fetching or exposing artifact bytes.
If a saved receipt no longer resolves, the typed response keeps the original
ID in an unavailable list and retains the draft instead of silently deleting
the image reference or expanding access to a foreign record.

### Isolate autosave and lifecycle behavior

Add a small Svelte-friendly client/service alongside `IssuesPage.svelte`.
It owns latest-value snapshots, a short debounce, a single in-flight/queued
write chain, and empty-draft normalization. This prevents an older response
from overwriting a newer payload. A failed save leaves the current form and
queued value intact, exposes a retryable status, and does not change the
existing ability to create an issue. A changed composer is flushed when the
owner closes the composer, the page is unmounted, or the browser unloads; the
normal autosave remains the primary durability path, while unload uses a
bounded keepalive best effort. Navigation and ordinary unmount do not abandon
the attachment batch, because another draft read may resume it.

The create success path clears local state and attempts draft deletion only
after the provider confirms creation. The explicit **Cancel**/discard path
abandons the attachment batch as it does today and deletes the saved draft. A
draft DELETE resolves the saved batch reference and marks that still-active
batch abandoned; bytes already on the artifact branch remain under the existing
artifact retention rules. Cleanup failure must never turn a confirmed GitHub
creation into a reported creation failure; it is shown as a non-blocking
problem and retried by the client. The next empty save is also delete-equivalent.

### Resume or start fresh

Clicking **New work item** first resolves the current connection's snapshot.
With no snapshot, the existing blank composer opens immediately. With a
snapshot, a small `IssueDraftDialog` opens and shows **Resume draft** and
**Start new**, optionally with a relative `updatedAt` description. Resume
hydrates title, body, labels, AI prompt, connection identity, the original
attachment batch id, and the ordered resolved receipt DTOs. That repopulates
the same `receipts` collection and preview map used after an upload, so the
persisted Markdown image links render through authenticated preview URLs and
remain publishable with the original receipt IDs. Available and unavailable
receipt state is explicit; an unresolved reference produces a visible warning,
preserves the body, and blocks only publication that still depends on that
reference. Start new requests deletion (including active-batch abandonment) and
then opens a clean form; the saved snapshot is not deleted merely by opening
the dialog or pressing Escape.

The dialog uses the same native `<dialog>` and modal styling as
`CustomRunDialog` and `IssueEditDialog`. It restores trigger focus, relies on
native modal focus trapping, puts initial focus on Resume, exposes labelled
buttons, and closes on Escape or backdrop without data loss. Loading and
cleanup errors use polite/status or alert text without exposing server details.

```mermaid
sequenceDiagram
    actor Owner
    participant Page as IssuesPage
    participant Saver as Draft client
    participant Dialog as Resume draft dialog
    participant API as Draft API
    participant DB as factory.sqlite
    participant Branch as Artifact branch

    Owner->>Page: New work item
    Page->>API: GET connection draft
    API->>DB: Read owner-scoped snapshot
    alt No draft
        API-->>Page: 404
        Page-->>Owner: Blank composer
    else Saved draft
        API-->>Page: Draft DTO
        Page->>Dialog: Resume or Start new
        alt Resume
            Owner->>Dialog: Resume draft
            API->>DB: Resolve owned receipt/batch metadata
            API-->>Page: Resolved receipt DTOs + unavailable IDs
            Dialog->>Page: Hydrate fields and receipt preview map
            Page->>API: GET authenticated preview for receipt
            API->>Branch: Read and validate owned image bytes
            Branch-->>API: Image bytes
            API-->>Page: Preview
        else Start new
            Owner->>Dialog: Start new
            Dialog->>API: DELETE draft
            API->>DB: Remove snapshot and abandon active batch
            Dialog->>Page: Open clean composer
        else Escape
            Owner->>Dialog: Escape
            Note over Page,DB: Draft remains unchanged
        end
    end
    loop Debounced edits
        Page->>Saver: Latest composer values
        Saver->>API: Serialized PUT
        API->>DB: Upsert, or delete if empty
    end
    Owner->>Page: Create successfully or discard
    Page->>API: DELETE draft
    API->>DB: Remove snapshot and abandon still-active batch
```

## Risks

- **Autosave responses can arrive out of order and restore stale content.**
  Serialize requests, queue the latest pending value, test rapid edits, and
  ignore superseded UI reads rather than depending on network completion order.
- **An unmount or reload can lose the final debounce window.** Flush on composer
  close, component teardown, `pagehide`, and `beforeunload`; add component tests
  with controlled timers and a keepalive-compatible payload for bounded unload.
- **A label or attachment receipt can become unavailable between save and
  resume.** Return owned, resolved receipt DTOs in the saved order and a
  separate list of unavailable IDs; restore exact saved text and available
  screenshots, show a warning, block publication that still references an
  unresolved screenshot, and never fall back to another owner's receipt.
- **Start new could erase useful work before the owner decides.** Opening or
  dismissing the dialog is read-only; deletion occurs only after the explicit
  Start new action.
- **Draft API or SQLite failures could block normal issue creation.** Treat
  load/save/cleanup errors as inline, retryable non-blocking states; preserve
  in-memory form values and never turn a confirmed external create into a
  client-side create failure.
- **The lightweight snapshot could be confused with ADR 0014's versioned
  drafting model.** Use the explicit `issue_composer_drafts` name, scope its
  retention to active connections, and document it separately in the data-model
  reference without adding sessions, versions, or conversation rows.
- **Draft text can contain untrusted or sensitive owner content.** Do not log
  it or place it in events. Keep it local to the authenticated portal/SQLite
  boundary, apply existing prompt fencing if it later enters AI generation, and
  publish only through the existing issue neutralizer.

## Pieces

The persistence owner and migration come first. The typed API then exposes that
store, the frontend client integrates autosave and cleanup, and the final UI
piece adds the resume decision and its accessibility evidence.

## Verification

Focused migration/store and route tests precede browser-mode tests. The final
piece runs `npm run check`, the targeted Vitest commands below, the full
`npm test` and `npm run test:browser`, relevant coverage, and `npm run build` on
the pinned Node and npm versions. A restart proof uses the same SQLite fixture
and recreates the store/portal before reading the snapshot. UI evidence uses
synthetic repository names and issue text only.

## ADR

See [adr.md](adr.md).

```json
{
  "schemaVersion": 2,
  "issueNumber": 132,
  "summary": "Persist one connection- and owner-scoped Issues composer snapshot in factory.sqlite, retain confirmed screenshot bytes in the existing artifact branch, rehydrate owned receipt metadata through draft APIs, add serialized debounced autosave, and provide an accessible Resume draft or Start new dialog.",
  "goal": "Make unfinished new work-item text and confirmed screenshots survive navigation, reload, and backend restart without copying attachment bytes into the draft or blocking normal creation on draft failures.",
  "nonGoals": [
    "No versioned draft history, conversations, collaboration, real-time sync, cross-device sync, or multiple drafts for the same owner and connection.",
    "No replacement of ADR 0014's proposed drafting subsystem or change to screenshot upload and provider issue-publication semantics.",
    "No screenshot bytes, base64 payloads, preview bytes, or unconfirmed upload/recovery commands in the draft row."
  ],
  "constraints": [
    "Use better-sqlite3 in factory.sqlite, one repositories-owned forward-only timestamped migration, and existing TypeBox/Fastify conventions.",
    "Scope every read and write to the authenticated owner and connection; keep draft text out of logs and events.",
    "Keep screenshot bytes in the existing repositories-owned artifact branch; persist only batch and confirmed receipt references plus composer fields.",
    "Preserve attachment ownership, active-batch, confirmation, body-reference, and receipt-ID validation through the existing issue-publication boundary.",
    "Keep draft API and UI failures non-blocking; retain the live form and never report a confirmed external create as failed because cleanup failed."
  ],
  "risks": [
    {
      "risk": "Out-of-order autosaves can persist an older composer snapshot.",
      "mitigation": "Serialize requests, queue only the latest pending snapshot, and test rapid updates and stale responses with controlled timers."
    },
    {
      "risk": "Navigation or reload can occur before the debounce fires.",
      "mitigation": "Flush on composer close and teardown, register unload hooks, and verify the flush with browser tests."
    },
    {
      "risk": "Saved labels or attachments can become unavailable before resume.",
      "mitigation": "Return ordered resolved receipts plus unavailable IDs, preserve body text, block only dependent publication, and never hydrate a foreign receipt."
    },
    {
      "risk": "Opening the resume prompt could discard the saved draft prematurely.",
      "mitigation": "Make load, Resume, Escape, and backdrop close read-only; delete only on explicit Start new, discard, or successful create."
    },
    {
      "risk": "Draft data may be mistaken for ADR 0014 versioned drafts.",
      "mitigation": "Use an explicit issue_composer_drafts table, repositories ownership, one-row replacement semantics, and a separate data-model entry."
    },
    {
      "risk": "Attachment batches could be abandoned by navigation or left active after start-new or discard.",
      "mitigation": "Keep active batches across navigation and resume, and couple explicit draft deletion with idempotent abandonment of only the still-active referenced batch."
    }
  ],
  "pieces": [
    {
      "id": "draft-storage",
      "title": "Add repositories-owned composer draft persistence",
      "scope": "Add a timestamped repositories migration and register it in the existing migrations runner. Create issue_composer_drafts with one row per owner/connection, strict owner/connection and optional attachment-batch foreign keys, bounded text/JSON fields for title, body, labels, AI prompt and ordered confirmed receipt IDs, and UTC created/updated times. Implement a narrow repositories-owned store with owner-scoped get/upsert/delete and delete-on-empty semantics. Explicit deletion removes the row and abandons only its still-active batch; published or already-abandoned batches remain unchanged. Add migration-upgrade and store tests, including restart/durability, replacement, empty removal, isolation, valid/foreign attachment references and batch cleanup; document ownership, reference-only storage and retention in the data-model reference. Do not expose routes or change the portal yet.",
      "targetPaths": [
        "src/server/persistence/20261213120000-repositories-issue-drafts.sql",
        "src/server/persistence/migrations.ts",
        "src/server/persistence/migrations.test.ts",
        "src/server/repositories/issue-drafts.ts",
        "src/server/repositories/issue-drafts.test.ts",
        "docs/architecture/data-model.md"
      ],
      "acceptanceChecks": [
        "A new migration applies cleanly to an existing database and readiness recognizes issue_composer_drafts",
        "A connection/owner can have at most one snapshot and cannot read another owner's snapshot",
        "Upsert preserves title, body, labels, prompt, batch ID and ordered receipt IDs exactly, updates timestamps and deletes an empty draft",
        "Screenshot bytes and base64 upload data never enter issue_composer_drafts; existing artifact receipt and batch records are referenced instead",
        "A reopened database returns the same snapshot after process/store recreation",
        "The data-model reference states repositories ownership and delete-on-submit/discard retention"
      ],
      "verification": [
        "npx vitest run src/server/persistence/migrations.test.ts",
        "npx vitest run src/server/repositories/issue-drafts.test.ts"
      ],
      "dependsOn": [],
      "visualEvidenceRequired": false
    },
    {
      "id": "draft-api",
      "title": "Expose validated issue draft CRUD endpoints",
      "scope": "Add strict shared TypeBox DTOs for a current composer snapshot and save input, including resolved AttachmentUploadResponse items and an unavailable receipt-ID list. Extend PortalModules and the configured portal with repositories-owned get/upsert/delete draft operations that resolve the authenticated owner and active connection. PUT verifies the active batch and confirmed receipt ownership, connection, batch association and order; GET converts saved IDs through the existing attachment receipt mapping without fetching provider bytes, reporting unavailable IDs without erasing the draft or leaking foreign records. Register GET, PUT and DELETE /api/connections/:id/issue-draft with existing no-store, auth, origin, CSRF and problem conventions; GET is 404 only when absent, PUT returns 204 for an empty delete and a typed DTO otherwise, and DELETE is idempotent 204 and triggers active-batch abandonment. Add schema, route, attachment conversion and portal integration tests for bounds, extra fields, auth/CSRF, isolation, 404, replacement, deletion and valid, missing, stale, foreign and wrong-batch receipts.",
      "targetPaths": [
        "src/shared/api/schemas.ts",
        "src/shared/api/schemas.test.ts",
        "src/server/http/portal-modules.ts",
        "src/server/http/routes.ts",
        "src/server/http/routes.test.ts",
        "src/server/identity/portal.ts",
        "src/server/identity/portal.test.ts",
        "src/server/repositories/artifact-attachments.ts",
        "src/server/repositories/artifact-attachments.test.ts"
      ],
      "acceptanceChecks": [
        "GET returns a typed saved draft only for the requesting owner and connection and 404 when none exists",
        "PUT validates bounds and exact fields, saves or replaces one draft, and deletes on an empty snapshot with 204",
        "DELETE is authenticated, CSRF protected, idempotent and connection scoped",
        "PUT rejects missing, foreign, unconfirmed or wrong-batch attachment references without exposing receipt data",
        "GET restores each valid screenshot as an authenticated receipt DTO in saved order and reports unavailable saved IDs without deleting the snapshot",
        "Route and portal tests prove authorization, validation, no-store responses, replacement, receipt hydration and persistence"
      ],
      "verification": [
        "npx vitest run src/shared/api/schemas.test.ts src/server/http/routes.test.ts",
        "npx vitest run src/server/identity/portal.test.ts src/server/repositories/artifact-attachments.test.ts",
        "npm run check"
      ],
      "dependsOn": [
        "draft-storage"
      ],
      "visualEvidenceRequired": false
    },
    {
      "id": "composer-autosave",
      "title": "Add debounced autosave and draft cleanup",
      "scope": "Create an isolated issue-draft client/service that normalizes empty snapshots, serializes PUTs, keeps the latest unsaved value, debounces ordinary edits, exposes non-blocking load/save/delete errors and supports explicit flush. Wire it into IssuesPage without changing issue AI, upload or publication contracts. Capture the selected connection, title, body, labels, AI prompt and only confirmed attachment batch/receipt IDs; exclude upload placeholders, base64 and in-flight recovery commands. On load, validate and reconstitute the receipt collection and preview map from resolved DTOs, retaining body and an unavailable warning for missing references. Flush on Close, component teardown and browser pagehide/beforeunload, while ordinary navigation/unmount never abandons the batch. Delete after explicit Cancel/discard and after confirmed issue creation; preserve live form state and create controls after draft failures and retry cleanup without changing the issue result. Add focused client and WorkPages browser tests for debounce, rapid edits, screenshot round-trip, unavailable receipts, empty deletion, navigation flush, page reload, upload-in-progress exclusion, save/load failure and create/cancel cleanup.",
      "targetPaths": [
        "src/web/work/issue-draft-client.ts",
        "src/web/work/issue-draft-client.test.ts",
        "src/web/work/IssuesPage.svelte",
        "src/web/work/WorkPages.test.ts"
      ],
      "acceptanceChecks": [
        "Meaningful edits reach the draft API after one debounce and repeated rapid edits persist only in serialized order",
        "Closing the composer or leaving the page flushes the latest snapshot, while an all-empty snapshot deletes the row",
        "All persistable composer fields round-trip; confirmed screenshots regain their batch, ordered receipt DTOs, Markdown URLs and authenticated previews, while pending upload bytes are never persisted",
        "An unavailable saved receipt preserves the body, displays a warning, prevents dependent publication and never exposes another owner's receipt",
        "Save/load/cleanup failures show a non-blocking error and leave issue creation and the in-memory form usable",
        "Successful creation and explicit Cancel/discard request draft deletion and do not expose provider or draft text in errors"
      ],
      "verification": [
        "npx vitest run --config vitest.ui.config.ts src/web/work/issue-draft-client.test.ts src/web/work/WorkPages.test.ts",
        "npm run check"
      ],
      "dependsOn": [
        "draft-api"
      ],
      "visualEvidenceRequired": false
    },
    {
      "id": "resume-dialog",
      "title": "Add accessible resume-or-start-new decision",
      "scope": "Add IssueDraftDialog using the existing native dialog and UI styling. Change the New work item action to load the selected connection's draft before opening the composer: no draft opens blank immediately; a saved draft opens a labelled focus-trapped modal with Resume draft and Start new. Resume hydrates all persisted composer values and restored screenshot receipts; Start new deletes and abandons the old active batch only after that choice, then opens a blank form; Escape, backdrop and close return focus and keep the draft and attachments. Include optional relative last-saved text, announced loading/error and unavailable-attachment status, keyboard-operable controls and no-data-loss failure behavior. Add dedicated dialog accessibility tests plus WorkPages tests for both choices, no-draft skipping, Escape, focus restoration and exact text/screenshot preview restoration across remount/reload; capture fixture-only before/after evidence for the closed composer and resume dialog, and distinguish reference-only composer recovery from versioned drafting in the S4 sequence.",
      "targetPaths": [
        "src/web/work/IssueDraftDialog.svelte",
        "src/web/work/IssueDraftDialog.test.ts",
        "src/web/work/IssuesPage.svelte",
        "src/web/work/WorkPages.test.ts",
        "docs/architecture/diagrams/s4-draft-and-publish-a-work-item.md"
      ],
      "acceptanceChecks": [
        "New work item opens blank directly only when the selected connection has no saved draft",
        "A saved draft shows the dialog; Resume restores all persisted fields, batch association, receipt order, Markdown links and authenticated screenshot previews",
        "Start new opens a blank composer, removes the old snapshot and abandons its still-active attachment batch only after the explicit choice",
        "Escape, backdrop close and keyboard dismissal preserve the draft, restore trigger focus and do not open a blank composer",
        "The modal has accessible naming, keyboard-operable buttons, visible focus and browser-mode focus-trap tests",
        "The S4 architecture sequence shows composer snapshot recovery separately from ADR 0014 versioned drafts",
        "Fixture-only before/after screenshots show the prior direct-open state and the resume decision, and the implementation passes existing lint, tests and build"
      ],
      "verification": [
        "npx vitest run --config vitest.ui.config.ts src/web/work/IssueDraftDialog.test.ts src/web/work/WorkPages.test.ts",
        "npm run check",
        "npm test",
        "npm run test:browser",
        "npm run build"
      ],
      "dependsOn": [
        "composer-autosave"
      ],
      "visualEvidenceRequired": true
    }
  ]
}
```

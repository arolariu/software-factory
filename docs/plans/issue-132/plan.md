# Persist new-work-item drafts and offer resume or start fresh

## Problem

`src/web/work/IssuesPage.svelte` keeps the create-work-item composer in Svelte
component state. Its title, description, labels, AI prompt, selected repository,
and successful attachment references disappear when the component is unmounted
by navigation or a reload. The current **New work item** action toggles the
composer directly, so there is no durable read and no opportunity to ask the
owner whether to resume or discard an earlier draft.

The factory already keeps owner-scoped state in `factory.sqlite` through
better-sqlite3 and exposes typed, authenticated Fastify reads and commands.
There is no table or API for a lightweight composer snapshot. Implementing
browser-only recovery would not survive a reload or backend restart and would
duplicate the persistence boundary already used by the server.

## Goals

- Persist one current composer snapshot for the owner and selected repository
  connection in SQLite, including title, Markdown body, labels, the optional
  AI prompt, and confirmed attachment batch/receipt references.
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
  when a repository-scoped draft exists. Resume restores every persisted field;
  Start new clears the form and deletes the old snapshot.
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
  upload, or provider semantics beyond binding draft metadata to those existing
  flows.
- Persisting file bytes in SQLite, retaining UI-only state such as preview mode
  or undo history, or introducing a new browser storage system, framework, or
  dependency.

## Approach

### Persist a bounded composer snapshot

Add a `repositories`-owned `issue_composer_drafts` table through a timestamped
migration registered in the current migration runner. Its primary key is
`(user_id, connection_id)`, with foreign keys to the existing owner and
connection records, bounded text columns, validated JSON for labels and
attachment receipt ids, and `created_at`/`updated_at` UTC millisecond columns.
An upsert replaces the one row for that connection rather than appending
versions. The repository store treats title, body, prompt, labels, and
attachment references as a draft only while at least one is meaningfully
present; an empty upsert deletes the row. Attachment bytes remain on the
existing artifact branch, while only the existing batch id and confirmed
receipt identifiers travel with the snapshot.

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
contracts. On read, attachment references are reconciled with their existing
repositories-owned receipt records so the response can restore receipt URLs and
preview metadata without exposing artifact bytes.

### Isolate autosave and lifecycle behavior

Add a small Svelte-friendly client/service alongside `IssuesPage.svelte`.
It owns latest-value snapshots, a short debounce, a single in-flight/queued
write chain, and empty-draft normalization. This prevents an older response
from overwriting a newer payload. A failed save leaves the current form and
queued value intact, exposes a retryable status, and does not change the
existing ability to create an issue. A changed composer is flushed when the
owner closes the composer, the page is unmounted, or the browser unloads; the
normal autosave remains the primary durability path, while unload uses a
bounded keepalive best effort.

The create success path clears local state and attempts draft deletion only
after the provider confirms creation. The explicit **Cancel**/discard path
abandons the attachment batch as it does today and deletes the saved draft.
Draft cleanup failure must never turn a confirmed GitHub creation into a
reported creation failure; it is shown as a non-blocking problem and retried by
the client. The next empty save is also delete-equivalent.

### Resume or start fresh

Clicking **New work item** first resolves the current connection's snapshot.
With no snapshot, the existing blank composer opens immediately. With a
snapshot, a small `IssueDraftDialog` opens and shows **Resume draft** and
**Start new**, optionally with a relative `updatedAt` description. Resume
hydrates title, body, labels, AI prompt, attachment references, and connection
identity. Start new requests deletion and then opens a clean form; the saved
snapshot is not deleted merely by opening the dialog or pressing Escape.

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
            Dialog->>Page: Hydrate every persisted field
        else Start new
            Owner->>Dialog: Start new
            Dialog->>API: DELETE draft
            API->>DB: Remove snapshot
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
    API->>DB: Remove snapshot
```

## Risks

- **Autosave responses can arrive out of order and restore stale content.**
  Serialize requests, queue the latest pending value, test rapid edits, and
  ignore superseded UI reads rather than depending on network completion order.
- **An unmount or reload can lose the final debounce window.** Flush on composer
  close, component teardown, `pagehide`, and `beforeunload`; add component tests
  with controlled timers and a keepalive-compatible payload for bounded unload.
- **A label or attachment receipt can become unavailable between save and
  resume.** Restore exact saved values, mark unavailable labels with existing
  form behavior, reconcile attachment receipts through the repositories
  boundary, and preserve the body for manual correction.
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
  "summary": "Persist one connection- and owner-scoped Issues composer snapshot in factory.sqlite, expose validated draft CRUD APIs, add serialized debounced autosave and lifecycle flushing, then provide an accessible Resume draft or Start new dialog with explicit cleanup on create or discard.",
  "goal": "Make unfinished new work-item content survive navigation, reload, and backend restart without blocking normal issue creation when draft persistence fails.",
  "nonGoals": [
    "No versioned draft history, conversations, collaboration, real-time sync, cross-device sync, or multiple drafts for the same owner and connection.",
    "No replacement of ADR 0014's proposed drafting subsystem and no changes to how GitHub issues are ultimately created."
  ],
  "constraints": [
    "Use better-sqlite3 in factory.sqlite, one repositories-owned forward-only timestamped migration, and existing TypeBox/Fastify conventions.",
    "Scope every read and write to the authenticated owner and connection; keep draft text out of logs and events.",
    "Add no dependency or new storage service, and preserve the existing AI, label, attachment, and issue-publication paths.",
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
      "mitigation": "Restore exact saved values, reuse current unavailable-choice and attachment recovery UI, and retain text for correction."
    },
    {
      "risk": "Opening the resume prompt could discard the saved draft prematurely.",
      "mitigation": "Make load, Resume, Escape, and backdrop close read-only; delete only on explicit Start new, discard, or successful create."
    },
    {
      "risk": "Draft data may be mistaken for ADR 0014 versioned drafts.",
      "mitigation": "Use an explicit issue_composer_drafts table, repositories ownership, one-row replacement semantics, and a separate data-model entry."
    }
  ],
  "pieces": [
    {
      "id": "draft-storage",
      "title": "Add repositories-owned composer draft persistence",
      "scope": "Add a timestamped repositories migration and register it in the existing migrations runner. Create issue_composer_drafts with one row per owner/connection, strict foreign keys and checks, bounded text/JSON fields for title, body, labels, AI prompt and attachment references, and UTC created/updated times. Implement a narrow repositories store with owner-scoped get/upsert/delete and delete-on-empty semantics. Add migration-upgrade and store tests, including restart/durability, replacement, empty removal, isolation and foreign attachment references; document ownership and retention in the data-model reference. Do not expose routes or change the portal yet.",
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
        "Upsert preserves title, body, labels, prompt and attachment references exactly, updates timestamps and deletes an empty draft",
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
      "scope": "Add strict shared TypeBox DTOs for a current composer snapshot and save input. Extend PortalModules and the configured portal with repositories-owned get/upsert/delete draft operations that resolve the authenticated owner and active connection, validate existing attachment-batch/receipt associations, and never query a provider. Register GET, PUT and DELETE /api/connections/:id/issue-draft with existing no-store, auth, origin, CSRF and problem conventions; GET returns 404 when absent, PUT returns 204 for an empty delete and a typed DTO otherwise, and DELETE is idempotent 204. Add schema, route, and portal integration tests for bounds, extra fields, auth/CSRF, isolation, 404, replacement, empty deletion and attachment-reference mismatches.",
      "targetPaths": [
        "src/shared/api/schemas.ts",
        "src/shared/api/schemas.test.ts",
        "src/server/http/portal-modules.ts",
        "src/server/http/routes.ts",
        "src/server/http/routes.test.ts",
        "src/server/identity/portal.ts",
        "src/server/identity/portal.test.ts"
      ],
      "acceptanceChecks": [
        "GET returns a typed saved draft only for the requesting owner and connection and 404 when none exists",
        "PUT validates bounds and exact fields, saves or replaces one draft, and deletes on an empty snapshot with 204",
        "DELETE is authenticated, CSRF protected, idempotent and connection scoped",
        "Missing or foreign attachment batch/receipt identifiers are rejected without exposing receipt data",
        "Route and portal tests prove authorization, validation, no-store responses, replacement and persistence"
      ],
      "verification": [
        "npx vitest run src/shared/api/schemas.test.ts src/server/http/routes.test.ts",
        "npx vitest run src/server/identity/portal.test.ts",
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
      "scope": "Create an isolated issue-draft client/service that normalizes empty snapshots, serializes PUTs, keeps the latest unsaved value, debounces ordinary edits, exposes non-blocking load/save/delete errors and supports explicit flush. Wire it into IssuesPage without changing issue AI or publication contracts. Capture the selected connection, title, body, labels, AI prompt and confirmed attachment batch/receipt ids; flush on Close, component teardown and browser pagehide/beforeunload; delete after explicit Cancel/discard and after confirmed issue creation. Preserve live form state and create controls after draft failures, retry cleanup without changing the issue result, and clear stale attachment/body state. Add focused client and WorkPages browser tests for debounce, rapid edits, empty deletion, navigation flush, page reload, save/load failure and create/cancel cleanup.",
      "targetPaths": [
        "src/web/work/issue-draft-client.ts",
        "src/web/work/issue-draft-client.test.ts",
        "src/web/work/IssuesPage.svelte",
        "src/web/work/WorkPages.test.ts"
      ],
      "acceptanceChecks": [
        "Meaningful edits reach the draft API after one debounce and repeated rapid edits persist only in serialized order",
        "Closing the composer or leaving the page flushes the latest snapshot, while an all-empty snapshot deletes the row",
        "All persistable composer fields, including confirmed attachment references, round-trip without changing unrelated undo or preview state",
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
      "scope": "Add IssueDraftDialog using the existing native dialog and UI styling. Change the New work item action to load the selected connection's draft before opening the composer: no draft opens blank immediately; a saved draft opens a labelled focus-trapped modal with Resume draft and Start new. Resume hydrates all persisted composer values; Start new deletes only after that choice and opens a blank form; Escape, backdrop and close return focus and keep the draft. Include optional relative last-saved text, announced loading/error status, keyboard-operable controls and no-data-loss failure behavior. Add dedicated dialog accessibility tests plus WorkPages tests for both choices, no-draft skipping, Escape, focus restoration and exact restoration across remount/reload; capture fixture-only before/after evidence for the closed composer and resume dialog, and distinguish this recovery snapshot from versioned drafting in the S4 sequence.",
      "targetPaths": [
        "src/web/work/IssueDraftDialog.svelte",
        "src/web/work/IssueDraftDialog.test.ts",
        "src/web/work/IssuesPage.svelte",
        "src/web/work/WorkPages.test.ts",
        "docs/architecture/diagrams/s4-draft-and-publish-a-work-item.md"
      ],
      "acceptanceChecks": [
        "New work item opens blank directly only when the selected connection has no saved draft",
        "A saved draft shows the dialog; Resume restores all persisted fields exactly and skips no-draft loading state",
        "Start new opens a blank composer and removes the old snapshot after the explicit choice",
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

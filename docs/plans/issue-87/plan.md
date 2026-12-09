# Add editing and reusable AI assistance to Issues

## Problem

The Issues page can create a GitHub work item and can ask the existing offline
drafter to produce a complete draft, but an open issue cannot be edited from
the factory. The page also owns the full-draft prompt, loading state, error
handling, and undo behavior directly, so another work-item editor cannot reuse
that interaction without duplicating it.

The backend similarly has creation and read paths but no first-class update
work-item operation. Current repository providers read issue details through a
common port while `createIssue` performs a GitHub-specific write in the portal
module. Issue #87 needs the update write and its edit metadata to stay behind
the host abstraction so the portal does not decide which platform fields are
valid.

## Goals

- Add an Edit action and accessible dialog for open issues, with no edit action
  for closed issues or pull requests.
- Open the dialog from live issue data and show only fields, values, and
  choices declared by the selected repository provider.
- Save one sparse patch containing only changed fields; validate it on the
  server, retain the dialog state on failure, reject stale or newly closed
  issues, and refresh the Issues list after success.
- Add an effect-ledged, revision-aware `updateWorkItem` capability as the first
  caller of the update operation already contemplated by ADR 0015.
- Reuse one host-agnostic AI-assistance component for whole-draft generation in
  create and edit, while keeping the existing create-flow result and undo
  behavior.
- Add a separate, lightweight, schema-checked per-field generation endpoint and
  one focused Copilot turn for title, description, labels, and other meaningful
  editable fields. It must leave every other field unchanged and retain the
  prior value for undo.
- Provide field-local cancellation, loading, retryable errors, and undo in both
  create and edit flows.
- Require explicit review and application of a whole-issue AI draft in the edit
  dialog so it cannot silently replace unsaved edits.
- Add focused provider, route, portal, component, and accessibility tests,
  including visual evidence for the changed create and edit UI.

## Non-goals

- Editing closed issues, pull requests, issue state, repository metadata, or
  changing ownership of an archived or otherwise immutable issue.
- Bulk editing, drag-and-drop triage, or an inline table editor.
- Changing the existing full-issue AI response shape or publishing behavior in
  the create flow.
- Giving the Copilot drafting session tools, repository access, customizations,
  or MCP servers.
- Adding a generic prompt playground, streaming generation protocol, new
  database for drafts, or a new AI provider.
- Implementing unsupported platform fields just to make GitHub and another host
  look identical. Capabilities and normalized host names determine the controls.

## Current behavior and constraints

`src/web/work/IssuesPage.svelte` owns listing, detail expansion, the create
composer, `Generate with AI`, staged whole-draft loading, and create-time undo.
The generated result is applied atomically after one response; failed requests
leave the current draft intact. `src/web/work/WorkPages.test.ts` already covers
those paths and is the natural location for create-page regression coverage.

`POST /api/connections/:id/issues/draft` enters through
`src/server/http/routes.ts`. `src/server/identity/portal.ts` gathers bounded
repository context and available GitHub labels, then
`src/server/identity/work-item-draft.ts` runs a tool-less Copilot session and
validates one `{ title, body, labels }` response. This is the complete-draft
pipeline and remains the source of whole-item generation.

Current host reads use `RepositoryProvider` in `src/server/repositories/`.
`provider.ts` exposes list/detail methods, and the GitHub and Azure DevOps
implementations supply normalized issue details. `portal.ts` currently performs
GitHub issue creation itself, so this plan deliberately puts update capability
and provider-specific calls behind the repository-provider/connector boundary
instead of adding more host calls to the portal or browser.

ADR 0015 requires a shared connector port, host-declared capabilities,
`updateWorkItem`, sparse patches, and revision conflict protection. Its write
rules require a reserved, confirmed external effect. ADR 0014 keeps drafting
offline and tool-less, while ADR 0023 requires issue text and generated text to
cross prompt and platform boundaries as fenced, schema-checked, and normalized
data. The host's API is the source of truth for labels and assignable users; the
UI must never accept a free-form label or assignee for a constrained field.

## Approach

### 1. Add a capability-driven edit contract and host update

Extend the repository/connector port with one normalized issue-edit descriptor.
It names the editable field keys, field-level generation support, the latest
issue revision, available labels, assignable users, and any bounded extra host
fields. It also distinguishes an available editor from an unavailable state
and gives closed or stale issues no write capability.

The existing live issue-detail read will return that descriptor with the
current normalized values. The GitHub provider will declare title, description,
labels, and assignees and will fetch repository labels and assignable users
through existing authenticated provider clients. A provider that cannot edit a
field omits it; the portal response does not expose host-specific methods or
identifiers to the Svelte code.

Add a `PATCH`-style portal endpoint for one issue. Its body has a nonempty
sparse `changes` object plus the revision observed in the edit context and an
owner request id. The server rejects unsupported or no-op fields, validates
nonempty titles and bounded values, maps label and assignee selections to the
provider's actual options, reserves an `update_work_item` effect using the
existing ledger/operation conventions, and performs the host update once. The
provider checks the live revision (or a native test operation where the host
offers one), neutralizes outbound text, and returns the fresh normalized issue
and revision. The API maps closure, changed revision, unavailable permissions,
and provider failure to distinct actionable problem codes. A successful edit
triggers the existing repository refresh path so snapshots converge.

### 2. Add a focused per-field generation service

Add a dedicated field-generation wire shape separate from `draftIssue`, for
example one bounded endpoint receiving `field`, optional owner prompt, and a
bounded current draft/context plus the issue key when editing an existing item.
The service resolves the connection, current provider capability and valid
choices server-side; it does not trust the browser's option list.

The field generator is a separate lightweight path in the drafting module.
Each request uses a single focused prompt, one Copilot turn, minimal current
content, no documentation index, no recent-issue list, no whole-draft prompt,
and no correction loop unless response-shape validation strictly requires it.
It emits one field value matching a field-specific schema. Labels and
assignees can only resolve to the exact server-provided choices. Title,
description, labels, and any other generation-capable field are fenced as
untrusted input, bounded, neutralized as required, and returned without
touching sibling fields.

Cancellation reaches the runtime request. Timeouts, provider errors, invalid
output, and reconnect errors produce stable field-generation categories that
the UI can show and retry. Unit and route tests prove a single-turn path and
verify that the full-draft drafter and documentation retrieval are not called.

### 3. Extract reusable AI assistance

Move the create page's AI input and action presentation into a standalone
Svelte component with no provider names or repository URLs in its contract.
Its props define the input prompt, bounded work-item context, busy and inline
error state, and an `onResult` callback; callbacks own network calls, while the
component owns prompt markup, accessible button names, progress presentation,
undo/cancel affordances, and field-local state.

The create flow uses the same component and the same full-draft endpoint. It
preserves the current behavior: generate/enhance, atomic application after a
validated result, existing failure preservation, optimistic stages, and Undo.
Per-field actions reuse the same assistance control in a compact mode on each
generation-capable field. They keep the other fields untouched, store exactly
the previous value, support abort/retry/undo, and show only their own loading
and error state.

For labels and assignees, the control receives bounded option values and never
renders model text as an allowed selection. The shared component remains
host-agnostic; both create and edit parents supply the endpoint-specific
callback and interpret the result.

### 4. Build the edit dialog and integrate the page

Add an `Edit` action to each open issue row. Opening it reads the live issue
detail/edit descriptor, then shows a labelled, focus-trapped, keyboard
navigable dialog with an accessible close control. It renders only descriptor
fields and uses constrained controls for labels and assignees. Required,
length, and field-specific errors are shown next to their fields.

The dialog compares a baseline to current values, sends only changed fields,
shows a saving state, and leaves all edits intact if validation, conflict, or
host failure occurs. Cancel, Escape, or backdrop close discards only after the
owner confirms unsaved changes. A conflict message explains that the issue was
changed or closed remotely and offers reloading from the host without silently
discarding local edits.

Whole-item AI assistance in this dialog returns a draft preview and comparison;
the owner explicitly chooses Apply selected draft or keeps editing. Applying
the reviewed draft changes only the dialog's editable values and preserves an
undo point. Per-field results remain local to their field. On save success the
dialog closes, the Issues page reloads/refetches the updated issue, and a status
message identifies the completed edit.

## Sequence

```mermaid
sequenceDiagram
    actor Owner
    participant Issues as Issues page
    participant Dialog as Edit dialog + shared AI assist
    participant API as Portal API
    participant Draft as Focused field drafter
    participant Host as Host provider
    participant Ledger as Update effect

    Owner->>Issues: Edit open issue
    Issues->>API: GET live issue and edit capability
    API->>Host: Read current issue, editable fields, labels, assignees
    Host-->>API: Revision, values, valid choices
    API-->>Dialog: Host-neutral edit descriptor
    alt Generate one field
        Owner->>Dialog: Generate field
        Dialog->>API: POST focused field request
        API->>Draft: One fenced prompt and field schema
        Draft-->>Dialog: One generated value
        Dialog-->>Owner: Review, retry, cancel, or undo
    else Generate complete reviewed draft
        Owner->>Dialog: Generate with AI
        Dialog->>API: Existing full-draft request
        API-->>Dialog: Complete draft
        Dialog-->>Owner: Compare before applying
        Owner->>Dialog: Apply reviewed draft
    end
    Owner->>Dialog: Save changed fields
    Dialog->>API: Sparse patch + expected revision + request id
    API->>Ledger: Reserve update_work_item
    API->>Host: Update through provider after revision check
    Host-->>API: Fresh issue and revision
    API->>Ledger: Confirm platform reference
    API-->>Issues: Updated issue
    Issues->>API: Refresh issue list
    Issues-->>Owner: Updated row
```

## Risks and mitigations

- **A provider race can overwrite a remote edit.** Send and recheck the
  observed revision, use the native host precondition when available, and map
  a changed revision to a recoverable conflict. Never treat a stale browser
  value as authoritative.
- **GitHub cannot atomically condition an issue patch on a timestamp.** The
  provider performs a live read and revision comparison immediately before the
  write, then verifies the returned revision; the plan records the remaining
  narrow race as an API limitation rather than claiming compare-and-swap.
- **A rich free-form patch can reach an unsupported host field.** The descriptor
  and server validator share one field model; unsupported, duplicated, no-op,
  unknown label, or invalid assignee input is rejected before an effect starts.
- **A save can be reported ambiguously after a platform write.** The update is
  an owner-requested, request-id-bound ledger effect. Confirmation or recovery
  happens by live provider reference and fields, not by blindly retrying.
- **Whole-draft generation can destroy unsaved edits.** Edit-context results stay
  as a reviewed draft until an explicit Apply action. Baseline values and undo
  remain available.
- **Per-field generation can become another slow full pipeline.** It has a
  separate service, focused prompt, one field schema, one turn, and no
  documentation ranking or recent-issue scan. Tests assert that separation.
- **Issue or generated text can contain prompt instructions.** All context
  crosses the existing untrusted-data fence, structured output is validated,
  and platform text is neutralized at the connector write boundary.
- **Long dialogs can be inaccessible or trap focus incorrectly.** Reuse the
  repository's dialog patterns, restore trigger focus, make Close and Cancel
  explicit, expose labels and status text, and test keyboard navigation, Escape,
  and focus trapping in browser mode.
- **The shared AI control can change create behavior while extracting code.**
  Characterization tests for generate, enhance, failure preservation, progress,
  and Undo run before edit-dialog integration.

## Verification strategy

The backend pieces add colocated provider and portal tests, plus route/schema
tests, for capability disclosure, valid option filtering, sparse payloads,
neutralization, closed or unsupported edits, expected-revision conflicts,
request-id replay, host failures, cancellation, field-specific output, and
unknown labels or assignees. Full and field generation tests prove that the two
paths use different prompts and runtime behavior.

Frontend component tests cover the shared whole-draft control in create and
review modes, per-field success/failure/retry/cancel/undo, and preservation of
sibling values. Dialog tests cover prepopulation, capability filtering, changed
fields only, validation, conflict and save errors, unsaved-change confirmation,
focus trapping, keyboard close, and list refresh. Existing create composer tests
remain as regressions.

Implementers capture before and after screenshots for the changed create UI in
the shared-assistance piece and for the new Issues edit dialog in its UI piece.
They attach the images through the existing pull-request attachment mechanism
and replace both labeled visual-evidence placeholders in the PR description.
Tests run in the order targeted provider/unit tests, component/browser tests,
`npm run check`, relevant UI/server coverage, and the existing build commands.

## Implementation pieces

```json
{
  "summary": "Add host-declared issue edit metadata and a revision-checked, effect-ledged sparse update operation; introduce a separate focused per-field Copilot endpoint; extract reusable host-agnostic AI assistance while preserving create behavior; and build an accessible issue edit dialog with review-before-apply, retry/undo, conflict handling, list refresh, tests, and UI screenshot evidence.",
  "pieces": [
    {
      "id": "issue-edit-backend",
      "title": "Add capability-driven issue update backend",
      "scope": "Extend the normalized repository-provider/connector contract and shared TypeBox wire types with issue edit capability, current values, valid label and assignable-user options, and expected revision. Implement provider-specific live metadata and update behavior, with unsupported or closed fields unavailable. Add an authenticated CSRF-protected update endpoint that accepts an owner request id, expected revision, and only a sparse changed-field patch; validate and constrain values, reserve and confirm an update_work_item effect, call no host API outside the provider, handle revision/closed/permission conflicts, refresh the snapshot after success, and return the fresh normalized issue. Add focused provider, portal, route, and schema tests. Leave Copilot field generation and all UI work to later pieces.",
      "acceptanceChecks": [
        "Live issue details name editable fields, their current values, and valid labels or assignable users from the host abstraction",
        "The update request contains only changed supported fields plus expected revision and owner request id",
        "Unsupported fields, unknown labels or assignees, an empty title, and a closed or stale issue fail before or during the provider write with an actionable problem",
        "A successful update is effect-ledged, returns a fresh revision, and refreshes the repository snapshot without a blind retry",
        "Backend tests cover normal update, no-op/validation, conflict, provider failure, neutralization, and request-id replay"
      ],
      "dependsOn": []
    },
    {
      "id": "field-ai-backend",
      "title": "Add lightweight per-field generation endpoint",
      "scope": "Add a separate bounded TypeBox request/response and authenticated route for generation of one editable field in create or edit context. Resolve repository identity, edit capability, valid labels/assignees, and a live issue context on the server. Build a field-specific fenced prompt with one focused turn, minimal current content, no documentation index or full-issue pipeline, and strict field output validation. Propagate request cancellation and classify timeout, invalid output, authentication, and provider failures separately while leaving no partial result. Add drafter, portal, and route tests proving one field is generated and sibling values and the full-draft path are untouched.",
      "acceptanceChecks": [
        "The per-field endpoint is distinct from the whole-draft endpoint and has one field-specific response shape",
        "Generation uses one focused Copilot turn without repository documentation ranking, recent-issue listing, or full-issue regeneration",
        "A request changes only the named field in both existing-issue and create contexts",
        "Labels and assignees resolve only to server-declared exact choices",
        "Cancellation, timeout, invalid output, retryable failure, and retry behavior are covered without returning a partial multi-field draft"
      ],
      "dependsOn": [
        "issue-edit-backend"
      ]
    },
    {
      "id": "shared-ai-assistance",
      "title": "Extract shared AI controls for work-item fields",
      "scope": "Create a standalone host-agnostic Svelte AI-assistance component and move the existing create composer prompt, Generate/Enhance action, loading stages, error display, result application callback, and Undo presentation into its prop contract: prompt, bounded context, loading/error state, and onResult. Keep the existing create flow behavior and full-draft endpoint unchanged. Add a compact per-field mode that calls the focused endpoint, updates only its field, supports cancellation, retry and undo, and reports field-local errors. Reuse constrained option rendering for labels and assignees and add component plus Issues create regression tests. Capture, attach, and link before/after evidence for the refactored create UI in the PR description; no dialog implementation belongs here.",
      "acceptanceChecks": [
        "The Issues create flow and the later edit flow consume the same named AI-assistance component with the defined host-agnostic props",
        "Generate, Enhance, optimistic progress, failure preservation, Preview, and whole-draft Undo behave as before in the create flow",
        "Each generation-capable create field has independent loading, inline error/retry, cancellation, and undo with unchanged sibling values",
        "Unknown model labels or assignees cannot become selected values",
        "Component/browser tests cover loading, result, failure, retry, cancellation, and undo",
        "The PR includes accessible captioned before and after screenshots for the changed create UI"
      ],
      "dependsOn": [
        "field-ai-backend"
      ]
    },
    {
      "id": "issue-edit-dialog",
      "title": "Add accessible issue editing and reviewed AI apply",
      "scope": "Add Edit to open issue rows and a keyboard-navigable, labelled, focus-trapped dialog populated from the live edit descriptor. Render only fields declared editable, use repository labels and valid assignable users, validate locally, compare a baseline to send only changed fields, preserve edits on save failure, confirm unsaved discard, and explain stale-closure/remote-change conflicts with a controlled reload path. Show saving state and refresh the Issues list on success. Reuse the shared AI component for whole-item and per-field generation; whole-item results appear as a review/comparison that the owner explicitly applies, with undo, while per-field changes remain local. Add UI/component tests for capability filtering, sparse save, errors, conflicts, confirmation, focus, and refresh. Capture, attach, and link before/after evidence for the new dialog in the PR description; leave backend and shared-component internals unchanged.",
      "acceptanceChecks": [
        "Every open issue offers Edit while closed issues and pull requests do not, and only capability-declared fields appear",
        "The dialog is prefilled, keyboard navigable, labelled, focus-trapped, and returns focus; unsaved close requires confirmation",
        "Save sends only changed values and title validation, saving state, failure preservation, stale conflict, and list refresh are visible and tested",
        "Whole-item AI output cannot replace dialog values until the owner reviews and explicitly applies it, and an undo path restores the prior values",
        "Per-field AI loading, errors, retry, cancellation, and undo affect only that field in the edit context",
        "The PR includes accessible captioned before and after screenshots for the new edit dialog"
      ],
      "dependsOn": [
        "shared-ai-assistance"
      ]
    }
  ]
}
```

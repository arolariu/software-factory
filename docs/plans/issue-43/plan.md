# Create a work item and start its run

## Problem

The Issues page can create a GitHub work item, and an existing run-launch control can start a run for an already-created work item, but the create form cannot chain those owner actions. It also has no place to choose a model and optional instructions before the new work item is created.

The existing run-start contract accepts model choices and a per-start request id, but no supplemental instructions. A run is admitted and later advanced by a worker, so instructions that affect that run must be part of the durable run record rather than only component state.

## Goals

- Keep the existing **Create work item** and **Cancel** behavior unchanged.
- Add default and custom **Create work item and start ...** actions that use the same form validation.
- Create the work item once, then start its run through the existing run-options and run-start API.
- Let the owner choose a supported model and optional multiline instructions in an accessible modal dialog.
- Preserve the form on creation failure and preserve the created work item on run-start failure.
- Make a run-start retry reuse the same `startRequestId` and the created work-item key, so retry cannot create a duplicate work item.
- Reuse the server-provided model catalog and defaults, current Svelte/browser test patterns, and inline status and alert conventions.
- Add focused automated coverage for both flows, cancellation, validation, busy-state re-entry, and both failure boundaries.

## Non-goals

- A new combined create-and-start server endpoint or a cross-platform transaction.
- New model providers, run internals, runtimes, runtime choices, or model defaults.
- A toast framework; this portal currently uses inline `role="status"` and `role="alert"` notices.
- Custom instructions that replace Software Factory's run rules or weaken the run's trust and scope boundaries.
- Changes to work-item editing, import, or other create flows.

## Current behavior and constraints

`src/web/work/IssuesPage.svelte` owns the create form. It validates and posts the existing work-item payload to `POST /api/connections/:connectionId/issues`, inserts the returned issue in the list, and only clears the form after creation succeeds. The form already keeps owner input after a failed request.

`src/web/runs/RunLaunch.svelte` already loads `GET /api/connections/:connectionId/run-options`, derives the available defaults and model choices, creates a UUID request id, and calls `startRun`. `src/web/runs/run-api.ts` supplies the CSRF-protected `POST /api/connections/:connectionId/runs` call. The plan reuses these contracts instead of recreating model data or a second launch protocol.

The run engine durably records the request id and admitted run. A GitHub-managed run assigns Copilot later from the persisted run record. Because today's `startRun` wire type has model choices but no instructions, the server piece must add an optional bounded `customInstructions` field, persist it with the run, and incorporate it into agent input without changing the repository's mandatory planner rules. The migration and store remain owned by the run persistence module.

## Approach

### One guarded browser workflow

Refactor the Issues page's existing create handler around an explicit intent: create only, create then start with defaults, or create then start with custom options. Every submit button uses the same form and native constraint validation. A synchronous submission guard and `createBusy` disable all form actions until the chain settles.

For a run-starting intent:

1. Validate the form.
2. For the custom action, open the options dialog and do no external write. Load `/run-options` there and populate a model selector from `models.items`; preselect the catalog-backed planner default.
3. On confirm, generate a run-start request id once and create the work item with the existing payload.
4. Add the returned work item to the visible rows immediately.
5. Read run options if they were not already available, derive the existing default launch, apply the chosen planner model and optional instructions, and call the existing run-start API with the returned `issue.key`.
6. On confirmed start, keep the established list update, show a success notice, expand the created issue and make the returned run id available as the next action.

The default action uses no custom instructions and does not offer a second set of defaults. The custom dialog's option object remains small and local so more run options can be added without creating another submission path.

### Failure and retry state

Creation and run start remain separate actions with separate failure messages:

- A failed work-item request leaves the form open, leaves all fields intact, clears the busy state, and never starts a run.
- After the work-item response succeeds, the component remembers the created issue and run-start input. A failed or unconfirmed run start does not clear the form by recreating another issue; it shows that the work item exists but the run did not start.
- A retry action for this state calls only the run-start endpoint. It reuses the same `startRequestId`, work-item key, model choices and instructions, matching the server's idempotent request behavior.
- Double clicks and keyboard re-entry are blocked by the synchronous guard before the first awaited request.

The normal create-only action continues to clear the fields, close the form, expand the issue and refresh the shell after a successful creation.

### Custom instructions in the run contract

Extend the existing start schema with an optional bounded `customInstructions` string. Admission trims it and persists a nullable value in the run table through a new forward-only migration. Run reads need not expose the instructions: they are input to agents, not a run transcript or event field.

When the GitHub-managed planner assignment is built, append the owner's supplemental guidance through a dedicated, labelled fence after the mandatory planner rules. The guidance describes the work and may not replace the factory's scope, plan, approval, trust, or file-writing rules. The same persisted value is available to later runtime paths without being copied into logs, activity rows, request bodies shown in the portal, or event payloads. Reusing this storage field is preferable to putting instructions in an issue body or relying on the browser to survive the worker delay.

### Accessible dialog

Use a native `<dialog>` in a focused component following `CommandPalette.svelte` and `ShortcutsDialog.svelte`: call `showModal()` to obtain focus containment, `oncancel`/Escape to close without submitting, label the dialog, model selector and textarea, focus the first useful control, and restore focus to the custom action on close. Clicking outside may close without creation. Confirm and Cancel remain keyboard buttons and are disabled while submission is active.

## Sequence

```mermaid
sequenceDiagram
    actor Owner
    participant Form as Issues page
    participant Dialog as Custom run dialog
    participant API as Factory API
    participant Run as Run engine

    Owner->>Form: Submit create intent
    Form->>Form: Native validation + re-entry guard
    alt Custom intent
        Form->>Dialog: Open after validation
        Dialog->>API: GET run options
        API-->>Dialog: Models and defaults
        Owner->>Dialog: Confirm model and instructions
    end
    Form->>API: POST work item
    API-->>Form: Created issue key
    Form->>API: GET run options (if needed)
    API-->>Form: Default/custom launch data
    Form->>API: POST run start (stable startRequestId)
    API->>Run: Admit and persist run
    API-->>Form: Run id
    Form-->>Owner: Status + created issue + Open run
```

## Risks and mitigations

- **A later run-start failure can look like duplicate creation.** Keep separate `created issue` and `pending start` state; retry only the start call with the same request id and never re-submit the create payload.
- **The form can be submitted twice before Svelte updates disabled state.** A non-reactive or otherwise immediate guard runs before the first `await`, in addition to visual disabled state.
- **Custom instructions become agent input.** Bound and trim the value at the wire boundary, keep it out of events and logs, and render it as labelled supplemental data after non-overridable Software Factory instructions.
- **The custom action becomes coupled to a special model list.** Source all models and the preselected choice from `/run-options`, and use the same launch construction as `RunLaunch`.
- **A modal is accessible by appearance but not by behavior.** Use the browser's native modal dialog semantics and cover focus restoration, Escape, labels and tab confinement in component tests.
- **A response is lost after the run was admitted.** Reuse the same start request id on retry; the existing run command returns the stored receipt instead of admitting another run.

## Verification strategy

The implementing pieces keep the current Vitest browser/component setup and colocated tests. Focused browser tests will exercise:

- Four visible actions, native validation on the old and new create submissions, and unchanged Cancel behavior.
- Default create-then-start sequencing and the exact start payload derived from run options.
- Custom dialog loading, default selection, changed model and multiline instructions, confirmation, and Escape/Cancel with no POST and preserved input.
- Disabled actions and duplicate-click protection while a request is pending.
- Creation failure with preserved input and no run request.
- Run-start failure with one work-item POST, a retained row, a clear start-specific alert, and a retry that keeps the same request id.
- Success feedback and an accessible link or navigation to the returned run.

Existing server tests will cover the optional field's schema boundary, admission and persistence, request replay, and instruction construction. Implementers will run targeted tests first, then `npm run check` and the relevant Vitest browser test/coverage command from the package scripts.

## Implementation pieces

The pieces are ordered because the UI must not send an option that the existing wire and persistence contract cannot accept. Each piece is reviewed independently in this pull request.

```json
{
  "summary": "Preserve the current create-work-item flow and chain it to the existing idempotent run-start API. Extend the run contract to durably accept bounded custom instructions, then add an accessible custom-options dialog, shared model/default reuse, guarded create-then-start orchestration, and focused failure and retry tests.",
  "pieces": [
    {
      "id": "run-start-custom-options",
      "title": "Add durable custom instructions to run start",
      "scope": "Extend the shared startRun schema with optional bounded custom instructions; admit and persist them through a forward-only run migration and run-store mapping; pass them as clearly labelled supplemental input to the existing planner instruction path without replacing Factory rules. Keep model selection, run admission, effect-ledger behavior and all existing endpoints otherwise unchanged. Add focused schema, capability, store and instruction tests and update the directly affected data-model documentation.",
      "acceptanceChecks": [
        "The start-run schema validates, trims and bounds optional custom instructions and preserves the existing request shape",
        "A started run durably retains custom instructions across the worker boundary and retries",
        "The default start sends no custom instructions and keeps current model/default behavior",
        "Mandatory planner rules remain authoritative when supplemental owner instructions are added",
        "Instructions are absent from run events, activity, logs and run-detail DTOs",
        "A forward-only migration, store tests and affected schema/capability tests pass"
      ],
      "dependsOn": []
    },
    {
      "id": "create-and-start-ui",
      "title": "Add create and start actions and dialog",
      "scope": "Update IssuesPage and a focused modal component to add the default and custom create-and-start actions. Reuse the existing create request, run-options data, defaults and startRun helper; guard re-entry; retain created work-item state separately from run-start retry state; use one stable startRequestId; and show inline success/error feedback consistent with the page. Add browser tests for the default and custom flows, dialog accessibility and cancellation, validation, busy state, and create/run failure paths. Leave edit, import and run execution behavior unchanged.",
      "acceptanceChecks": [
        "The form shows Create, default start, custom start and Cancel controls with the existing Create and Cancel behavior intact",
        "All create actions share validation and invalid input makes no POST request",
        "The default action creates once and starts with the existing server defaults and no custom instructions",
        "The custom dialog uses returned models and defaults, captures optional multiline instructions, and sends the selected options on confirmation",
        "Cancel and Escape close the custom dialog, restore focus, preserve form input and create nothing",
        "All actions are disabled while busy and double clicks create at most one work item",
        "Creation failure starts no run; run-start failure keeps the work item and retries only the run start with the same request id",
        "Focused browser tests cover success, cancel, validation, re-entry and both failure paths, and npm checks are clean"
      ],
      "dependsOn": [
        "run-start-custom-options"
      ]
    }
  ]
}
```

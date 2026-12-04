# Clickable toast after an issue run starts

## Problem

Starting a run currently gives feedback only inside the issue row or expanded workbench panel. That feedback disappears if the owner moves to another page, and the owner must find or reopen the run link instead of receiving a direct, immediate route to it.

The issue list and repository workbench both use `src/web/runs/RunLaunch.svelte`, which validates the start receipt from `src/web/runs/run-api.ts` and reports the returned run identifier to its parent. On this branch there is not yet a reusable toast host or toast helper: settings and run flows show inline `role="status"` or `role="alert"` messages. The implementation must therefore put the shared notification behavior in the shell without replacing unrelated inline errors or status text.

## Goals

- Show one success toast for every confirmed issue-run start, including starts made quickly in succession.
- Make the toast appear in the bottom-right corner, remain visible across portal navigation, and auto-dismiss on the standard duration chosen by the shared helper.
- Let the owner activate the toast with a pointer, Enter or Space, and route with the portal navigation service to the exact run identifier returned by the start request.
- Announce the success through appropriate status semantics while keeping dismissal and navigation separate.
- Show a non-navigating success toast when a confirmed response has no safe run route, without throwing.
- Keep failures silent with respect to success toasts: pending, rejected, stale and unconfirmed starts must not publish a toast.

## Non-goals

- Error toasts for failed starts; existing retry and refusal text remains in place.
- Redesigning the run page, run lifecycle, API response, or start-request idempotency.
- Notifications for later run states, completion, review, failure or pull-request changes.
- Native, operating-system or desktop notifications.
- Adding a create-and-start action to the work-item form. The current form only creates a work item. Any create-and-start entry point introduced separately must call the same confirmed-start operation so it receives the behavior automatically.
- Treating the legacy single-task launcher as a run or inventing a `/runs/:id` route for task receipts.

## Approach

Add one app-level toast queue and host owned by `AppShell`, and expose a narrow `showToast` shell port to portal pages and run launchers. The queue, rather than component-local state, owns independent entries and their timers. Existing inline settings and error notices keep their current markup and behavior.

The shared toast helper accepts a message and an optional activation function. A toast with no activation remains a dismissible status announcement. A toast with activation renders a keyboard-focusable control, routes through `createNavigation().go`, and guards activation before dismissing so repeated events cannot navigate twice. The host remains mounted outside the keyed page so navigation does not remove pending toasts; each entry keeps its own immutable run path and timeout.

Keep the one success publication in `RunLaunch.svelte`, immediately after a response confirms the accepted `planning` state. This is the shared UI start operation already used by the Issues page and the repository workbench. Build its label from the known issue reference and title, and publish a route only when the returned run identifier is safe. The start callback continues to update the originating page when a valid identifier exists, but it is not responsible for notifications or navigation. If the confirmed state has no valid identifier, do not offer retry as though the start failed; still publish the message without activation and without calling the route callback.

```mermaid
flowchart TD
    A[Issue run entry point] --> B[RunLaunch start]
    B --> C{Start receipt confirmed?}
    C -- no --> D[Existing retry or refusal UI]
    C -- yes --> E[Build run route from returned runId]
    E --> F[Shell toast queue]
    F --> G[Bottom-right ToastHost]
    G --> H{Owner activates?}
    H -- valid route, first activation --> I[Dismiss toast]
    I --> J[Portal navigation to /runs/:runId]
    H -- no route --> K[Dismiss or leave non-activating status]
    G --> L[Timer auto-dismisses this toast]
    F --> M[Other page navigation leaves host mounted]
```

## Risks and mitigations

- **Duplicate navigation.** Browser click and keyboard events can arrive close together. Mark an entry as activated before dispatching navigation and remove it exactly once.
- **Toast disappears on route changes.** Mount the host at the shell level, outside the `{#key pageKey}` page tree, and do not tie timers to a page's lifetime.
- **Rapid starts collide.** Use a generated key per toast and independent timers; never overwrite a single `status` value.
- **Unsafe or absent identifiers.** Use the same opaque identifier rules as the existing start launcher and run router. Publish a non-activating success toast if a safe path is unavailable.
- **Settings behavior regresses.** Do not migrate or replace inline settings messages in this change. Add toast-specific tests alongside shell tests, then run the existing settings component suite.
- **Accessibility is lost by visual-only treatment.** Give each toast a status live region, use a real button or link for navigation, retain visible focus styles, support the native Enter/Space behavior, and provide a separately labeled dismiss control.
- **A future start entry bypasses notification.** Document and test `RunLaunch` as the confirmed-start boundary. If another entry point is added before implementation, it must call that shared operation rather than calling `startRun` and handling the receipt independently.

## Pieces

```json
{
  "summary": "Add a shell-owned, accessible toast queue and host, then publish one clickable toast from the shared confirmed issue-run start flow. Keep failures and existing settings notices unchanged, preserve the returned run identifier in each toast, and verify activation, navigation, dismissal, rapid starts and failure behavior.",
  "pieces": [
    {
      "id": "toast-host",
      "title": "Add the shared accessible shell toast host",
      "scope": "Create a reusable shell-level toast queue/helper and bottom-right host. Support independent messages and timers, auto-dismiss, optional activation, explicit dismissal, native keyboard activation, status/live-region semantics, and navigation-safe lifetime outside keyed pages. Keep existing inline notices unchanged and add focused unit/component coverage for multiple toasts and dismissal without changing API or run-start behavior.",
      "acceptanceChecks": [
        "The toast host is bottom-right, uses role status or aria-live, and each toast has a visible keyboard focus state.",
        "Each toast auto-dismisses independently on the shared duration, and explicit dismissal does not activate navigation.",
        "Optional activation runs at most once and the destination remains usable after an unrelated page navigation.",
        "Existing settings status and alert text remains unchanged."
      ],
      "dependsOn": []
    },
    {
      "id": "run-start-toast",
      "title": "Show a toast for each confirmed issue-run start",
      "scope": "Use the shared toast helper at the confirmed-success boundary in RunLaunch, which serves the Issues page and repository workbench. Include the issue reference/title when available, route to /runs/<returned-runId> through the portal navigation service, preserve the page's existing post-start callback when an id is safe, and publish a non-activating success toast if a planning response has no safe route. Do not emit on pending, rejected, stale or otherwise unconfirmed requests, and leave the legacy single-task launcher and create-work-item behavior alone.",
      "acceptanceChecks": [
        "A successful start from either current UI entry point displays a success toast with the issue context.",
        "No toast is added while the request is pending or after a failed or unconfirmed start.",
        "Click, Enter and Space on the toast dismiss it and navigate once to the exact returned run identifier.",
        "Two rapid starts create two separate toasts with different correct routes.",
        "A confirmed response without a safe run identifier still shows a non-navigating toast without throwing.",
        "Focused RunLaunch and shell tests pass, then npm run check and the existing component tests remain clean."
      ],
      "dependsOn": [
        "toast-host"
      ]
    }
  ]
}
```

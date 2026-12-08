# Plan: toast feedback for Settings saves

## Problem

The Settings page performs several different writes, but save controls do not provide consistent confirmation that persistence finished. A successful run-default or team-runs save leaves the form looking unchanged, while failures are either shown only as page-local notices or are reduced to a generic message. Default loadouts have separate inline status handling, so the three save forms on the page do not share a feedback contract.

There is no toast or notification component in the portal. Adding a browser or operating-system notification would be inconsistent with the Svelte portal and would not provide the same behavior in a Tauri webview. The new feedback therefore needs to be rendered by the portal itself.

## Goals

- Show one bottom-left toast for every save action on the Settings page.
- Use the confirmed write result: success appears only after the persistence response succeeds; failure appears when the write rejects, throws or returns an error response.
- Give success toasts `role="status"` and error toasts `role="alert"`, with a manual dismiss control and a timeout.
- Prevent a second concurrent save from the same control while the first is unresolved.
- Preserve useful, safe failure reasons where the existing request or error helpers expose one, and log the error without revealing response bodies or secrets.
- Reuse the toast mechanism from multiple Settings components without changing storage, request formats or settings behavior.

## Non-goals

- Changing which settings exist, their values, API contracts, migrations, persistence order or storage format.
- Redesigning the Settings page or replacing its useful inline validation and recovery messages.
- Adding toasts to every screen in the portal; the reusable host may support that later, but this issue wires only Settings save actions.
- Treating immediate toggles, navigation, sign-in flows or the separate Skills and MCP Servers routes as Settings-page save actions.
- Using operating-system notifications, a third-party notification dependency or server-push events.

## Approach

Add one reusable Svelte toast and one imperative notification port owned by `AppShell`. The shell renders a single active toast in a fixed bottom-left container so page layout cannot move it or make each form maintain its own stack. A new notification supersedes the previous toast, cancels its stale dismissal timer and renders the same toast node with the new result. Success notifications use a short timeout of about five seconds; error notifications may use a longer timeout and always retain the dismiss button.

Expose the shell notification port through the existing Svelte context. Standalone components receive the context's no-op default, as they do today, and the test harness can mount components with a real shell port. This avoids a global browser singleton and keeps the toast usable in both a normal web page and a Tauri webview.

Wire each save form actually rendered on `/settings` into that port:

- the run-defaults `PUT /api/copilot/run-defaults`;
- the default-loadouts `PUT /api/copilot/default-loadouts`; and
- the team-runs `PUT /api/settings/instance`.

Each handler retains its existing single-flight guard (`busy` or the shared `perform` wrapper), reports success only after the write response is accepted, and reports failure from the caught error. A confirmed default-loadouts write remains a success even if the follow-up preview refresh fails; the preview is not the persistence call whose outcome the toast represents. Failure to save logs the caught error and produces a concise safe message, augmented only with a reason already mapped by the component.

No server-side or persistence changes are needed. The existing `PUT` endpoints remain the source of truth.

```mermaid
sequenceDiagram
  actor Owner
  participant Form as Settings save form
  participant API as Existing persistence API
  participant Toast as Shell toast host

  Owner->>Form: Click Save
  Form->>Form: Mark save busy / ignore repeats
  Form->>API: PUT settings
  alt persistence succeeds
    API-->>Form: Successful response
    Form->>Toast: replaceToast(success)
    Toast-->>Owner: Bottom-left status, then dismiss
  else persistence fails
    API-->>Form: Error response or rejection
    Form->>Form: console.error(error)
    Form->>Toast: replaceToast(error, safe reason)
    Toast-->>Owner: Bottom-left alert, dismissible
  end
  Form->>Form: Clear busy
```

## Testing strategy

Use the existing Vitest browser-mode Svelte tests. Component tests will mock the three Settings write endpoints so they resolve, reject and return error responses. Assertions will cover toast text, accessible role, bottom-left fixed-position styling, dismiss behavior, timer dismissal, one active toast, stale-timer replacement, error logging and no false success on failure.

The existing rapid-click assertions for run defaults and team runs will be extended or retained to prove that pending writes still issue no duplicate request. The default-loadouts tests will likewise prove that its Save control is disabled while its write is pending.

Implementation verification for the later sessions is: the focused Settings browser tests, `npm run check`, the full `npm test`, and `npm run build`. If the toast touches shell behavior, its related `AppShell` tests must also run. No new dependency or test runner is required.

## Risks and mitigations

- **A stale timer dismisses a newer save result.** Store one timer and clear it whenever a toast is replaced or dismissed.
- **A secondary read is mistaken for the save result.** Keep notification at the persistence boundary; do not let a post-save preview refresh turn a confirmed save into an error toast.
- **The toast covers controls or the mobile rail.** Use a small fixed-width, responsive container at the viewport's bottom-left with a safe gap, high but subordinate stacking order, and a bounded width.
- **Error details expose sensitive response data.** Map errors to concise existing user-facing text and log the caught object only through the browser console; never append raw response bodies to the toast.
- **Inline alerts and toasts have duplicate live announcements.** Existing inline validation remains in its validation context, while save outcome feedback is a single toast. The implementation must not add a second toast-producing path for the same write.
- **Multiple sections can save independently.** The host holds at most one toast, so a newer confirmed outcome supersedes an older visible one without stacking; each section's existing busy state still prevents concurrent requests from that section.

## Pieces

The first piece establishes the one-toast contract. The second piece adopts it at every save boundary on the Settings page. The third piece proves accessibility, placement, lifecycle and single-flight behavior and runs the repository's verification commands.

```json
{
  "summary": "Add one reusable shell-owned toast, wire it to the three save forms on the Settings page after their real persistence results, and cover accessibility, replacement, dismissal and duplicate-save behavior without changing persistence or adding dependencies.",
  "pieces": [
    {
      "id": "toast-host",
      "title": "Add a reusable shell-owned toast",
      "scope": "Add a small Svelte toast UI and state port owned by AppShell. It must render at most one bottom-left viewport notification, expose success as role=status and error as role=alert, support manual dismissal, clear stale timers when replaced, and use roughly five seconds for success. Add the port to the existing shell context with standalone defaults and no new dependency or OS notification API.",
      "acceptanceChecks": [
        "The shell has at most one active toast and a new result replaces the old one without stacking",
        "Success and error notifications use role=status and role=alert respectively and have a manual dismiss button",
        "A success toast auto-dismisses in approximately five seconds and replacing it cancels its stale timer",
        "The toast container is fixed at the viewport bottom-left and uses responsive, existing portal styles"
      ],
      "dependsOn": []
    },
    {
      "id": "wire-settings-saves",
      "title": "Report Settings save outcomes with toasts",
      "scope": "Use the toast port for successful and failed run-default, default-loadout and team-runs persistence calls on /settings. Report only the actual PUT result, retain concise existing inline validation, log caught persistence errors, and do not let a follow-up preview read turn a confirmed save into a save failure. Keep each existing busy guard so rapid clicks cannot start duplicate concurrent saves, and leave separate Skills/MCP Servers routes and non-Save controls unchanged.",
      "acceptanceChecks": [
        "Each of the three Settings save forms shows Settings saved only after its PUT succeeds",
        "A thrown, rejected or non-OK save shows an error toast and never a success toast, with a concise mapped reason where available",
        "Caught save errors are logged to console or the existing logger",
        "A pending save disables or ignores repeat activation of that form's Save control",
        "A confirmed default-loadout write remains a success if only its later preview refresh fails"
      ],
      "dependsOn": [
        "toast-host"
      ]
    },
    {
      "id": "verify-toast-behavior",
      "title": "Test and verify Settings toast behavior",
      "scope": "Extend the existing Vitest browser-mode Settings and shell tests for toast placement, ARIA roles, success and failure, manual and timed dismissal, replacement of stale notifications, error logging, and duplicate-click protection across run defaults, default loadouts and team runs. Run focused tests, npm run check, the full test command and npm run build; fix only issues caused by these pieces.",
      "acceptanceChecks": [
        "Automated tests cover resolved, rejected and error-response save paths and assert no success toast on failure",
        "Tests assert the correct role, bottom-left fixed positioning, manual dismissal and automatic timeout",
        "Tests assert that replacement leaves one toast and a stale timer cannot dismiss the newer toast",
        "Focused UI tests, npm run check, npm test and npm run build pass without adding dependencies"
      ],
      "dependsOn": [
        "wire-settings-saves"
      ]
    }
  ]
}
```

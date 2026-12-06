---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# The portal owns one accessible in-app toast for Settings save outcomes

The owner gets one replaceable toast from the portal shell after a Settings form's write is confirmed. The toast is rendered with normal Svelte markup rather than an operating-system notification, and it never decides the persistence outcome itself.

## Context

Issue #41 asks for clear success and failure feedback for saves on the Settings page. That page has independent handlers for run defaults, default loadouts and team runs, and the portal currently uses inline status and alert elements rather than a shared toast facility.

ADR 0002 makes the portal a Svelte static app on the factory origin. The owner may also use it in a Tauri webview, so a feedback mechanism that depends on the browser Notification API would add a platform permission and a second behavior that does not belong to the portal. Existing settings persistence APIs already return a confirmed response or throw on a failed request; changing those APIs or their storage is outside this issue.

The architecture overview requires effects outside the factory to be confirmed before the portal is notified, while this local settings work already has a synchronous write result. The toast therefore follows, rather than substitutes for, the existing request outcome.

## Decision

1. `AppShell` MUST own one toast host and expose a small replace-notification port through the existing Svelte shell context.
2. The toast host MUST render at most one active notification. A new notification MUST replace the active one and cancel its previous dismissal timer.
3. Settings save handlers MUST report the result only after the relevant persistence call resolves successfully or fails. They MUST NOT show success optimistically.
4. Success notifications MUST use `role="status"`; error notifications MUST use `role="alert"`. Each notification MUST include a visible manual dismiss control and must not rely on color alone.
5. Success notifications SHOULD dismiss after about five seconds. Error notifications MAY remain longer and still MUST be manually dismissible.
6. The toast MUST be fixed at the viewport's bottom-left, use a responsive bounded width and reuse the portal's existing design tokens.
7. Save errors MUST be logged with `console.error` or an existing logger. User-visible text MUST be concise and use an existing safe mapping when one is available; raw response bodies and secrets MUST NOT be displayed.
8. Each save action MUST retain a busy or single-flight guard while its write is unresolved. A duplicate click MUST NOT start a second concurrent save from the same control.
9. A confirmed write remains the success boundary. A later non-persistence refresh, such as refreshing the default-loadouts preview, MUST NOT cause a false "save failed" result.
10. This decision MUST NOT add a dependency, storage change, migration, API contract change or operating-system notification.

## Considered options

- **Shell-owned reusable toast.** Chosen. It avoids stacking, gives viewport-relative placement to all Settings forms, works in web and webview contexts, and is available to future portal features without a global browser singleton.
- **Keep a local inline message in each Settings component.** This preserves the current shape but duplicates timer, accessibility and replacement logic and cannot provide consistent bottom-left placement.
- **Use the operating-system Notification API.** Rejected because it has permission and browser-support concerns, may behave differently in Tauri, and is not rendered or styled by the portal.
- **Add a notification library.** Rejected because the required behavior is small and the repository has no existing notification dependency.
- **Use a server event or polling mechanism.** Rejected because the existing Settings request already has an authoritative result and save feedback must be immediate.

## Consequences

- **Good:** All Settings saves get a consistent outcome and assistive technologies receive the correct live-region role.
- **Good:** One host enforces replacement and stale-timer behavior instead of duplicating it across run defaults, default loadouts and team runs.
- **Good:** The browser console retains diagnostic context while the owner sees only concise safe text.
- **Cost:** `AppShell` and the shell context gain a small presentation port, and Settings save tests need timer and toast assertions.
- **Cost:** Inline messages and toast outcomes may coexist for validation detail, which implementation and review must keep intentional.
- **Follow-ups:** Implement the shell toast, adopt it at the three Settings save boundaries, then verify the UI and existing quality gates as described in `plan.md`.

## Diagrams

See the sequence diagram in [the issue plan](plan.md).

## Amendments

- 2026-12-04: Proposed the shell-owned Settings toast contract for issue #41.

## References

- [ADR 0002: Frontend: a Svelte static app on the factory origin](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md)
- [Architecture overview](../../architecture/README.md)
- [GLOSSARY](../../../GLOSSARY.md)
- Issue #41, Show toast notification on settings save success or failure

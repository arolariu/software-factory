---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Issue-run success toasts are an app-shell queue activated through the shared start boundary

Run-start success feedback is owned by an app-shell toast queue rather than by the issue page, and the single shared issue-run launcher publishes one toast only after a start receipt is confirmed. The queue keeps one independent, timed entry per successful start; optional activation uses the portal navigation service and the safe run route derived from that entry's returned run identifier.

## Context

- Issue #52 requires immediate, bottom-right feedback after a successful issue agentic run starts, with click-through to that run.
- The current `RunLaunch` component is shared by the Issues page and repository workbench. It is the common boundary that validates `{ runId, state: "planning" }`; both parents currently maintain only page-local "started run" feedback.
- The app shell owns the SPA navigation service and deliberately remounts route content under a page key. A toast stored in route content would therefore be removed when the owner navigates.
- This branch has no generic toast component yet. Settings and run starts use inline status and alert regions, so a new toast host must be shared at the shell level without converting or relocating existing errors.
- [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md) selects a Svelte 5 SPA. [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) puts starts behind one run contract, and [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) makes start operations idempotent. The toast is portal feedback only and must not participate in the start operation or imply that a failed request succeeded.

## Decision

1. The portal shell MUST own one toast queue and render its host outside keyed route content.
2. Each confirmed successful start MUST append a new toast entry with a unique key; later entries MUST NOT replace earlier entries.
3. `RunLaunch` MUST publish success after a receipt confirms the accepted `planning` state. Pending, refused, stale, aborted and otherwise unconfirmed starts MUST NOT publish; a confirmed response with no safe run identifier MUST publish without activation.
4. A toast MUST use live status semantics. A navigable toast MUST expose a native focusable link or button and use the existing portal navigation service, not a full-page reload.
5. Activation and explicit dismissal MUST be separate. The first activation MUST mark the toast consumed before navigation; repeated click or keyboard events MUST NOT navigate it again.
6. Each entry MUST keep its own auto-dismiss timer. Navigating to another portal page MUST NOT destroy the host or retarget its entries.
7. If a confirmed response does not provide a safe run route, the portal SHOULD still show a non-activating success toast and MUST NOT throw.
8. Existing inline settings errors and statuses remain outside the toast host unless a later issue explicitly migrates them. Legacy single-task starts remain outside this run-toast decision.

## Considered options

- **Shell-owned queue with a shared launcher boundary.** Chosen: survives route remounts, handles rapid starts, and covers every current run-start entry point through one component.
- **Toast state in each issue page or workbench.** Rejected: navigating away removes the toast, and the two entry points can drift in behavior.
- **A single `status` string in the app shell.** Rejected: one rapid success would overwrite another and lose the earlier destination.
- **Emit a toast directly from the API helper.** Rejected: transport code should not depend on Svelte context or UI navigation, and it would make server-shaped receipts responsible for presentation.
- **Use ordinary links in local success text.** Rejected: the feedback has no fixed bottom-right placement, cannot manage multiple timed entries, and does not survive route changes.
- **Persist toasts in browser storage.** Rejected: success confirmation is transient, so persistence adds stale notifications and cleanup without serving issue #52.

## Consequences

- **Good:** every run start through the shared launcher gets identical success feedback, accessibility and navigation behavior.
- **Good:** the shell can show several independent destinations even while the owner changes pages.
- **Good:** notification presentation remains separate from the run engine and cannot make a start request succeed or fail.
- **Cost:** `ShellPorts` grows by one small toast method, and the shell owns timers that must be cleaned up when it unmounts.
- **Risk:** a future start path that calls `startRun` directly can bypass the notification. Such a path should reuse the shared confirmed-start operation or an equivalent common hook.
- **Follow-ups:** focused shell and run-launch component tests; then the normal TypeScript, Svelte and test checks. No data-model, API, migration or trust-boundary change is needed.

## Diagrams

See [the plan's flow](plan.md#approach) for the receipt-to-toast-to-navigation sequence.

## Amendments

- 2026-12-04: initial proposal for issue #52.

## References

- `src/web/runs/RunLaunch.svelte`
- `src/web/runs/run-api.ts`
- `src/web/shell/navigation.svelte.ts`
- `src/web/shell/context.ts`
- `src/web/AppShell.svelte`
- [Run engine spec](../../superpowers/specs/2026-11-29-run-engine-design.md)

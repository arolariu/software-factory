# Stop runs with an explicit pull-request disposition

## Problem

The owner can stop a run, but Software Factory immediately leaves every associated GitHub pull request and remote branch open. The current stop request has only `{ confirmed: true }`, the run engine transitions to `stopping`, and the portal confirmation says that the pull request is left open. This leaves cleanup implicit even though stopping is an owner action with a concrete intent.

## Goals

- Require the owner to choose what happens to an associated pull request before manually stopping a run.
- Support the three non-default dispositions: **Abandon** (close the pull request and delete its remote branch), **Mark as draft** (convert the pull request to draft and leave the branch), and **Close only** (close the pull request and leave the branch).
- Keep Cancel side-effect free, stop runs with no pull request without this choice, and make already-closed, already-draft, merged, missing-branch, permission and provider-error cases safe.
- Perform the chosen platform writes on the server after the run reaches `stopped`, through the effect ledger, without allowing cleanup failure to restart the run.
- Give the stop dialog keyboard and screen-reader behavior consistent with the portal's native `<dialog>` pattern.

## Non-goals

- Changing run start, planning, review, merge or other lifecycle transitions.
- Adding retries that repeat a write with an unknown outcome, automatic cleanup after system stops, or cleanup for failed/completed runs.
- Adding new notification infrastructure, dependencies or platform connectors.
- Allowing the portal to close pull requests or delete branches directly.
- Defining a cleanup policy for a future Azure DevOps run; this plan uses the current GitHub run and GitHub port.

## Approach

Extend the stop request with a request id, `disposition: "abandon" | "draft" | "close" | null` and `confirmed: true`. `null` is valid only when the server verifies that the run has no associated pull request. A reusable stop dialog requires one disposition when a PR exists; it has no preselected radio option. Cancel returns without issuing the request. A stop on a run without an associated pull request bypasses the disposition dialog and sends no cleanup work.

The stop command atomically records the request receipt and disposition, closes the run-scoped Needs you items, and moves the run to `stopping`. Once all sessions have ended, the engine transitions the durable run state to `stopped`. Only then does a narrow post-stop worker execute any requested PR/branch cleanup. This preserves the rule that cleanup happens after the run is stopped while allowing the state to stay stopped if a platform call fails.

Every platform mutation is an effect: close the pull request, convert it to draft, and delete the remote branch. The GitHub port reads live pull state first. A merged pull request is a no-op; a missing or already-closed pull request and an absent branch are treated as satisfied; a draft request is not reconverted. The worker records a safe cleanup status and reason on the stopped run, so the portal can display whether each part succeeded or failed. Unknown outcomes remain uncertain and are reconciled by live reads instead of being blindly repeated.

The main run detail page, the compact `RunView`, and bulk stop use the same dialog. The bulk form applies one explicitly selected disposition to all selected runs; each server-side operation independently tolerates no PR, merged PR, already-applied state and a missing branch. Live PR detail disables Mark as draft for an already-draft PR and hides destructive choices for a merged PR. The dialog uses `dialog.showModal()`, a labelled heading and description, focus restoration, native focus trapping, Esc-to-cancel and form Enter-to-confirm semantics.

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Engine as Run engine
  participant Store as Run store
  participant Ledger as Effect ledger
  participant GitHub

  Owner->>Portal: Stop run
  alt Associated pull request
    Portal->>Owner: Choose abandon, draft, or close
    Owner->>Portal: Select and confirm
  else No pull request
    Portal->>Portal: Use stop without PR cleanup
  end
  Portal->>Engine: POST stop(requestId, disposition)
  Engine->>Store: Persist receipt and disposition; state = stopping
  Engine->>Engine: Wait for active sessions to end
  Engine->>Store: state = stopped; cleanup = pending
  Engine-->>Portal: 202 receipt and stopped-state updates
  Engine->>Ledger: Reserve cleanup effects
  Ledger->>GitHub: Read live PR and branch state
  alt Abandon
    Ledger->>GitHub: Close PR; delete branch
  else Mark as draft
    Ledger->>GitHub: convertPullRequestToDraft
  else Close only
    Ledger->>GitHub: Close PR
  end
  GitHub-->>Ledger: Reference, refusal, absent, or unknown
  Ledger->>Store: Persist cleanup success or non-fatal error
  Portal->>Portal: Reuse toast and persistent notice
```

## Durable contract and state

- `ApiSchemas.stopRun` replaces the generic confirmed body for this route. It includes `requestId`, `confirmed` and a disposition; `null` is accepted only for a verified no-PR run.
- The stop request uses `run_requests` idempotency rather than creating a fresh stop operation on every click. A repeat with the same body returns the first receipt; reuse with another disposition returns `REQUEST_ID_REUSED`.
- A forward-only timestamped migration stores the selected disposition, cleanup state, the recorded PR head branch and a bounded, safe cleanup result on the run. The result identifies failed parts such as “close pull request” or “delete branch” but never stores provider tokens or raw response text. Recording the branch from GitHub state lets Abandon find it even if the PR disappears before cleanup runs.
- A stopped run remains terminal and read-only. Its cleanup worker is deliberately the only new terminal-run work and may only execute the disposition persisted by that owner's stop request.

## GitHub disposition rules

| Live state | Abandon | Mark as draft | Close only |
|---|---|---|---|
| Open and ready | Close PR, then delete branch | Convert to draft | Close PR |
| Open and draft | Close PR, then delete branch | No-op; already satisfied | Close PR |
| Closed, unmerged | No PR write; delete branch | No PR/branch write; report that a closed PR cannot be drafted | No-op; already satisfied |
| Merged | No destructive action; no cleanup write | No cleanup write | No cleanup write |
| PR missing | Tolerate as already absent; delete known branch for Abandon only | No cleanup write | No cleanup write |
| Branch missing | Treat deletion as already satisfied | Preserve/no branch write | Preserve/no branch write |

For Abandon, the pull-request close is reconciled before branch deletion starts. A close failure leaves the branch intact and reports that the close failed. A successful or already-satisfied close followed by a failed deletion reports only the branch failure. Draft conversion uses GraphQL `convertPullRequestToDraft`; close and branch deletion use the existing authenticated GitHub REST client and are each confirmed by a subsequent live read.

## Failure and recovery behavior

- A definitive refusal, such as permissions or an invalid request, records the affected part as failed and leaves the run `stopped`.
- A timeout or lost response records the effect as `uncertain`; the post-stop worker reconciles it from pull or branch state after the normal delay. It never resubmits an uncertain write.
- A failure in one part of Abandon does not undo a completed earlier part. The stored result names the completed and failed part accurately.
- The owner sees existing toasts after the action and a persistent stopped-run notice/Activity item on later refresh. The message never blocks the stopped state.

## Risks

- **Race with platform state:** the PR may merge, close or have its branch deleted between selection and cleanup. Every write starts from a fresh live read, and reconciliation treats already-applied state as success.
- **Delete permissions:** closing a PR may succeed while branch deletion is refused. The effect/result must be per operation rather than one all-or-nothing cleanup result.
- **Stop/merge race:** a merge cannot be allowed to complete concurrently with stop cleanup. The operation executes under the run engine's single-flight serialization and checks that a merged PR has become a non-destructive no-op.
- **Restart during cleanup:** terminal runs with pending cleanup must be recoverable from persisted disposition and effect state; startup reconciliation must settle `in_flight` effects before the post-stop worker acts.
- **Bulk stop:** one selected disposition applies to every selected run, while the server determines compatibility from fresh state. Already-merged and no-PR runs remain safe no-ops, and per-run outcomes stay visible rather than being collapsed into a false success toast.

## Pieces

### a. Persist the stop disposition contract

Add the typed stop body, idempotent request handling, durable run columns and cleanup status projection. Update the server route and client calls, but leave GitHub mutations and UI selection to later pieces. This piece establishes that a manual stop always names and persists its owner-selected PR disposition.

### b. Execute ledger-backed cleanup after stop

Add the three GitHub operations and their effect kinds, state-aware/idempotent reconciliation, and the terminal-run cleanup worker. It must run only after the run reaches `stopped`, preserve the stopped state on every failure, and expose per-part outcomes through run detail and Activity.

### c. Add accessible stop disposition dialogs

Create one reusable native dialog for single and bulk stop entry points. It requires a radio selection, explains the branch deletion risk, handles merged/draft/no-PR states, cancels without a request, restores focus, traps focus natively and supports Esc and Enter. Connect the result to the updated client request and existing toast/error surfaces.

### d. Cover lifecycle and provider edge cases

Add focused server, route, GitHub-port and browser tests for all three choices, Cancel, no PR, already draft, merged, already closed, missing branch, refusals, unknown outcomes/reconciliation and restart recovery. Verify the stopped run state, request replay/conflict behavior, exact request payloads and accessible keyboard behavior.

```json
{
  "summary": "A manual stop will require an explicit pull-request disposition, persist it with an idempotent owner request, transition the run to stopped before executing cleanup, and perform close/draft/branch operations as reconciled GitHub effects. A shared accessible dialog will power detail and bulk stops, while merged/no-PR/already-applied states become safe no-ops and cleanup failures remain non-fatal but visible.",
  "pieces": [
    {
      "id": "a-stop-contract",
      "title": "Persist the stop disposition contract",
      "scope": "Add stopRun request typing for requestId, confirmed and abandon/draft/close, allowing null only when the server verifies there is no associated PR; add a forward-only migration, run-store fields and read projection for stop disposition, recorded head branch and cleanup outcome; change the stop command to idempotent request receipt handling and persist intent before transitioning to stopping. Update the route and run-api call signature. Do not add GitHub mutations or the disposition UI in this piece.",
      "acceptanceChecks": [
        "POST /api/runs/:id/stop requires confirmed=true, an explicit requestId, and one of abandon/draft/close or null for a verified no-PR run",
        "The selected disposition is durable before the run enters stopping, and a same-body replay returns the original receipt",
        "Reusing a request id with another disposition or stop body returns REQUEST_ID_REUSED",
        "Run detail exposes the selected disposition and pending cleanup status, including the branch snapshot needed for deletion, without storing tokens or raw provider responses",
        "Migration, route, command and client unit tests and existing type checks cover the contract"
      ],
      "dependsOn": []
    },
    {
      "id": "b-post-stop-cleanup",
      "title": "Execute cleanup after the run stops",
      "scope": "Add GitHub port operations for close pull request, convert to draft and delete branch, with corresponding ledger effects and live-state reconciliation. Add a serialized post-stop worker for stopped runs with pending cleanup: Abandon closes then deletes, draft converts only an open ready PR, and close closes only. Preserve stopped state on refusal or uncertainty, distinguish each part's outcome, tolerate merged/closed/missing states, and reconcile in-flight effects after restart. Leave portal controls to the UI piece.",
      "acceptanceChecks": [
        "Cleanup is never performed before the durable run state reaches stopped",
        "Abandon closes an open PR and deletes its branch, including the case where either operation was already applied",
        "Draft converts an open ready PR without changing the branch; close-only closes without deleting the branch",
        "Merged PRs receive no destructive write, and no-PR or missing-branch cases complete safely",
        "Refused and uncertain writes leave the run stopped, produce a part-specific safe error, and are never blindly retried"
      ],
      "dependsOn": [
        "a-stop-contract"
      ]
    },
    {
      "id": "c-stop-dialog",
      "title": "Add the accessible stop disposition dialog",
      "scope": "Create one reusable Svelte native dialog and use it in RunDetailPage, RunView and RunsPage bulk stop. Require Abandon, Mark as draft or Close only; visually distinguish branch deletion; hide or disable merged/destructive and already-draft choices where live state is known; bypass the dialog for runs with no PR. Cancel, backdrop close and Esc make no request. Restore focus, trap focus through the modal dialog, label title/description/options, and confirm with Enter or the primary button. Reuse existing notices/toasts for cleanup success and failure.",
      "acceptanceChecks": [
        "An open PR stop opens a labelled modal with three mutually exclusive options, Cancel and a primary confirm button",
        "Cancel, Esc and clicking outside cancel without stopping or changing PR/branch state",
        "No-PR stops skip the PR disposition dialog, while merged and already-draft states remove or disable unavailable choices",
        "The request carries exactly the chosen disposition and request id for both single and bulk stop",
        "Keyboard focus remains trapped, starts in the dialog, and returns to the Stop control after close"
      ],
      "dependsOn": [
        "a-stop-contract",
        "b-post-stop-cleanup"
      ]
    },
    {
      "id": "d-stop-cleanup-tests",
      "title": "Cover stop cleanup behavior and recovery",
      "scope": "Add focused tests beside the existing modules for stop schema/routes/commands, run-store migration, effect reconciliation, GitHub REST/GraphQL methods, terminal-run cleanup, and Svelte browser behavior. Include the three dispositions, Cancel, no PR, merged, draft, closed, missing branch, permission/provider failure, uncertain/restart recovery and request replay. Update affected stop/recovery diagrams or architecture text if implementation reveals the plan's documented behavior is incomplete.",
      "acceptanceChecks": [
        "Server tests verify each disposition's exact GitHub operations and that the run remains stopped on every cleanup failure",
        "Ledger tests verify idempotent already-applied state and uncertain-effect reconciliation without a blind retry",
        "Browser tests verify dialog labels, focus trap/restoration, Esc/Enter/Cancel, disabled states and posted payloads",
        "Targeted Vitest suites, npm run check and npm run coverage pass at the repository's existing thresholds"
      ],
      "dependsOn": [
        "b-post-stop-cleanup",
        "c-stop-dialog"
      ]
    }
  ]
}
```

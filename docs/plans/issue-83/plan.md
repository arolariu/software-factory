# Recover the Issues page from unavailable snapshots

## Problem

Navigating to the Issues page can briefly show `Could not load issues for <repository>.` and leave the owner to request Sync manually. The failure is intermittent because it depends on the state of the local repository snapshot, not necessarily on the current accessibility of the repository.

The repository service already records the root cause. If a Sync previously failed before either source produced a usable revision, `src/server/repositories/sync.ts` returns `freshness: 'unavailable'` with `items: null`. That first read schedules the existing durable automatic-recovery Sync in detached background work and still returns `unavailable`; later reads report `syncing` while the operation is queued or running. On the client, `loadScopedSnapshots` classifies that first unavailable response as `failed`, and `IssuesPage.svelte` immediately renders the terminal error alert. The page currently only polls afterward; it does not initiate the same explicit Sync operation as its **Sync** button.

Consequently, a previously failed or empty local snapshot can expose the raw error on navigation even when the repository is accessible and the server has queued recovery. If the server-side automatic recovery is disabled, cooling down, or fails to queue or complete, the page can remain in that error state until the owner clicks **Sync**. The initial scope and request-version guards in `createPageLoader` already ignore superseded loads; investigation did not find an unresolved repository-selection race as the primary condition.

## Goals

- Turn a repository snapshot load failure into one visible recovery attempt without owner interaction.
- Reuse the Issues page's existing `syncConnections`/manual Sync route and operation lifecycle.
- Hide the raw load error while automatic Sync is queued or running, then reload and display issues after recovery.
- Show a clear, safe reason if automatic Sync cannot start or finishes unsuccessfully, and keep the manual **Sync** control available.
- Allow only one automatic Sync attempt for a failure episode or navigation and never overlap it with a manual Sync.
- Preserve the existing manual Sync request and button-copy behavior.
- Log the underlying client-visible failure and Sync outcome without request tokens, response bodies, prompts, or other sensitive values.
- Add browser/component coverage for failure then automatic recovery, automatic failure, and recovery that is already in progress.
- Provide frontend evidence of the before/after error, syncing, and recovered states.

## Non-goals

- Changing the provider Sync algorithm, snapshot schema, persistence model, or issue presentation.
- Moving repository recovery into another queue or retry scheduler; the existing `repository_sync` operation remains the single-flight boundary.
- Automatically retrying indefinitely after a failed Sync, bypassing access checks, or silently hiding a durable failure.
- Changing the separate automatic-recovery policy implemented for unavailable server snapshots.
- Redesigning the Issues tab, changing filters, or adding unrelated UI controls.
- Applying this workflow to pull requests in this issue.

## Approach

### 1. Coordinate one recovery attempt per Issues load episode

Add a small request-scoped recovery coordinator to the Issues page around its existing `syncScope()` behavior. The coordinator is armed by failed repository entries returned from `loadScopedSnapshots`, or by a rejected aggregate load that still leaves a known target set. It invokes the same `syncConnections` function used by the manual button, not a second Sync implementation.

One shared in-flight guard will cover automatic and owner-requested Sync. A load episode, scope change, state-filter navigation, or explicit successful reload resets the one-attempt marker. Starting recovery marks the episode attempted before the request begins, which prevents the loader's polling and reactive scope effects from launching concurrent or follow-up automatic attempts. A `syncing` snapshot already produced by the server counts as recovery in progress: the page must show progress and wait for ordinary reloads rather than post a duplicate manual-style request.

When the existing operation finishes, the coordinator performs `loader.load()` and clears the progress treatment only after the result is applied. If the re-read still contains failed repositories, it shows a terminal failure once; it does not arm another automatic attempt in the same episode.

### 2. Preserve and expose Sync outcomes

The Sync helper currently suppresses per-connection POST failures and discards operation states, returning only a status sentence. Give its internal caller a non-secret outcome containing whether each request started and whether an operation completed successfully, partially, or failed, while preserving the existing sentence consumed by the **Sync** button.

Automatic recovery can then distinguish a start failure, a failed operation, and a successful request whose reload still reports unavailable. The manual control retains the same route, target selection, busy state, polling window, and visible copy. Both paths continue to rely on the database's queued/running uniqueness guard, so server-side automatic recovery and an explicit frontend request resolve to one operation when one is already active.

Only stable values such as connection id, normalized problem code, and operation state are logged. Error objects, headers, provider bodies, CSRF values, and response payloads are never logged.

### 3. Render recoverable progress before terminal error

While one of the page's automatic recovery stages is active, the Issues page renders an accessible loading/syncing status instead of the per-repository `role="alert"` error. Cached issue rows can remain visible; the progress message identifies the affected repositories without exposing upstream detail.

After a successful reload, the page renders the returned issue rows and removes the recovery message. If automatic recovery fails, the same location shows the terminal message once with a concise safe reason, for example that Sync could not be started or did not complete. The header **Sync** button remains enabled after the shared in-flight guard is released, and a later owner click remains available even though the automatic retry budget for the current episode is exhausted.

### 4. Verify the transition and provide UI evidence

Extend the existing browser-mode `WorkPages.test.ts` coverage rather than introducing another test framework. Controlled fetch mocks will assert request counts and state transitions for:

- unavailable snapshot -> automatic POST -> syncing -> current, with the issue visible without owner action;
- unavailable snapshot -> automatic Sync failure, with exactly one terminal error and no loop;
- a server-reported `syncing` state or manual Sync already in flight, with no duplicate POST;
- scope or navigation replacement, so an old attempt cannot affect or repeat for a new episode; and
- manual **Sync** retaining its existing behavior after automatic failure.

The frontend implementation piece reserves before and after screenshot capture for the raw error, automatic syncing, recovered list, and terminal-failure state. At PR completion, attach the evidence and summarize the visible-state difference in the pull-request description; screenshots must contain only test fixture data.

## Sequence

```mermaid
sequenceDiagram
    actor Owner
    participant Page as Issues page
    participant Loader as Snapshot loader
    participant API as Existing Sync API
    participant Worker as Existing Sync worker

    Owner->>Page: Navigate to Issues
    Page->>Loader: Read scope and issue snapshots
    Loader-->>Page: unavailable/failed (first read)
    Page->>Page: Arm one recovery attempt
    alt Sync already reported in progress
        Page-->>Owner: Syncing in the background
        Page->>Loader: Poll without duplicate POST
    else No Sync in flight
        Page->>API: POST existing /sync request
        Page-->>Owner: Syncing and reloading issues
        API->>Worker: Reuse queued/running operation
        Worker-->>API: Completed, partial, or failed
        Page->>Loader: Reload after operation
    end
    alt Reload is current
        Loader-->>Page: Issue rows
        Page-->>Owner: Recovered Issues list
    else Reload or operation fails
        Page-->>Owner: One error with safe reason + manual Sync
        Page->>Page: Exhaust this navigation's auto-retry budget
    end
```

## Risks and mitigations

- **Recovery starts twice from polling and a user click.** Use one shared promise/guard for all entry points, plus the server's queued/running uniqueness guard.
- **A failed operation causes a retry storm.** Mark the load episode attempted before starting and do not re-arm it from `failed` results until a meaningful navigation/load reset.
- **Scope changes reuse old failures.** Tie the marker and outcome to the current loader epoch and abort/ignore stale responses through the page loader's existing cancellation token.
- **A stale cached snapshot succeeds while another source failed.** Recovery and failure messages remain repository-specific; cached current/stale rows continue to render while unavailable repositories recover.
- **Manual Sync copy changes.** Preserve the helper's status sentence and route contract; add outcome metadata for the automatic caller without changing the button's visible behavior.
- **Safe logging loses diagnostic value.** Log the repository/connection id, stable problem code, and operation state, which are sufficient to distinguish request, provider, and completion failures without recording secrets.
- **The Sync operation succeeds only for one source.** Treat partial/failed terminal states as not recovered, reload once to show any retained rows, and expose a concise reason.
- **A test asserts a state too briefly to capture.** Use controlled deferred fetches and fake polling clocks so the error, syncing, success, and failure states are deterministic.
- **Visual evidence exposes platform data.** Capture browser tests against fixture repository names and synthetic issues only.

## Verification

The implementers run the focused browser component test for the Issues page first, then `npm run check`, the relevant portal coverage command, and `npm run build`. They verify the three required state paths by request count as well as text: one successful automatic POST and reload, no repeated POST after failure, and no POST while recovery is already represented as `syncing` or a manual Sync is active. They also confirm that the final terminal state leaves **Sync** usable and that logs contain only stable identifiers/codes.

## Pieces

```json
{
  "summary": "Treat an unavailable Issues snapshot as a one-time recoverable failure. Coordinate automatic and manual requests through the existing Sync helper with one shared in-flight guard, show syncing while the operation runs, reload on completion, reveal a single safe terminal reason on failure, log only stable diagnostics, and verify the required browser-visible transitions with controlled tests and fixture-only screenshots.",
  "pieces": [
    {
      "id": "implement-issues-recovery",
      "title": "Add one-shot Issues recovery through existing Sync",
      "scope": "Update the Issues page and shared snapshot Sync helper only. Reuse syncConnections and the existing /sync/operation endpoints; add a shared guard for automatic and manual entry points; mark one attempt per load/navigation/failure episode before starting; recognize syncing snapshots and active manual Sync without duplicate POSTs; reload after completion; preserve existing manual copy and targets; expose safe operation outcomes and stable, non-secret diagnostics; show recoverable progress before an actionable terminal failure; reserve before/after fixture-only screenshot capture and PR evidence for failed, syncing, recovered and auto-sync-failed states. Do not change server recovery, provider Sync, pull-request UI, unrelated page behavior, or the wire schema.",
      "acceptanceChecks": [
        "An unavailable/rejected issue snapshot starts at most one automatic request through the existing Sync path and reloads current rows without owner action",
        "Automatic Sync progress replaces the raw error while work is queued/running, including operation and reload time",
        "A failed start or terminal operation shows one clear safe reason, exhausts automatic retry for that episode, and leaves manual Sync usable",
        "A syncing snapshot or manual Sync already in progress produces no duplicate Sync POST and no concurrent helper invocation",
        "Logs contain only connection identifiers, stable problem codes and operation states, never tokens, headers, provider bodies or request data",
        "The PR includes fixture-only before/after screenshots or a short visible-state description covering error, syncing and recovered/failure states"
      ],
      "dependsOn": []
    },
    {
      "id": "verify-issues-recovery",
      "title": "Test and verify Issues recovery transitions",
      "scope": "Extend the existing browser-mode WorkPages tests around IssuesPage with controlled fetches and deferred operation results. Cover unavailable-to-syncing-to-current, start and operation failure, a syncing snapshot, manual Sync re-entry, scope/load replacement, and no retry loop. Run the focused test, type/Svelte checks, relevant coverage, and build; adjust only focused production code or tests if verification exposes a directly related issue. No test framework, unrelated snapshots, or broad backend changes are allowed.",
      "acceptanceChecks": [
        "The browser test observes one automatic Sync POST, a syncing indicator, and automatic display of recovered issue rows",
        "Auto-sync start and terminal failures each produce one error with a safe reason and no further automatic POST in the same episode",
        "The test proves no duplicate POST during a syncing response or manual Sync already in progress",
        "A superseded scope/load cannot consume the new episode's retry budget or finish with stale data",
        "Focused browser tests, npm run check, relevant coverage, and npm run build pass on the pinned Node version"
      ],
      "dependsOn": [
        "implement-issues-recovery"
      ]
    }
  ]
}
```

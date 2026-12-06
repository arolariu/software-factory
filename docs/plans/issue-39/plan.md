# Automatically recover unavailable repositories

## Problem

The repository read model can report `freshness: 'unavailable'` when a source has no usable snapshot after a failed Sync. Reporting the state currently has no recovery side effect, so the owner must select **Sync** and wait for the operation to reach the existing repository worker.

The existing Sync path already provides the useful foundations: `createRepositoryService().sync()` queues a durable `repository_sync` operation, the database enforces one queued or running operation per connection generation, and `runNextOperation()` performs the provider fetch in the server worker. The change should connect unavailable reporting to that path rather than create another fetch loop or provider implementation.

## Goals

- Automatically queue one background Sync when a repository source is reported unavailable.
- Return the unavailable response immediately, without awaiting provider work.
- Reuse the existing Sync operation, worker, snapshots and manual route.
- Deduplicate queued and running work per repository, and apply a configurable cooldown after an automatic trigger so failures and repeated reads cannot form a retry storm.
- Keep automatic Sync enabled by default, while allowing the operator to disable it.
- Log the connection identifier and `unavailable` reason for every automatic trigger, and log failures without changing the response that exposed the failure.
- Let subsequent reads show that Sync is queued or running through the existing snapshot freshness/status path.
- Preserve the rule that a successful Sync makes the next ordinary snapshot read current.

## Non-goals

- Changing how availability, access or provider success is determined.
- Redesigning the provider clients, manual Sync operation, durable worker or platform polling.
- Automatically retrying `not_synced` repositories before their initial owner Sync, or retrying confirmed access denial forever.
- Adding a manual Sync control, a new background-service process, or another queue.
- Adding a dependency or a general feature-flag framework.

## Approach

Keep the hook at `createRepositoryService().snapshot()` in `src/server/repositories/sync.ts`: that is the common point that produces the unavailable source status for both work items and pull requests. On the first unavailable read, an injected automatic-Sync policy will:

1. return the same `unavailable` snapshot to the caller;
2. after the report is formed, atomically try to queue the existing `sync()` operation in background work;
3. remember the trigger time per connection in the service, so repeated unavailable reads remain quiet during the cooldown; and
4. leave queued/running deduplication to the existing `repository_sync_in_flight` unique index.

The policy is passed from startup as explicit repository-service configuration rather than stored as a runtime capability. The environment configuration `FACTORY_REPOSITORY_AUTO_SYNC` defaults to enabled and accepts a validated enabled/disabled value; `FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS` defaults to a sensible positive interval. Disabling it bypasses only the automatic hook; `POST /api/connections/:id/sync` and `operations.sync` remain unchanged.

The coordinator records an automatic trigger in an in-process, per-connection map. Its timestamp is kept after both success and failure, which enforces the cooldown and prevents repeated failures from looping. A queued/running database operation is the durable single-flight guard. This intentionally does not add a persistent retry scheduler or a table owned by another module. A process restart may re-evaluate an unavailable repository once, after the normal interrupted-operation recovery, which is acceptable because the database still prevents a duplicate operation.

For status, the snapshot response gains `freshness: 'syncing'` with the same null-items shape as an unavailable or unsynced snapshot. The triggering read still returns `unavailable`; a later read while the existing operation is queued or running returns `syncing`. Scope loading and the workbench classify that value as progress, and the status copy asks the portal to re-read rather than treating it as a permanent failure. Once the operation completes successfully, `repository_sources.failed` is cleared by the existing save path and the next read returns `current`.

All provider exceptions stay inside the existing worker's `runNextOperation()` error path. The automatic trigger itself catches and logs synchronous queue failures, while automatic-job failures are logged with the connection identifier and operation/reason information; neither can reject the repository read. Logs contain identifiers and stable reason codes only, never tokens, provider bodies or prompts.

## Flow

```mermaid
sequenceDiagram
  actor C as Caller or Portal
  participant R as Repository service
  participant P as Auto-sync policy
  participant D as repository_sync
  participant W as Existing Sync worker
  participant G as Repository platform

  C->>R: Read work items or pull requests
  R->>R: Build unavailable snapshot
  R-)P: Try automatic recovery in background
  R-->>C: unavailable, immediately
  P->>P: Check enabled and per-connection cooldown
  alt Disabled, cooling down, or queued/running
    P-->>P: Do not queue
  else Eligible
    P->>D: Queue the existing Sync operation
    D-->>W: Claim one operation
    W->>G: Existing provider reads
    alt Success
      G-->>W: Complete source data
      W->>D: Save snapshots and complete operation
    else Failure
      G-->>W: Stable error
      W->>D: Record failed operation and sources
      W->>W: Log connection and failure code
    end
  end
  C->>R: Read again
  alt Sync is queued or running
    R-->>C: syncing
  else Sync completed successfully
    R-->>C: current
  else Cooldown is active after failure
    R-->>C: unavailable
  end
```

## Risks and mitigations

- **A read storm can consume platform quota.** The trigger is guarded by the per-connection cooldown, and the SQLite unique in-flight index remains the final deduplication boundary.
- **A failed automatic Sync could immediately recreate itself.** The cooldown timestamp is set when work is triggered, is retained through failure, and is not reset before the operation finishes.
- **Automatic recovery could block an API request.** The read only schedules a detached promise; the existing worker owns provider calls, and trigger errors are caught.
- **Status could imply successful recovery too early.** `syncing` is reported only from a queued/running operation, and successful data remains governed by the existing source save and freshness checks.
- **Configuration could become a broad feature switch.** This is one narrow operational recovery policy passed to the repository module; it does not gate a runtime capability or remove manual Sync.
- **Logs could expose upstream data.** Automatic logs are limited to connection/operation identifiers and stable codes, as required by the glossary and threat model.

## Pieces

```json
{
  "summary": "Connect unavailable repository reports to the existing durable Sync worker. Add a narrowly scoped, enabled-by-default automatic policy with a configurable cooldown and safe background logging, expose queued/running recovery as syncing, and prove trigger, deduplication, failure, disabled and successful-recovery behavior with focused server and portal tests.",
  "pieces": [
    {
      "id": "auto-sync-policy",
      "title": "Configure the automatic repository recovery policy",
      "scope": "Add validated automatic-Sync policy options at the server startup boundary and pass them to the repository service. Default recovery to enabled with a positive millisecond cooldown, support disabling it without affecting manual Sync, and add focused configuration tests. Do not add persistent retry state, a new queue, dependencies or a settings UI.",
      "acceptanceChecks": [
        "Automatic recovery is enabled by default and a positive cooldown is supplied to the repository service",
        "An operator can disable automatic recovery through documented environment configuration",
        "Invalid configuration is rejected at startup instead of producing a tight retry loop",
        "Existing manual POST /api/connections/{id}/sync behavior is unchanged"
      ],
      "dependsOn": []
    },
    {
      "id": "recover-unavailable",
      "title": "Queue Sync in the background for unavailable repositories",
      "scope": "Hook the unavailable snapshot path to the existing Sync queue without awaiting provider work. Track the last automatic trigger per connection for cooldown, rely on the existing transactional in-flight index for concurrent deduplication, catch trigger errors, and log triggers and failures with connection identifiers and stable reason codes. Extend src/server/repositories/sync.test.ts for trigger, non-blocking return, in-flight deduplication, cooldown, failure handling, disabled policy and recovery to current data.",
      "acceptanceChecks": [
        "The unavailable report returns before a released provider mock finishes and queues exactly one existing Sync operation",
        "Repeated unavailable reports while queued, running or within cooldown create no additional operation",
        "A failed automatic Sync is logged and does not reject the report or terminate the worker",
        "A later successful Sync clears failed freshness and the next snapshot is current",
        "No parallel Sync implementation or automatic retry of not_synced/access-denied states is added"
      ],
      "dependsOn": [
        "auto-sync-policy"
      ]
    },
    {
      "id": "show-syncing-status",
      "title": "Expose automatic Sync progress through snapshots",
      "scope": "Add syncing as a null-items snapshot freshness value when the connection has an existing queued or running Sync. Update the shared TypeBox schema, repository status tests, scope loading and portal copy so the triggering read remains unavailable while subsequent reads show Sync progress. Preserve stale/current data and the existing manual Sync operation receipt.",
      "acceptanceChecks": [
        "A subsequent read during a queued or running operation reports syncing rather than a terminal unavailable state",
        "The first triggering read remains unavailable and does not wait for the operation",
        "The portal treats syncing as recoverable progress and re-reads it",
        "Shared schema and browser tests accept syncing and retain existing freshness cases"
      ],
      "dependsOn": [
        "recover-unavailable"
      ]
    },
    {
      "id": "document-auto-recovery",
      "title": "Document unavailable repository recovery",
      "scope": "Update the README repository Sync section and the relevant architecture overview/sequence diagram to describe enabled-by-default background recovery, the cooldown, disable option, single-flight behavior and status transition. Reference this issue ADR where architecture behavior is decided. Do not change unrelated glossary or design records.",
      "acceptanceChecks": [
        "README documents both environment settings, their defaults and the fact that manual Sync is unaffected",
        "The architecture diagram shows unavailable report, cooldown and the existing Sync worker",
        "Documentation states that the original unavailable response is immediate and failures do not crash the process",
        "Documentation changes stay scoped to Sync and automatic recovery"
      ],
      "dependsOn": [
        "show-syncing-status"
      ]
    }
  ]
}
```

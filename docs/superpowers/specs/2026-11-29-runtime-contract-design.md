# Runtime contract

[ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
sets the direction: select a runtime explicitly and keep it for the run. This document
separates the working contract from the proposed common adapter interface. Use the
[capability matrix](../../architecture/runtime-capability-matrix.md) for prerequisites.

## Current boundary

The [HTTP schemas](../../../src/shared/slices/runs/schemas.ts) and
[run types](../../../src/server/slices/runs/types.ts) use the same
[wire values](../../../src/shared/slices/runs/constants.ts) for `workMode`:
`github_managed`, `factory_managed` and `byoc`. All three handle GitHub.com
issues on one branch and one draft PR. Plan decisions, pieces, activity, recovery
actions and owner-confirmed merges share one run model.

The [engine dispatch tables](../../../src/server/slices/runs/engine/dispatch.ts)
select the phase handler for the stored mode and state. Compare the sequences for
[GitHub assignments and mentions](../../architecture/diagrams/s5-github-managed-run.md),
[local SDK turns](../../architecture/diagrams/s6-factory-managed-run.md) and
[runner leases](../../architecture/diagrams/s8-byoc-run.md). The factory's
[bundled role packages](../../../agents/) are distinct from the owner's
[pinned BYOC loadouts](../../architecture/diagrams/l5-plugin-install-to-session.md).

### Run states and phases

New issue runs start in `planning`. A **turn** can be queued while the **run** is
already active. Do not use a provider task state as a run state. See the
[engine state model](2026-11-29-run-engine-design.md#states-and-transitions).

### Normalized run events

The [activity ingest path](../../../src/server/slices/runs/activity/) records structured
observations with a run ID, level, category, runtime source and sequence. Read the
snapshot before following the run's stream. Sequences order results; a gap need not
mean data loss. Lifecycle records, detailed activity, measured costs and operational
telemetry have different retention and privacy requirements.

The proposed [event hub](2026-11-29-events-and-live-updates-design.md) would also
carry change notices and normalized lifecycle events across runs. Its `RunEvent`
payloads and replay protocol are not the current HTTP response shape.

### Needs you

The server returns a reason and the available actions for a run or piece. Prefer
these over inferring a button from the selected mode. Plan decisions are tied to a
revision. A retry can carry guidance for the next attempt. BYOC sessions can
ask the owner a question; the [run detail page](../../../src/web/slices/runs/components/RunPendingStack.svelte)
offers choices or a free-text reply. General steering across runtimes remains proposed.

### Effects

See the [effect ledger](2026-11-29-run-engine-design.md#the-effect-ledger).
Grant references, provider IDs and outcomes are distinct from the authenticated
client used to perform the work. The same logical effect must not become a new
write just because a runtime process restarted.

### Portal

`GET /api/connections/:id/run-options` describes availability per mode, model
and runner. `POST /api/connections/:id/runs` checks [admission](../../../src/server/slices/runs/capabilities.ts)
for the requested mode. The UI's initial selection is not authorization. A
mirrored run is not actionable until the owner takes it over.
[Jobs](../../../src/server/slices/jobs/scheduler/) have a separate contract: a
job definition can mention BYOC, but the scheduler cannot execute it.

## Proposed common adapter

The design calls for a registry of GitHub-managed, factory-managed and BYOC adapters,
not three independent engines. There is **no generic three-adapter registry today**.
The following are interface requirements, not importable TypeScript symbols.

| Operation | Responsibility |
|---|---|
| `capabilities`, `probe` | Describe supported phases, platforms, tools, models, concurrency and communication channels. Check a repository and optional runner without writing. Distinguish busy capacity from a missing prerequisite. |
| `start`, `advance` | Start once and move to the next observation or wait. Return the next wake time instead of sleeping under the engine lock. |
| `decidePlan`, `retry`, `steer`, `answer` | Apply an available command once, bound to the current revision, attempt or question. Refuse unsupported actions. |
| `cancel`, `reconcile` | Stop new work; after interruption, compare the recorded intent with upstream evidence before allowing another write. |
| Engine host | Own transitions, event ordering, message references, effect reservations and scheduling. Dispatch by the stored selection, never by a new default. |

### Contract tests

An adapter should prove that unsupported capabilities fail without writes, replaying
an owner request cannot duplicate work, a changed request cannot reuse a receipt,
and interruption at each effect boundary reconciles safely. Include stop during
active work, unavailable credentials, event ordering, isolation from other runtimes
and rejection of private material in public output. These are acceptance criteria
for the proposed interface, not a claim that a generic registry exists.

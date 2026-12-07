---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Create and run start remain separate owner actions coordinated by the portal

The Issues page coordinates two existing owner actions in sequence: it creates a work item once, then starts a run for that returned work-item key. Default model choices come from the run-options API; custom options may override the planner model and add bounded supplemental instructions, which the run engine persists at admission and fences after its mandatory run rules. A lost or failed run-start response is retried with the original start request id and never creates the work item again.

## Context

- The current Issues page posts `POST /api/connections/:id/issues` and owns the returned issue row and form state. Its existing inline notices are the portal's feedback convention.
- The existing run launcher reads `/run-options` for enabled models and defaults and posts `POST /api/connections/:id/runs` with a `startRequestId`.
- ADR 0018 requires every owner operation to carry an idempotent request id. A repeated start returns its stored receipt; it does not admit a second run.
- GitHub-managed runs are admitted before a worker assigns Copilot. Data needed by that later assignment must therefore be in the run's durable admission record.
- ADR 0023 treats agent and platform text as untrusted data at trust boundaries. Supplemental owner guidance must not replace mandatory Software Factory instructions, and prompts, transcripts and secrets do not belong in events, activity or logs.
- Work-item creation and run start address different platform and run stores. There is no existing atomic transaction spanning a successful GitHub issue write and a local run admission.
- The current portal has native modal-dialog precedents that use `HTMLDialogElement.showModal()` for focus containment and Escape handling.

## Decision

1. The portal MUST continue to call the existing create-work-item endpoint before the existing start-run endpoint for a create-and-start action.
2. A create-and-start attempt MUST generate one `startRequestId` before work-item creation and retain it with the returned work-item key until start is confirmed or abandoned.
3. After work-item creation succeeds, a retry MUST call only the start-run endpoint with the same request id and launch input. It MUST NOT submit the create endpoint again.
4. The custom dialog MUST load models and defaults from `/run-options`; it MUST NOT embed or duplicate an application-level model list.
5. A custom model selection MUST override only the corresponding model choice in the launch input. The launch otherwise retains the server-provided default choices and work mode.
6. `customInstructions` MUST be optional, bounded at the shared wire boundary, trimmed on admission and persisted as nullable run configuration in a forward-only migration.
7. Supplemental instructions MUST be labelled owner guidance and appended after mandatory planner and safety rules. They MUST NOT replace those rules, enter run events or activity, or be exposed in run-detail DTOs.
8. A native modal `<dialog>` MUST provide the custom options. Escape and Cancel close it without creating a work item, and close restores focus to the action that opened it.
9. A synchronous guard and disabled controls MUST prevent re-entry from clicks or keyboard submission while the create/run sequence is pending.
10. Creation failure and run-start failure MUST be distinct UI states. Existing inline status/alert conventions are sufficient; no toast subsystem is introduced.

## Considered options

- **Add one server endpoint that creates and starts.** Rejected. It would still span an external platform write and the local run transaction, and a lost response would need a second reconciliation protocol rather than reuse the two actions' existing idempotency boundaries.
- **Keep custom instructions only in the browser until the run starts.** Rejected. The run may be advanced after the request ends, so the assignment cannot rely on component lifetime.
- **Append instructions to the work-item body.** Rejected. It changes visible platform content, mixes run configuration with the work description, and can duplicate or leak instructions into future runs.
- **Embed a model list in the create form.** Rejected. The run-options endpoint already filters availability and supplies the authoritative defaults.
- **Replace the planner prompt with the owner's instructions.** Rejected. This could bypass plan, scope and trust rules. Supplemental guidance is fenced after the mandatory instructions.
- **Build a custom overlay with manual focus trapping.** Rejected. The repository already has native dialog examples, and the browser implements modal focus containment and Escape consistently.
- **Use a blind automatic start retry after any failure.** Rejected. Stable failures require a clear error; only an owner retry may start the run, and that retry uses the same request id.

## Consequences

- **Good:** work-item creation remains the existing audited connector action; run start keeps the run engine's replay receipt; the UI can distinguish and recover each failure boundary.
- **Good:** the model selector cannot drift from supported models, and a custom start behaves like the existing launcher except for the explicit options.
- **Cost:** the run table and store gain one nullable configuration column, with the migration, mapping and focused tests required for persisted run state.
- **Cost:** the Issues page needs explicit state for create success before run-start completion instead of treating every successful form submission as a single atomic operation.
- **Risk:** supplemental instructions can still ask an agent to pursue an unsuitable direction. The factory mitigates only rule replacement and prompt confusion; the owner remains responsible for reviewing the plan before approval.
- **Follow-up:** `run-start-custom-options` extends the run contract and instruction construction; `create-and-start-ui` adds the form, modal and failure/retry behavior. If another runtime later consumes a different instruction shape, it adds behavior behind its adapter rather than changing this browser workflow.

## Diagrams

```mermaid
flowchart LR
    A[Create intent] --> B{Create work item}
    B -->|failure| C[Preserve form and show create error]
    B -->|success| D[Retain issue and stable start request]
    D --> E{Start run}
    E -->|confirmed| F[Show created issue and open run]
    E -->|failure or lost reply| G[Retry start with same request id]
    G --> E
    G -. never .-> B
```

## Amendments

None.

## References

- [ADR 0010: three runtimes behind one contract](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
- [ADR 0018: one run state machine and effect ledger](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
- [ADR 0023: agents and platform text are untrusted](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [Run engine design](../../superpowers/specs/2026-11-29-run-engine-design.md)
- [Portal command-palette native dialog](../../../src/web/shell/CommandPalette.svelte)

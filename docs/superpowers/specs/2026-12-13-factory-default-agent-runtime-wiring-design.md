# Bundled phase agents on the factory host

The [bundled packages](../../../agents/) belong to Software Factory.
They are distinct from [owner libraries](../../operations.md#customizations).

## Implemented boundary

The [build](../../../scripts/build-artifacts.mjs) copies the four packages to
`dist/agents/`. The [local binding](../../../src/server/slices/runs/runtimes/factory-managed/agent-binding.ts)
maps each pass to one package: planning to planner, implementation and fixes to
implementer, review to reviewer and conflicts to merger. The SDK session uses
the selected model and phase tools. [Local tools](../../../src/server/slices/runs/runtimes/factory-managed/factory-tools.ts)
and [turn attribution](../../../src/server/slices/runs/runtimes/factory-managed/sessions/)
are part of the local runtime, not a general mechanism for loading owner code.
See [ADR 0030](../../adr/0030-factory-managed-local-sdk-orchestrator.md).

## Verification

Verify the selected package, skills, helper scripts and tool permissions on
each pass. Cover missing or mismatched packages, path containment and an
attempt to select a different agent. Preserve [ADR 0037](../../adr/0037-two-execution-runtimes.md):
neither runtime loads owner customizations, and drafting and brainstorming
sessions have no tools.

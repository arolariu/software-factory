# Bundled phase agents on runners

**Draft, not a claim of BYOC parity.** The [bundled packages](../../../agents/)
belong to Software Factory. They are distinct from the owner's
[BYOC loadout](../../architecture/diagrams/l5-plugin-install-to-session.md).

## Implemented boundary

The [build](../../../scripts/build-artifacts.mjs) copies the four packages to
`dist/agents/`. The [local binding](../../../src/server/slices/runs/runtimes/factory-managed/agent-binding.ts)
maps each pass to one package: planning to planner, implementation and fixes to
implementer, review to reviewer and conflicts to merger. The SDK session uses
the selected model and phase tools. [Local tools](../../../src/server/slices/runs/runtimes/factory-managed/factory-tools.ts)
and [turn attribution](../../../src/server/slices/runs/runtimes/factory-managed/sessions/)
are part of the local runtime, not a general mechanism for loading owner code.
See [ADR 0030](../../adr/0030-factory-managed-local-sdk-orchestrator.md).

The [Rust session configuration](../../../src-byoc/runner/src/session.rs)
accepts plugin directories and an agent selection. That does not mean a
factory dispatches four bundled directories. The [pinning code](../../../src/server/slices/loadouts/run-store.ts)
builds one generated plugin per role. [Conflict passes](../../../src/server/slices/runs/runtimes/byoc/conflicts.ts)
use the implementer lease and loadout. The [runner policy](../../../src-byoc/runner/src/policy.rs)
restricts planner and reviewer writes and denies those roles shell access.

## Proposed extension

Deliver the release's matching phase package read-only to each BYOC session
and select the named agent explicitly. Keep owner versions and release
packages independently attributable. A dedicated merger lease and any change
to planner or reviewer tools require resolving the role and write-scope
differences above, not just supplying a plugin directory.

Verify the selected package, skills, helper scripts and tool permissions on
each pass. Cover missing or mismatched packages, path containment and an
attempt to select a different agent. Preserve [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md):
no owner customizations in local or GitHub-managed runs, and no tools in
drafting sessions.

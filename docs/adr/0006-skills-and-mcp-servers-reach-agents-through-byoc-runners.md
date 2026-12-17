---
status: superseded
date: 2026-11-29
supersedes: []
superseded_by: ["0016", "0017"]
amends: ["0005 point 4"]
amended_by: ["0007"]
---

# The original BYOC customization proposal is superseded

[ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) establishes
the BYOC-only scope. The proposed delivery details now live in [ADR 0016](0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md)
and [ADR 0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md).
Both remain proposals. [Saving a loadout](../../src/server/slices/loadouts/) does not
deliver it to a session. The [bundled role packages](0030-factory-managed-local-sdk-orchestrator.md)
are part of the build, not owner customizations.

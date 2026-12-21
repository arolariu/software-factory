---
version: 1
slug: "src-web-slices-runners-runnerspage-svelte"
primary_target: "src/web/slices/runners/RunnersPage.svelte"
related_targets: ["src/web/slices/runners/api.ts","src/web/slices/runners/RelaySettings.svelte"]
---

# Runners: Gateway desk

Mode: operate. Gateway and runner management at `/settings/runners` in the [portal](portal.md).
This is the factory control surface, not the native runner interface.

## Direction contract

**THESIS:** Explain whether the factory can accept a runner before asking
the owner to pair one. Never direct someone to a disabled control.

**OWN-WORLD:** Ruled gateway and relay records with plain-language status,
neutral recovery actions, violet selection and amber only for approval.
Keep technical identifiers and configuration names in monospace.

**STORY:** Check gateway readiness, resolve a missing binary or choose a
relay. Pair a machine, approve Copilot separately and inspect its connection.
Check [BYOC issue-run prerequisites](../../docs/architecture/runtime-capability-matrix.md#admission-and-defaults).
Pairing does not dispatch work or enable BYOC scheduled jobs.

**FIRST VIEWPORT:** Keep Add runner at the top right. Gateway status and
the next achievable step sit beside relay choices and the account limit.
Show paired machines, platform, heartbeat and capacity below. Stack on
narrow screens.

## Boundaries

- Distinguish starting, unavailable, failed reads and no paired machines.
  The [gateway resolver](../../src/server/slices/runners/gateway-supervisor.ts)
  checks the configured binary. Use recovery text appropriate to the
  actual cause, not an internal code or a generic pairing instruction.
- Keep direct, development and custom relay settings and the account
  session limit separate from local concurrency. Respect disabled states.
- Preserve ticket expiry, copy and cancellation, separate approval and
  cancellation, default selection, renaming and confirmation of permanent
  unpairing. Do not persist or capture one-time values in design artifacts.

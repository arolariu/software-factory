# MCP gateway extensions

**Proposal.** [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)
describes more than the current [remote HTTPS call path](../../architecture/diagrams/s9-mcp-tool-call.md).
The [gateway](../../../src/server/slices/mcp-gateway/module.ts) does not launch
local stdio servers. Storing a command is not permission to execute it.

## Local processes

Local servers would run on the factory host, **not** in a runner or its
session container. Do not ship execution or local listing until the
[isolation proof](../../architecture/threat-model.md#assumptions-and-spikes)
required by [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
passes for each supported deployment.

- Scope a process to one run and server version, with a private working
  directory and minimal environment. Supply only that server's confirmed
  secrets. No inherited factory credentials or access to other servers.
- Start on first use, reuse within that scope, and shut down on run end or
  after ten idle minutes. Define a host-wide process cap and cleanup after
  interruption. Treat output and errors as untrusted.
- Keep authorization at the factory: require a current lease and matching
  role pin. Do not let a local tool bypass the [remote call limits](../../architecture/runtime-capability-matrix.md#limits-and-recovery)
  or expose arguments, results or secret values in audit records.

## Changes to tools

A changed definition currently produces `TOOL_CHANGED` and an activity note.
The [proposed review flow](../../architecture/diagrams/m5-customization-versions.md)
would also group changed tools by server and run under **Needs you**.
Reviewing an update must not silently replace a running session's pins.

## Evidence needed

| Check | Required evidence |
|---|---|
| G-1 · Isolation | The process cannot read factory data, vault or key, another server's files or OS credential context, or reach the factory's loopback listeners. |
| G-2 · Protocol | Supported negotiations, pagination, cancellation and definition changes work for each transport. Verify against the proposed [protocol policy](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md). |
| G-3 · Canonical hashes | Shared vectors produce identical definition and tree hashes in TypeScript and Rust. |
| G-4 · Runner link | Direct and relayed calls handle interruption and large results without duplicate execution. |

The [runner proof harness](../../../src-byoc/proofs/) is separate from a
deployment-specific isolation proof. A passing remote call does not establish
that a local process is safe.

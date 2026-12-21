# BYOC runner

The [Rust workspace](../../../src-byoc/) implements the runner, gateway and proof
harness. Paired runners execute [GitHub.com issue runs](../../architecture/diagrams/s8-byoc-run.md)
on one branch and PR per run. BYOC scheduled jobs, one PR per piece and parked
sessions remain proposals. See [operations](../../operations.md#pair-a-runner)
for setup and the [runtime matrix](../../architecture/runtime-capability-matrix.md)
for launch requirements.

## The runner link

The owner installs `factory-runner` on their compute. The [CLI](../../../src-byoc/runner/src/cli.rs),
embedded loopback UI and per-user service share the runner's settings and pairing.
The runner key is local to that installation. Neither the UI nor its authenticated
control channel is a factory API endpoint.

1. The factory supervises `factory-gateway` over private stdin/stdout NDJSON.
   The gateway owns the iroh endpoint. There is no loopback WebSocket bridge.
2. The owner issues a short-lived, single-use ticket. It identifies the gateway,
   carries connection information and permits one claim. Treat it as private.
3. The runner dials the gateway by key using [iroh](../../../src-byoc/link/src/lib.rs)
   and ALPN `software-factory/runner-link/1`. Direct addresses and an optional
   relay support different networks. The relay does not decide which key to admit.
4. `pair.claim` binds the key. The owner authorizes Copilot separately for that
   runner. `hello` and `heartbeat` report the current pairing state. The server
   advertises a 30-second heartbeat and uses a three-minute online window.
5. Unpairing revokes the key. Worker metadata can be published to ready artifact
   branches; this is distinct from distributing work or a credential.

[C3b · Components](../../architecture/diagrams/c3b-runner-components.md) ·
[S7 · Pairing](../../architecture/diagrams/s7-pair-a-runner.md) ·
[Protocol](../../../src/server/slices/runners/protocol/) · [ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md)

## Session execution

[ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md)
chooses one container per session rather than requiring nested virtualization on
every owner machine. The [runner](../../../src-byoc/runner/src/session_manager.rs)
supervises the SDK and container engine; the [factory](../../../src/server/slices/runs/runtimes/byoc/)
owns phase scheduling, approvals, leases, effects and PR creation.

| Boundary | Design constraint |
|---|---|
| Container | Dedicated checkout and Copilot home, read-only loadout, explicit limits and no engine socket. The runner owns the engine connection. A shared kernel and open egress are residual risks. |
| Git | Separate the agent-editable checkout from authenticated pushes. The runner reports the pushed commit and the factory verifies it before opening a PR. |
| Tools | Pin content and accepted tool definitions per role. Fetch missing blobs by digest. Forward permitted MCP calls through the factory, not through servers started with credentials inside the session. |
| Activity | Persist normalized events before acknowledgement. Reconnect with the last acknowledged position rather than replaying every turn. |

`factory-gateway` transports link messages. The [MCP gateway](../../architecture/diagrams/s9-mcp-tool-call.md)
in Node authorizes tool calls and contacts remote HTTPS servers. Local stdio
tools are not runnable.

### Leases and recovery

Each [lease](../../architecture/diagrams/m4-runner-and-lease-states.md) identifies
one session, runner and epoch. The scheduler persists an offer before sending it.
On reconnect, re-adopt still-current sessions, stop replaced work and replay only
unacknowledged records. A lapsed lease is not a reason to start a second copy of a
possibly live session. A lost runner needs recovery or explicit owner action.

Parking would free capacity between turns while retaining the checkout and Copilot
home. That part of the [dispatch proposal](2026-11-29-byoc-runs-and-dispatch-design.md)
depends on proof 4. Today each follow-up pass gets a new lease.

### Tokens and rotation

The factory stores a runner-specific Copilot grant separately from portal access.
The [token broker](../../../src/server/slices/runners/token-broker.ts) handles
on-demand access, coordinated Copilot refresh and rotation. Repository tokens
come from the connection grant; a push first requires a `push_branch` reservation.
Refresh credentials remain in the factory vault.
MCP secrets do not enter the runner, loadout or session container.

## Proofs before building the rest

The [proof registry](../../../src-byoc/proofs/src/proofs.rs) defines the numbers,
names and prerequisites. The [driver](../../../scripts/prove-byoc.sh) runs live
experiments, not the normal test suite. Use disposable resources. A proof existing
in source is not a passing receipt or an enabled feature.

| ID | Question to verify |
|---|---|
| 1 | Can the pinned Rust SDK drive a container runtime with tools, hooks, questions and usage? |
| 2 | Does credential refresh work across running and parked sessions? |
| 3 | Do hooks fail closed on error and timeout? |
| 4 | Can a fresh container resume the session, including a pending question? |
| 5 | Do same-host, LAN, direct and relay paths reconnect? |
| 6 | Do mounts, resource limits, loopback publishing and labels work with each engine? |
| 7 | What parallelism does a single account sustain? |
| 8 | Can the runner publish a commit from a disposable checkout without honoring untrusted Git configuration? |
| 9 | Do the registered tool definitions match pinned hashes? |
| 10 | Does refreshing the runner grant leave the factory's other grants usable? |

Record engine, platform and observed outcome without credentials or private
repository content. If a prerequisite fails, revisit the dependent design rather
than silently selecting a different runtime.

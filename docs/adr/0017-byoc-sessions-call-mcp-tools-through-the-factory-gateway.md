---
status: proposed
date: 2026-11-29
supersedes: ["0006"]
superseded_by: []
amends: ["0004", "0005 point 1", "0007", "0008", "0009"]
amended_by: []
---

# BYOC sessions call MCP tools through the factory MCP gateway

> **Implementation scope.** [S9](../architecture/diagrams/s9-mcp-tool-call.md)
> covers remote HTTPS calls. The local stdio processes described below are not
> started; the gateway returns `SANDBOX_UNAVAILABLE`.

A BYOC session never talks to an MCP server itself. The runner's **MCP shim** gives the session its pinned tools as tools registered through the Rust SDK, and forwards each call over the runner link to the factory MCP gateway. The gateway checks the call against the run's pinned allowlist for the session's role, calls the server with secrets from the vault (remote servers over guarded HTTPS, local servers as separate low-privilege processes on the factory host) and returns the result. MCP secrets never leave the factory, and every call is audited as metadata only.

## Context

- [ADR 0006](0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md) sends MCP servers to agents only through BYOC runners. Its stores design (PR #21) starts a local (stdio) server "only ever inside a runner's microVM", never on the factory host, and lists tools only for remote HTTPS servers, through a network guard, with hashes the owner accepts. PR #23 builds that listing (15 s, 1 MiB, 10 pages, 500 tools).
- [ADR 0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) (proposed) lets MCP server secrets "travel for one session, and enter its container too", as an accepted risk.
- The [BYOC spec](../superpowers/specs/2026-11-29-byoc-runner-design.md)'s link has `tool.call`, and `tools.list` and `tools.listed` for a runner to list a local server for the route `POST /api/settings/mcp-servers/{id}/runner-listing`. It defines the built-in tools `get_run_context`, `submit_plan`, `submit_review`, `report_progress`, `ask_requester` and `report_finding`, and link frames of at most 1 MiB.
- [ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md): the runner creates each session with the Rust SDK and supplies its tools and hooks, over an SDK connection on 127.0.0.1.
- On 29 November 2026 the owner settled that MCP calls go through the factory, and accepted as a default that local servers run on the factory host as separate low-privilege processes, with secrets that never enter a runner or a container.
- MCP is JSON-RPC 2.0, with `tools/list` and `tools/call`, over stdio or Streamable HTTP. It also defines resources, prompts, sampling and elicitation.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

### The path

1. BYOC sessions MUST call MCP tools through the factory: a shim in the runner forwards each call over the runner link to the factory MCP gateway, which calls the configured server with secrets from the vault and returns the result. _[settled]_
2. Local (stdio) MCP servers MUST run on the factory host as separate low-privilege processes with no vault access, each receiving only its own secrets. _[default]_
3. MCP secrets MUST stay in the vault and MUST NOT enter a runner or a container. _[default]_
4. The shim MUST present the run's tools to the session as tools registered through the Rust SDK, answered over the SDK connection the runner already holds. No MCP server runs inside the container or is reachable from it. _[proposed]_
5. If BYOC Proof 9 shows that SDK-registered tools can't carry MCP schemas, the fallback is an MCP endpoint in the runner, reached from the container over a mounted socket or a published port, behind the same link message and the same gateway checks. _[proposed]_
6. The loadout manifest MUST carry each allowed tool's name, description, input schema and schema hash, so the runner never lists tools. `tools.list`, `tools.listed` and `POST /api/settings/mcp-servers/{id}/runner-listing` are retired; the factory lists local servers itself. _[proposed]_
7. A session MUST see MCP tools as `<server>__<tool>`; built-in tools stay unprefixed; `ask_requester` becomes `ask_owner`. _[proposed]_

### Authorization, servers and limits

8. The gateway MUST allow only tools in the run's pinned allowlist for the calling session's role, for a lease the runner holds at its current epoch. When a server's live definition of a tool no longer matches its pinned schema hash, the gateway MUST return `TOOL_CHANGED` to the session and raise a `tool_changes` Needs you item (a kind proposed in ADR 0018). _[proposed]_
9. Remote servers MUST be called over HTTPS at public addresses only, through PR #23's network guard, without following redirects; the gateway adds the secrets as headers. _[proposed]_
10. Local servers: one process per server version per run, started on first use, stopped after 10 minutes idle or when the run ends, with a working directory under the data directory and a minimal environment holding only that server's secrets. Each runs in OS-level isolation (a process sandbox, ADR 0023). _[proposed]_
11. Local servers MUST NOT merge before a proof shows that their processes can't read the data directory, the vault or its key, and can't reach the factory's loopback listeners (ADR 0011 rule 5). _[proposed]_
12. Limits are tunable values, never zero: 60 s per call, 1 MiB per result, 4 concurrent calls per session, 60 calls per minute per run. _[proposed]_
13. Every MCP tool call MUST be audited as a `tool.called` event (a kind proposed in ADR 0020) holding metadata only (run, session, role, server, tool, start, duration, outcome, sizes). Arguments and results MUST NOT be stored. _[proposed]_
14. Version 1 supports tools only: no resources, prompts, sampling or elicitation, and no MCP OAuth (static secrets only). _[proposed]_
15. When the factory is unreachable, a tool call MUST fail fast with `GATEWAY_UNREACHABLE`, and the session continues. _[proposed]_

## Considered options

- **MCP servers inside the session container** (the BYOC spec's design). Rejected: their secrets would sit in the container, readable by the agent.
- **MCP servers on the runner host.** Rejected: secrets would leave the factory.
- **An MCP endpoint in the runner, reached over a mounted socket or a published port.** Kept as the fallback (rule 5). It puts a listener within the agent's reach, needs a per-session token inside the container to tell sessions apart, and behaves differently across Docker Desktop, Podman and Rancher Desktop.
- **Tools registered through the Rust SDK and answered by the shim.** Chosen. The runner already supplies the built-in tools this way (ADR 0007), so built-in and MCP tools share one path; nothing listens in or for the container; and each call arrives on its own session's connection, so the runner knows the session, lease and role without any credential in the container.
- **Declared tools without a listing** (PR #21's fallback for servers the factory couldn't list). Retired: there is no hash to pin, and every server the gateway can call, it can also list.
- **MCP for factory-managed and drafting sessions.** Not chosen: ADR 0010 rule 8.

## Consequences

- **Good:** MCP secrets stay in the vault, which removes that part of ADR 0009's accepted risk. MCP authorization is per run, by the loadout's allowlist at the gateway.
- **Good:** one place authorizes, limits and audits every call, and a tool's description or schema can't change under a running session without the owner seeing it.
- **Cost:** every call crosses the runner link, and the relay for remote runners. While the factory is unreachable, MCP tools fail and the session keeps working without them.
- **Cost:** the factory now starts and supervises processes, and stdio servers run on the host that holds the vault.
- **Cost:** the runtime's limits on tool names and the SDK's support for JSON Schema bound what a server can offer; the [spec](../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) maps names and refuses what doesn't fit.
- **Risk:** until ADR 0023's isolation is proven, local servers can't merge (rule 11); remote servers carry the feature meanwhile.
- **Risk:** Proof 9 may push the design to the fallback (rule 5). That needs an amendment here and to ADR 0016 rule 14, because the endpoint's address and token would enter the Copilot home.
- **ADR 0006** is superseded by this ADR and ADR 0016.
- **Follow-ups:**
  - Wave 2: the [factory MCP gateway spec](../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md); S9; amendment entries in ADRs 0007 (no MCP servers in or for the container), 0008 (`tool.call` carries every tool call, namespaced; `tools.list` and `tools.listed` retired; leases carry no MCP secrets) and 0009 (MCP secrets never travel); C3b and D1 show the shim and the local processes; glossary terms MCP shim and tool namespace.
  - The BYOC spec and proofs plan: Proof 9 covers SDK-registered tools with MCP schemas; `ask_owner`; the retired messages.
  - PR #23, before it merges: listings found by the gateway, no declared tools, local servers listed by the factory.
  - Wave 3: `tool.called` in the event catalog (ADR 0020); isolation and the threat model (ADR 0023); amendment entries in ADRs 0004 (MCP secrets in the vault; local servers' working directories) and 0005 point 1 (the gateway inside the server, reached only over the runner link).

## Diagrams

- [S9 · MCP tool call](../architecture/diagrams/s9-mcp-tool-call.md): one call from the session to a remote or local server and back, with every refusal.
- [L5 · Plugin install to session](../architecture/diagrams/l5-plugin-install-to-session.md) · [M5 · Customization versions](../architecture/diagrams/m5-customization-versions.md) · [C3b · Runner components](../architecture/diagrams/c3b-runner-components.md) · [D1 · Deployment and runner topologies](../architecture/diagrams/d1-deployment-and-runner-topologies.md)

## References

- [Factory MCP gateway spec](../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) · [Plugins and loadouts spec](../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md) · [MCP server slice](../../src/server/slices/mcp-servers/) and [Factory MCP gateway](../../src/server/slices/mcp-gateway/) · [BYOC runner design](../superpowers/specs/2026-11-29-byoc-runner-design.md) · [BYOC proof harness](../../src-byoc/proofs/)
- [ADR 0006](0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md) · [ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0008](0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0016](0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [Glossary](../../GLOSSARY.md)

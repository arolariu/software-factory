---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: []
amended_by: ["0031"]
---

# Agents and platform text are untrusted at every boundary

> **Target controls, not a certification.** The [implementation boundaries](../architecture/diagrams/t1-trust-boundaries-and-data-flows.md)
> include factory-managed shell tools without an OS sandbox. See [ADR 0031](0031-vendor-neutral-opentelemetry-with-unified-console-sink.md)
> for the diagnostic pipeline and [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md) for local execution.

The factory treats everything an agent writes, and everything a platform, a repository, a plugin or an MCP server hands it, as untrusted data at every boundary. Ten trust zones each reach only what they need: tokens follow ADR 0022's custody table, MCP secrets stay in the factory, and third-party code on the factory host runs in a process sandbox that can't reach the vault. Every text the factory writes to a platform passes one neutralizer, and untrusted text reaches an agent only fenced as data. The owner signs one list of accepted risks; the threat model maps each threat to its mitigation.

## Context

- One owner's tokens do all the work, so a compromised factory exposes that owner's access; [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) leaves that weight to the vault, short-lived tokens and the trust boundaries.
- Agents read text from people who aren't the owner. PR #17 fenced issue text as data and never acted on others' comments; PR #22's rulings R18, R19, R32 and R35 make `@` mentions, `<!--` and `&` references inert in what the factory posts, except its own `@copilot ` prefix.
- The [BYOC runner design](../superpowers/specs/2026-11-29-byoc-runner-design.md) ignores a repository's MCP servers, hooks and custom agents, guards pushes, and accepts a readable Copilot token ([ADR 0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md)), open egress, a shared kernel and parked checkouts ([ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md)).
- [ADR 0013](0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) and [ADR 0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) (proposed) leave the OS-level isolation of the factory-managed runtime and of local MCP servers to this record.
- `main` (d690a20) guards the portal with an opaque cookie and `Origin` and `X-CSRF-Token` checks, and the desktop sidecar with a channel token; [ADR 0002](0002-frontend-svelte-static-app-on-the-factory-origin.md) sanitizes Markdown.
- Checked 29 November 2026: MCP `2026-07-28` carries the protocol version on every request; `initialize` negotiates only up to `2025-11-25`, so the [factory MCP gateway](../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) uses the handshake of the server's revision (ADR 0024 rule 8). Azure DevOps may reject a token early, though the factory can't revoke one.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

### Settled

1. Every write outside the factory MUST start from an owner action; a started run acts for the owner within its limits, and merging stays on the platform (ADR 0011 rule 7). _[settled]_
2. Customizations MUST reach only BYOC sessions ([ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) rule 8), and MCP secrets MUST NOT leave the factory (ADR 0017 rule 3, a default the owner accepted). _[settled]_

### Zones and untrusted inputs

3. The factory MUST keep ten trust zones, each reaching only what the threat model's zone table lists: (1) the owner's browser; (2) the factory server process, holding the vault key, with its factory MCP gateway module and the gateway it starts; (3) the vault; (4) the factory-managed Copilot runtime child; (5) drafting sessions; (6) local MCP server processes; (7) the runner host process; (8) session containers; (9) GitHub, Azure DevOps, Entra and the Copilot service; (10) the relay. A pull request that adds a flow across a boundary MUST update that table and T1. _[proposed]_
4. Platform text, agent output, MCP tool descriptions and results, plugin and skill content, and repository content MUST be handled as untrusted data, never as instructions to the factory. _[proposed]_
5. Factory-managed and BYOC sessions MUST ignore a repository's own MCP servers, hooks and custom agents; repository instructions MAY apply, below the factory's own. _[proposed]_
6. Untrusted text MUST reach an agent only inside a fence labelled with its source, whose marker is chosen per prompt. Comments by anyone but the owner MUST NOT reach an agent through the factory. _[proposed]_
7. The factory MUST act on agent output only through schema-checked structures, inside the run's binding: no agent text picks an effect's repository, branch, work item or URL, and a reference an agent or a platform reports MUST be verified before use (PR #22's R33). _[proposed]_

### Text the factory writes

8. Every text field the factory writes to a platform MUST pass one idempotent neutralizer in the connector, whoever wrote it: each `@` broken with a zero-width space; `<!--`, raw HTML and `&` character references made inert; the field bounded, with a visible note when cut. Identifiers made from platform text MUST keep only `a-z`, `0-9` and `-`. _[proposed]_
9. The connector MUST then add only two live parts: its reconciliation marker, the only HTML comment the factory writes ([ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md)), and the leading `@copilot ` of a GitHub-managed pass comment ([ADR 0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md)). No mention stays live on Azure DevOps. _[proposed]_

### Custody and reach

10. Tokens and secrets MUST follow [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)'s custody table and MUST NOT appear in events, logs, prompts, transcripts, DTOs, URLs, process arguments or files outside the vault. The runner host, not a container, runs git, so git credentials MUST stay there; a container MUST get only its lease's Copilot token, never an Azure DevOps token, though on GitHub that token has the same repository permissions (AR1). _[proposed]_
11. The factory's outbound calls MUST go only to zone 9, the relay, and the MCP servers and plugin sources the owner configured, the last two through PR #23's network guard, and MUST NOT follow a redirect with a token (PR #22's R16). _[proposed]_

### Code on the factory host

12. Local MCP server processes MUST run in a process sandbox that keeps them from the data directory beyond their working directory, the vault, its key, the owner's DPAPI scope, other servers, the factory's memory and its loopback listeners, with only their own secrets in an empty environment. _[proposed]_
13. The process sandbox MUST use unprivileged operating-system features: Landlock and seccomp on Linux, an AppContainer on Windows. Spike G-1 MUST prove it in each deployment mode; where it can't hold, local MCP servers are unavailable with `SANDBOX_UNAVAILABLE`. _[proposed]_
14. The factory-managed and drafting runtime children MUST get only the owner's Copilot token over stdio, a minimal environment and their own directories; the factory-managed child SHOULD also run in the process sandbox once spike G-1 shows the runtime works there. _[proposed]_
15. Every loopback listener MUST refuse a `Host` header that isn't its own and MUST authenticate callers beyond its public routes: the portal API by the session cookie, the desktop sidecar by the supervisor's channel token, the server's endpoint for the gateway by a token it hands the gateway at launch. _[proposed]_

### The portal

16. The portal MUST be a static app served from the factory's own origin, and it MUST sanitize Markdown before rendering it (ADR 0002). _[settled]_
17. Unsafe calls MUST carry the `factory_session` cookie, a matching `Origin` and an `X-CSRF-Token`, as on `main`. Pages MUST carry a Content Security Policy that allows only the factory's origin, with no inline script, no framing and no third-party image (header in the threat model). _[proposed]_

### Accepted risks

18. The owner signs these risks: an agent can read its lease's Copilot token, with the App's repository permissions, until rotation (ADR 0009); open container egress, a shared kernel, and parked checkouts that may hold secrets (ADR 0007); Azure DevOps tokens the factory can't revoke early (ADR 0015 rule 16); CI running an agent's unreviewed change with workflow secrets (ADRs 0012, 0013); the factory-managed child confined only by its permission handler until rule 14's sandbox (ADR 0013); GitHub's Copilot cloud agent reading the issue and pull request by itself (ADR 0012); injected text steering an agent within its reach. A local MCP server running as the factory's own user is not accepted: it isn't allowed. _[proposed]_

## Considered options

- **MicroVMs instead of containers for BYOC sessions.** No shared kernel. Rejected for now: none is mature on Windows, macOS and Linux alike (ADR 0007).
- **An egress allowlist for session containers.** Fewer ways out. Not chosen: builds need hosts no list predicts, and GitHub stays reachable; ADR 0009's deferred token-swapping proxy would cut more.
- **Letting agents read platform comments from anyone.** Rejected: on a public repository anyone with an account could steer a run.
- **Storing MCP secrets in the runner.** Rejected: the secrets would leave the factory (rule 2).
- **A separate OS account, or a container, per local MCP server.** Not chosen: the hosted factory is one non-root user in a container, so switching users needs a privilege it shouldn't hold, and a container needs the engine's socket, which controls the host; a desktop account needs an administrator.
- **An unprivileged process sandbox.** Chosen: it needs no privilege, engine or administrator.
- **Local MCP servers as the factory's own user until isolation exists.** Rejected: third-party code beside the vault key (ADR 0017 rule 11).
- **Neutralizing agent text only.** The owner's mentions would stay live. Not chosen: owner text often quotes platform text, and one rule in one place is simpler to test.

## Consequences

- **Good:** an injected agent can't mention anyone, wake Copilot, forge a marker or write outside its run, and third-party code on the factory host can't read the vault.
- **Cost:** the owner's own mentions are broken when published, and images in platform text show as links. Each operating system needs its own process sandbox, and a deployment mode that fails spike G-1 has no local MCP servers.
- **Risk:** the first two accepted risks combine: an agent can read a token that writes to the owner's repositories while egress is open, until the grant rotates. Branch protection narrows it; the threat model lists the rest.
- **Follow-ups:** the threat model and T1 (Wave 3); spikes G-1 (extended) and TR-1 to TR-3 before the code they cover merges; ADR 0017 rule 10 points here; ADR 0022's custody table and [ADR 0024](0024-the-factory-pins-sdk-runtime-and-protocol-versions.md)'s MCP revisions (Wave 3); CI runs the canary-secret and neutralizer tests (ADR 0025, Wave 4).

## Diagrams

[T1 · Trust boundaries and data flows](../architecture/diagrams/t1-trust-boundaries-and-data-flows.md) · [S9 · MCP tool call](../architecture/diagrams/s9-mcp-tool-call.md)

## References

- [Threat model](../architecture/threat-model.md) · [Glossary](../../GLOSSARY.md) · ADRs [0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) · [0008](0008-runners-reach-the-factory-over-one-iroh-link.md) · [0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [0016](0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md)
- [Identity and tokens spec](../superpowers/specs/2026-11-29-identity-and-tokens-design.md)
- PR #22, rulings R16, R18, R19, R32, R33 and R35: https://github.com/arolariu/software-factory/pull/22
- Checked 29 November 2026: [MCP changelog, revision 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog) · [Azure DevOps and Conditional Access](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/conditional-access-policies)

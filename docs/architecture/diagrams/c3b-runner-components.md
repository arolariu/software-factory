# C3b · Runner components

**Question it answers:** what runs inside the runner (`factory-runner`), from the link client to the container driver, and which outside systems does each part talk to?

```mermaid
flowchart TB
  owner["Owner<br/>[Person]"]

  subgraph runnerHost["Runner host: the owner's workstation, server or VM"]
    subgraph runnerBin["factory-runner [Rust binary; + factory-runnerw.exe on Windows]"]
      cli["CLI<br/>[Component]<br/>pair, unpair, run, status,<br/>doctor, config, service, ui"]
      localUi["Embedded local UI<br/>[Component, new: ADR 0027]<br/>127.0.0.1 HTTP, one-time /auth,<br/>Host/Origin/CSRF guard, CSP"]
      control["Local control channel<br/>[Component, new: ADR 0027]<br/>127.0.0.1 HTTP + control.json<br/>bearer token (reload, status, unpair)"]
      serviceMgr["OS service manager<br/>[Component, new: ADR 0027]<br/>Install, start, stop, status<br/>at per-user scope"]
      linkClient["LinkWorker &amp; LinkHandle<br/>[Component: factory-link / iroh 1.5.0]<br/>Duplex JSON-RPC 2.0 (sessions.v1,<br/>mcp.shim.v1), reconnects, relay sync"]
      leases["Leases &amp; capacity<br/>[Component]<br/>lease.offer/revoke, epochs, heartbeats,<br/>engineAvailable telemetry"]
      supervisor["SessionManager<br/>[Component]<br/>Admits leases, runs containers,<br/>reconciles heldSessions &amp; orphans"]
      copilot["Copilot adapter<br/>[Component: Rust copilot-sdk 2.0.4]<br/>Drives session turns, supplies &amp;<br/>rotates Copilot tokens, WriteScope gate"]
      tools["Built-in tools &amp; questions<br/>[Component]<br/>get_run_context, ask_owner,<br/>report_progress, report_finding"]
      shim["SDK MCP shim<br/>[Component: ADR 0017]<br/>Registers pinned MCP tools as SDK tools,<br/>forwards &lt;server&gt;__&lt;tool&gt; via tool.call"]
      materializer["Loadout materializer<br/>[Component: ADR 0016]<br/>Verifies SHA-256 blobs, mounts /loadout"]
      cache[("Loadout cache<br/>[Files by SHA-256]")]
      git["Workspace &amp; git<br/>[Component: gitoxide + isolated host git]<br/>Clone, checkout, diff validation, push"]
      driver["Container driver<br/>[Component: bollard]<br/>Docker / Podman / Rancher API client"]
      activity["Console outbox &amp; usage<br/>[Component]<br/>Redacted &lt;=4 KiB events, outbox.jsonl,<br/>usage.report"]
      localState[("Local state<br/>[settings.json, pairing.json,<br/>lease.json, outbox.jsonl;<br/>key in Credential Manager, Secret Service,<br/>or 0600 file on headless Linux / unsigned macOS]")]
    end
    osService["Per-user OS service<br/>[Scheduled Task, LaunchAgent,<br/>or systemd --user]"]
    engine["Container engine<br/>[Docker or Podman]"]
    containers["Session containers<br/>[One per session]<br/>copilot-cli 1.0.117, /workspace (rw),<br/>/loadout (ro), /copilot-home"]
  end

  gateway["Gateway<br/>[Rust factory-gateway]<br/>On the factory host"]
  remotes["Git remotes<br/>[GitHub; Azure DevOps planned]"]
  copilotapi["GitHub Copilot API"]

  owner -->|"Runs commands"| cli
  owner -->|"Opens in browser on 127.0.0.1"| localUi
  cli -->|"Reads and writes state, runner key"| localState
  localUi -->|"Reads and writes state, runner key"| localState
  cli -->|"Reload, status, unpair"| control
  localUi -->|"Reload, status, unpair"| control
  cli -->|"Install, start, stop, status"| serviceMgr
  localUi -->|"Install, start, stop, status"| serviceMgr
  serviceMgr -->|"Registers and controls"| osService
  osService -->|"Starts factory-runner run"| control
  control -->|"Applies config/pairing reload"| linkClient
  cli -->|"Pairs with a pairing ticket, starts"| linkClient
  localUi -->|"Pairs with a pairing ticket"| linkClient
  linkClient <-->|"Runner link: iroh QUIC"| gateway
  linkClient -->|"lease.offer, lease.revoke,<br/>question.answer, token.rotated"| leases
  leases -->|"lease.json (no tokens/prompts)"| localState
  leases -->|"Start, readopt, abort"| supervisor
  supervisor -->|"Prepare checkout &amp; push"| git
  supervisor -->|"Fetch &amp; materialize loadout"| materializer
  supervisor -->|"Create, start, stop, reap by label"| driver
  supervisor -->|"Drive SDK session turn"| copilot
  driver -->|"Docker Engine API"| engine
  engine -->|"Runs"| containers
  git -->|"Checkout at /workspace"| containers
  git -->|"token.get before clone/push,<br/>git.pushed"| linkClient
  git -->|"Clone and push over HTTPS"| remotes
  materializer -->|"Loadout plugin at /loadout (ro)"| containers
  materializer -->|"Blobs by hash"| cache
  materializer -->|"loadout.get, blob.get"| linkClient
  copilot <-->|"127.0.0.1 TCP + conn token"| containers
  copilot -->|"token.get, token.rotated"| linkClient
  copilot -->|"Built-in tool calls"| tools
  copilot -->|"MCP tool calls"| shim
  tools -->|"question.ask, tool.call"| linkClient
  shim -->|"tool.call"| linkClient
  copilot -->|"Session events, usage"| activity
  activity -->|"Redacted outbox.jsonl until acked"| localState
  activity -->|"session.events, session.state,<br/>usage.report"| linkClient
  containers -->|"Model calls"| copilotapi

  classDef person fill:#08427b,stroke:#052e56,color:#ffffff
  classDef built fill:#1168bd,stroke:#0b4884,color:#ffffff
  classDef external fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  class owner person
  class cli,localUi,control,serviceMgr,linkClient,leases,supervisor,copilot,tools,shim,materializer,cache,git,driver,activity,localState,containers,gateway built
  class osService,engine,remotes,copilotapi external
```

## Legend

| Look | Meaning |
|---|---|
| Dark blue | Person |
| Blue, solid border | Built component in `src-byoc/` (`factory-runner`, `factory-gateway`, `factory-link`, session container recipe) |
| Grey | Outside system |
| Solid arrow | Implemented runtime interaction |

## Notes

- **Embedded local UI (new, [ADR 0027](../../adr/0027-byoc-runner-embedded-ui-and-per-user-service.md)).** Static HTML, CSS, and vanilla JS embedded inside `factory-runner` and served strictly on `127.0.0.1` (`factory-runner ui`). Enforces exact loopback `Host` (`403` DNS rebinding guard), single-use 256-bit `GET /auth?token=...` launch authentication (`303` to `/` with `HttpOnly; SameSite=Strict` cookie), loopback `Origin` + `X-CSRF-Token` on mutating requests, and strict CSP. Drives the exact same configuration, readiness, pairing, and service logic as the CLI.
- **Local control channel (new, [ADR 0027](../../adr/0027-byoc-runner-embedded-ui-and-per-user-service.md)).** When `factory-runner run` holds `<data>/runner.lock`, it serves a loopback-only HTTP control endpoint authenticated with a 256-bit bearer token stored in `<data>/control.json` (`0600` on Unix; on Windows, relies on the inherited user-profile ACL under `%LOCALAPPDATA%`, and operators setting `FACTORY_RUNNER_HOME` on Windows must point it at a user-private directory) so CLI commands and `factory-runner ui` can read live runner link status and trigger immediate reloads or unpair transitions.
- **OS service manager (new, [ADR 0027](../../adr/0027-byoc-runner-embedded-ui-and-per-user-service.md)).** Installs and controls a per-user background service without elevation: a Windows Scheduled Task launching silent `factory-runnerw.exe run` on Logon and SessionUnlock, a macOS `LaunchAgent`, or a Linux `systemd --user` unit.
- **MCP shim (new, [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)).** It gives the session the run's pinned MCP tools as tools registered through the Rust SDK, so a call comes back over the SDK connection the Copilot adapter already holds, and the shim forwards it as `tool.call` to the factory MCP gateway ([S9](s9-mcp-tool-call.md)). No MCP server runs in or for the container. The loadout manifest carries the tool schemas, so the runner never lists tools (`tools.list` and `tools.listed` are retired). If BYOC Proof 9 shows that SDK-registered tools can't carry MCP schemas, the fallback is an endpoint in the runner reached over a mounted socket or a published port.
- **Loadout materializer (changed, [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md)).** Per session it fetches the manifest (`loadout.get`) and missing blobs by hash (`blob.get`), checks every hash, and writes one generated loadout plugin in the Agent Plugins 1.0 layout into the directory mounted read-only at `/loadout`. The session's Copilot home registers that one directory. Nothing MCP-related is written.
- **Workspace and git.** Clones with gitoxide and pushes with the host's git from a runner-owned bare repository, because gitoxide can't push yet. HTTPS only, hooks off, the session branch only, never a force-push. It asks `token.get` before each clone or push: a GitHub token from the runner's BYOC grant ([ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md), proposed, amending [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md)), or a Microsoft Entra access token issued per push for Azure DevOps ([ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)). Credentials stay in memory on the host and never enter a container. A push's `token.get` names the branch and head SHA, so the factory can reserve the `push_branch` effect first (proposed in the [runtime contract](../../superpowers/specs/2026-11-29-runtime-contract-design.md)).
- **Container driver.** bollard speaks the Docker Engine API, which Docker Desktop, Podman and Rancher Desktop offer on Windows and macOS, and Docker or Podman on Linux. The BYOC Excalidraw frames 02 and 03 leave out Linux; this diagram includes it. After a restart the runner finds its containers by label. Each container gets 2 CPUs and 3 GiB (BYOC design).
- **Copilot adapter.** The Copilot runtime in each container makes its own model calls; the adapter gives it the Copilot token from the runner's BYOC grant through the SDK's token provider, and installs a refreshed token with `setCredentials` (ADR 0009).
- **Leases and capacity.** Room is min(cores ÷ 2, (RAM − 4 GiB) ÷ 3 GiB, disk ÷ 10 GiB), at least 1; only running sessions take room; heartbeats every 30 s. Lease states are in [M4](m4-runner-and-lease-states.md).
- **Activity and usage.** Normalized events only: no transcripts, prompts or tokens. They stay in the outbox until `events.ack` and are resent after a reconnect. The factory maps them to run events (runtime contract).
- The repository's own MCP servers, hooks and custom agents are ignored, so a repository can't widen the loadout. The session image is built on the runner host from GitHub's Copilot CLI image, pinned by digest (BYOC design).
- Provisional names: the crates `factory-runner`, `factory-link` and `byoc-proofs` under `src-byoc/` come from the BYOC proofs plan.

## Sources

[ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) and its amendments · [ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [ADR 0027](../../adr/0027-byoc-runner-embedded-ui-and-per-user-service.md) · [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md) · [BYOC runner distribution, OS service, and embedded local UI](../../superpowers/specs/2026-12-10-byoc-runner-distribution-and-ui-design.md) · [Runtime contract](../../superpowers/specs/2026-11-29-runtime-contract-design.md) · [C2 Containers](c2-containers.md)

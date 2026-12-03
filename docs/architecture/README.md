# Software Factory architecture

The entry point to the design: what the system is, how it is cut, and where each decision and diagram lives. Coding agents: read this page, then the [glossary](../../GLOSSARY.md), the [ADR index](../adr/README.md) and [AGENTS.md](../../AGENTS.md).

> Wave 1, 29 November 2026. Items marked *planned* point at records that later waves write; the ADR index reserves their numbers.

## 1. What it is

Software Factory is a self-hosted portal with one owner ([ADR 0011](../adr/0011-one-owner-per-factory-and-every-capability-on.md)). The owner signs in with GitHub, connects repositories on GitHub and Azure DevOps, triages their work items and pull requests, drafts new work items with Copilot, and starts runs: Copilot agents plan, implement and review a change for one work item on one of three runtimes ([ADR 0010](../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)). Skills, plugins and MCP servers are first-class objects the owner manages in the portal; they reach agents through BYOC runs.

It is not a CI system, a Git host, a multi-user service or an editor, and it has no agent runtime of its own beyond a thin wrapper around the Copilot SDK.

The portal's screens follow the control-room design in PR #20 (`docs/superpowers/specs/2026-11-28-portal-control-room-design.md`), which supersedes the earlier [UI/UX vision](../ux/ui-ux-vision.md) for screens, states and visual language.

## 2. Quality goals

In priority order:

1. **Safe side effects.** Every write outside the factory comes from the owner's intent, happens once, is recorded in the effect ledger and survives a crash.
2. **Secrets stay home.** Grant tokens and MCP secrets live in the vault. Agents get short-lived tokens scoped to a lease or a session. Nothing secret is logged or sent to the browser.
3. **One model for everything.** One run model, one API, one event stream and one portal for three runtimes and two platforms.
4. **Buildable by agents.** Decisions, terms and diagrams live in the repository as text that agents can read and change ([ADR 0000](../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md)).
5. **Simple to run.** One server process and SQLite. A runner is optional.

## 3. Constraints

| Constraint | Source |
|---|---|
| A Svelte 5 single-page app built by Vite, served from the factory's own origin | ADR 0002 |
| One Node 24 process: a Fastify 5 modular monolith with an in-process durable operation loop | ADR 0003 |
| better-sqlite3 in WAL mode: `factory.sqlite` plus an encrypted `credentials.sqlite`, with the key outside both; one writer | ADR 0004 |
| The GitHub Copilot SDK is the only LLM API: Node SDK 1.0.34 in the factory, Rust SDK 2.0.4 in the runner | ADR 0010; versions in ADR 0024 (planned) |
| A GitHub App with device flow and user-to-server tokens; one owner | ADR 0011; ADR 0022 (planned) |
| No inbound webhooks: a desktop or local instance has no public address, so the factory polls the platforms | ADR 0005; ADR 0020 (planned) |
| Platforms: GitHub (github.com including EMU; GHE.com where the identity mode allows) and Azure DevOps Services. Not GitHub Enterprise Server | ADR 0010; ADR 0015 (planned) |

## 4. Context

Diagrams: [C1 System context](diagrams/c1-system-context.md) · [U1 Actors and use cases](diagrams/u1-actors-and-use-cases.md)

The owner uses the portal in a browser and, for BYOC, installs and pairs runners. The factory talks to GitHub (sign-in, REST, GraphQL, git, the Copilot cloud agent, Copilot code review), to Azure DevOps (REST, git), to GitHub's Copilot API (local sessions) and to the MCP servers the owner configures. A runner talks only to its factory (the runner link), to GitHub's Copilot API, to the platforms' git endpoints and to package registries. The team sees results on the platforms and never opens the portal.

## 5. Solution strategy

| Concern | Approach | Record |
|---|---|---|
| Where agents run | Three runtimes behind one contract; the owner picks per run; no automatic fallback | ADR 0010 |
| Who uses it | One owner; everything merged is on; only real preconditions stop an action | ADR 0011 |
| Platforms | One connector per platform, behind one port | ADR 0015 (planned) |
| Drafting | Offline local sessions on factory-managed; publish through the connector | ADR 0014 (planned) |
| Customizations | Skills and plugins unpacked into each BYOC session's Copilot home; MCP calls through the factory gateway | ADRs 0016, 0017 (planned) |
| Own compute | A Rust runner, one iroh link, a container per session, tokens per lease | ADRs 0007–0009 |
| Durability | Persist first; external writes through the effect ledger; reconcile after a restart | ADR 0005 points 7–8; ADR 0018 (planned) |
| Live updates | Poll the platforms, write to the event log, push server-sent events | ADR 0005 point 6; ADR 0020 (planned) |

## 6. Building blocks

Diagram: [C2 Containers](diagrams/c2-containers.md)

| Container | Technology | Responsibility | Today |
|---|---|---|---|
| Portal | Svelte 5 SPA | Triage, drafts, runs, customizations, runners, settings | Read-only workbench on `main`; the control-room design is PR #20 |
| Factory server | Node 24, Fastify 5 | API and server-sent events, run engine, connectors, runtime adapters, stores, MCP gateway, runner endpoint | Identity, management, sync and read APIs built |
| Factory store | SQLite `factory.sqlite` | Connections, snapshots, drafts, runs, event log, effect ledger, customization stores | Migrations 001–010 |
| Vault | SQLite `credentials.sqlite`, AES-256-GCM | Grant tokens, MCP secrets | Built |
| Copilot runtime | Copilot CLI child started by the Node SDK, JSON-RPC over stdio | Factory-managed and drafting sessions | Used for the Copilot catalog and quota; local sessions planned |
| Task workspaces | Directories on the data volume | One checkout per factory-managed task | Planned (ADR 0013) |
| Local MCP servers | Separate low-privilege processes | stdio MCP servers behind the gateway, each with only its own secrets | Planned (ADR 0017) |
| Gateway | Rust `factory-gateway` | Accepts runner links and forwards them to the server on loopback | Planned (ADR 0008) |
| Runner | Rust `factory-runner` | Leases, capacity, containers, git, loadouts, MCP shim | Planned (ADR 0007) |
| Session containers | Docker or Podman | One BYOC session each: Copilot runtime, checkout, Copilot home | Planned (ADR 0007) |

Server modules on `main`, and the ones planned:

| Module | Owns | Status |
|---|---|---|
| `identity` | Sign-in, device flow, grants, Copilot accounts | Built |
| `management` | Setup, owner claim, settings, desktop sidecar | Built |
| `repositories` | GitHub and Azure DevOps reads, sync | Built, read-only; becomes the connectors (ADR 0015) |
| `tasks` | Single-session tasks | Built; replaced by runs |
| `persistence` | Migrations and stores | Built; migration naming changes in ADR 0021 |
| `http` | Routes | Built |
| `runs` | Run engine, effect ledger, scheduler | Planned (ADR 0018) |
| `runtimes/*` | The `github-managed`, `factory-managed` and `byoc` adapters | Planned (ADRs 0012, 0013, 0019) |
| `drafts` | Drafting sessions, drafts, publishing | Planned (ADR 0014) |
| `customizations` | Skills, plugins, MCP servers, loadouts | Planned (ADRs 0016, 0017) |
| `mcp-gateway` | MCP endpoint for BYOC sessions | Planned (ADR 0017) |
| `byoc` | Pairing, runner registry, leases, token broker | Planned (ADRs 0008, 0009, 0019) |
| `events` | Event log, server-sent events | Planned (ADR 0020) |

Planned module names are proposals; ADRs 0018 to 0021 fix them.

## 7. Runtime view

| Scenario | In short | Diagrams (planned) |
|---|---|---|
| Sign in and claim | Operator setup code, then device flow, then the owner's session; one grant per purpose | S1 |
| Connect and sync | The owner adds a repository; the connector reads work items and pull requests into snapshots; polling keeps them fresh | S2, S3 |
| Draft and publish | An offline local session helps write the text; **Create** publishes through the connector | S4, L4, M3 |
| GitHub-managed run | Copilot opens a draft PR holding the plan; the owner approves; `@copilot` implements on the same PR; Copilot code review and up to 2 fix rounds; the owner merges on GitHub | S5, L1, M2 |
| Factory-managed run | A workspace per task; one local session with file tools; the factory commits, pushes and opens the PR | S6, L2 |
| BYOC run | A lease to a paired runner; planner; owner approval; up to 3 implementers in containers with the loadout; the runner pushes; the factory opens a draft PR per piece; reviewer rounds | S7, S8, S9, L3, M4 |
| Talk to a run | Approve, answer and steer from "Needs you" | S10 |
| Stop and recover | Stop, crash and restart; the effect ledger and reconcile keep it safe | S11, M6 |
| Tokens | Issue, refresh, rotate, revoke | S12 |

## 8. Deployment view

| Mode | Shape | Notes |
|---|---|---|
| Hosted | A non-root, read-only-root image on Podman or Rancher Desktop, behind trusted HTTPS ingress to port 3000, with a `/data` volume | The factory-managed runtime and local MCP servers run inside this container |
| Desktop | Windows x64, per user: a Rust supervisor runs the Node server as a sidecar on 127.0.0.1 with a channel token; DPAPI holds the vault key | A Tauri window is planned |
| Local | `npm start` on 127.0.0.1:3000 | Development only (ADR 0005, point 9) |

Runner topologies (ADR 0008):

| Topology | Path | Status |
|---|---|---|
| Same host | Gateway on loopback | Phase 1. Gap: a runner on the host can't reach a loopback-only gateway inside the factory's container; ADR 0008's amendment closes it |
| Same network | Direct, with addresses from the pairing ticket | No phase yet; no discovery |
| Remote | Hole-punched when possible, otherwise through a self-hosted relay | Phase 2 |

Diagram D1 (planned) draws both tables.

## 9. Cross-cutting concepts

- **Identity and grants.** One GitHub App, with separate grants for sign-in, each connection, Copilot and each runner (ADR 0022, planned).
- **Secrets.** Only the vault holds long-lived secrets. MCP secrets never leave the factory: the gateway uses them, and no container sees them. This closes ADR 0009's accepted risk that MCP secrets enter the container (ADR 0017, planned).
- **Durable effects.** Reserve, perform, then confirm by the platform's reference; an uncertain result goes to `needs_recovery`, never to a blind retry. Built for tasks on `main` (PR #13); ADR 0018 generalizes it.
- **Events.** Persist first, then notify. Change notices and per-run activity with sequence ids, replayable with `Last-Event-ID`. Events carry no transcripts, prompts or tokens (ADR 0005; ADR 0020, planned).
- **Errors.** Problem responses with stable codes. `CAPABILITY_UNAVAILABLE` only for a failed precondition (ADR 0011).
- **Injection safety.** Text written by an agent is neutralized (`@mentions`, HTML comments, `&` references) before the factory posts it to a platform (PR #22 rulings; ADR 0023, planned).
- **Usage and cost.** Measured Copilot usage per session, shown as AI credits. No compute cost or budgets yet.

## 10. Decisions

Every decision is in the [ADR index](../adr/README.md). Accepted on 29 November 2026: 0000 (how we record), 0010 (three runtimes), 0011 (one owner, everything on). Accepted earlier: 0002–0004 (stack). Proposed and due for amendment: 0005 and 0007–0009. Due to be superseded: 0006. Superseded: 0001.

## 11. Risks and open questions

| Risk | Effect | Response |
|---|---|---|
| Local SDK sessions not yet proven in the factory image | Factory-managed runs and drafting are blocked | Spike before ADR 0013 is accepted |
| GitHub's agent tasks API is in public preview and accepts user tokens only | GitHub-managed may break when it changes | Keep it inside the adapter; contract tests; ADR 0012 |
| The cloud agent isn't available on repositories owned by managed user accounts | GitHub-managed unavailable there | The probe reports it; BYOC remains |
| On repositories that require approvals, the approval of the person who asked Copilot for the PR doesn't count | A one-person repository can't merge a GitHub-managed PR alone | Document it; ADR 0012 |
| Actions don't run on Copilot's pushes until someone approves them, unless the repository allows it | GitHub-managed PRs without checks | ADR 0012 decides who approves |
| Two SDKs (Node 1.0.34 and Rust 2.0.4) and a pinned CLI | Protocol skew | ADR 0024 |
| The MCP gateway routes tool traffic through the factory | With the factory offline, BYOC tools are unavailable; stdio servers run on the vault's host | ADR 0017: separate low-privilege processes with only their own secrets |
| Two migrations numbered 011 (PRs #21 and #22) | Conflicting schema v11 | ADR 0021: timestamped migrations |
| No CI in the repository | Agent PRs merge on self-reported evidence | ADR 0025 (Wave 4) |
| PR #22 is built on the superseded ADR 0001 | Its code doesn't match the new model | Parked; after Wave 2, salvage the effect ledger, run store and poller |

## 12. Existing diagram sets

Excalidraw overview art, kept for the record ([ADR 0000](../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md), rule 29):

| Folder | Content | Status |
|---|---|---|
| [`software-factory/`](software-factory/README.md) | Whole-factory C4 of the GitHub-only proof of concept (PR #19) | Overview art; ADRs 0010 and 0011 win where it differs |
| [`github-team-runs/`](github-team-runs/README.md) | Team runs (PR #17) | Superseded with ADR 0001 |
| [`skill-and-mcp-stores/`](skill-and-mcp-stores/README.md) | Skill and MCP server stores (PR #21) | To be superseded by ADRs 0016 and 0017 |
| [`byoc-runner/`](byoc-runner/README.md) | Runner, link, pairing, states, trust | Current; redrawn in Mermaid in Wave 2 |

The Mermaid diagrams are listed in the [diagram index](diagrams/README.md).

## 13. Glossary

See [GLOSSARY.md](../../GLOSSARY.md).

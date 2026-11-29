# Software Factory architecture

The entry point to the design: what the system is, how it is cut, and where each decision and diagram lives. Coding agents: read this page, then the [glossary](../../GLOSSARY.md), the [ADR index](../adr/README.md) and [AGENTS.md](../../AGENTS.md).

> Wave 2, 29 November 2026. ADRs 0012–0017 are *proposed*: they record what the owner settled and the defaults the owner accepted, and propose the rest for the owner's decision. Items marked *planned* point at records that later waves write; the ADR index reserves their numbers.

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
| Platforms: GitHub (github.com including EMU; GHE.com where the identity mode allows) and Azure DevOps Services. Not GitHub Enterprise Server | ADR 0010; [ADR 0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) (proposed) |

## 4. Context

Diagrams: [C1 System context](diagrams/c1-system-context.md) · [U1 Actors and use cases](diagrams/u1-actors-and-use-cases.md)

The owner uses the portal in a browser and, for BYOC, installs and pairs runners. The factory talks to GitHub (sign-in, REST, GraphQL, git, the Copilot cloud agent, Copilot code review), to Azure DevOps (REST, git), to GitHub's Copilot API (local sessions) and to the MCP servers the owner configures. A runner talks only to its factory (the runner link), to GitHub's Copilot API, to the platforms' git endpoints and to package registries. The team sees results on the platforms and never opens the portal.

## 5. Solution strategy

| Concern | Approach | Record |
|---|---|---|
| Where agents run | Three runtimes behind one contract; the owner picks per run; no automatic fallback | ADR 0010 |
| Who uses it | One owner; everything merged is on; only real preconditions stop an action | ADR 0011 |
| Platforms | One connector per platform, behind one connector port; Azure DevOps through Entra delegated sign-in | [ADR 0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) (proposed) |
| Drafting | Offline local sessions with no tools on factory-managed; drafts versioned in the factory; **Create** publishes through the connector and the effect ledger | [ADR 0014](../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) (proposed) |
| Customizations | Skills and plugins delivered as one pinned loadout plugin in each BYOC session's Copilot home; MCP tool calls through the runner's shim and the runner link to the factory MCP gateway | [ADR 0016](../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md), [ADR 0017](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) (proposed) |
| GitHub-managed runs | One draft PR from plan to review: plan commit, owner approval, `@copilot` implements, Copilot code review and `@copilot` fix passes | [ADR 0012](../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) (proposed) |
| Factory-managed runs | One local session with file tools in a task workspace; the factory checks the diff, commits, pushes and opens the PR | [ADR 0013](../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) (proposed) |
| Runtime contract | Capabilities, availability, lifecycle operations and normalized run events, shared by the three adapters | ADR 0010; [runtime contract spec](../superpowers/specs/2026-11-29-runtime-contract-design.md) |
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
| Task workspaces | Directories on the data volume | One shallow checkout per factory-managed run | Planned ([ADR 0013](../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md), proposed) |
| Local MCP servers | Separate low-privilege processes | stdio MCP servers behind the gateway, each with only its own secrets | Planned ([ADR 0017](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md), proposed) |
| Gateway | Rust `factory-gateway` | Accepts runner links and forwards them to the server on loopback | Planned (ADR 0008) |
| Runner | Rust `factory-runner` | Leases, capacity, containers, git, loadouts, MCP shim ([C3b](diagrams/c3b-runner-components.md)) | Planned (ADR 0007) |
| Session containers | Docker or Podman | One BYOC session each: Copilot runtime, checkout, Copilot home | Planned (ADR 0007) |

Server modules on `main`, and the ones planned:

| Module | Owns | Status |
|---|---|---|
| `identity` | Sign-in, device flow, grants, Copilot accounts | Built |
| `management` | Setup, owner claim, settings, desktop sidecar | Built |
| `repositories` | GitHub and Azure DevOps reads, sync | Built, read-only; becomes the read half of `connectors` ([ADR 0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)) |
| `tasks` | Single-session tasks | Built; replaced by runs |
| `persistence` | Migrations and stores | Built; migration naming changes in ADR 0021 |
| `http` | Routes | Built |
| `runs` | Run engine, effect ledger, scheduler | Planned (ADR 0018) |
| `connectors` | The connector port; the GitHub and Azure DevOps connectors | Planned ([ADR 0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)) |
| `runtimes/*` | The `github-managed`, `factory-managed` and `byoc` adapters behind the runtime contract | Planned ([ADR 0012](../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md), [ADR 0013](../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md), ADR 0019) |
| `drafts` | Drafting sessions, drafts, publishing | Planned ([ADR 0014](../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md)) |
| `customizations` | Skills, plugins, MCP servers, loadouts | Planned ([ADR 0016](../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md)). PR #23 builds the skill and MCP server stores as `src/server/capabilities/`; Wave 2 proposes the name `customizations`, because *capabilities* means runtime capabilities (ADR 0010) |
| `mcp-gateway` | Tool calls from BYOC sessions; remote and local MCP servers | Planned ([ADR 0017](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)) |
| `byoc` | Pairing, runner registry, leases, token broker | Planned (ADRs 0008, 0009, 0019) |
| `events` | Event log, server-sent events | Planned (ADR 0020) |

Planned module names are proposals; ADRs 0018 to 0021 fix them.

## 7. Runtime view

| Scenario | In short | Diagrams |
|---|---|---|
| Sign in and claim | Operator setup code, then device flow, then the owner's session; one grant per purpose | S1 |
| Connect and sync | The owner adds a repository; the connector reads work items and pull requests into snapshots; polling keeps them fresh | S2, S3 |
| Draft and publish | An offline local session helps write the text; **Create** publishes through the connector | [S4](diagrams/s4-draft-and-publish-a-work-item.md), [L4](diagrams/l4-draft-to-published-work-item.md), [M3](diagrams/m3-draft-states.md) |
| GitHub-managed run | Copilot opens a draft PR holding the plan; the owner approves; `@copilot` implements on the same PR; Copilot code review and up to 2 fix rounds; the owner merges on GitHub | [S5](diagrams/s5-github-managed-run.md), [L1](diagrams/l1-issue-to-pr-github-managed.md), [M2](diagrams/m2-github-agent-task-states.md) |
| Factory-managed run | A workspace per run; one local session with file tools; the factory checks the diff, commits, pushes and opens the PR | [S6](diagrams/s6-factory-managed-run.md), [L2](diagrams/l2-issue-to-pr-factory-managed.md) |
| BYOC run | Pairing, then a lease to a paired runner; planner; owner approval; implementers in containers with the pinned loadout, as runner room and the account limit allow (default 3); MCP tools through the gateway; the runner pushes; the factory opens a draft PR per piece; reviewer rounds | [S7](diagrams/s7-pair-a-runner.md), S8 (planned), [S9](diagrams/s9-mcp-tool-call.md), L3 (planned), [M4](diagrams/m4-runner-and-lease-states.md) |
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
| Same host | Gateway on loopback | Phase 1. When the factory runs in a container on that host, the gateway's QUIC/UDP port is published on host loopback and the pairing ticket carries `127.0.0.1:<port>` (ADR 0008's proposed amendment) |
| Same network | Direct, with addresses from the pairing ticket | No phase yet; no discovery |
| Remote | Hole-punched when possible, otherwise through a self-hosted relay | Phase 2 |

[D1 Deployment and runner topologies](diagrams/d1-deployment-and-runner-topologies.md) draws both tables; [S7 Pair a runner](diagrams/s7-pair-a-runner.md) shows pairing on each topology.

## 9. Cross-cutting concepts

- **Identity and grants.** One GitHub App, with separate grants for sign-in, each connection, Copilot and each runner. Azure DevOps uses Entra delegated sign-in, one grant per organization ([ADR 0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md), proposed). ADR 0022 (planned) settles identity as a whole.
- **Secrets.** Only the vault holds long-lived secrets. MCP secrets never leave the factory: the gateway uses them, and no container sees them. This closes ADR 0009's accepted risk that MCP secrets enter the container ([ADR 0017](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md), proposed).
- **Durable effects.** Reserve, perform, then confirm by the platform's reference; an uncertain result goes to `needs_recovery`, never to a blind retry. Built for tasks on `main` (PR #13); ADR 0018 generalizes it.
- **Events.** Persist first, then notify. Change notices and per-run activity with sequence ids, replayable with `Last-Event-ID`. Events carry no transcripts, prompts or tokens (ADR 0005; ADR 0020, planned).
- **Errors.** Problem responses with stable codes. `CAPABILITY_UNAVAILABLE` only for a failed precondition (ADR 0011).
- **Injection safety.** Text written by an agent is neutralized (`@mentions`, HTML comments, `&` references) before the factory posts it to a platform (PR #22 rulings; ADR 0023, planned).
- **Usage and cost.** Measured Copilot usage per session, shown as AI credits. No compute cost or budgets yet.

## 10. Decisions

Every decision is in the [ADR index](../adr/README.md). Accepted on 29 November 2026: 0000 (how we record), 0010 (three runtimes), 0011 (one owner, everything on). Accepted earlier: 0002–0004 (stack). Proposed on 29 November 2026: 0012 (GitHub-managed), 0013 (factory-managed), 0014 (drafting), 0015 (connectors and Azure DevOps), 0016 (plugins and loadouts), 0017 (factory MCP gateway), with proposed amendments to 0007–0009. Proposed earlier and due for amendment: 0005. Due to be superseded by 0016 and 0017: 0006. Superseded: 0001.

## 11. Risks and open questions

| Risk | Effect | Response |
|---|---|---|
| Local SDK sessions not yet proven in the factory image | Factory-managed runs and drafting are blocked | Spike before ADRs 0013 and 0014 are accepted |
| GitHub's agent tasks API is in public preview and accepts user tokens only | GitHub-managed may break when it changes | Keep it inside the adapter; contract tests; ADR 0012 |
| The cloud agent isn't available on repositories owned by managed user accounts | GitHub-managed unavailable there | The probe reports it; BYOC remains |
| On repositories that require approvals, the approval of the person who asked Copilot for the PR doesn't count | A one-person repository can't merge a GitHub-managed PR alone | Recorded as a consequence in ADR 0012; someone other than the owner approves |
| Actions don't run on Copilot's pushes until someone approves them, unless the repository allows it | GitHub-managed PRs without checks | ADR 0012 (proposed): the factory approves held runs within the run, except when the PR changes workflows, which becomes a Needs you item |
| Two SDKs (Node 1.0.34 and Rust 2.0.4) and a pinned CLI | Protocol skew | ADR 0024 |
| The MCP gateway routes tool traffic through the factory | With the factory offline, BYOC tools are unavailable; stdio servers run on the vault's host | ADR 0017 (proposed): calls fail fast and the session continues; local servers are separate low-privilege processes with only their own secrets; OS-level isolation in ADR 0023 |
| Stopping a GitHub-managed task may not be possible through GitHub's API | Copilot can keep working after the owner stops a run | ADR 0012 (proposed): the factory stops its own actions at once; a spike decides between cancelling through the API and linking the owner to GitHub |
| Azure DevOps access tokens can't be revoked before they expire and carry the owner's full Azure DevOps access | A leaked push token works for about an hour | ADR 0015 (proposed): issued per push for a live lease, used only on the runner host, never in a container; push guard |
| Plugins come from uploads or Git URLs and become instructions, skills and agents in BYOC sessions | A malicious or changed plugin steers agents | ADR 0016 (proposed): commits pinned, versions content-hashed, every update reviewed as a diff by the owner; hooks and language servers not used |
| Two migrations numbered 011 (PRs #21 and #22) | Conflicting schema v11 | ADR 0021: timestamped migrations |
| No CI in the repository | Agent PRs merge on self-reported evidence | ADR 0025 (Wave 4) |
| PR #22 is built on the superseded ADR 0001 | Its code doesn't match the new model | Parked; after Wave 2, salvage the effect ledger, run store and poller |

## 12. Existing diagram sets

Excalidraw overview art, kept for the record ([ADR 0000](../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md), rule 29):

| Folder | Content | Status |
|---|---|---|
| [`software-factory/`](software-factory/README.md) | Whole-factory C4 of the GitHub-only proof of concept (PR #19) | Overview art; ADRs 0010 and 0011 win where it differs |
| [`github-team-runs/`](github-team-runs/README.md) | Team runs (PR #17) | Superseded with ADR 0001 |
| [`skill-and-mcp-stores/`](skill-and-mcp-stores/README.md) | Skill and MCP server stores (PR #21) | To be superseded by ADRs 0016 and 0017 (proposed) |
| [`byoc-runner/`](byoc-runner/README.md) | Runner, link, pairing, states, trust | Overview art; redrawn in Mermaid in Wave 2 as [C3b](diagrams/c3b-runner-components.md), [D1](diagrams/d1-deployment-and-runner-topologies.md), [S7](diagrams/s7-pair-a-runner.md) and [M4](diagrams/m4-runner-and-lease-states.md), which win where they differ |

The Mermaid diagrams are listed in the [diagram index](diagrams/README.md).

## 13. Glossary

See [GLOSSARY.md](../../GLOSSARY.md).

# BYOC Runner and Software Factory Runtime Integration

**Date:** 2026-12-13  
**Status:** Draft (pending owner approval)  
**Relates to:** [BYOC runner design](2026-11-29-byoc-runner-design.md), [BYOC runs and dispatch](2026-11-29-byoc-runs-and-dispatch-design.md), [Factory MCP gateway](2026-11-29-factory-mcp-gateway-design.md), [Plugins and loadouts](2026-11-29-plugins-and-loadouts-design.md), [Factory BYOC pairing and gateway](2026-12-10-factory-byoc-pairing-and-gateway-design.md), [Factory-managed runtime parity](2026-12-10-factory-managed-runtime-parity-design.md), [Factory-managed hardening and console](2026-12-12-factory-managed-hardening-and-console-design.md), [ADRs 0005, 0007–0011, 0016–0024, 0027–0028, 0030](../../adr/README.md)

---

## 1. Intent and the Why

Software Factory already has a working, live-tested BYOC pairing and transport layer: Fastify spawns `factory-gateway` (`src-byoc/gateway`) over private stdio NDJSON pipes, issues `sf-pair-1.<base64url>` pairing tickets, binds runner Ed25519 keys over `factory-link` (`iroh 1.5.0` QUIC), completes per-runner GitHub Copilot device-flow grants (`needs_copilot` → `paired`), and exchanges `hello`/`welcome`, 30-second `heartbeat`, `pairing.updated`, and `runner.unpaired` frames. Separately, `src-byoc/runner` already contains proven library modules for hardened Docker/Podman/Rancher session containers (`engine.rs`, `image.rs`), safe host git clone/push (`git.rs`), Rust `copilot-sdk =2.0.4` session control (`session/adapter.rs`), tool gating (`gate.rs`, `policy.rs`), and built-in factory tools (`factory_tools.rs`).

Today those two halves are disconnected:
1. Both wire-protocol implementations (`src/server/byoc/protocol.ts` and `src-byoc/runner/src/protocol.rs`) stop at the 6 pairing/heartbeat messages and reject everything else with `Method not found`.
2. `factory-runner run` (`daemon.rs` / `link_client.rs`) never invokes `engine`, `image`, `git`, `session/adapter`, `gate`, `factory_tools`, or `token`.
3. `src/server/runs/` only recognizes `github_managed` and `factory_managed` work modes; there is no `byoc` runtime, lease store, scheduler, token broker, loadout delivery, or `ask_owner` flow.
4. `src-byoc/runner/src/session/adapter.rs` still passes MCP server configs and secrets directly into containers, contradicting ADR 0017's settled requirement that MCP calls route through a Factory MCP gateway so secrets never leave the vault.

**Why now:** The owner wants to run Software Factory on one machine, install and pair `factory-runner` on another machine over the internet via iroh hole-punching (with relay fallback), select `BYOC` as a run mode in Software Factory, and have the remote runner execute real containerized Copilot SDK sessions—with pinned skills, plugins, and remote MCP tools—on Software Factory's behalf.

### Done-when criteria

The integration is complete when:
1. **Remote connectivity works over the wire:** A `factory-runner` paired against a Software Factory instance with relay enabled (`n0` or self-hosted `url`) connects across networks, upgrades to `direct` via iroh hole-punching when NAT permits (or stays on `relay` otherwise), receives `gateway.relay_updated` if the Factory relay setting changes while online, and passes an automated cross-endpoint relay test in CI.
2. **End-to-end BYOC run executes remotely:** Starting a `byoc` run on a GitHub issue in the portal dispatches a planner lease over iroh to the paired runner, which fetches the pinned loadout (skills + full ADR 0016 plugins with `skills/`/`agents/`/`rules/` + MCP tool manifest), clones the repo via `gitoxide`, starts a hardened session container, drives Rust `copilot-sdk =2.0.4`, streams redacted live console events into the portal's Session Console, writes `docs/plans/issue-<num>/{adr,plan}.md` under scoped write permissions, pushes commits via `git.rs`, opens/updates the single draft PR, pauses for owner approval, then runs sequential piece implement/review/fix (and conflict resolution if needed) passes on the remote runner until `ready_for_review`.
3. **MCP tools work through the Factory MCP gateway (ADR 0017):** A BYOC session invokes a pinned remote HTTPS MCP tool via the runner's SDK MCP shim → `tool.call` → `src/server/mcp-gateway/` (with vault secrets resolved only on the Factory host), receives its result, rejects unpinned or schema-drifted tools (`TOOL_CHANGED`), records metadata-only audit events, and returns `SANDBOX_UNAVAILABLE` for local stdio MCP servers.
4. **Questions, tokens, and recovery hold:** An agent calling `ask_owner` (or runtime `ask_user`) surfaces a question in the portal Run View and receives the owner's answer over `question.answer`. Copilot and git tokens are issued on demand for active leases only, refreshed before expiry with live `token.rotated` delivery, and rotated when work ends or the run stops. Transient link drops readopt live sessions without duplicating pushes/PRs or losing acknowledged events, and daemon restarts cleanly reap orphaned containers.
5. **Quality gates pass:** `npm run check`, `npm run coverage` (95% server & UI thresholds), `bash scripts/test-byoc.sh` (`cargo fmt --check`, `cargo clippy -D warnings`, `cargo test --locked`), and live cross-binary E2E tests (`factory-gateway` ↔ `factory-runner`) are green, with secret-hygiene tests confirming zero tokens, MCP secrets, or raw credentials in logs, SQLite, events, or container filesystems, and zero prompts/transcripts/tool payloads in `run_activity`, logs, or `byoc_tool_audit`.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals

- **Single-PR BYOC runtime parity (owner's decision):** `byoc` runs execute the same single-branch / single-PR lifecycle as `factory_managed` (plan → approval → sequential piece implement → review → fix → conflict resolution → `ready_for_review`), while allowing multiple runs on different issues to execute in parallel across runner capacity up to `account_session_limit`.
- **Clean lease-based runner-link protocol:** Extend JSON-RPC 2.0 over `factory-link` (`PROTOCOL_VERSION = 1`, capability-negotiated via `hello`/`welcome`) with durable leases, epochs, gapless event sequences, and chunked content-addressed blobs—so the wire protocol is already ready for future ADR 0019 multi-PR swarm runs without redesign.
- **Containerized sessions owned by the runner (ADR 0007):** Wire the existing `engine.rs`, `image.rs`, `git.rs`, `session/adapter.rs`, `gate.rs`, `policy.rs`, and `factory_tools.rs` into `factory-runner run`.
- **Factory MCP gateway for remote HTTPS MCP servers (ADR 0017):** Replace container-side MCP execution in `session/adapter.rs` with the runner's SDK MCP shim forwarding `<server>__<tool>` calls over `tool.call` to `src/server/mcp-gateway/`.
- **Full ADR 0016 pinned skills and plugins (owner's decision):** Add `default_loadout_plugins` selection in `LoadoutStore` and Settings UI; resolve and pin skills, plugin `skills/`/`agents/`/`rules/` (excluding hooks and LSPs), and remote MCP tool schemas when a BYOC run starts; deliver non-secret loadout files by SHA-256 hash to the runner's `/loadout` mount and register them with `copilot-sdk =2.0.4`.
- **Scoped file writes for Planner and Reviewer (owner's decision):** Keep `factory_managed`'s file-based plan (`docs/plans/issue-<num>/{adr,plan}.md`) and review (`docs/plans/issue-<num>/reviews/piece-<id>-round-<n>.md`) workflow by relaxing `policy.rs` strictly to allow Planner and Reviewer file writes only inside `/workspace/docs/plans/issue-<num>/` (still blocking shell execution and all writes outside that directory, re-verified on push via GitHub compare API).
- **Live portal observability and runner ergonomics (owner's decision on console detail):** Pipe redacted, bounded (`<= 4 KB`, 7-day retention) session console excerpts into the existing `ConsoleEventBus` / `run_local_session_events` (matching `factory_managed` so `SessionConsole.svelte` works identically, while keeping `run_activity`, logs, and `byoc_tool_audit` strictly metadata-only), surface `ask_owner` questions in the Run View, let the owner choose `byoc` and pick a runner (defaulting to the default runner) at launch, and expose live running/parked session counts and relay diagnostics in **Settings › Runners**.

### Non-Goals

- **Multi-PR parallel swarm within a single issue** (sub-issue filing, `blocked_by` dependencies, parallel per-piece PRs, `waiting_for_merge` from ADR 0019). Deferred to a follow-up slice; this design builds the lease, scheduler, and protocol foundation it will reuse.
- **Local stdio MCP server execution on the Factory host.** Per ADR 0017 rule 11, local stdio servers MUST NOT merge until the ADR 0023 OS-sandbox proof passes. Until then, the MCP gateway returns `SANDBOX_UNAVAILABLE` for local stdio servers and rejects selecting them in BYOC run loadouts with an explicit precondition problem.
- **Azure DevOps BYOC runs** (ADR 0015 / connectors slice). Runs remain GitHub-only for now; the runner's git layer stays generic HTTPS.
- **Visual evidence screenshots for `byoc` runs in v1 *(designer's call)*.** The runner session image has no browser/Playwright layer and Factory holds no local checkout for BYOC runs, so `visualEvidenceEnabled` is forced `false` for `byoc` runs in v1 (frontend PRs are not held in `VISUAL_EVIDENCE_INVALID`).
- **Live session parking/resume across container or daemon restarts.** In v1, each run pass (plan, implement piece, review piece, fix piece, resolve conflicts) is its own lease/session on the shared run branch; a container stays alive while waiting up to 10 minutes for an `ask_owner` answer, after which the session ends cleanly. *(Designer's call: keeps v1 recovery simple and avoids needing Proof 4's cross-container Copilot-home replay or persisting `connection_token` on disk; `parkedSessions` stays `0` until parking is added.)*
- **Runner auto-update, published GitHub Release automation, or provisioning an Azure `iroh-relay` VM.**

### Anti-Goals

- **MCP secrets or GitHub refresh tokens ever leaving the Factory vault** or entering the runner's memory, disk, or container environment.
- **Repository code or `git` running on the Factory host for a BYOC run.** The Factory inspects pushed commits, diffs, and plan/review documents solely through the GitHub API.
- **Feature flags, preview toggles, or automatic fallback** between `byoc`, `factory_managed`, and `github_managed` (ADR 0010, ADR 0011). Unavailability must come strictly from failed preconditions (e.g., no online paired runner, inactive Copilot grant, container engine unavailable, unready loadout).
- **Secrets or tokens anywhere outside the vault, or prompts/transcripts/tool arguments/results in `run_activity`, logs, or `byoc_tool_audit`** (ADR 0005, ADR 0020, ADR 0023). Only redacted, bounded (`<= 4 KB`, 7-day retention) console excerpts enter `run_local_session_events` for `SessionConsole.svelte`, matching `factory_managed` (ADR 0030).
- **Orphaned containers or duplicate pushes/PRs** after runner crash, Factory restart, or unpair.

---

## 3. Constraints and ADR Alignment

- **Stack & zero unnecessary dependencies (ADRs 0002–0004, 0024):** Svelte 5 SPA, Node 24.22.3 + Fastify 5.12.8, `better-sqlite3` + separate encrypted vault, TypeBox wire schemas; Rust edition 2024 (`1.95.0`), exact `=x.y.z` pins, `unsafe_code = "forbid"`, `cargo ... --locked`. **No new npm packages or Cargo crates** are required (`src-byoc/runner` already has `tokio`, `serde`, `serde_json`, `sha2`, `hex`, `uuid`, `zeroize`, `bollard`, `gix`, `copilot-sdk`, `factory-link`; local runner lease/outbox persistence uses existing atomic JSON files via `atomic.rs` rather than adding `rusqlite`).
- **ADR 0007 (containers on Rust runner):** Preserved. Every BYOC session runs inside a hardened container (`ghcr.io/github/copilot-cli:1.0.117` recipe in `src-byoc/runner/src/image/Containerfile`) managed via `bollard`.
- **ADR 0008 + ADR 0028 (iroh link + stdio gateway):** Preserved. All new RPCs flow over the existing single bidirectional QUIC stream per runner and `factory-gateway` stdin/stdout NDJSON pipes without changing `factory-gateway`.
- **ADR 0009 + ADR 0022 (short-lived on-demand tokens & rotation):** Preserved. Per-runner Copilot tokens come from `runner_copilot_grants`; git tokens come from the owner's repository connection grant. Neither is persisted by the runner.
- **ADR 0010 (three runtimes behind one contract):** Preserved. `byoc` becomes the third runtime alongside `github_managed` and `factory_managed`, with no automatic fallback.
- **ADR 0016 (pinned loadouts):** Preserved. Skills and plugins are pinned at run start by content hash; hooks and language servers are not delivered.
- **ADR 0017 (Factory MCP gateway):** Preserved and implemented for remote HTTPS MCP servers; `ask_requester` is renamed to `ask_owner` in `src-byoc/runner/src/factory_tools.rs` and `src/server/capabilities/builtins.ts` per ADR 0017 rule 7. Local stdio servers return `SANDBOX_UNAVAILABLE` per rule 11.
- **ADR 0018 (run engine & effect ledger):** Preserved. All run state transitions and external GitHub writes (PR create/update, push confirmation, comments, merge) go through `run_effects` and `RunStore` transactions.
- **Proposed amendment to ADR 0019 (BYOC runs and dispatch):** Add an amendment noting that v1 BYOC runs execute the single-branch / single-PR lifecycle (parity with `factory_managed`, sequential pieces per run, parallel runs across issues within runner capacity and `account_session_limit`), while keeping the lease/epoch/scheduler contract ready for multi-PR swarm runs in a later slice.
- **ADR 0021 (table ownership & migrations):** Forward-only timestamped migrations (`v41+`, `YYYYMMDDHHMMSS-<module>-<slug>.sql`), each table written exclusively by its owning module, registered in `src/server/persistence/migrations.ts` and `.containerignore`.

---

## 4. Approaches Considered

| Approach | Shape | Trade-offs | Outcome |
| --- | --- | --- | --- |
| **1. Lease-based BYOC Runtime + Factory MCP Gateway** | Extend runner-link JSON-RPC with lease/loadout/token/event/tool/question/git RPCs; add `SessionManager` in `src-byoc/runner/` wiring existing container/git/SDK modules + SDK MCP shim; add Factory token broker, lease scheduler, `src/server/runs/byoc/` (single-PR parity, validating pushes via GitHub API), and `src/server/mcp-gateway/` (remote HTTPS MCP). | **For:** Honors all ADRs (MCP secrets never leave vault; zero repo code on Factory); durable across remote NAT/relay drops & restarts; foundation directly supports multi-PR swarm later.<br>**Against:** Larger initial build than a direct RPC proxy. | **Selected by owner** |
| **2. Remote RPC Proxy behind `factory_managed` ports** | Implement remote `GitWorkspacePort` (12 git RPCs) and `LocalSessionSupervisor` over iroh, reusing `src/server/runs/factory-managed/*` unchanged. | **For:** Maximum immediate code reuse.<br>**Against:** Chatty host-filesystem RPCs over WAN/relay, brittle across disconnects/restarts, contradicts ADR 0008, dead-end for swarm/parking. | Rejected |
| **3. Lease-based BYOC Runtime + Runner-Side MCP** | Same lease protocol and `src/server/runs/byoc/` as Approach 1, but pass `McpServerSpec` + per-session MCP secrets into the runner container via existing `session/adapter.rs`. | **For:** Supports local stdio + remote HTTP MCP immediately without `src/server/mcp-gateway/`.<br>**Against:** Reverses settled ADR 0017; MCP secrets enter container processes readable by a prompt-injected agent. | Rejected |

---

## 5. Architecture Overview

```mermaid
flowchart TB
  subgraph Portal["Owner Browser (Zone 1)"]
    Launch["RunLaunch / CustomRunDialog<br/>workMode: byoc · runner picker"]
    RunUI["RunDetailPage<br/>SessionConsole · ask_owner prompt"]
    RunnersUI["Settings › Runners<br/>Relay · Pairing · Live Sessions"]
  end

  subgraph Factory["Software Factory — Node 24 + Fastify 5 (Zone 2)"]
    RunsByoc["src/server/runs/byoc/<br/>Single-PR Phases · GitHub API Validator"]
    ByocMod["src/server/byoc/<br/>Leases · Scheduler · Token Broker<br/>Loadout Delivery · Questions · JSON-RPC"]
    McpGw["src/server/mcp-gateway/<br/>Authz · Schema Hash Check · Limits<br/>Remote HTTPS MCP (network-guard)"]
    Caps["src/server/capabilities/<br/>Skills · Plugins · MCP Servers · Loadouts"]
    ConsoleBus["ConsoleEventBus + RunStore<br/>run_local_session_events · cost checkpoints"]
    Sup["GatewaySupervisor<br/>stdio NDJSON"]
    DB[("factory.sqlite")]
    Vault[("credentials.sqlite (Zone 3)<br/>runner Copilot grants · repo grants · MCP secrets")]
  end

  subgraph Gateway["factory-gateway — Rust Child (Zone 2b)"]
    GwLink["factory-link (iroh 1.5.0 QUIC)"]
  end

  subgraph Remote["Remote Machine — factory-runner (Zone 7)"]
    LinkW["LinkWorker<br/>JSON-RPC 2.0 · Outbox · Reconnect"]
    SessMgr["SessionManager<br/>Leases · Loadout Cache · Git · Restart Readoption"]
    Adapter["session/adapter.rs<br/>Rust copilot-sdk 2.0.4 · Built-in + MCP Shim Tools"]
    Engine["engine.rs / image.rs<br/>bollard (Docker / Podman / Rancher)"]
    GitMod["git.rs<br/>gitoxide clone · isolated host git push"]
    Ctr["Hardened Session Container<br/>copilot-cli 1.0.117 · /workspace (rw) · /loadout (ro)"]
  end

  Portal <--> Factory
  RunsByoc <--> ByocMod
  RunsByoc --> ConsoleBus
  ByocMod --> McpGw
  ByocMod --> Caps
  ByocMod --> ConsoleBus
  ByocMod --> DB
  ByocMod --> Vault
  McpGw --> Vault
  ByocMod <--> Sup
  Sup <--> GwLink
  GwLink <-->|"iroh QUIC (direct / hole-punched / relay)"| LinkW
  LinkW <--> SessMgr
  SessMgr --> Adapter
  SessMgr --> Engine
  SessMgr --> GitMod
  Engine --> Ctr
  Adapter <-->|"127.0.0.1 TCP + conn token"| Ctr
```

### Module ownership (ADR 0021)

| Module | Tables owned (sole writer) |
| --- | --- |
| `src/server/byoc/` | `byoc_settings`, `runners`, `runner_pairings`, `runner_copilot_flows`, `runner_artifact_publications`, `runner_artifact_snapshots`, `byoc_leases`, `byoc_questions`, `byoc_tool_audit` |
| `src/server/identity/` | `runner_copilot_grants` (extended with token read/refresh/rotate port) |
| `src/server/capabilities/` | `run_loadouts`, `run_loadout_items`, `run_loadout_blobs` (pinned per-run loadouts resolved from existing skill/plugin/MCP stores) |
| `src/server/runs/` | `runs` (adds `'byoc'` work mode + `runner_id`), `run_sessions`, `run_local_turns`, `run_local_session_events`, `run_effects`, `run_cost_checkpoints`, `run_activity`, etc. |

---

## 6. Detailed Design

### 6.1 Remote iroh Connectivity, Hole-Punching, and Relay Migration

The existing `factory-link` crate (`iroh 1.5.0`, `presets::Minimal`, `direct_paths: true`, `RelayMode::{Disabled, Default, Custom}`) already performs iroh's QUIC Address Discovery (QAD) and `CallMeMaybe` UDP hole-punching whenever a relay is configured (`relayMode: 'n0' | 'url'`). Three targeted improvements make cross-machine setup reliable:

1. **Clear remote-setup guidance in Settings › Runners:** When `relayMode === 'none'`, **Settings › Runners** explicitly indicates that the gateway is bound to loopback (`127.0.0.1`) for same-machine runners only, and prompts the owner to switch to `n0` (dev relay) or `url` (self-hosted `iroh-relay`) before pairing a remote machine.
2. **Live relay-change propagation (`welcome.gatewayAddr` & `gateway.relay_updated`):**
   - On every `hello` / `welcome` handshake, Factory includes the gateway's current canonical `gatewayAddr: { id, direct, relay }` in `welcome`. Whenever `welcome.gatewayAddr` differs from `pairing.gateway`, `LinkWorker` atomically updates `pairing.json` under `pairing.lock` so future reconnects use the current relay URL and direct addresses.
   - When the owner switches relay mode to an explicit `url` (or `none`) in `PATCH /api/settings/byoc`, Factory sends a best-effort `gateway.relay_updated { relay: string | null }` notification to all currently connected runners before restarting `factory-gateway`, so connected runners immediately persist the new relay URL and reconnect cleanly after the restart. *(Designer's call: if a runner is offline when the relay URL itself changes, re-pairing or updating `pairing.json` is still required, which the UI warns about on relay change.)*
3. **Over-the-wire relay/hole-punch verification:** Add an automated Rust integration test in `src-byoc/link` / `src-byoc/gateway` (using an in-process `iroh-relay` test server or loopback-isolated dual endpoints with `direct_paths: false` for relay-only and `direct_paths: true` for upgrade verification) proving `factory-gateway` ↔ `factory-runner` connects, authenticates, and exchanges session RPCs through a relay without relying on external internet flakiness in unit CI, plus an opt-in live `n0` smoke check script in `scripts/prove-byoc.sh`.

---

### 6.2 Runner-Link JSON-RPC 2.0 Wire Protocol

Protocol version remains `1` (`PROTOCOL_VERSION = 1`). Backward compatibility with existing pairing/heartbeat tests is preserved via capability negotiation in `hello` / `welcome`:

- Runner `hello` adds optional fields:
  - `capabilities?: string[]` — v1 runtime runners advertise `["sessions.v1", "mcp.shim.v1"]`.
  - `engineAvailable?: boolean` — live probe result (whether Docker/Podman/Rancher answered and image/limits are usable; refreshed on `hello` and `heartbeat`).
  - `heldSessions?: Array<{ leaseId: string; epoch: number; sessionId: string; state: string; lastAckedSeq: number }>` — active/recovering leases held by the runner on reconnect.
- Factory `welcome` adds optional fields:
  - `capabilities?: string[]` — `["sessions.v1", "mcp.shim.v1"]`.
  - `gatewayAddr?: LinkAddr` — current gateway address for `pairing.json` refresh.
- Runner `heartbeat` already accepts `capacity`, `runningSessions`, `parkedSessions`, `path` on the server; extend both sides with optional `engineAvailable?: boolean`.

All frames remain newline-delimited JSON-RPC 2.0, hard-capped at **1 MiB** (`MAX_FRAME_BYTES`). Any request carrying a stale or unknown lease/epoch returns JSON-RPC error `-32010` with `data: { code: "LEASE_NOT_CURRENT", detail: "LAPSED" | "REVOKED" | "MOVED" | "EPOCH_STALE" }`.

#### New RPC methods

| Direction | Method | Kind | Params (summary) | Result (summary) |
| --- | --- | --- | --- | --- |
| Factory → Runner | `lease.offer` | Request | `{ leaseId, epoch, runId, sessionId, role, passKind, repoUrl, defaultBranch, branchName, baseSha, expectedHeadSha, headMustExist, allowedWritePrefixes?: string[], model, reasoningEffort, instructions, prompt, loadoutDigest, author: { name, email }, commitMessage, pushBranch: boolean, timeoutSecs }` | `{ accepted: true }` or `{ accepted: false, reason }` *(runner may also reply with `lease.accept` / `lease.decline` — see note below)* |
| Factory → Runner | `lease.revoke` | Request | `{ leaseId, epoch, reason }` | `{ ok: true }` |
| Factory → Runner | `question.answer` | Request | `{ leaseId, epoch, sessionId, questionId, answer }` | `{ ok: true }` |
| Factory → Runner | `token.rotated` | Notification | `{ kind: "copilot" }` | — |
| Factory → Runner | `gateway.relay_updated` | Notification | `{ relay: string \| null }` | — |
| Runner → Factory | `loadout.get` | Request | `{ leaseId, epoch, loadoutDigest }` | `{ digest, manifest }` *(skills/plugin file list `{ path, sha256, size, mode }` + pinned MCP tool definitions `{ name, description, inputSchema, schemaHash }` + built-in tool pins; **zero secrets**)* |
| Runner → Factory | `blob.get` | Request | `{ leaseId, epoch, sha256, offset, length }` *(max 256 KiB chunk)* | `{ dataBase64, totalSize, eof }` |
| Runner → Factory | `token.get` | Request | `{ leaseId, epoch, sessionId, kind: "copilot" \| "repository", purpose?: "initial" \| "refresh" \| "clone" \| "push", branch?: string, headSha?: string }` | `{ token, expiresInSecs }` |
| Runner → Factory | `session.state` | Request | `{ leaseId, epoch, sessionId, state, headSha?, baseSha?, resultSha?, errorCode?, errorCategory?, errorNote?, exitCode? }` | `{ ok: true }` |
| Runner → Factory | `session.events` | Request | `{ leaseId, epoch, sessionId, events: Array<{ seq, kind, payload, occurredAt }> }` | `{ ackedSeq }` |
| Runner → Factory | `usage.report` | Request | `{ leaseId, epoch, sessionId, aiCredits?, premiumRequests?, source: "sdk" }` | `{ ok: true }` |
| Runner → Factory | `tool.call` | Request | `{ leaseId, epoch, sessionId, callId, tool, arguments }` | `{ callId, outcome: "ok" \| "tool_error" \| "refused" \| "failed", code?, message?, content?, structuredContent?, resultBlob? }` |
| Runner → Factory | `question.ask` | Request | `{ leaseId, epoch, sessionId, questionId, question, choices? }` | `{ ok: true }` |
| Runner → Factory | `git.pushed` | Request | `{ leaseId, epoch, sessionId, branch, baseSha, headSha, changedFiles: Array<{ path, status }> }` | `{ ok: true }` |

*Designer's call on `lease.offer` acknowledgement:* Making `lease.offer` a standard JSON-RPC request whose response is `{ accepted: true }` or `{ accepted: false, reason }` (instead of two separate fire-and-forget messages `lease.offer` + `lease.accept`/`lease.decline`) eliminates request/response correlation bugs while keeping the exact accept/decline semantics and 60s offer timeout. Similarly, `session.events` returning `{ ackedSeq }` directly replaces a separate `events.ack` notification. Both sides ignore duplicate `callId`, `questionId`, and `seq <= ackedSeq` for idempotency across reconnects.

*Note on `resultBlob` (ADR 0017):* If an MCP tool result exceeds what fits in one 1 MiB JSON-RPC frame, `tool.call` returns `resultBlob: { sha256, size }` held in Factory memory for 60 seconds (scoped to that `leaseId` only, never written to disk) and fetched via `blob.get`.

---

### 6.3 Runner Session Orchestrator (`src-byoc/runner/`)

Add a `SessionManager` (`src-byoc/runner/src/session_manager.rs`) owned by `daemon.rs` and wired into `LinkWorker` (`link_client.rs`).

#### Link multiplexing
`LinkWorker`'s single bidirectional QUIC stream (`run_stream_protocol`) becomes a full duplex JSON-RPC multiplexer:
- Outgoing runner→factory requests (`heartbeat`, `loadout.get`, `blob.get`, `token.get`, `session.state`, `session.events`, `usage.report`, `tool.call`, `question.ask`, `git.pushed`) share a bounded `mpsc` outbound queue with monotonically increasing numeric IDs (`next_request_id >= 2`) and `oneshot` reply waiters.
- Incoming factory→runner requests (`lease.offer`, `lease.revoke`, `question.answer`) and notifications (`token.rotated`, `gateway.relay_updated`, `pairing.updated`, `runner.unpaired`) are dispatched to `SessionManager` without blocking the frame reader loop!
- Heartbeats read live `runningSessions`, `parkedSessions` (`0` in v1), and `engineAvailable` from `SessionManager`.

#### Per-lease execution flow inside `SessionManager`
When `lease.offer` arrives:
1. **Admission check:** Verify `pairing.state == Paired`, `running_sessions < effective_capacity`, container engine is reachable (`Engine::connect`), and no duplicate `leaseId` is already active. If refused, immediately reply `{ accepted: false, reason }` (e.g. `CAPACITY_FULL`, `ENGINE_UNAVAILABLE`, `NOT_PAIRED`). Otherwise persist `<data>/sessions/<sessionId>/lease.json` atomically (`atomic::write_private_atomic`), reserve a capacity slot, reply `{ accepted: true }`, and spawn the session task.
2. **Ensure image:** Call `engine.ensure_image(...)`, streaming progress as `status` events via `session.events`.
3. **Fetch & materialize loadout:** Call `loadout.get` → check `<data>/loadout-cache/<sha256>` → fetch missing files via `blob.get` (256 KiB chunks) → verify every file's SHA-256 → materialize read-only under `<session>/loadout/`:
   - Standalone pinned skills under `<session>/loadout/skills/<name>/`.
   - Generated ADR 0016 loadout plugin under `<session>/loadout/plugin/` carrying pinned plugin `skills/`, `agents/`, and `rules/` plus its generated plugin manifest (rejecting path traversal, symlinks, hooks, and LSP configs).
4. **Prepare workspace (`git.rs`):** Request `token.get { kind: "repository", purpose: "clone" }`.
   - Clone `repoUrl` at `defaultBranch` (or `branchName` when `headMustExist` is true) into `<session>/checkout` and initialize `<session>/push.git` via `gitoxide` (no hooks, no config trusted).
   - For conflict-resolution passes (`passKind === 'resolve_conflicts'`), checkout `branchName` and merge `origin/<defaultBranch>` in the checkout before starting the container so the agent sees the exact conflict markers.
   - Verify `HEAD` matches `expectedHeadSha` when provided (if diverged, report `session.state: failed` with `WORKSPACE_DIVERGED`).
5. **Start hardened container (`engine.rs`):** Create and start the container labeled with `runner_id`, `session_id`, `lease_id`, `epoch`, mounting `/workspace` (rw), `/loadout` (ro), and `/copilot-home` (rw, empty), publishing the Copilot runtime port strictly on `127.0.0.1` with a fresh 32-byte `connection_token()`.
6. **Drive Copilot SDK session (`session/adapter.rs` & `policy.rs`):**
   - Connect Rust `copilot-sdk =2.0.4` via `adapter::connect(...)`.
   - **Scoped Planner & Reviewer write policy (owner's decision):** Extend `policy.rs` (`GatePermissions` + `builtin_tools`) so `Planner` and `Reviewer` receive file-editing tools (`create`/`edit`/`apply_patch`) **strictly gated** to `allowedWritePrefixes` from `lease.offer` (e.g. `["/workspace/docs/plans/issue-<num>/"]`), while shell tools remain denied and every write outside `/workspace/docs/plans/issue-<num>/` (or into `.git` / `.github/workflows`) is denied.
   - **Full ADR 0016 plugin registration (owner's decision):** Register `/loadout/skills` and the generated `/loadout/plugin` directory with `copilot-sdk =2.0.4` so plugin `skills/`, `agents/`, and `rules/` execute inside the session. The implementation plan verifies `copilot-sdk =2.0.4`'s plugin-directory API early (ADR 0016 Spike P-1) and uses the `/copilot-home` plugin registration fallback if needed, keeping `/loadout` read-only and hooks/LSPs stripped.
   - **MCP shim refactor (resolving Gap 4 / ADR 0017):** Remove `McpServerSpec` / `McpTransport` container secret passing from `SessionPlan` and `adapter.rs`. Instead, `SessionPlan` carries `mcp_shim_tools: Vec<ShimToolSpec>` (`name: "<server>__<tool>"`, `description`, `input_schema`, `schema_hash`) verified against `loadout.get`'s manifest. Register every `ShimToolSpec` alongside the role's built-in `FactoryTool`s via `tools.with_definitions(...)` and `available_tools`, backed by `LinkToolForwarder` (sending `tool.call` over the iroh link). Pass an empty MCP server map to the container runtime so no MCP server runs in or is reachable from the container.
   - Rename `FactoryTool::AskRequester` wire name to `"ask_owner"` (per ADR 0017 rule 7).
   - Wire `LinkTokenSource` (`token.get { kind: "copilot" }`), `LinkToolForwarder` (`tool.call`), and `LinkQuestionSink` (`question.ask` + waiter resolved by `question.answer`, with a 10-minute wait timeout).
   - Call `adapter::create(...)` (verifying `ToolGate` pins against the runtime's listed tools), subscribe to SDK `SessionEvent`s, and send the pass `prompt` (bounded by `timeoutSecs`).
   - Stream redacted, bounded (`<= 4 KB` per event payload) console events (`status`, `assistant_message`, `tool_start`, `tool_result`, `permission`, `error`, `usage`) with gapless `seq` numbers through a per-session durable outbox (`<session>/outbox.jsonl`, capped and trimmed as `ackedSeq` advances), matching `factory_managed`'s `SessionConsole.svelte` contract.
   - On `token.rotated` notification, immediately fetch a fresh Copilot token (`token.get { kind: "copilot", purpose: "refresh" }`) and call `adapter::install_token(...)` on every running session.
7. **Post-turn commit & push (`git.rs`):**
   - If the turn completed and `pushBranch == true`: validate modified/untracked files in `<session>/checkout` (blocking `.git`, `.github/workflows`, and any path outside `allowedWritePrefixes` when set → `FORBIDDEN_PATH_MODIFIED`), commit uncommitted changes with `author` + `commitMessage`, copy new commits out of `<session>/checkout` into `<session>/push.git` via `git.rs`, request `token.get { kind: "repository", purpose: "push", branch, headSha }`, push over HTTPS with hooks/config disabled, and send `git.pushed`.
   - Send `usage.report` from `assistant.usage` / `session.usage_checkpoint`, then `session.state: ended` (with `resultSha`).
8. **Teardown:** Stop and remove the container (30s grace, then kill), delete `<session>` directory (checkout, copilot-home, push.git, lease.json), and release capacity slot. Never push after `lease.revoke` or `runner.unpaired`.

#### Link-drop readoption vs. daemon restart cleanup *(designer's call)*
- **Transient link/gateway disconnect (daemon stays alive):** Active containers and their in-memory `copilot_sdk::Client` + `connection_token` keep running uninterrupted. On reconnect, `hello.heldSessions` reports each live lease and `lastAckedSeq`; Factory readopts current/lapsed leases at the next epoch, and `SessionManager` flushes queued outbox events and resumes pending `tool.call`/`question.ask` handling.
- **Full `factory-runner` daemon process restart (`recover_on_boot()`):** Because `connection_token` is never persisted to disk (§6.9) and cross-container session resume is out of scope for v1 (§2), on boot `SessionManager::recover_on_boot()` enumerates `engine.list_labeled()` and `<data>/sessions/*`, cleanly stops and removes any surviving containers from a prior daemon process, and deletes their `<data>/sessions/<id>` directories. On `hello` with empty `heldSessions`, Factory detects the missing leases and fails them cleanly with `SESSION_MISSING` so the owner can retry from the portal.
- **Unpair (`runner.unpaired` or `LinkError::Refused`):** `SessionManager` immediately aborts all active sessions, stops/removes all labeled containers, deletes `<data>/sessions/*`, and wipes `pairing.json` + keyring key.

---

### 6.4 Factory Token Broker (`src/server/identity/runner-grants.ts` + `src/server/byoc/token-broker.ts`)

Extend `RunnerCopilotGrantStore` in `src/server/identity/runner-grants.ts` with a narrow port for the BYOC token broker (preserving ADR 0021 table ownership and ADR 0022 vault discipline):

- `readGrant(runnerId): { grantId, userId, identityId, hostId, registrationBinding, state, tokens } | null`
- `replaceTokens(runnerId, expectedGrantId, newTokens): boolean` (vault-put → SQLite update → delete old vault ref after commit; compensate on failure)
- `markNeedsReauth(runnerId, expectedGrantId): void`

`createByocTokenBroker` in `src/server/byoc/token-broker.ts` serves `token.get`:
1. **Strict validation:** Runner must be paired & authenticated on this connection; `leaseId` + `epoch` must match an active `byoc_leases` row owned by this runner; `sessionId` must match; the associated `run` must be active (not `stopping` or terminal); for `kind === 'repository'` + `purpose === 'push'`, `lease.pushBranch` must be true and `branch === lease.branchName`.
2. **Copilot tokens (`kind: "copilot"`):** Read `runner_copilot_grants` for `runnerId`. If `expiresAt - now() < 70 * 60_000` (70 minutes, per ADR 0009 / Copilot SDK >1h requirement), refresh via GitHub's `refresh_token` endpoint first (serialized per runner via a single-flight lock so concurrent `token.get` calls never race refresh tokens!), persist the new tokens via `replaceTokens`, and emit `token.rotated { kind: "copilot" }` to the runner if other sessions are running. Mark `needs_reauth` if GitHub rejects the refresh token. Return `{ token: accessToken, expiresInSecs }`, marking `copilot_token_lent = 1` on the runner.
3. **Repository tokens (`kind: "repository"`):** Resolve the owner's repository connection token through the existing `identity` token service (refreshing if needed), reserve a `push_branch` effect in `run_effects` when `purpose === 'push'` (confirmed on `git.pushed`), and return `{ token, expiresInSecs }`.
4. **Automatic rotation:** Whenever a runner's active lease count drops to `0` (and `copilot_token_lent == 1`), when a run on that runner stops, when a runner's lapse window expires, or when a runner is unpaired, the broker performs a best-effort refresh rotation on `runner_copilot_grants` (invalidating every previously issued access token copy in GitHub) and broadcasts `token.rotated` if other sessions remain active on that runner.

---

### 6.5 Factory Lease Store, Scheduler, Loadout Pinning & Questions (`src/server/byoc/` & `src/server/capabilities/`)

#### Leases & Scheduler (`src/server/byoc/leases.ts` & `scheduler.ts`)
- `byoc_leases` tracks each remote pass: `id`, `run_id`, `session_row_id` (FK to `run_sessions`), `runner_id`, `epoch` (starts at 1, increments on re-offer/readoption), `role`, `pass_kind`, `state` (`queued`, `offered`, `active`, `waiting_owner`, `lapsed`, `completed`, `failed`, `revoked`), `offer_payload_json` (non-secret parameters needed to construct `lease.offer`), `last_acked_seq`, `result_sha`, `error_code`, `error_category`, `error_note`, `offered_at`, `accepted_at`, `lapsed_at`, `lapse_deadline_at`, `ended_at`, `created_at`, `updated_at`.
- **Single-flight scheduler pass** runs on: lease queued, lease completed/failed/revoked, `hello`, `heartbeat` capacity rise, settings `accountSessionLimit` change, offer timeout (60s), lapse sweep, and a 30s safety timer.
  - Reads `byoc_settings.account_session_limit` (default 3) and counts all `offered | active | waiting_owner | lapsed (within window)` leases across all runners.
  - For each queued lease (FIFO by `created_at, id`), checks its bound runner is `paired`, `online`, `engineAvailable == true`, `copilotGrantState == 'active'`, and `runnerUsed < runner.capacity`.
  - Transitions lease `queued → offered` (incrementing `epoch`) in SQLite **before** sending `lease.offer` over the gateway (persist first, then notify — ADR 0005).
  - Unanswered offers time out after 60s; 3 consecutive declines/timeouts fail the lease with the decline reason (e.g., `ENGINE_UNAVAILABLE`, `CAPACITY_FULL`).
- **Lapse & recovery:**
  - If a runner misses heartbeats for **3 minutes** (`ONLINE_WINDOW_MS = 180_000`), its `active`/`waiting_owner` leases transition to `lapsed` with `lapse_deadline_at = now() + 30 * 60_000` (30 min).
  - If the runner reconnects within 30 minutes and reports the lease in `hello.heldSessions`, Factory readopts it (`lapsed → active`, incrementing `epoch`). Any lease not in `heldSessions` fails with `SESSION_MISSING`.
  - If 30 minutes pass without reconnect, lapsed leases fail with `RUNNER_LOST`, the run moves to `needs_recovery` (`RUNNER_LOST`), and the runner's Copilot grant rotates.

#### Pinned Loadout Delivery (`src/server/capabilities/run-loadouts.ts` + `src/server/capabilities/loadouts.ts` + `src/server/byoc/`)
Extend `LoadoutStore` (`GET/PUT /api/settings/default-loadouts`, `GET /api/settings/default-loadouts/preview`, and Settings › Default Loadouts UI) with per-role `plugins: string[]` backed by `default_loadout_plugins` (owner's decision: full ADR 0016 plugins in v1).

When a `byoc` run starts, `capabilities` resolves the owner's default loadouts (standalone skills + selected plugins + MCP servers) for `planner`, `implementer`, `reviewer` (and `resolver` reusing `implementer`):
- Fails run admission cleanly (`LOADOUT_NOT_READY` with problem list) if any chosen skill/plugin/server is archived, missing a required tool, missing an accepted listing, has unset/unconfirmed secrets, or selects a local stdio MCP server (`SANDBOX_UNAVAILABLE`).
- Resolves each selected plugin's latest version `plugin_files` (`skills/`, `agents/`, `rules/` — excluding hooks and LSP configs per ADR 0016) into a single generated loadout plugin tree per role, alongside standalone skills under `skills/<name>/`.
- Persists immutable per-run rows in `run_loadouts` (one per `(run_id, role)` with `digest`), `run_loadout_items` (pinned skills, plugins, and `<server>__<tool>` entries with `server_id`, `server_version`, `server_tool_name`, `schema_hash`, `definition_json`), and content-addressed `run_loadout_blobs` (`sha256`, `content`). **Zero secrets** are stored in loadout tables.
- `loadout.get` and `blob.get` verify `leaseId` + `epoch` and verify that the requested `loadoutDigest` / `sha256` belongs to that lease's pinned loadout (preventing cross-run reads).

#### Built-in Tools & Questions (`src/server/byoc/tools.ts`)
- Built-in `tool.call` names (unprefixed): `get_run_context`, `report_progress` (≤200 chars, max 1/min per session), `report_finding` (max 10 per run). *(With scoped file writes chosen for Planner/Reviewer, `submit_plan` and `submit_review` are no longer required tools in `src/server/capabilities/builtins.ts`; built-in planner/reviewer skills align with `factory_managed`'s file-based `adr.md`/`plan.md`/review-markdown contract.)*
- `question.ask`: persists a `byoc_questions` row (`id = questionId`, `run_id`, `lease_id`, `session_row_id`, `question`, `choices_json`, `state = 'open'`), marks the lease `waiting_owner`, transitions the run's attention/console event so the portal displays the question banner in `RunDetailPage.svelte`.
- New portal route `POST /api/runs/:id/questions/:questionId/answer` (authenticated owner + Origin + CSRF) persists the answer atomically (`state = 'answered'`) and sends `question.answer` over the iroh link (re-sent on reconnect if not yet acknowledged).

#### Session Events & Console Streaming
- `session.events` validates monotonic `seq > lease.last_acked_seq`, applies `redactAndTruncate` (≤4 KB per payload, matching `factory_managed` and retaining events for `localSessionEventRetentionMs` = 7 days), writes into `run_local_session_events` (reusing the exact table and event kinds `status | assistant_message | tool_start | tool_result | permission | retry | error | usage` already consumed by `SessionConsole.svelte`), updates `lease.last_acked_seq` in the same SQLite transaction, publishes to `ConsoleEventBus`, and replies `{ ackedSeq }`. `run_activity`, logs, and `byoc_tool_audit` remain strictly metadata-only.
- `usage.report` persists into `run_cost_checkpoints` (`source: 'sdk'`) via the existing `captureCost` helper so BYOC runs automatically appear in **Insights** with accurate credit/request metrics.

---

### 6.6 Factory MCP Gateway (`src/server/mcp-gateway/`)

Implements ADR 0017 for remote HTTPS MCP servers, called exclusively by `src/server/byoc/` when a `tool.call` targets a namespaced tool (`tool.includes('__')`):

1. **7-step authorization (fail-closed):**
   1. Lease & epoch are current for this runner, and `sessionId` matches (`LEASE_NOT_CURRENT` / `INVALID_REQUEST`).
   2. Run is active (`RUN_NOT_ACTIVE`).
   3. `callId` has not been seen for this session in the last 10 minutes (`DUPLICATE_CALL`).
   4. Delivered `tool` exists in `run_loadout_items` for `(run_id, lease.role)` (`TOOL_NOT_ALLOWED`). Look up `server_id`, `server_version`, `server_tool_name`, `schema_hash` directly from the pinned row—never parse the name.
   5. Rate/concurrency limits: `< 4` calls in flight for this session (`CONCURRENCY_LIMITED`), `< 60` calls in the last 60s for this run (`RATE_LIMITED`).
   6. Server transport check: if `transport === 'stdio'`, refuse with `SANDBOX_UNAVAILABLE` (ADR 0017 rule 11). For `transport === 'http'`, verify all referenced secrets are set & confirmed for the pinned version's target (`SECRET_UNSET` / `SECRET_UNCONFIRMED`).
   7. Live schema verification: on first call per `(run_id, server_id, server_version)`, open a Streamable HTTP MCP client through `src/server/capabilities/network-guard.ts` (HTTPS only, public connected IP, no redirects, TLS verified, vault `${NAME}` headers resolved in memory only), run `initialize` + paged `tools/list`, hash definitions with `canonicalJson`, and verify the called tool's live hash matches `schema_hash`. On mismatch, refuse with `TOOL_CHANGED`, record a pending listing in `mcp_tool_listings`, and surface a run attention note.
2. **Execution & limits:** Send MCP `tools/call` with a 60-second timeout (sending MCP cancellation notification on timeout → `CALL_TIMEOUT`) and 1 MiB response cap (`RESULT_TOO_LARGE`). Strip any resolved secret values from error text before returning. Idle clients close after 10 minutes or when the run ends.
3. **Metadata-only audit (`byoc_tool_audit`):** Every MCP call records `(id, run_id, session_row_id, role, server_id, tool_name, outcome, error_code, duration_ms, request_bytes, response_bytes, occurred_at)`—never arguments, results, or secret values—and appends a summary `tool` activity entry to `run_activity`.

---

### 6.7 BYOC Run Runtime (`src/server/runs/byoc/`) & Portal Integration (`src/web/`)

#### Run admission & work mode
- Extend `workModes` in `src/server/runs/types.ts` and `src/shared/api/schemas.ts` to `['github_managed', 'factory_managed', 'byoc']`.
- Extend `startRun` schema with optional `runnerId?: string` (UUID; defaults to the owner's default online paired runner when `workMode === 'byoc'`).
- Extend `runOptions` (`capabilities.ts`) with `workModes.byoc` availability plus `byocRunners: Array<{ id, name, online, linkPath, capacity, runningSessions, engineAvailable, isDefault }>`:
  - *(Designer's call on model catalog & portal account)*: BYOC admission reuses the owner's linked portal Copilot account for model-catalog listing and `runs.copilot_account_id`, while actual BYOC session execution exclusively mints and rotates Copilot tokens from the bound runner's `runner_copilot_grants`.
  - `byoc` is available when `teamRuns.mode !== 'off'`, the GitHub App/repo permissions match `factoryPermissions`, at least one paired runner with `copilotGrantState === 'active'` is online with `engineAvailable === true`, and the owner's default loadouts pass `preview()` without blocking problems (including no local stdio MCP tools). Otherwise it reports a specific precondition `reasonCode` (`BYOC_NO_RUNNER`, `BYOC_RUNNER_OFFLINE`, `BYOC_RUNNER_NEEDS_COPILOT`, `BYOC_ENGINE_UNAVAILABLE`, `BYOC_LOADOUT_INVALID`, `BYOC_LOCAL_MCP_UNSUPPORTED`).

#### Single-PR BYOC phase orchestration (`src/server/runs/byoc/`)
Mirror `src/server/runs/factory-managed/`'s proven single-branch / single-PR state machine (`byocPlanning`, `byocPieces`, `byocConflicts`, `byocWatch`), with **zero local git checkout on the Factory host** and **`visualEvidenceEnabled = false`** in v1 *(designer's call)*:
- **Planning (`byocPlanning`):** Enqueues a `planner` lease on the run's bound runner (`branchName = factory/issue-<num>-<runId8>`, `pushBranch: true`, `allowedWritePrefixes: ["docs/plans/issue-<num>/"]`). Instructions match `factory_managed` (`docs/plans/issue-<num>/{adr,plan}.md`) plus BYOC tool guidance (`get_run_context`, `ask_owner`, `report_progress`, `report_finding`). When `git.pushed` + `session.state: ended` arrive, Factory reads the pushed files and diff via GitHub REST API (`contents` + `compare`), verifies every modified file is under `docs/plans/issue-<num>/`, runs `validatePlanDocuments`, opens/updates the single draft PR through `run_effects` (`create_pull`), and transitions to `awaiting_approval`.
- **Approval & Pieces (`byocPieces`):** On owner approval, creates `run_pieces` rows and advances one piece at a time in dependency order:
  - `implement_piece` lease (`role: 'implementer'`, `pushBranch: true`, `headMustExist: true`) → on `git.pushed` + `ended`, Factory verifies forbidden paths via GitHub compare API and transitions the piece to `in_review`.
  - `review_piece` lease (`role: 'reviewer'`, `pushBranch: true`, `headMustExist: true`, `allowedWritePrefixes: ["docs/plans/issue-<num>/"]`) → writes `docs/plans/issue-<num>/reviews/piece-<id>-round-<n>.md` and pushes; Factory verifies only `docs/plans/issue-<num>/` was modified via GitHub compare API, validates the verdict via `validateReviewDocument`, runs `nextReviewStep` (checking PR checks via `readChecks`), and either marks the piece `ready` or enqueues a `fix_piece` lease (`role: 'implementer'`).
- **Conflict resolution (`byocConflicts`):** When `byocWatch` detects `MERGEABLE_CONFLICTING` on the PR, Factory enqueues a `resolve_conflicts` lease (`role: 'implementer'`, `passKind: 'resolve_conflicts'`) instructing the runner to merge `defaultBranch` into `branchName`, resolve conflicts inside the container, verify no conflict markers remain, and push.
- **Stop & Retry:** Stopping a `byoc` run revokes all active/queued leases for that run (`lease.revoke`), rotates the runner's Copilot grant, and marks the run `stopped`. Retrying planning/piece/review/conflict enqueues a fresh lease on the run's runner (or lets the owner rebind to another online runner if the run is in `needs_recovery` with `RUNNER_LOST`).

#### Portal UI (`src/web/`)
- **[RunLaunch.svelte](../../../src/web/runs/RunLaunch.svelte) & [CustomRunDialog.svelte](../../../src/web/work/CustomRunDialog.svelte):** Add `BYOC` work mode selector alongside `GitHub-managed` and `Factory-managed`, showing the runner dropdown (defaulting to the default online runner, displaying `direct` / `relay` path and capacity) or the exact precondition reason when unavailable.
- **[RunDetailPage.svelte](../../../src/web/runs/RunDetailPage.svelte):** Render the existing `SessionConsole.svelte` for `byoc` runs (same SSE/polling endpoint over `run_local_session_events`!), show the bound runner badge + link path, and display an interactive answer card whenever an open `byoc_questions` item exists (`POST /api/runs/:id/questions/:questionId/answer`).
- **[RunnersPage.svelte](../../../src/web/settings/RunnersPage.svelte):** Show live `runningSessions / capacity`, `engineAvailable` status chip, and a clear banner when `relayMode === 'none'` explaining how to enable `n0` or self-hosted `url` for remote runners.
- **[labels.ts](../../../src/web/runs/labels.ts) & Insights/Overview views:** Add `'byoc'` display labels and filter support cleanly.

---

### 6.8 Data Model & Forward-Only Migrations

Three small, focused forward-only migrations (starting at `v41`), each registered in `src/server/persistence/migrations.ts`, covered in `migrations.test.ts`, and allowlisted in `.containerignore`:

1. **`20261213190000-runs-byoc-work-mode.sql` (`runs` module):**
   - Recreate/migrate `runs` and `run_defaults` CHECK constraints on `work_mode` to allow `'byoc'`, and add `runner_id TEXT REFERENCES runners(id)` on `runs` (`CHECK (work_mode <> 'byoc' OR runner_id IS NOT NULL)`).
2. **`20261213190100-capabilities-run-loadouts.sql` (`capabilities` module):**
   - Create `default_loadout_plugins (user_id TEXT NOT NULL REFERENCES users(id), role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer')), plugin_id TEXT NOT NULL REFERENCES plugins(id), PRIMARY KEY (user_id, role, plugin_id)) STRICT`.
   - Create `run_loadouts (run_id, role, digest, created_at, PRIMARY KEY (run_id, role))`, `run_loadout_items (run_id, role, item_kind, delivered_name, source_id, source_version, server_tool_name, schema_hash, definition_json, PRIMARY KEY (run_id, role, item_kind, delivered_name))`, and `run_loadout_blobs (sha256 PRIMARY KEY, size_bytes, content BLOB, created_at)`.
3. **`20261213190200-byoc-leases-questions-audit.sql` (`byoc` module):**
   - Add `engine_available INTEGER NOT NULL DEFAULT 0 CHECK (engine_available IN (0, 1))` and `copilot_token_lent INTEGER NOT NULL DEFAULT 0 CHECK (copilot_token_lent IN (0, 1))` to `runners`.
   - Create `byoc_leases`, `byoc_questions`, and `byoc_tool_audit` (STRICT tables with indexes on active leases by runner/run, open questions by run, and audit by run).

---

### 6.9 Security & Threat-Model Controls

- **Zero secrets on disk on the runner:** Tokens and `loadout` responses stay in `Zeroizing` memory only; `lease.json` and `outbox.jsonl` hold IDs and normalized metadata only, never tokens, prompts, or secrets.
- **No MCP secrets outside the vault (ADR 0017):** `loadout.get` returns schemas and hashes only; `src/server/mcp-gateway/` resolves `${NAME}` headers in memory per request and scrubs secret values from error responses.
- **Untrusted text & paths (ADR 0023):** Every runner-supplied string (`errorNote`, `status`, `question`, `changedFiles`) is length-capped, stripped of control/hidden chars, and redacted before DB write. Container checkout `.git` and `.github/workflows` modifications are blocked both on the runner (`git.rs` + `policy.rs`) and re-verified on the Factory via GitHub compare API.
- **Strict lease/epoch fencing:** Stale epochs from a reconnecting runner are rejected with `LEASE_NOT_CURRENT`, preventing split-brain pushes, token mints, or tool calls.
- **No secret leakage in tests/logs:** Automated hygiene assertions scan `factory.sqlite`, runner data dirs, gateway stdout/stderr, and HTTP DTOs for token prefixes (`ghu_`, `ghr_`, `gho_`), secret hex, and MCP secret values.

---

### 6.10 Verification & Testing Strategy

- **Rust (`bash scripts/test-byoc.sh`):** Unit tests in sibling `tests.rs` modules for `protocol.rs`, `session_manager.rs`, `link_client.rs` duplex RPC multiplexing, `session/adapter.rs` MCP shim registration (verifying zero container MCP configs), and an in-process relay/hole-punch integration test in `factory-link` / `factory-gateway`.
- **Server (`npm run test` & `npm run coverage`):** Vitest suites for `token-broker`, `leases` & `scheduler`, `run-loadouts`, `mcp-gateway` (authz, schema-hash drift `TOOL_CHANGED`, network guard, rate/concurrency limits, `SANDBOX_UNAVAILABLE` for stdio), and `runs/byoc/` full single-PR lifecycle with fake ports & simulated runner.
- **Portal (`npm run test:ui` & `npm run check`):** Vitest browser tests for `RunLaunch.svelte` / `CustomRunDialog.svelte` (`byoc` mode + runner picker), `RunDetailPage.svelte` (`ask_owner` answer card + live console), and `RunnersPage.svelte` (live sessions + relay guidance), keeping ≥95% coverage on both server and UI.
- **Live cross-binary E2E (`src/server/byoc/runner-e2e.test.ts`):** Extend the real `factory-gateway` ↔ `factory-runner` test to exercise `lease.offer`, `loadout.get`/`blob.get`, `token.get`/`token.rotated`, `tool.call` through `mcp-gateway` (against a local test HTTPS/mocked-transport MCP server), `question.ask`/`question.answer`, `session.events` streaming, and `lease.revoke` over real iroh QUIC (both direct and relayed). Plus a real containerized smoke proof (`scripts/prove-byoc.sh`) against a running Docker/Podman engine and disposable GitHub repo.

---

## 7. What's Left to the Builder

- Exact file decomposition inside `src/server/runs/byoc/`, `src/server/byoc/`, `src/server/mcp-gateway/`, and `src-byoc/runner/src/session_manager.rs` (including how much pure logic is shared via helpers with `src/server/runs/factory-managed/`).
- Exact SQLite table migration mechanics for updating the `runs.work_mode` CHECK constraint safely with existing rows and foreign keys (`PRAGMA foreign_keys = OFF` is already handled by `migrations.ts`).
- Exact chunking/retry timings for `blob.get` and outbox flush batching on the runner, within the 1 MiB frame and 256 KiB chunk caps.
- Exact UI micro-copy and layout polish in `RunLaunch.svelte`, `RunDetailPage.svelte`, and `RunnersPage.svelte` following `DESIGN.md` tokens.
- Updating `docs/adr/0019-*.md` (proposed v1 single-PR amendment), `docs/adr/README.md`, `docs/architecture/README.md`, `GLOSSARY.md` (if any new term is introduced), and affected Mermaid diagrams in the same PR(s).

# Factory MCP gateway

**Status:** Proposed for review, 29 November 2026. Details [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) (proposed). Builds on [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) and the [plugins and loadouts design](2026-11-29-plugins-and-loadouts-design.md), the [skill and MCP server stores design](2026-11-28-skill-and-mcp-server-stores-design.md) (PR #21, built in PR #23), the [BYOC runner design](2026-11-29-byoc-runner-design.md) and the [runtime contract design](2026-11-29-runtime-contract-design.md). Diagram: [S9 · MCP tool call](../../architecture/diagrams/s9-mcp-tool-call.md).

## Intent

A BYOC session calls MCP tools as if they were its own, but every call goes to the factory. The runner's MCP shim registers the role's pinned tools with the session through the Rust SDK and forwards each call over the runner link. The factory MCP gateway checks the call against the run's pinned allowlist, calls the configured server with secrets from the vault, records metadata and returns the result. Remote servers are reached over guarded HTTPS; local (stdio) servers run on the factory host as separate low-privilege processes. Secrets, server definitions and addresses never leave the factory.

**Done when** an implementer session on a remote runner calls a remote server's tool and a local server's tool and gets their results; a tool outside its role's allowlist and a tool whose definition changed upstream are refused, the second raising a `tool_changes` Needs you item (a kind proposed in ADR 0018, as are the run states used below); the session keeps working while the factory is unreachable; and a search of the runner's disk, the container, and the factory's logs and database finds no secret value, argument or result.

## Goals and non-goals

**Goals**

- One path for every tool call a BYOC session makes to the factory, built-in or MCP.
- Secrets used only inside the factory.
- Authorization per run and role from the pinned loadout, with schema hashes checked against the live server.
- Bounded calls (time, size, concurrency, rate) and audit that holds metadata only, as `tool.called` events (a kind proposed in ADR 0020).
- Local servers supervised on the factory host; remote servers reached safely.

**Non-goals in version 1**

- Resources, prompts, sampling, elicitation and MCP OAuth (ADR 0017 rule 14).
- MCP for GitHub-managed, factory-managed or drafting sessions (ADR 0010 rule 8).
- Remote servers on private addresses: the guard refuses them. A server that also ships a stdio build can run as a local server instead.
- SSE-only remote servers: they can't be listed, so nothing can be pinned.
- Retrying calls: a call may have side effects.
- Choosing the OS-level isolation of local servers (ADR 0023).

## Platform facts this design relies on

| Fact | Source |
|---|---|
| MCP is JSON-RPC 2.0; `tools/list` lists tools and `tools/call` calls one; transports include stdio and Streamable HTTP; MCP also defines resources, prompts, sampling and elicitation. Revision `2026-07-28` carries the protocol version on every request and adds `server/discover`; `initialize` negotiates only revisions up to `2025-11-25` | General; [ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md), checked 29 November 2026 |
| The runner link is JSON-RPC 2.0 over iroh QUIC, through the Rust gateway to a loopback endpoint in the factory; frames are at most 1 MiB; reconnects back off from 1 to 30 s; it has `tool.call`, `question.ask` and `question.answer` | BYOC spec, ADR 0008 |
| Built-in tools: `get_run_context`, `submit_plan`, `submit_review`, `report_progress` (at most 200 characters, once a minute), `ask_requester` (at most 1,000 characters and 6 choices), `report_finding` (at most 10 per run); a session that waits 10 minutes for an answer is parked | BYOC spec |
| The runner creates each session with Rust SDK 2.0.4 and supplies its tools, over an SDK connection on 127.0.0.1 | ADR 0007 |
| Remote listing: PR #23's `initialize`, then paged `tools/list` through a network guard (HTTPS, public connected address, no redirects, `PRIVATE_ADDRESS`), within 15 s, 1 MiB, 10 pages and 500 tools; definitions hashed as canonical JSON; changes wait for the owner | Stores design (PR #21), PR #23 |
| Secrets live in the vault, bound as `mcp-secret:<serverId>:<NAME>` (AES-256-GCM, the binding as authenticated data); `${NAME}` appears only in args, env values and header values; a changed target unconfirms them | Stores design (PR #21) |
| Assumption: Rust SDK 2.0.4 registers per-session tools with a name, a description and a JSON Schema for parameters, hands each call to a handler in the runner, and takes back content or a failure | Confirmed by BYOC Proof 9, extended |
| Assumption: the runtime and the model accept tool names of ASCII letters, digits, `_` and `-`, up to 64 characters | Confirmed by BYOC Proof 9 |
| Assumption: a `tools/call` result carries content blocks (text, images and others), an optional structured result and an error flag; MCP has a cancellation notification and a tools list-changed notification | Confirmed by spike G-2 |

## Design

### Components

| Part | Where | Does |
|---|---|---|
| MCP shim | Runner (`factory-runner`, Rust) | Registers the role's tools through the SDK from the loadout manifest; turns each call into `tool.call`, or `question.ask` for `ask_owner`; turns the reply into a tool result |
| Link client | Runner | Carries `tool.call` and its reply; knows when the link is down |
| Gateway | Factory host (`factory-gateway`, Rust) | Accepts runner links and forwards them on loopback (ADR 0008); unchanged |
| Runner endpoint | `src/server/byoc/` | Checks the runner, the lease and its epoch; hands `tool.call` to the factory MCP gateway |
| Factory MCP gateway | `src/server/mcp-gateway/` | Authorization, limits, routing, the server pool, secrets, tool-change detection, audit |
| Built-in tool handlers | `src/server/byoc/` (tools and questions, BYOC spec) | Serve the unprefixed built-in tools |
| Local server supervisor | `src/server/mcp-gateway/` | Starts, watches and stops local server processes |
| Remote client | `src/server/mcp-gateway/` | MCP over Streamable HTTP through PR #23's network guard |
| Stores and loadouts | `src/server/customizations/` | Server versions, secret references, listings, run loadouts |

Module names are proposals. [C3b](../../architecture/diagrams/c3b-runner-components.md) draws the runner's parts, and [D1](../../architecture/diagrams/d1-deployment-and-runner-topologies.md) where local server processes run in each deployment mode.

### The MCP shim

1. When a session starts, after the loadout plugin is written (plugins spec), the shim reads the manifest's `tools`, checks each `schemaHash` against its `definition`, and registers each tool with the session under its delivered `name`, with `definition.description` and `definition.inputSchema`.
2. On a call, it sends `tool.call` with a fresh `callId`. `ask_owner` goes to `question.ask` instead and waits as the BYOC spec says.
3. It answers the session from the reply: the content for `ok`; the server's content marked as a failure for `tool_error`; a short failure text, `<code>: <message>`, for `refused` and `failed`.
4. If the link is down when a call starts, it answers `GATEWAY_UNREACHABLE` at once. If the link drops after sending and no reply arrives within the deadline plus 5 s, it answers `CALL_OUTCOME_UNKNOWN`. It never sends a `callId` twice.
5. It writes nothing MCP-related into the container, logs no arguments or results, and holds no secret. It MAY apply the per-session concurrency limit locally; the gateway's checks decide.

**Fallback** (ADR 0017 rule 5): if Proof 9 fails, the shim serves an MCP endpoint over Streamable HTTP on a socket mounted into the container or a port published on host loopback, registered in the session's Copilot home with a per-session token, and forwards the same `tool.call`. The rest of this spec stands.

### tool.call

The BYOC spec's `tool.call`, extended to carry every tool call except `ask_owner`. Shapes are proposed:

```ts
// Illustrative. JSON-RPC 2.0 over the runner link, runner to factory.
interface ToolCallParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  callId: string;                      // unique per session, never resent
  tool: string;                        // delivered name, e.g. "acme-tracker__create_ticket", or a built-in name
  arguments: Record<string, unknown>;
}

type ToolCallOutcome = "ok" | "tool_error" | "refused" | "failed";

interface ToolCallResult {
  callId: string;
  outcome: ToolCallOutcome;
  code?: string;                       // for "refused" and "failed": see the code table
  message?: string;                    // short and safe; never holds a secret
  content?: unknown[];                 // the server's content blocks, unchanged
  structuredContent?: unknown;         // when the server returned one
  resultBlob?: { blob: string; size: number };   // instead of content, when the reply wouldn't fit one frame
}
```

A reply that wouldn't fit a 1 MiB frame carries `resultBlob`: the serialized `{ content, structuredContent }`, held in the gateway's memory for 60 s, for that lease only, and fetched with `blob.get` (plugins spec). It is never written to disk. Link-level problems are JSON-RPC errors with a code in `data`; the shim turns them into failed tool results. Any link message on a lease the runner no longer holds at the current epoch, `tool.call` and `token.get` included, gets `LEASE_NOT_CURRENT`, with detail `LAPSED`, `REVOKED`, `MOVED` or `EPOCH_STALE`; a malformed message gets `INVALID_REQUEST`.

### Authorization

Checks run in this order; the first that fails refuses the call, and a refused call is never sent to a server:

1. The runner endpoint: this runner holds `leaseId` at `epoch` (`LEASE_NOT_CURRENT`, with its detail), and `sessionId` is that lease's session (`INVALID_REQUEST`).
2. The run isn't `stopping` or ended (`RUN_NOT_ACTIVE`; run states are proposed in ADR 0018).
3. The session hasn't used this `callId` in the last 10 minutes (`DUPLICATE_CALL`).
4. `tool` is in `run_loadout_items` for the run and the session's role (`TOOL_NOT_ALLOWED`). The gateway looks the delivered name up and never parses it; the pinned row gives the server version and the server's own tool name.
5. MCP tools only: fewer than 4 calls in flight for the session (`CONCURRENCY_LIMITED`), and fewer than 60 calls in the last minute for the run (`RATE_LIMITED`).
6. MCP tools only: the server version's secrets are set and confirmed for its target (`SECRET_UNSET`, `SECRET_UNCONFIRMED`).
7. After connecting: the live definition's hash equals the pinned hash (`TOOL_CHANGED`, see Tool changes).

### Tool names

An MCP tool's delivered name is `<server>__<tool>`: the server's store name and the tool's own name. Characters other than ASCII letters, digits, `_` and `-` become `_`. A name over the length limit, or one that collides after mapping, isn't offered (`TOOL_NAME_INVALID`); the fix is a shorter server name. Built-in tools keep their names, unprefixed, and can't collide with MCP tools, whose names always contain `__`. `ask_requester` is renamed `ask_owner` (ADR 0017 rule 7).

### Built-in tools

An unprefixed name goes to the built-in handlers, with the BYOC spec's limits. `ask_owner` keeps the question flow: `question.ask`, the portal, `question.answer`. Built-in tools ship with each release, are locked on for the roles the release gives them to, aren't counted by the MCP limits, and produce their own run events instead of `tool.called`.

### Remote servers

- One MCP client per run and server version, over Streamable HTTP, opened on the run's first call to that server: the handshake of the server's revision ([ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) rule 8), paged `tools/list` within PR #23's listing limits, then calls. It closes when the run ends or after 10 minutes without a call.
- Every request goes through PR #23's network guard: HTTPS only, a public connected address, no redirects (`REDIRECT_REFUSED`), TLS verified, no proxy taken from the environment.
- Headers come from the pinned server version, with `${NAME}` resolved from the vault. The gateway adds nothing that identifies the owner.
- A response is read up to the result limit plus 64 KiB; beyond that the call fails with `RESULT_TOO_LARGE`.
- `401` and `403` give `SERVER_AUTH_FAILED`; `429`, `5xx` and network errors give `SERVER_FAILED`. Nothing is retried.

### Local servers

One process per run and server version (ADR 0017 rule 10), owned by the supervisor:

- **Start** on the run's first call to that server, or when the owner lists its tools: the pinned command and args with `${NAME}` resolved from the vault, in an environment built from nothing: the version's env entries, a fixed `PATH` for the deployment mode, `HOME` and the temporary-directory variables inside the working directory, and a UTF-8 locale. Nothing is inherited from the factory process.
- **Working directory**: `<data>/mcp-gateway/<run id>/<server version id>/`, owner-only, kept across idle stops within the run, deleted when the run ends. Package-manager caches go there too, since the hosted image's root file system is read-only.
- **Isolation**: its own process group (POSIX) or Job Object (Windows), so stopping it stops its children. OS-level isolation is ADR 0023's process sandbox (rules 12 and 13), proven by spike G-1 before local servers merge (ADR 0017 rule 11); in a deployment mode where it can't hold, local servers are unavailable (`SANDBOX_UNAVAILABLE`).
- **Handshake**: the handshake of the server's revision (ADR 0024 rule 8) within 15 s, declaring no client capabilities (no sampling, no elicitation), then paged `tools/list` and hashing.
- **Traffic**: MCP over stdin and stdout; one process serves all of the run's sessions, several calls at once. A message longer than the result limit plus 64 KiB fails its call with `RESULT_TOO_LARGE` and is skipped. Requests from the server get a JSON-RPC error; notifications other than list-changed are ignored.
- **stderr**: the last 16 KiB in memory, with the server's secret values replaced by `[secret]`, shown to the owner when a start fails. Never written to disk or to events.
- **Stop** after 10 minutes without a call, when the run ends, and when the factory shuts down: close stdin, wait 5 s, terminate, wait 5 s, kill.
- **Crash**: calls in flight fail with `SERVER_FAILED`, and the next call starts the process again. After 3 failed starts in 10 minutes, calls fail with `SERVER_START_FAILED` until 10 minutes pass.
- **Commands** run with what the deployment mode's image or host provides; the factory installs no language runtimes. A missing command fails the start with `SERVER_START_FAILED` and the stderr excerpt.

### Secrets flow

1. The owner sets a secret with PR #23's routes; the vault stores it bound as `mcp-secret:<serverId>:<NAME>`, confirmed per target.
2. The gateway reads a server version's secrets only when it starts that server's process or opens its client, and only the names that version references.
3. Outside the vault, a value exists only in the gateway's memory while that process or client lives, in the local process's environment or arguments, and in remote request headers. It never travels on the runner link, never reaches a runner or a container, and never appears in a manifest, blob, event or log.
4. Error text and stderr excerpts have secret values replaced before anyone sees them.
5. A changed secret applies to processes and clients opened afterwards, and the portal says so.

A secret in a local server's arguments is visible to other processes on the host that can list processes; the MCP server editor warns and recommends env values (proposed).

### Limits

Tunable values, never zero (ADR 0011 rule 8). The first four are ADR 0017 rule 12; the rest are proposed here.

| Limit | Default | Code |
|---|---|---|
| Call duration | 60 s; on expiry the gateway sends MCP's cancellation for that request | `CALL_TIMEOUT` |
| Result size | 1 MiB of serialized `content` and `structuredContent` | `RESULT_TOO_LARGE` |
| Calls in flight per session | 4 | `CONCURRENCY_LIMITED` |
| Calls per run | 60 in any minute | `RATE_LIMITED` |
| Local start | 15 s to finish the handshake of the server's revision (ADR 0024 rule 8) | `SERVER_START_FAILED` |
| Idle stop | 10 minutes, for local processes and remote clients | — |
| Failed starts | 3 in 10 minutes, then 10 minutes of refusals | `SERVER_START_FAILED` |
| Listing | 15 s, 1 MiB, 10 pages, 500 tools (PR #23) | PR #23's codes |
| A result held for `blob.get` | 60 s | `BLOB_NOT_IN_LOADOUT` afterwards |
| `callId` memory | 10 minutes per session | `DUPLICATE_CALL` |
| Tool name | 64 characters (BYOC Proof 9 confirms) | `TOOL_NAME_INVALID` |

### Tool changes during a run

1. Whenever the gateway opens a client or starts a process, and when a server says its tool list changed, it hashes the live definitions with PR #23's canonical form.
2. A pinned tool that is missing, or whose live hash differs from its pinned hash, is refused with `TOOL_CHANGED` for the rest of the run, which keeps its pins; so are a server's tools when it refuses the revision its listing recorded (ADR 0024 rule 8). New tools the run didn't pin stay invisible.
3. The first time per run and server, the gateway stores the live definitions as a pending listing (source `gateway`) with its diff against the accepted listing, and raises one `tool_changes` Needs you item naming the run, the server and the tools added, removed and changed (Needs you kinds are proposed in ADR 0018). The run doesn't wait for it.
4. Until the owner accepts the new listing, the changed tools aren't offered to new runs (`TOOL_CHANGED`). Accepting resolves the item, and new runs pin the new hashes.

### Audit

Each MCP tool call adds one `tool.called` event (ADR 0020, proposed) to the run's event log after it ends, with metadata only. Illustrative:

```json
{
  "kind": "tool.called",
  "phase": "implement",
  "sessionId": "ses_7",
  "source": "gateway",
  "data": {
    "role": "implementer",
    "server": "acme-tracker",
    "tool": "acme-tracker__create_ticket",
    "startedAt": "2026-11-29T14:02:11.204Z",
    "durationMs": 840,
    "outcome": "ok",
    "requestBytes": 212,
    "responseBytes": 18324,
    "callId": "c_01JDX9",
    "serverVersionId": "msv_8",
    "transport": "remote",
    "count": 1
  }
}
```

The first eight `data` fields are the runtime contract spec's; `callId`, `serverVersionId`, `transport`, `code` (for refusals and failures) and `count` are proposed here. The envelope's other fields (`id`, `runId`, `seq`, `at`) follow that spec. Refusals add events too; refusals with the same session, tool and code within one minute fold into one event with a `count`, so a looping agent can't flood the log. Arguments, results, headers and stderr are never stored.

### What changes in PR #23's stores

| PR #21's design, built in PR #23 | With ADR 0017 |
|---|---|
| Local servers start only inside a runner's microVM; the factory never starts MCP commands | The gateway starts them on the factory host, isolated (rules 10 and 11), for runs and for listings |
| A runner lists local servers (`tools.list`, `tools.listed`, `POST /api/settings/mcp-servers/{id}/runner-listing`) | Retired: `POST /api/settings/mcp-servers/{id}/tool-listing` lists local servers too, refused with `SECRET_NOT_READY` until their secrets are ready, as for remote ones |
| Listing `source` is `listed` or `runner` | `listed` (the owner's List tools) or `gateway` (found during a run), with `found_in_run_id` |
| A listing opens with `initialize` | The handshake of the server's revision ([ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) rule 8); each listing records the revision it used, and a server that offers neither accepted revision is refused (`MCP_REVISION_UNSUPPORTED`) |
| Declared tools, pinned by name, "declared, not verified" | Retired: every offered tool comes from an accepted listing with a hash |
| SSE accepted on import | Still accepted, never offered |
| A built-in `software-factory` server, served by the runner and bridged to the factory | Built-in tools, unprefixed, registered by the shim and served by the factory; `ask_owner` replaces `ask_requester` |
| A run gets the secret value current when its runner fetches the loadout | Secrets never travel; a process or client gets the value current when it opens |
| Tool names as the server lists them | Delivered as `<server>__<tool>` (Tool names, above) |
| No plugins | Plugin-owned servers ([plugins spec](2026-11-29-plugins-and-loadouts-design.md)) |

If PR #23's tables differ from PR #21's design, the builder maps these changes onto them.

### The S9 walk-through

The numbers match [S9](../../architecture/diagrams/s9-mcp-tool-call.md).

- **Step 1.** The session calls `acme-tracker__create_ticket`, a tool the shim registered from the manifest.
- **Step 2.** If the link is down, the shim answers `GATEWAY_UNREACHABLE` at once, and the session goes on.
- **Step 3.** Otherwise the shim sends `tool.call` with the lease, epoch, session, a fresh `callId`, the tool and the arguments.
- **Step 4.** The gateway forwards it to the factory on loopback.
- **Step 5.** The runner endpoint and the factory MCP gateway check the lease, the run, the allowlist and the limits. A failure refuses the call there, before any server is involved.
- **Steps 6 to 9.** On the run's first call to a remote server version, the gateway reads that server's secrets, opens a client over guarded HTTPS with the secrets as headers, and lists and hashes the live tools.
- **Steps 10 to 13.** For a local server with no process in this run, it reads the secrets, starts the process with only its own secrets, then completes the handshake of the server's revision (ADR 0024 rule 8), lists and hashes over stdio.
- **Step 14.** If the live hash differs from the pinned one, it stores a pending listing, raises `tool_changes`, and refuses with `TOOL_CHANGED`.
- **Steps 15 and 16.** Otherwise it calls `tools/call` with the server's own tool name and a 60 s deadline, and gets the result.
- **Step 17.** It checks the result limit and appends `tool.called`.
- **Steps 18 to 20.** The reply goes back through the gateway and the link, and the shim turns it into the session's tool result.

## Records and invariants

Proposed. No new tables: the gateway keeps its working state in memory per run (processes, clients, counters, `callId` memory, held results) and reads `run_loadout_items` (plugins spec). `mcp_tool_listings.source` gains `gateway` and loses `runner`; the table gains `found_in_run_id` and the MCP revision the server spoke when listed (ADR 0024 rule 8); declared tools go; Needs you items use ADR 0018's records.

1. Every upstream call follows a passing allowlist check for its run, role and delivered name.
2. Each `callId` reaches a server at most once; nothing is retried.
3. A secret value exists only in the vault, and in memory or a process environment while a process or client that uses it lives.
4. No argument or result bytes are persisted: not in the database, events, logs or files.
5. At most one process per run and server version; none outlives its run.
6. A refused call reaches no server.

## HTTP and protocol additions

All proposed.

- **Link:** `tool.call` carries every tool call except `ask_owner` (shapes above); `blob.get` also serves held results; `tools.list` and `tools.listed` are retired; `question.ask` and `question.answer` stay, for `ask_owner`.
- **Routes:** `POST /api/settings/mcp-servers/{id}/runner-listing` is retired; `POST /api/settings/mcp-servers/{id}/tool-listing` covers local servers; `GET /api/settings/mcp-servers/{id}` adds `ownerPlugin`, the last listing's source, and the last failed start with its redacted stderr excerpt.

Tool-call codes, in `ToolCallResult.code` and `tool.called`:

| Code | Outcome | Meaning |
|---|---|---|
| `TOOL_NOT_ALLOWED` | refused | Not in the role's pinned allowlist |
| `TOOL_CHANGED` | refused | The live definition differs from the pinned hash |
| `CONCURRENCY_LIMITED`, `RATE_LIMITED` | refused | Over a limit |
| `RUN_NOT_ACTIVE`, `DUPLICATE_CALL` | refused | The run is stopping or ended; a `callId` was reused |
| `SECRET_UNSET`, `SECRET_UNCONFIRMED` | refused | A secret was removed or unconfirmed after the run pinned the tool |
| `PRIVATE_ADDRESS`, `REDIRECT_REFUSED` | failed | The guard refused the address or a redirect |
| `SERVER_AUTH_FAILED`, `SERVER_FAILED`, `SERVER_START_FAILED` | failed | The server refused the secret, failed, or didn't start |
| `CALL_TIMEOUT`, `RESULT_TOO_LARGE` | failed | Over the call's time or size |
| `GATEWAY_UNREACHABLE`, `CALL_OUTCOME_UNKNOWN` | failed | Set by the shim: the link was down, or dropped after the call was sent |

## Failure handling and recovery

| Failure | What happens |
|---|---|
| The factory is unreachable | Calls fail at once with `GATEWAY_UNREACHABLE`; the session continues; the link reconnects with its backoff |
| The link drops mid-call | `CALL_OUTCOME_UNKNOWN` after the deadline; the call is never resent, because it may have run |
| The factory restarts | Its processes, clients and in-memory state are gone; calls in flight end as above; the next call starts afresh |
| A local process crashes | Calls in flight fail with `SERVER_FAILED`; the next call restarts it, within the backoff |
| A remote server fails or times out | `SERVER_FAILED`, or `CALL_TIMEOUT` with a cancellation sent; no retry |
| A secret is deleted during a run | Running processes keep their environment until they stop; new starts fail with `SECRET_UNSET` |
| A server is archived during a run | Runs that pinned it keep using it; deleting it is refused (`SERVER_IN_USE`) |
| The run stops | Its processes stop and its clients close; later calls get `RUN_NOT_ACTIVE` |

MCP tool calls are not effect-ledger entries (proposed): they are the session's own actions within the loadout the owner pinned (ADR 0011 rule 7), they have no platform reference to reconcile by, and the gateway sends each at most once.

## Trust and permissions

- **What crosses each boundary.** Container to runner: tool names and arguments, over the SDK connection. Runner to factory: `tool.call`, over the authenticated runner link. Factory to server: the call, with secrets as headers or in the process environment. Only results come back.
- **The agent can't reach a server or a secret.** The container holds no MCP endpoint, configuration or secret, and neither does the runner.
- **A runner can do no more than its sessions:** only the pinned tools of leases it holds at their current epoch. Unpairing ends a stolen runner key (ADR 0008).
- **Local servers are third-party code next to the vault.** They must be kept from the data directory, the vault and its key (on the desktop, from the owner's DPAPI context too), from each other's directories, and from the factory's loopback listeners, the gateway's endpoint included. Rule 11 holds them back until ADR 0023's mechanism passes spike G-1.
- **Remote servers:** the guard blocks private addresses and redirects, so the gateway can't be turned against internal services; TLS is verified.
- **Pinned descriptions:** tool descriptions reach the model, so they are pinned by hash and reviewed with hidden characters flagged; a server can't change them under a run.
- **Results are untrusted data** for the agent. The gateway passes them through unchanged and never acts on them.
- **Owner actions:** adding a server, setting a secret, listing tools (which starts a local server) and accepting a listing (ADR 0011 rule 7).

## Portal

Terms follow PR #20's control room (https://github.com/arolariu/software-factory/pull/20).

- **Settings › MCP servers:** local servers say "Runs on the factory host as a separate low-privilege process" and show their command; List tools works for local servers; plugin-owned servers name their plugin and are read-only apart from secrets and listings; a failed start shows the redacted stderr excerpt; a secret in args gets a warning.
- **Needs you:** "Tools changed on acme-tracker during run 43: 1 changed, 1 removed" (`tool_changes`), opening the pending listing's diff.
- **Run page:** the Activity tab lists `tool.called` events (tool, outcome, duration, sizes); the side column lists each role's tools.
- **Configure run:** tools refused with `TOOL_CHANGED` or `LISTING_NEEDED` show the reason and the fix.

## Proofs and spikes before building

| Proof | Shows | If it fails |
|---|---|---|
| BYOC Proof 9, extended | Tools registered through Rust SDK 2.0.4 carry real MCP input schemas (nested objects, arrays, enums, `$ref`), return text, images, structured results and failures, run 4 calls at once, wait 60 s, and accept names up to the limit | The fallback endpoint (ADR 0017 rule 5) |
| G-1 Local isolation | In hosted, desktop and local mode, a local server can't read the data directory, the vault or its key, other working directories or the DPAPI context, and can't reach the factory's loopback listeners | Local servers stay unmerged; remote servers ship |
| G-2 MCP behaviour | Against a public remote server and common Node and Python stdio servers, on both revisions: the handshake of the server's revision (ADR 0024 rule 8), with the protocol version on every request on `2026-07-28` and the fallback to `initialize` when an older server answers `server/discover` with an error; paging, `tools/call`, content types, cancellation, list-changed | Adjust the client; refuse what doesn't work |
| G-3 Hash vectors | Tool-definition and tree hashes agree in TypeScript and Rust on a shared set of test vectors | Fix the canonical form before shipping |
| G-4 Link round trip | Latency direct and through the relay; results over one frame through `blob.get`; a link drop mid-call | Tune the limits; document the latency |

The [BYOC proofs plan](../plans/2026-11-29-byoc-runner-proofs.md) takes the extended Proof 9, G-1 and G-3 when it is next revised.

## Acceptance

1. A session calls a remote server's tool; the gateway adds the secret header; the result returns; one `tool.called` event holds metadata only.
2. A local server starts on its run's first call, serves later calls from the same process, stops after 10 minutes idle and when the run ends, and its environment holds only its own secrets.
3. A tool outside the role's allowlist is refused with `TOOL_NOT_ALLOWED`, and the server receives nothing.
4. A server whose tool definition changed answers `TOOL_CHANGED`; one `tool_changes` item appears per run and server; the session continues; new runs don't get the tool until the owner accepts the listing.
5. The 61st call in a minute gets `RATE_LIMITED`; a fifth concurrent call in a session gets `CONCURRENCY_LIMITED`; a call over 60 s gets `CALL_TIMEOUT` and the server receives a cancellation; a result over 1 MiB gets `RESULT_TOO_LARGE`.
6. With the factory unreachable, a call fails with `GATEWAY_UNREACHABLE` within a second, and the session continues.
7. A redirect or a private address is refused, and nothing is fetched from the target.
8. A canary secret value appears in no link traffic, runner file, container file, log, event or database row outside the vault.
9. No argument or result bytes appear in the database, the logs or the event log.
10. A reused `callId` reaches the server only once.
11. A server's sampling or elicitation request is refused; no resources or prompts are offered.
12. Built-in tools are unprefixed and present for their roles; `ask_owner` replaces `ask_requester`.
13. `POST /api/settings/mcp-servers/{id}/runner-listing`, `tools.list` and `tools.listed` no longer exist.

## Left to the builder

- The MCP client: PR #23's listing client extended, or the MCP TypeScript SDK; a new dependency is named in its PR (AGENTS.md).
- The exact environment allowlist per operating system.
- Whether the gateway checks arguments against the input schema before calling.
- A cap on local processes across all runs.
- How the in-memory state is kept per run.

## References

- [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)
- [Plugins and loadouts design](2026-11-29-plugins-and-loadouts-design.md) · [Runtime contract design](2026-11-29-runtime-contract-design.md) · [Skill and MCP server stores design](2026-11-28-skill-and-mcp-server-stores-design.md) · [BYOC runner design](2026-11-29-byoc-runner-design.md) · [BYOC runner proofs](../plans/2026-11-29-byoc-runner-proofs.md)
- Diagrams: [S9 · MCP tool call](../../architecture/diagrams/s9-mcp-tool-call.md) · [L5 · Plugin install to session](../../architecture/diagrams/l5-plugin-install-to-session.md) · [M5 · Customization versions](../../architecture/diagrams/m5-customization-versions.md) · [C3b · Runner components](../../architecture/diagrams/c3b-runner-components.md) · [D1 · Deployment and runner topologies](../../architecture/diagrams/d1-deployment-and-runner-topologies.md)
- [Glossary](../../../GLOSSARY.md) · [Runtime capability matrix](../../architecture/runtime-capability-matrix.md) · PR #23: https://github.com/arolariu/software-factory/pull/23

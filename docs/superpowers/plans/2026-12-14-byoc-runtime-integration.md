# BYOC Runner and Software Factory Runtime Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Connect `factory-runner` (`src-byoc/runner`) and Software Factory (`src/server/` + `src/web/`) end-to-end over iroh QUIC so a remote runner executes containerized Copilot SDK runs—with pinned skills, ADR 0016 plugins, ADR 0017 remote HTTPS MCP tools via a Factory MCP gateway, live console streaming, and `ask_owner` questions—under single-PR parity with `factory_managed`.

**Architecture:** Extend the existing newline-delimited JSON-RPC 2.0 runner-link protocol (`PROTOCOL_VERSION = 1`, capability-negotiated) with lease, loadout/blob, token, event, usage, tool, question, and git RPCs. On the runner, wire the existing `engine.rs`, `image.rs`, `git.rs`, `policy.rs`, `gate.rs`, and `session/adapter.rs` (refactored to an SDK MCP shim + `with_plugins` directory loading) into a `SessionManager` multiplexed over `LinkWorker`. On the Factory, add a token broker, lease store & capacity scheduler, immutable run-loadout pinner (`default_loadout_plugins` + `run_loadouts`), `src/server/mcp-gateway/` for remote HTTPS MCP calls, `src/server/runs/byoc/` validating pushes exclusively via GitHub API, and portal UI support.

**Tech Stack:** Node `24.22.3`, TypeScript `6.0.3`, Fastify `5.12.8`, `better-sqlite3` `13.2.0`, TypeBox `1.4.7`, Svelte `5.58.0`, Vitest `5.1.1`; Rust `1.95.0` edition 2024 (`iroh =1.5.0`, `copilot-sdk =2.0.4`, `bollard =0.21.1`, `gix =0.91.0`, `tokio =1.54.1`, `zeroize =1.9.2`). Zero new npm or Cargo dependencies.

**Spec:** [docs/superpowers/specs/2026-12-13-byoc-runtime-integration-design.md](../specs/2026-12-13-byoc-runtime-integration-design.md)

## Global Constraints

- Pin versions exactly: Node `24.22.3`, Rust `1.95.0` edition 2024, `cargo ... --locked`, `unsafe_code = "forbid"`, zero new npm or Cargo dependencies.
- Never add feature flags, preview modes, or automatic fallback between `byoc`, `factory_managed`, and `github_managed`; unavailable states come strictly from failed preconditions (ADR 0010, ADR 0011).
- Every table is written solely by its owning module; all SQLite migrations are forward-only `YYYYMMDDHHMMSS-<module>-<slug>.sql` (`v41+`), registered in `src/server/persistence/migrations.ts`, tested in `migrations.test.ts`, and allowlisted in `.containerignore` (with `!dir/` + `dir/**` pairs for new directories).
- Vault writes commit separately from `factory.sqlite`: compensate failed SQLite writes by deleting new vault refs, and delete replaced/revoked vault refs only after SQLite commits.
- MCP secrets and GitHub refresh tokens NEVER leave the Factory vault; runner local persistence (`lease.json`, `outbox.jsonl`, `pairing.json`) holds zero tokens, prompts, or secrets; `connection_token` is memory-only.
- Factory NEVER runs repository code or local `git` for a `byoc` run; all push/diff/document validation uses GitHub REST API.
- `run_local_session_events` stores redacted, bounded (`<= 4 KB`, 7-day retention) console excerpts matching `factory_managed`; `run_activity`, logs, and `byoc_tool_audit` are strictly metadata-only.
- Coverage thresholds (`95%` lines/statements/branches/functions on both server and Svelte UI via `npm run coverage`), `npm run check`, and `bash scripts/test-byoc.sh` must stay green.
- Automation scripts are Bash-only (`scripts/*.sh`); Rust unit tests live in sibling `tests.rs` modules; TypeScript tests colocate as `<module>.test.ts`.
- All commits include `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

## Review Focus

1. **Path traversal / symlink escape in `allowedWritePrefixes` and plugin loadout materialization:** A Planner/Reviewer attempting `/workspace/docs/plans/issue-42/../../../src/app.ts`, a symlink inside `docs/plans/issue-42/`, or a plugin bundle carrying `../`, hooks, or LSP configs MUST be blocked on the runner (`policy.rs`, `SessionManager`) and re-rejected on push by Factory's GitHub compare validator (pinned in Tasks 4, 5, and 9).
2. **Concurrent `token.get(copilot)` near the 70-minute expiry threshold:** Two parallel sessions requesting a Copilot token when `< 70 min` remain MUST serialize behind one per-runner single-flight refresh lock so GitHub's single-use refresh token is never raced and the runner is never falsely marked `needs_reauth` (pinned in Task 6).
3. **Stale epoch / post-revoke split-brain callbacks:** In-flight `tool.call`, `token.get(push)`, or `git.pushed` arriving with a stale `epoch` or after `lease.revoke` MUST be rejected with `-32010 LEASE_NOT_CURRENT` (`EPOCH_STALE` / `REVOKED`) without minting tokens, executing MCP calls, or confirming effects (pinned in Tasks 7 and 8).
4. **Oversized/redirected/drifted MCP responses and secret echoing in upstream errors:** An upstream HTTPS MCP server returning `> 1 MiB`, redirecting, echoing a secret header value in an error body, or mutating a tool's `inputSchema` mid-run MUST trigger `RESULT_TOO_LARGE` / `REDIRECT_REFUSED` / `TOOL_CHANGED`, scrub every resolved secret from returned errors, and keep `byoc_tool_audit` metadata-only (pinned in Task 7).
5. **Mid-turn link disconnect during `question.answer` and buffered `session.events`:** Answering an open question while the runner is briefly offline and flushing buffered `session.events` after reconnect MUST re-deliver the unacknowledged answer once on `hello.heldSessions` and deduplicate `seq <= last_acked_seq` without duplicating console rows (pinned in Tasks 5 and 8).

---

## File Structure

### Persistence & Shared Wire Types
- Create `src/server/persistence/20261213190000-runs-byoc-work-mode.sql` — `v41`: extend `runs.work_mode` & `run_defaults.work_mode` CHECK constraints with `'byoc'`; add `runs.runner_id`.
- Create `src/server/persistence/20261213190100-capabilities-run-loadouts.sql` — `v42`: `default_loadout_plugins`, `run_loadouts`, `run_loadout_items`, `run_loadout_blobs`.
- Create `src/server/persistence/20261213190200-byoc-leases-questions-audit.sql` — `v43`: `runners.engine_available`, `runners.copilot_token_lent`, `byoc_leases`, `byoc_questions`, `byoc_tool_audit`.
- Modify `src/server/persistence/migrations.ts`, `migrations.test.ts`, `.containerignore`.
- Modify `src/shared/api/schemas.ts`, `byoc-schemas.ts`, `capability-schemas.ts`, `src/shared/branch-metadata.ts` (and colocated `.test.ts`).

### Capabilities & Loadout Pinning
- Modify `src/server/capabilities/builtins.ts` — `ask_requester` → `ask_owner`; remove `submit_plan`/`submit_review` from `requiredTools`; align built-in planner/reviewer skills with scoped file writes.
- Modify `src/server/capabilities/loadouts.ts` & `module.ts` — per-role `plugins` persistence, preview validation, and `LOCAL_MCP_UNSUPPORTED` reporting.
- Create `src/server/capabilities/run-loadouts.ts` (+ `.test.ts`) — immutable per-run loadout resolution, generated ADR 0016 plugin tree (hooks/LSP stripped), SHA-256 blob storage, manifest/chunk reads.

### Rust Runner & Gateway (`src-byoc/`)
- Modify `src-byoc/runner/src/protocol.rs` (+ `tests.rs`) — full v1 session RPC types & `-32010 LEASE_NOT_CURRENT`.
- Modify `src-byoc/runner/src/factory_tools.rs` (+ `tests.rs`) — `ask_owner` rename.
- Modify `src-byoc/runner/src/policy.rs` (+ `tests.rs`) — scoped `allowed_write_prefixes` for `Planner` & `Reviewer`, shell denied for both.
- Modify `src-byoc/runner/src/gate.rs`, `session.rs`, `session/adapter.rs` (+ `tests.rs`) — remove container `McpServerSpec` secrets; add `ShimToolSpec` SDK registration + `with_plugins(["/loadout/plugin"])`.
- Modify `src-byoc/proofs/src/sessions.rs` & `sessions/rig.rs` — update for `ShimToolSpec` / `ask_owner` / `policy` signatures so workspace compiles cleanly.
- Create `src-byoc/runner/src/session_manager.rs` (+ `tests.rs`) — container/git/SDK pass orchestrator, atomic `lease.json` + `outbox.jsonl` + loadout blob cache, `recover_on_boot`, live `heldSessions` readoption.
- Modify `src-byoc/runner/src/link_client.rs`, `daemon.rs`, `control.rs` (+ `tests.rs`) — duplex JSON-RPC multiplexer, `welcome.gatewayAddr` / `gateway.relay_updated` persistence, live `runningSessions` & `engineAvailable`.
- Modify `src-byoc/gateway/src/tests.rs` — in-process relay/hole-punch integration test.

### Factory BYOC, MCP Gateway & Run Runtime
- Modify `src/server/identity/runner-grants.ts` (+ `.test.ts`) — `readGrant`, `replaceTokens`, `markNeedsReauth`.
- Create `src/server/byoc/token-broker.ts` (+ `.test.ts`) — single-flight Copilot token mint/refresh + `token.rotated`, repo token mint + `push_branch` reservation, automatic rotation.
- Create `src/server/mcp-gateway/module.ts`, `remote-client.ts`, `audit.ts` (+ `.test.ts`) — ADR 0017 7-step authz, guarded Streamable HTTP client, live schema-hash check (`TOOL_CHANGED`), limits, 60s `resultBlob`, `SANDBOX_UNAVAILABLE` for stdio, metadata-only audit.
- Create `src/server/byoc/leases.ts`, `scheduler.ts`, `tools.ts` (+ `.test.ts`) — lease & question store, capacity/account-limit scheduler, lapse/readoption, built-in tools & `ask_owner`.
- Modify `src/server/byoc/protocol.ts` & `module.ts` (+ `.test.ts`) — handle all session RPCs, relay propagation, console event ingestion, usage checkpoints.
- Create `src/server/runs/byoc/{context,github-validator,planning,pieces,conflicts,watch}.ts` (+ `.test.ts`) — single-PR BYOC phase handlers validating pushes strictly via GitHub REST API.
- Modify `src/server/runs/{types,capabilities,commands,reads,engine,module}.ts`, `src/server/persistence/run-store.ts`, `src/server/http/routes.ts`, `src/server/management/runtime.ts`, `src/server/identity/portal.ts`.

### Portal UI, Live E2E & Docs
- Modify `src/web/settings/DefaultLoadouts.svelte`, `RunnersPage.svelte`, `src/web/runs/{RunLaunch,RunDetailPage}.svelte`, `src/web/runs/labels.ts`, `src/web/work/CustomRunDialog.svelte` (+ `.test.ts`).
- Modify `src/server/byoc/runner-e2e.test.ts`, `scripts/prove-byoc.sh`, `docs/adr/0019-*.md`, `docs/adr/README.md`, `docs/architecture/{README,runtime-capability-matrix}.md`, `docs/architecture/diagrams/{c3a,c3b,s8,s9}*.md`.

---

### Task 1: Forward-Only SQLite Migrations (v41–v43), Shared Schemas & `.containerignore`

**Files:**
- Create: `src/server/persistence/20261213190000-runs-byoc-work-mode.sql`
- Create: `src/server/persistence/20261213190100-capabilities-run-loadouts.sql`
- Create: `src/server/persistence/20261213190200-byoc-leases-questions-audit.sql`
- Modify: `src/server/persistence/migrations.ts`, `src/server/persistence/migrations.test.ts`
- Modify: `src/shared/api/schemas.ts`, `src/shared/api/byoc-schemas.ts`, `src/shared/api/capability-schemas.ts`, `src/shared/branch-metadata.ts` (and their `.test.ts` files)
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `migrate()` and `hasCurrentSchema()` in `src/server/persistence/migrations.ts`.
- Produces:
  - Schema `v43`: `runs.work_mode` allows `'byoc'`, `runs.runner_id TEXT REFERENCES runners(id)` (`CHECK (work_mode <> 'byoc' OR runner_id IS NOT NULL)`); `run_defaults.work_mode` allows `'byoc'`; tables `default_loadout_plugins`, `run_loadouts`, `run_loadout_items`, `run_loadout_blobs`, `byoc_leases`, `byoc_questions`, `byoc_tool_audit`; columns `runners.engine_available` and `runners.copilot_token_lent`.
  - Wire schemas: `workMode` includes `'byoc'`; `startRun.runnerId?: uuid`; `runOptions.workModes.byoc`, `runOptions.byocRunners`; `runDetail.runnerId`, `runDetail.byocQuestions`; `answerRunQuestion: { answer: string }`; `RunnerSummaryDto.engineAvailable: boolean`; `RoleLoadout.plugins: string[]`, `RolePreview.plugins`, problem codes `PLUGIN_ARCHIVED | PLUGIN_MISSING | LOCAL_MCP_UNSUPPORTED`.

- [ ] **Step 1: Write failing migration and schema tests**

Add assertions in `src/server/persistence/migrations.test.ts`, `src/shared/api/schemas.test.ts`, `src/shared/api/byoc-schemas.test.ts`, `src/shared/api/capability-schemas.test.ts`, and `src/shared/branch-metadata.test.ts`:
- `schemaVersion === 43`, `hasCurrentSchema(db) === true`, inserting a `runs` row with `work_mode = 'byoc'` and `runner_id = NULL` fails `CHECK`, inserting with a valid `runner_id` succeeds, and inserting into `default_loadout_plugins`, `run_loadouts`, `run_loadout_items`, `run_loadout_blobs`, `byoc_leases`, `byoc_questions`, and `byoc_tool_audit` enforces `STRICT` types and FKs.
- `Value.Check(schemas.startRun, { ...base, workMode: 'byoc', runnerId: uuid }) === true`, `Value.Check(schemas.answerRunQuestion, { answer: 'blue' }) === true`, `Value.Check(RunnerSummaryDto, { ...base, engineAvailable: true }) === true`, `Value.Check(RoleLoadout, { skills: [], plugins: [uuid], tools: [] }) === true`, and `parseRunBranchSnapshot` accepts `workMode: 'byoc'`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/shared/api/schemas.test.ts src/shared/api/byoc-schemas.test.ts src/shared/api/capability-schemas.test.ts src/shared/branch-metadata.test.ts`
Expected: FAIL (`schemaVersion` mismatch and schema validation failures).

- [ ] **Step 3: Create the three forward-only SQL migrations, register them, update wire schemas, and update `.containerignore`**

- `20261213190000-runs-byoc-work-mode.sql`: recreate `run_defaults` and `runs` (preserving all existing columns, indexes, and rows) with `work_mode IN ('github_managed', 'factory_managed', 'byoc')` and `runner_id TEXT REFERENCES runners(id)` + `CHECK (work_mode <> 'byoc' OR runner_id IS NOT NULL)` on `runs`.
- `20261213190100-capabilities-run-loadouts.sql`: create STRICT tables `default_loadout_plugins (user_id, role, plugin_id)`, `run_loadouts (run_id, role, digest, created_at)`, `run_loadout_items (run_id, role, item_kind, delivered_name, source_id, source_version, server_tool_name, schema_hash, definition_json)`, and `run_loadout_blobs (sha256 PRIMARY KEY, size_bytes, content BLOB, created_at)`.
- `20261213190200-byoc-leases-questions-audit.sql`: add `engine_available` and `copilot_token_lent` (`INTEGER NOT NULL DEFAULT 0 CHECK (... IN (0, 1))`) to `runners`; create STRICT tables `byoc_leases`, `byoc_questions`, and `byoc_tool_audit` with indexes `byoc_leases_active_by_runner`, `byoc_leases_by_run`, `byoc_questions_open_by_run`, and `byoc_tool_audit_by_run`.
- Register all three in `src/server/persistence/migrations.ts` (`requiredTables` and `requiredIndexes`), add the SQL files to `.containerignore`, and update `src/shared/api/{schemas,byoc-schemas,capability-schemas}.ts` and `src/shared/branch-metadata.ts` (keep `RoleLoadout.plugins` defaulted/optional where legacy tests construct payloads, or update callers consistently).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/shared/api/schemas.test.ts src/shared/api/byoc-schemas.test.ts src/shared/api/capability-schemas.test.ts src/shared/branch-metadata.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/server/persistence/ src/shared/
git commit -m "feat(byoc): add v41-v43 migrations and BYOC runtime wire schemas" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 2: Built-In Tool Alignment, `default_loadout_plugins`, and Immutable Per-Run Loadout Pinning

**Files:**
- Modify: `src/server/capabilities/builtins.ts`
- Modify: `src/server/capabilities/loadouts.ts`, `src/server/capabilities/loadouts.test.ts`
- Modify: `src/server/capabilities/module.ts`, `src/server/capabilities/module.test.ts`
- Create: `src/server/capabilities/run-loadouts.ts`, `src/server/capabilities/run-loadouts.test.ts`
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `SkillStore`, `PluginStore`, `McpServerStore`, `LoadoutStore` in `src/server/capabilities/`.
- Produces:
  - `builtInServer.declaredTools` uses `'ask_owner'` (not `'ask_requester'`); `requiredTools` is `{ planner: ['get_run_context'], implementer: ['get_run_context'], reviewer: ['get_run_context'] }`.
  - `LoadoutStore` extended to persist and preview `roles[role].plugins: string[]`, reporting `PLUGIN_ARCHIVED`, `PLUGIN_MISSING`, and `LOCAL_MCP_UNSUPPORTED` (when a chosen MCP server has `transport === 'local'`).
  - `createRunLoadoutStore(db, { skills, plugins, servers, loadouts, now })` returning:
    - `pinForRun(requester: Requester, runId: string): Record<'planner' | 'implementer' | 'reviewer', { digest: string }>` (throws `ApiFailure('CAPABILITY_UNAVAILABLE')` with problem codes if any role preview is not ready).
    - `getManifest(runId: string, role: Role, digest: string): PinnedLoadoutManifest | null` (returns `{ digest, files: Array<{ path, sha256, size, mode }>, mcpTools: Array<{ name, description, inputSchema, schemaHash }>, builtinTools: string[] }` with zero secrets).
    - `readBlobChunk(runId: string, role: Role, sha256: string, offset: number, length: number): { dataBase64: string; totalSize: number; eof: boolean } | null` (verifies `sha256` belongs to `(runId, role)`'s pinned manifest; caps `length <= 262_144`).
    - `findPinnedMcpTool(runId: string, role: Role, deliveredName: string): PinnedMcpToolItem | null`.
  - Exposed as `stores.runLoadouts` on `CapabilityStores`.

- [ ] **Step 1: Write failing tests for builtins, `default_loadout_plugins`, and `run-loadouts`**

In `src/server/capabilities/loadouts.test.ts` and `src/server/capabilities/run-loadouts.test.ts`:
- Updating default loadouts with `plugins: [pluginId]` persists across `read()`, rejects archived/unknown plugins (`PLUGIN_ARCHIVED`, `PLUGIN_MISSING`), and flags `LOCAL_MCP_UNSUPPORTED` in `preview()` when a `local` MCP server tool is selected.
- `pinForRun()` snapshots standalone skills under `skills/<name>/...` and selected plugins' `skills/`, `agents/`, and `rules/` files into a generated `plugin/` tree (stripping any `hooks/` or `.lsp.json` entries), namespaces remote HTTP MCP tools as `<server>__<tool>` (sanitizing invalid chars, refusing `> 64` chars or collisions), stores content-addressed blobs, and ensures zero vault secret values appear in `run_loadout_items` or `run_loadout_blobs`.
- `readBlobChunk()` serves 256 KiB chunks for pinned hashes and returns `null` for any blob hash not referenced by that `(runId, role)`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/capabilities/loadouts.test.ts src/server/capabilities/run-loadouts.test.ts src/server/capabilities/module.test.ts`
Expected: FAIL (`run-loadouts.ts` missing, `plugins` rejected by `loadouts.ts`).

- [ ] **Step 3: Implement builtins update, `default_loadout_plugins` in `loadouts.ts`, and `run-loadouts.ts`**

- Update `src/server/capabilities/builtins.ts`: rename `ask_requester` → `ask_owner` across skills, agents, and `builtInServer`; update `requiredTools` to `['get_run_context']` per role; update `factory-planner` and `factory-reviewer` built-in skill instructions to write `docs/plans/issue-<num>/{adr,plan}.md` and `docs/plans/issue-<num>/reviews/piece-<id>-round-<n>.md`.
- Update `src/server/capabilities/loadouts.ts` to read/write `default_loadout_plugins` and validate plugins + reject `local` MCP transport in preview (`LOCAL_MCP_UNSUPPORTED`).
- Create `src/server/capabilities/run-loadouts.ts` implementing `createRunLoadoutStore` (generating a deterministic `plugin/.claude-plugin/plugin.json` / Agent Plugins 1.0 manifest with `name: "factory-loadout-<role>"`, computing canonical SHA-256 `digest` over sorted files + tool hashes, and resolving `<server>__<tool>` names). Wire into `src/server/capabilities/module.ts` and add to `.containerignore`.

- [ ] **Step 4: Run capability tests to verify they pass**

Run: `npx vitest run src/server/capabilities/`
Expected: PASS (all capability unit tests green; update any existing test asserting `ask_requester` or `submit_plan` required).

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/server/capabilities/
git commit -m "feat(capabilities): add default loadout plugins and immutable BYOC run loadouts" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 3: Runner-Link Wire Protocol Extension (TS + Rust), Relay Propagation & In-Process Relay Test

**Files:**
- Modify: `src/server/byoc/protocol.ts`, `src/server/byoc/protocol.test.ts`
- Modify: `src/server/byoc/module.ts`, `src/server/byoc/module.test.ts`
- Modify: `src-byoc/runner/src/protocol.rs`, `src-byoc/runner/src/protocol/tests.rs`
- Modify: `src-byoc/runner/src/link_client.rs`, `src-byoc/runner/src/link_client/tests.rs`
- Modify: `src-byoc/gateway/src/tests.rs`

**Interfaces:**
- Consumes: `LinkAddr`, `parseJsonRpcMessage` (`src/server/byoc/protocol.ts`), `JsonRpcMessage` (`src-byoc/runner/src/protocol.rs`), `LinkEndpoint` (`src-byoc/link/src/lib.rs`).
- Produces:
  - Constant `RPC_LEASE_NOT_CURRENT = -32010` (TS) and `ERR_LEASE_NOT_CURRENT: i64 = -32010` (Rust).
  - Typed parsers/encoders on BOTH sides for:
    - Extended `hello` (`capabilities`, `engineAvailable`, `heldSessions`), `welcome` (`capabilities`, `gatewayAddr`), `heartbeat` (`engineAvailable`).
    - Factory → Runner: `lease.offer`, `lease.revoke`, `question.answer`, `token.rotated`, `gateway.relay_updated`.
    - Runner → Factory: `loadout.get`, `blob.get`, `token.get`, `session.state`, `session.events`, `usage.report`, `tool.call`, `question.ask`, `git.pushed`.
  - Relay update behavior: `welcome` always carries `gatewayAddr`; `updateSettings` pushes `gateway.relay_updated` before restarting gateway when switching to explicit `url` or `none`; runner `LinkWorker` atomically updates `pairing.json` under `pairing.lock`.

- [ ] **Step 1: Write failing protocol, relay propagation, and in-process relay tests**

- In `src/server/byoc/protocol.test.ts` and `src-byoc/runner/src/protocol/tests.rs`: round-trip tests for all 14 new/extended RPC methods, redaction of `token.get` responses in Rust `Debug`, rejection of unknown fields and `> 1 MiB` frames, and `-32010 LEASE_NOT_CURRENT` error data encoding.
- In `src/server/byoc/module.test.ts` and `src-byoc/runner/src/link_client/tests.rs`: verify `welcome.gatewayAddr` updates `pairing.json` and `gateway.relay_updated` persists a new relay URL before reconnect.
- In `src-byoc/gateway/src/tests.rs`: `gateway_validates_relay_settings_and_forwards_session_rpc_frames` — verify `RelaySetting::{None, N0, Url}` init parsing, confirm `direct_paths: false` with `RelaySetting::None` fails cleanly, and verify bidirectional forwarding of `lease.offer`, `tool.call`, and `gateway.relay_updated` frames over real loopback QUIC (live `n0`/custom relay path + hole-punch upgrade is verified in Task 11 via `scripts/prove-byoc.sh`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/byoc/protocol.test.ts src/server/byoc/module.test.ts` and `cargo test --manifest-path src-byoc/Cargo.toml --locked -p factory-runner -p factory-gateway`
Expected: FAIL (unimplemented RPC methods and relay test).

- [ ] **Step 3: Implement symmetric TS & Rust protocol types, relay propagation, and in-process relay test**

- Extend `src/server/byoc/protocol.ts` with TypeBox schemas for every new runner→factory request and typed builders for every factory→runner request/notification (plus parsing responses/errors to factory→runner requests like `lease.offer`, `lease.revoke`, `question.answer`).
- Extend `src-byoc/runner/src/protocol.rs` with matching serde structs (`#[serde(rename_all = "camelCase")]`), redacting `token.get` results in `Debug`.
- Wire `welcome.gatewayAddr` and `gateway.relay_updated` in `src/server/byoc/module.ts` and `src-byoc/runner/src/link_client.rs`.
- Add `gateway_validates_relay_settings_and_forwards_session_rpc_frames` to `src-byoc/gateway/src/tests.rs` (zero new Cargo crates).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/byoc/protocol.test.ts src/server/byoc/module.test.ts` and `cargo test --manifest-path src-byoc/Cargo.toml --locked -p factory-runner -p factory-gateway`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/byoc/protocol.ts src/server/byoc/protocol.test.ts src/server/byoc/module.ts src/server/byoc/module.test.ts src-byoc/runner/src/protocol.rs src-byoc/runner/src/protocol/tests.rs src-byoc/runner/src/link_client.rs src-byoc/runner/src/link_client/tests.rs src-byoc/gateway/src/tests.rs
git commit -m "feat(byoc): extend runner-link JSON-RPC protocol and relay propagation" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 4: Runner Scoped Write Policy, `ask_owner`, SDK MCP Shim & Plugin Directory Registration

**Files:**
- Modify: `src-byoc/runner/src/factory_tools.rs`, `src-byoc/runner/src/factory_tools/tests.rs`
- Modify: `src-byoc/runner/src/policy.rs`, `src-byoc/runner/src/policy/tests.rs`
- Modify: `src-byoc/runner/src/gate.rs`, `src-byoc/runner/src/gate/tests.rs`
- Modify: `src-byoc/runner/src/session.rs`, `src-byoc/runner/src/session/tests.rs`
- Modify: `src-byoc/runner/src/session/adapter.rs`, `src-byoc/runner/src/session/adapter/tests.rs`
- Modify: `src-byoc/proofs/src/sessions.rs`, `src-byoc/proofs/src/sessions/rig.rs`

**Interfaces:**
- Consumes: `copilot_sdk::SessionPluginOptions::with_directories`, `copilot_sdk::Tool`, `ToolForwarder` (`factory_tools.rs`).
- Produces:
  - `FactoryTool::AskOwner` with wire name `"ask_owner"`.
  - `policy::WriteScope { allowed_prefixes: Vec<String> }` and `policy::decide_scoped(role: Role, permission: &Permission, gate: &ToolGate, scope: &WriteScope) -> Decision` (blocking `.git`, `.github/workflows`, `..` traversal, and any write outside `allowed_prefixes` for `Planner`/`Reviewer`; blocking `Shell` for `Planner` and `Reviewer`).
  - `session::ShimToolSpec { name: String, description: String, input_schema: Value, schema_hash: String }` in `LoadoutSpec`; `SessionPlan` carries `plugin_directories: Vec<&'static str>` (`["/loadout/plugin"]`), `shim_tools: Vec<ShimToolSpec>`, and **no** `mcp_servers`.
  - `adapter::create` / `adapter::resume` registers every `ShimToolSpec` as an SDK client tool backed by `ToolForwarder`, passes empty MCP server map, and configures `.with_plugins(|p| p.with_directories(plan.plugin_directories.iter().copied()))`.

- [ ] **Step 1: Write failing tests (including Review Focus #1 path-traversal cases)**

- In `src-byoc/runner/src/policy/tests.rs`:
  - `planner_and_reviewer_can_write_only_inside_allowed_prefixes`: allow `/workspace/docs/plans/issue-42/plan.md`, deny `/workspace/docs/plans/issue-42/../../../src/app.ts` (**Review Focus #1**), deny `/workspace/src/main.rs`, deny `/workspace/.git/config`, deny `/workspace/.github/workflows/ci.yml`, deny `Permission::Shell` for both `Planner` and `Reviewer`.
- In `src-byoc/runner/src/factory_tools/tests.rs`: assert `FactoryTool::AskOwner.name() == "ask_owner"`.
- In `src-byoc/runner/src/session/tests.rs` and `src-byoc/runner/src/session/adapter/tests.rs`:
  - `plan_session` includes `plugin_directories: vec!["/loadout/plugin"]`, adds each `ShimToolSpec.name` to `available_tools`, verifies `tool_definition_hash` against `schema_hash` (refusing mismatched hashes), and configures zero container MCP servers.
  - Invoking a registered `ShimToolSpec` handler forwards `(tool_name, args)` to `ToolForwarder` and maps `ok` / `tool_error` / `refused` / `failed` to `ToolResult`.

- [ ] **Step 2: Run Rust tests to verify they fail**

Run: `cargo test --manifest-path src-byoc/Cargo.toml --locked -p factory-runner`
Expected: FAIL (missing `AskOwner`, `WriteScope`, `ShimToolSpec`, `plugin_directories`).

- [ ] **Step 3: Implement policy, factory_tools, gate, session, adapter & proofs updates**

- Update `factory_tools.rs`: rename `AskRequester` → `AskOwner` (`"ask_owner"`), drop `SubmitPlan`/`SubmitReview` from default `tools_for` (or keep enum variants optional without requiring them).
- Update `policy.rs`: give `Planner` and `Reviewer` `WRITE_TOOLS` (`create`, `edit`, `apply_patch`), remove `SHELL_TOOLS` from `Reviewer`, add `WriteScope` checking lexical normalized path containment inside `/workspace/<prefix>` while always forbidding `.git` and `.github/workflows`.
- Refactor `gate.rs`, `session.rs`, and `session/adapter.rs`: remove `McpServerSpec`/`McpTransport` container config; add `ShimToolSpec` hash verification + SDK `Tool` registration + `SessionPluginOptions::with_directories(["/loadout/plugin"])`; pass `WriteScope` into `GatePermissions`.
- Update `src-byoc/proofs/src/sessions.rs` and `src-byoc/proofs/src/sessions/rig.rs` to match the updated signatures.

- [ ] **Step 4: Run full Rust workspace check & tests**

Run: `cargo clippy --manifest-path src-byoc/Cargo.toml --workspace --all-targets --locked -- -D warnings && cargo test --manifest-path src-byoc/Cargo.toml --workspace --locked`
Expected: PASS with zero warnings.

- [ ] **Step 5: Commit**

```bash
git add src-byoc/runner/src/ src-byoc/proofs/src/
git commit -m "feat(byoc-runner): add scoped write policy, SDK MCP shim, and plugin registration" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 5: Runner Duplex Link Multiplexer & `SessionManager` (`src-byoc/runner/`)

**Files:**
- Create: `src-byoc/runner/src/session_manager.rs`, `src-byoc/runner/src/session_manager/tests.rs`
- Modify: `src-byoc/runner/src/lib.rs`
- Modify: `src-byoc/runner/src/link_client.rs`, `src-byoc/runner/src/link_client/tests.rs`
- Modify: `src-byoc/runner/src/daemon.rs`, `src-byoc/runner/src/daemon/tests.rs`
- Modify: `src-byoc/runner/src/control.rs`, `src-byoc/runner/src/control/tests.rs`

**Interfaces:**
- Consumes: `Engine`, `image::ensure_image`, `git`, `session::adapter`, `protocol` types, `atomic::write_private_atomic`, `paths::session_paths`.
- Produces:
  - `LinkHandle` in `link_client.rs`: `async fn call<P: Serialize, R: DeserializeOwned>(&self, method: &str, params: &P) -> Result<R, LinkCallError>` (fails fast with `LinkCallError::Disconnected` when link is down; multiplexes concurrent requests over the single QUIC stream).
  - `SessionManager::new(data_dir, runtime_backend)` with:
    - `async fn recover_on_boot(&self)` (stops/removes surviving labeled containers and deletes `<data>/sessions/*`).
    - `async fn handle_lease_offer(&self, offer: LeaseOfferParams, link: LinkHandle) -> LeaseOfferResult`.
    - `async fn handle_lease_revoke(&self, revoke: LeaseRevokeParams)`.
    - `async fn handle_question_answer(&self, answer: QuestionAnswerParams)`.
    - `async fn handle_token_rotated(&self)` (fetches refreshed Copilot token and calls `adapter::install_token` on every active session).
    - `async fn abort_all_and_cleanup(&self)` (called on `runner.unpaired` / `LinkError::Refused`).
    - `async fn held_sessions(&self) -> Vec<HeldSessionSummary>` and `async fn telemetry(&self) -> RunnerTelemetry { running_sessions, parked_sessions, engine_available }`.

- [ ] **Step 1: Write failing tests (including Review Focus #1 and #5)**

In `src-byoc/runner/src/session_manager/tests.rs` and `src-byoc/runner/src/link_client/tests.rs`:
- **Mocked backend lifecycle test:** `lease.offer` accepted → fetches `loadout.get` + `blob.get` (verifies SHA-256; rejects a manifest entry with `../`, symlink, `hooks/`, or `.lsp.json` — **Review Focus #1**) → clones → starts container → executes turn → forwards `tool.call` & `question.ask` → receives `question.answer` → pushes commits & sends `git.pushed` → sends `usage.report` & `session.state: ended` → removes container and `<data>/sessions/<id>`.
- **Capacity & engine refusal:** returns `{ accepted: false, reason: "CAPACITY_FULL" }` when at limit and `"ENGINE_UNAVAILABLE"` when engine probe fails.
- **Disconnect outbox + `heldSessions` readoption (Review Focus #5):** drop the link mid-turn while events queue in `outbox.jsonl` and `question.ask` awaits; reconnect and verify `hello.heldSessions` reports `(leaseId, epoch, lastAckedSeq)`, buffered events flush monotonically, and late `question.answer` resolves the waiting call.
- **Daemon restart reaping:** pre-populate `<data>/sessions/old-1/lease.json` + mock labeled container; `recover_on_boot()` stops/removes the container and deletes `<data>/sessions/old-1` (zero `connection_token` on disk).
- **Revoke & unpair:** `lease.revoke` and `runner.unpaired` immediately abort the turn, skip push, and remove the container.

- [ ] **Step 2: Run Rust tests to verify they fail**

Run: `cargo test --manifest-path src-byoc/Cargo.toml --locked -p factory-runner`
Expected: FAIL (`session_manager` missing, `LinkWorker` returns `Method not found` for `lease.offer`).

- [ ] **Step 3: Implement `SessionManager`, duplex `LinkWorker` multiplexing, and `daemon.rs` / `control.rs` wiring**

- Introduce an internal `SessionBackend` trait in `session_manager.rs` (default production impl uses `Engine`, `git.rs`, and `session::adapter`; unit tests plug a deterministic in-memory fake backend).
- Enforce `<= 4 KB` redaction/truncation on runner-side `session.events` payloads (scrubbing `ghu_`/`ghr_`/`gho_`/bearer tokens), 10-minute `ask_owner` timeout, post-turn checkout check against `.git`/`.github/workflows`/`allowedWritePrefixes` before `git.rs` push, and zero secrets in `lease.json`/`outbox.jsonl`.
- Upgrade `link_client.rs` to route inbound factory requests/notifications to `SessionManager` without blocking the frame reader, carry live `runningSessions`/`parkedSessions`/`engineAvailable` in `hello` + `heartbeat`, and expose `runningSessions`/`engineAvailable` in `LinkSnapshot` (`control.rs`).
- Wire `SessionManager::recover_on_boot()` and `LinkWorker::run(..., session_manager)` inside `daemon.rs`.

- [ ] **Step 4: Run Rust fmt, clippy, and unit tests**

Run: `cargo fmt --manifest-path src-byoc/Cargo.toml --all -- --check && cargo clippy --manifest-path src-byoc/Cargo.toml --workspace --all-targets --locked -- -D warnings && cargo test --manifest-path src-byoc/Cargo.toml --workspace --locked`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-byoc/runner/src/
git commit -m "feat(byoc-runner): add SessionManager and duplex runner-link multiplexer" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 6: Factory BYOC Token Broker (`runner-grants.ts` & `token-broker.ts`)

**Files:**
- Modify: `src/server/identity/runner-grants.ts`, `src/server/identity/runner-grants.test.ts`
- Create: `src/server/byoc/token-broker.ts`, `src/server/byoc/token-broker.test.ts`
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `CredentialVault`, `RunnerCopilotGrantStore`, repository connection token reader from `identity`, `RunEffects` (`reserve` for `push_branch`).
- Produces:
  - `RunnerCopilotGrantStore` methods:
    - `readGrant(runnerId: string): ActiveRunnerGrant | null`
    - `replaceTokens(runnerId: string, expectedGrantId: string, tokens: Tokens): boolean`
    - `markNeedsReauth(runnerId: string, expectedGrantId: string): void`
  - `createByocTokenBroker(deps)` returning:
    - `issueToken(input: { runnerId: string; lease: ValidatedLease; kind: 'copilot' | 'repository'; purpose?: 'initial' | 'refresh' | 'clone' | 'push'; branch?: string; headSha?: string }): Promise<{ token: string; expiresInSecs: number }>`
    - `rotateIfLent(runnerId: string, reason: 'idle' | 'run_stopped' | 'lapsed' | 'unpaired'): Promise<void>`

- [ ] **Step 1: Write failing tests (including Review Focus #2 concurrent refresh serialization)**

In `src/server/identity/runner-grants.test.ts` and `src/server/byoc/token-broker.test.ts`:
- `replaceTokens` writes new vault entry, updates SQLite, and deletes old vault entry only after commit; rolls back vault entry if `expectedGrantId` changed.
- `issueToken(copilot)` returns existing access token when `>= 70 min` remain; when `< 70 min` remain, refreshes via GitHub token endpoint, persists rotated tokens, and invokes `onCopilotRotated(runnerId)`.
- **Review Focus #2:** Fire 3 concurrent `issueToken(copilot)` calls for the same runner when 65 min remain — assert the GitHub `refresh_token` POST is called **exactly once**, all 3 callers receive the fresh token, and the runner stays `'active'` (not `needs_reauth`).
- `issueToken(repository, push)` refuses mismatched `branch !== lease.branchName` or `pushBranch === false`, reserves `push_branch` in `run_effects`, and never returns a refresh token.
- `rotateIfLent()` rotates the runner's grant once when `copilot_token_lent === 1` and clears the flag (and skips when `0`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/identity/runner-grants.test.ts src/server/byoc/token-broker.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `runner-grants.ts` extensions and `src/server/byoc/token-broker.ts`**

- Implement `readGrant`, `replaceTokens`, and `markNeedsReauth` in `src/server/identity/runner-grants.ts`.
- Create `src/server/byoc/token-broker.ts` with a `Map<string, Promise<Tokens>>` per-runner single-flight refresh lock, 70-minute (`4_200_000 ms`) refresh threshold, 5s GitHub HTTP timeout, and `onCopilotRotated` callback. Add to `.containerignore`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/identity/runner-grants.test.ts src/server/byoc/token-broker.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/server/identity/runner-grants.ts src/server/identity/runner-grants.test.ts src/server/byoc/token-broker.ts src/server/byoc/token-broker.test.ts
git commit -m "feat(byoc): add per-runner Copilot and repository token broker" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 7: Factory MCP Gateway (`src/server/mcp-gateway/`)

**Files:**
- Create: `src/server/mcp-gateway/audit.ts`, `src/server/mcp-gateway/audit.test.ts`
- Create: `src/server/mcp-gateway/remote-client.ts`, `src/server/mcp-gateway/remote-client.test.ts`
- Create: `src/server/mcp-gateway/module.ts`, `src/server/mcp-gateway/module.test.ts`
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `RunLoadoutStore.findPinnedMcpTool`, `McpServerStore` (version config, vault secret resolution, `recordListing`), `createGuardedTransport` (`src/server/capabilities/network-guard.ts`), `canonicalJson` (`src/server/capabilities/tool-definitions.ts`).
- Produces:
  - `createMcpGateway(deps)` returning:
    - `callTool(ctx: { runId: string; sessionRowId: string; leaseId: string; role: Role; callId: string; tool: string; arguments: Record<string, unknown> }): Promise<McpToolCallResult>`
    - `readResultBlobChunk(leaseId: string, sha256: string, offset: number, length: number): { dataBase64: string; totalSize: number; eof: boolean } | null`
    - `closeForRun(runId: string): void`
    - `closeAll(): void`

- [ ] **Step 1: Write failing tests (including Review Focus #3 and #4)**

In `src/server/mcp-gateway/{audit,remote-client,module}.test.ts`:
- 7-step authorization order: refuses inactive run (`RUN_NOT_ACTIVE`), duplicate `callId` within 10 min (`DUPLICATE_CALL`), unpinned tool (`TOOL_NOT_ALLOWED`), `> 4` concurrent calls/session (`CONCURRENCY_LIMITED`), `> 60` calls/min/run (`RATE_LIMITED`), `local`/`stdio` transport (`SANDBOX_UNAVAILABLE`), unset/unconfirmed secret (`SECRET_UNSET`/`SECRET_UNCONFIRMED`).
- **Review Focus #4:**
  - Remote server returns `tools/list` with mutated `inputSchema` → refuses with `TOOL_CHANGED`, records pending listing (`source: 'listed'`) in `mcp_tool_listings`, invokes `onToolChanged(runId, serverName, diff)`.
  - Remote server responds with `> 1 MiB` → refuses with `RESULT_TOO_LARGE`; response between frame threshold and 1 MiB returns `resultBlob` readable via `readResultBlobChunk` for 60s and only for that `leaseId`.
  - Remote server returns 302 redirect → `REDIRECT_REFUSED`; returns 500 echoing resolved vault secret `"super_secret_42"` → returned `message` has `"super_secret_42"` replaced with `"[secret]"`.
  - `byoc_tool_audit` row contains timing/sizes/outcome only — zero arguments, results, or secret values.
- 60s timeout sends MCP `notifications/cancelled` and returns `CALL_TIMEOUT`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/mcp-gateway/`
Expected: FAIL (files do not exist yet).

- [ ] **Step 3: Implement `audit.ts`, `remote-client.ts`, and `module.ts`**

- `remote-client.ts`: Streamable HTTP MCP client over `HttpTransport` (`createGuardedTransport()`), resolving `${NAME}` headers in memory per server client, running `initialize` + paged `tools/list` + canonical hash map on first call per `(runId, serverId, serverVersion)`, 60s `tools/call` timeout + cancellation notification, 10-min idle eviction, secret scrubbing on all error strings.
- `audit.ts`: writes metadata-only rows to `byoc_tool_audit` (via `byoc` owner callback or injected store writer to strictly respect ADR 0021 table ownership!).
- `module.ts`: orchestrates the 7-step check, sliding-window rate/concurrency counters, 10-min `callId` cache, and 60s in-memory `resultBlob` map. Add `!src/server/mcp-gateway/` + `src/server/mcp-gateway/**` and file lines to `.containerignore`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/mcp-gateway/`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/server/mcp-gateway/
git commit -m "feat(mcp-gateway): add ADR 0017 Factory MCP gateway for remote HTTPS servers" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 8: Factory Lease Store, Scheduler, Built-in Tools, Questions & Session Event Pipeline (`src/server/byoc/`)

**Files:**
- Create: `src/server/byoc/leases.ts`, `src/server/byoc/leases.test.ts`
- Create: `src/server/byoc/scheduler.ts`, `src/server/byoc/scheduler.test.ts`
- Create: `src/server/byoc/tools.ts`, `src/server/byoc/tools.test.ts`
- Modify: `src/server/byoc/module.ts`, `src/server/byoc/module.test.ts`
- Modify: `src/server/byoc/store.ts` (update `engineAvailable` & `copilotTokenLent` columns on `runners`)
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `ByocTokenBroker`, `McpGateway`, `RunLoadoutStore`, `RunStore` + `ConsoleEventBus` + `captureCost` (injected callbacks so `byoc` never writes `runs` tables directly — ADR 0021).
- Produces on `ByocModule`:
  - `enqueueLease(input: NewByocLeaseInput): ByocLeaseRecord`
  - `getLease(leaseId: string): ByocLeaseRecord | null`
  - `getActiveLeaseForSession(sessionRowId: string): ByocLeaseRecord | null`
  - `revokeRunLeases(runId: string, reason: string): Promise<void>`
  - `listOpenQuestions(runId: string): ByocQuestionRecord[]`
  - `answerQuestion(requester: Requester, runId: string, questionId: string, answer: string): ByocQuestionRecord`
  - `availableRunnersForRun(requester: Requester): ByocRunOptionRunner[]`

- [ ] **Step 1: Write failing tests (including Review Focus #3 and #5)**

In `src/server/byoc/{leases,scheduler,tools,module}.test.ts`:
- **Scheduler:** respects `account_session_limit` (default 3) and each runner's `capacity`; never blocks runner B when runner A is full; transitions `queued → offered` in SQLite before calling `gateway.send`; times out unanswered offers after 60s and fails after 3 consecutive declines/timeouts.
- **Lapse & readoption:** 3 min without heartbeat moves `active` leases to `lapsed`; reconnect within 30 min with matching `hello.heldSessions` readopts at `epoch + 1`; missing session in `heldSessions` fails with `SESSION_MISSING`; expiry after 30 min fails with `RUNNER_LOST` and rotates Copilot grant.
- **Review Focus #3:** stale `epoch` or revoked lease on `tool.call`, `token.get`, `git.pushed`, or `session.events` returns `-32010 LEASE_NOT_CURRENT` (`EPOCH_STALE` / `REVOKED`) without side effects.
- **Review Focus #5:** `question.ask` creates open `byoc_questions` row; `answerQuestion` while runner is offline persists `'answered'` (`delivered = 0`); on `hello.heldSessions`, Factory sends `question.answer` once and marks `delivered = 1`; replaying `session.events` with `seq <= last_acked_seq` is a no-op returning `{ ackedSeq }` without duplicating `run_local_session_events`.
- **Built-in tools:** `get_run_context` returns fenced untrusted data; `report_progress` caps at 200 chars & 1/min; `report_finding` caps at 10/run.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/byoc/leases.test.ts src/server/byoc/scheduler.test.ts src/server/byoc/tools.test.ts src/server/byoc/module.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `leases.ts`, `scheduler.ts`, `tools.ts`, and wire handlers into `src/server/byoc/module.ts`**

- `leases.ts`: CRUD & state transitions for `byoc_leases`, `byoc_questions`, and `byoc_tool_audit` (sole writer per ADR 0021).
- `scheduler.ts`: single-flight pass triggered by lease enqueue/completion, `hello`, `heartbeat`, settings update, and 30s safety interval.
- `tools.ts`: handlers for `get_run_context`, `report_progress`, `report_finding`, and `question.ask`.
- `module.ts`: wire all new JSON-RPC frames (`loadout.get`, `blob.get` checking loadout blobs then 60s MCP `resultBlob`, `token.get`, `tool.call`, `question.ask`, `session.state`, `session.events` → `redactAndTruncate` → `ConsoleEventBus`, `usage.report` → `captureCost`, `git.pushed` → confirm `push_branch` effect) plus response correlation for factory→runner `lease.offer`/`lease.revoke`/`question.answer`. Add new files to `.containerignore`.

- [ ] **Step 4: Run all BYOC server tests**

Run: `npx vitest run src/server/byoc/`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/server/byoc/
git commit -m "feat(byoc): add lease store, capacity scheduler, built-in tools, and session RPC pipeline" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 9: Factory BYOC Run Runtime (`src/server/runs/byoc/`) & Full Server Wiring

**Files:**
- Create: `src/server/runs/byoc/context.ts`
- Create: `src/server/runs/byoc/github-validator.ts`, `src/server/runs/byoc/github-validator.test.ts`
- Create: `src/server/runs/byoc/planning.ts`, `src/server/runs/byoc/planning.test.ts`
- Create: `src/server/runs/byoc/pieces.ts`, `src/server/runs/byoc/pieces.test.ts`
- Create: `src/server/runs/byoc/conflicts.ts`, `src/server/runs/byoc/conflicts.test.ts`
- Create: `src/server/runs/byoc/watch.ts`, `src/server/runs/byoc/watch.test.ts`
- Modify: `src/server/runs/types.ts`, `src/server/persistence/run-store.ts`
- Modify: `src/server/runs/capabilities.ts`, `commands.ts`, `reads.ts`, `engine.ts`, `module.ts` (+ `.test.ts`)
- Modify: `src/server/http/routes.ts`, `src/server/http/routes.test.ts`
- Modify: `src/server/management/runtime.ts`, `src/server/identity/portal.ts`
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `ByocModule` (`enqueueLease`, `getActiveLeaseForSession`, `revokeRunLeases`, `listOpenQuestions`, `answerQuestion`, `availableRunnersForRun`), `RunLoadoutStore.pinForRun`, `GitHubPort` (`contents`, `compare`, `pulls`), `validatePlanDocuments`, `validateReviewDocument`, `nextReviewStep`, `readChecks`.
- Produces:
  - `workModes = ['github_managed', 'factory_managed', 'byoc']`.
  - `POST /api/runs/:id/questions/:questionId/answer` (owner session + `Origin` + `X-CSRF-Token`, body `answerRunQuestion`).
  - `byocPhaseFor` in `src/server/runs/engine.ts` driving `planning`, `awaiting_approval`, `working`, `resolving_conflicts`, and `ready_for_review` for `run.workMode === 'byoc'` with `visualEvidenceEnabled = false`.

- [ ] **Step 1: Write failing tests (including Review Focus #1 GitHub compare validator)**

- In `src/server/runs/byoc/github-validator.test.ts`:
  - **Review Focus #1:** Given a GitHub compare diff from a Planner or Reviewer push containing `docs/plans/issue-42/plan.md` AND `src/secret.ts` (or `.github/workflows/ci.yml`), `validatePushedPaths()` returns `{ ok: false, code: 'FORBIDDEN_PATH_MODIFIED', paths: [...] }` without ever touching local disk.
- In `src/server/runs/byoc/{planning,pieces,conflicts,watch}.test.ts`:
  - Full single-PR lifecycle with fake `ByocModule` + fake `GitHubPort`: planner lease enqueued with `allowedWritePrefixes: ['docs/plans/issue-42/']` → `git.pushed` + `completed` → reads `adr.md`/`plan.md` via GitHub API → creates draft PR through `run_effects` → `awaiting_approval` → owner approves → sequential `implement_piece` → `review_piece` (`allowedWritePrefixes`) → `fix_piece` → `ready_for_review`; conflict stage enqueues `resolve_conflicts`; stopping revokes leases; `visualEvidenceEnabled` is always `false`.
- In `src/server/runs/capabilities.test.ts` & `src/server/http/routes.test.ts`:
  - Admission reports exact precondition codes (`BYOC_NO_RUNNER`, `BYOC_RUNNER_OFFLINE`, `BYOC_RUNNER_NEEDS_COPILOT`, `BYOC_ENGINE_UNAVAILABLE`, `BYOC_LOADOUT_INVALID`, `BYOC_LOCAL_MCP_UNSUPPORTED`), admits `workMode: 'byoc'` using portal Copilot account for models and binding `runnerId`, and `POST /api/runs/:id/questions/:questionId/answer` enforces auth/CSRF.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/byoc/ src/server/runs/capabilities.test.ts src/server/runs/engine.test.ts src/server/http/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/server/runs/byoc/*`, run-engine/store/capabilities/routes updates, and `runtime.ts` wiring**

- Implement `github-validator.ts` (fetching compare diff + `adr.md`/`plan.md`/review markdown exclusively via GitHub REST API, checking forbidden `.git`/`.github/workflows` and `allowedWritePrefixes`), and `planning.ts`, `pieces.ts`, `conflicts.ts`, `watch.ts` mirroring `src/server/runs/factory-managed/`'s state transitions.
- Update `run-store.ts`, `capabilities.ts`, `commands.ts` (pinning run loadouts on `byoc` start, revoking leases on stop, rebinding runner on `RUNNER_LOST` retry), `reads.ts` (returning `runnerId` + `byocQuestions` in `runDetail`, opening console reads/SSE for `byoc`), `engine.ts` (`byocPhaseFor`), `routes.ts` (`POST /api/runs/:id/questions/:questionId/answer`), and `management/runtime.ts` + `identity/portal.ts` (connecting `byoc`, `mcpGateway`, `stores.runLoadouts`, and `runs` cleanly).
- Add `!src/server/runs/byoc/` + `src/server/runs/byoc/**` and all new files to `.containerignore`.

- [ ] **Step 4: Run server runs & HTTP route tests**

Run: `npx vitest run src/server/runs/ src/server/http/ src/server/management/runtime.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/server/runs/ src/server/persistence/run-store.ts src/server/http/ src/server/management/runtime.ts src/server/identity/portal.ts
git commit -m "feat(runs): add BYOC single-PR runtime and wire server modules" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 10: Portal UI (`src/web/`) for BYOC Launch, Default Loadout Plugins, Live Console & Questions

**Files:**
- Modify: `src/web/settings/DefaultLoadouts.svelte`, `src/web/settings/DefaultLoadouts.test.ts`
- Modify: `src/web/settings/RunnersPage.svelte`, `src/web/settings/RunnersPage.test.ts`
- Modify: `src/web/runs/labels.ts`, `src/web/runs/labels.test.ts`
- Modify: `src/web/runs/run-api.ts`, `src/web/runs/run-api.test.ts`
- Modify: `src/web/runs/RunLaunch.svelte`, `src/web/runs/RunLaunch.test.ts`
- Modify: `src/web/work/CustomRunDialog.svelte`, `src/web/work/CustomRunDialog.test.ts`
- Modify: `src/web/runs/RunDetailPage.svelte`, `src/web/runs/RunDetailPage.test.ts`

**Interfaces:**
- Consumes: updated `runOptions`, `startRun` (`runnerId`), `runDetail` (`runnerId`, `byocQuestions`), `POST /api/runs/:id/questions/:questionId/answer`, `GET/PUT /api/copilot/default-loadouts` (`plugins`), `RunnersResponseDto` (`engineAvailable`, `runningSessions`).
- Produces: complete Svelte 5 UI using `DESIGN.md` tokens for BYOC run launch, plugin loadout selection, live console & `ask_owner` replies, and remote-runner relay guidance.

- [ ] **Step 1: Write failing Vitest browser tests for each updated view**

- `DefaultLoadouts.test.ts`: renders plugin picker per role, saves `plugins` array in `PUT /api/copilot/default-loadouts`, renders `LOCAL_MCP_UNSUPPORTED` problem message.
- `RunLaunch.test.ts` & `CustomRunDialog.test.ts`: selects `BYOC` mode, defaults runner picker to default online runner showing `direct`/`relay` + capacity, posts `{ workMode: 'byoc', runnerId }`, and shows precondition reason when unavailable.
- `RunDetailPage.test.ts`: renders `SessionConsole` for `workMode === 'byoc'`, renders bound runner badge, and submits an answer for an open `byocQuestions` item via `POST /api/runs/:id/questions/:questionId/answer`.
- `RunnersPage.test.ts`: displays `runningSessions / capacity`, `Engine ready` / `Engine unavailable` indicator, and loopback-only remote-runner guidance banner when `relayMode === 'none'`.

- [ ] **Step 2: Run UI tests to verify they fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/settings/DefaultLoadouts.test.ts src/web/settings/RunnersPage.test.ts src/web/runs/RunLaunch.test.ts src/web/runs/RunDetailPage.test.ts src/web/work/CustomRunDialog.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the Svelte 5 component and client updates**

- Update `DefaultLoadouts.svelte`, `RunnersPage.svelte`, `labels.ts`, `run-api.ts` (`answerRunQuestion`), `RunLaunch.svelte`, `CustomRunDialog.svelte`, and `RunDetailPage.svelte` using existing `DESIGN.md` tokens and `StatusChip` families.

- [ ] **Step 4: Run UI tests and type/Svelte checks**

Run: `npm run check && npx vitest run --config vitest.ui.config.ts`
Expected: PASS (zero `tsc` or `svelte-check` diagnostics; all browser tests green).

- [ ] **Step 5: Commit**

```bash
git add src/web/
git commit -m "feat(ui): add BYOC run launch, loadout plugins, live console, and ask_owner UI" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 11: Live Cross-Binary E2E, Secret-Hygiene Audit, Docs/ADRs & Full Verification Gate

**Files:**
- Modify: `src/server/byoc/runner-e2e.test.ts`
- Modify: `scripts/prove-byoc.sh`
- Modify: `docs/adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md`, `docs/adr/README.md`
- Modify: `docs/architecture/README.md`, `docs/architecture/runtime-capability-matrix.md`
- Modify: `docs/architecture/diagrams/c3a-factory-server-components.md`, `c3b-runner-components.md`, `s8-byoc-run.md`, `s9-mcp-tool-call.md`

**Interfaces:**
- Consumes: compiled `factory-gateway` and `factory-runner` binaries + full `createByocModule` + `createMcpGateway` + `createRunLoadoutStore`.
- Produces: live cross-binary proof of the full RPC pipeline, secret-hygiene assertions, updated ADRs/diagrams, and full green verification evidence.

- [ ] **Step 1: Extend `src/server/byoc/runner-e2e.test.ts` with live cross-binary session & hygiene tests**

Add a live test (using real `factory-gateway` ↔ real `factory-runner` binaries over iroh QUIC) that:
1. Pairs, approves Copilot grant, and starts `factory-runner run`.
2. Verifies `hello` advertises `capabilities: ["sessions.v1", "mcp.shim.v1"]` and `engineAvailable`.
3. Dispatches `lease.offer` (against a test harness runner invocation or verifies clean `ENGINE_UNAVAILABLE` decline when no engine is running, plus a full protocol test exercising `loadout.get`, `blob.get`, `token.get`, `tool.call` through `mcp-gateway`, `question.ask`/`question.answer`, `session.events`, and `lease.revoke` over real QUIC).
4. Scans `factory.sqlite`, runner data directory files, gateway logs, and HTTP DTOs to assert zero occurrences of `ghu_`, `ghr_`, gateway secret hex, or the test MCP secret value.

- [ ] **Step 2: Update `scripts/prove-byoc.sh`, ADR 0019, architecture docs, and Mermaid diagrams**

- Add an opt-in remote relay (`n0` / custom URL) smoke check mode to `scripts/prove-byoc.sh`.
- Add the proposed v1 single-PR amendment to `docs/adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md` and update `docs/adr/README.md`, `docs/architecture/README.md`, `docs/architecture/runtime-capability-matrix.md`, and Mermaid diagrams `c3a`, `c3b`, `s8`, `s9`.

- [ ] **Step 3: Run the complete verification suite**

Run:
1. `npm run check`
2. `bash scripts/test-byoc.sh`
3. `npm run coverage`
4. `npm run build`

Expected:
- `npm run check`: exit 0, zero TypeScript or Svelte diagnostics.
- `bash scripts/test-byoc.sh`: `cargo fmt --check`, `cargo clippy -D warnings`, all Cargo workspace tests, and live `gateway-supervisor.test.ts` + `runner-e2e.test.ts` PASS.
- `npm run coverage`: exit 0 with `>= 95%` lines/statements/branches/functions on both server and Svelte UI.
- `npm run build`: exit 0 with clean compiled artifacts.

- [ ] **Step 4: Commit**

```bash
git add src/server/byoc/runner-e2e.test.ts scripts/prove-byoc.sh docs/
git commit -m "test(byoc): add live cross-binary session E2E, hygiene checks, and ADR/diagram updates" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

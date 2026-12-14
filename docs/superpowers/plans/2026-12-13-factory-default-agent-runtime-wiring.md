# Factory Default Agent Runtime Wiring (Phase 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wire the four factory-bundled standalone Open Plugin packages (`factory-planner`, `factory-implementer`, `factory-reviewer`, `factory-merger`) into every run turn across `factory-managed` (native Open Plugin loading, read-only plugin permission guard, full 6-tool `software-factory` client-tool parity, migration v41 + Run Detail / Live Console UI attribution) and `BYOC` (`src-byoc/runner` `Role::Merger`, full workspace+shell policy across all 4 roles, and Rust SDK `with_plugins` + `with_agents` wiring), plus ADR 0010 / ADR 0030 amendments.

**Architecture:** `src/server/runs/factory-managed/agent-binding.ts` maps all 9 `LocalPassKind` values to the 4 Phase 1 packages from `builtins.ts`. `local-sessions.ts` mounts only the active phase's bundled plugin read-only (via `permission-guard.ts` `allowedReadRoots`), registers role-scoped `software-factory` client tools (`factory-tools.ts`), persists agent/skills/script-basename provenance in `run_local_turns` (migration v41), and emits a `Loaded agent ...` console `status` event surfaced in `RunDetailPage.svelte` and `SessionConsole.svelte`. On BYOC, `src-byoc/runner` adds `Role::Merger`, uniform workspace+shell permissions across all 4 roles, and `LoadoutSpec`-driven `plugin_directories` + `selected_agent` wiring in `session.rs`/`adapter.rs`.

**Tech Stack:** Node 24.22.3, TypeScript 6, `@github/copilot-sdk@1.0.34`, better-sqlite3, TypeBox, Svelte 5, Vitest + Vitest browser mode, Rust 1.95 (`copilot-sdk = "=2.0.4"`, `cargo test --locked`).

**Spec:** `docs/superpowers/specs/2026-12-13-factory-default-agent-runtime-wiring-design.md`

## Global Constraints

- **Always default 4 agents:** Every `LocalPassKind` maps deterministically to its factory-bundled package (`planner_*` → `factory-planner`/`planner`, `implement_piece`/`fix_piece`/`fix_visual_evidence` → `factory-implementer`/`implementer`, `review_piece` → `factory-reviewer`/`reviewer`, `resolve_conflicts` → `factory-merger`/`merger`). No owner customizations ever enter `factory-managed`.
- **Copilot-CLI-native `.agent.md` (Option 1A):** Omit `model:` and `tools:` from the four `agents/factory-*/com.github.copilot/agents/*.agent.md` frontmatter blocks so Copilot CLI inherits session model and authoritative tools without `MODEL_UNAVAILABLE` or stripping built-ins/MCP tools.
- **Read-only plugin root:** `permission-guard.ts` `allowedReadRoots` MUST allow `read` and `shell` path arguments inside the bundled plugin dir while strictly rejecting `write`, shell `resolvedWorkingDirectory`, symlink escapes, `.git/**`, and shell write-redirections/mutations targeting any `allowedReadRoot`.
- **Full 6-tool parity (Option 2B-light):** `factory-managed` registers the exact role-scoped `software-factory` tools (`get_run_context`, `submit_plan`, `submit_review`, `report_progress`, `ask_requester`, `report_finding`) matching `src-byoc/runner/src/factory_tools.rs` limits; `submit_plan`/`submit_review` validate workspace files via `validatePlanDocuments`/`validateReviewDocument` in-turn; `ask_requester` escalates cleanly (`AGENT_QUESTION`, non-retryable, surfaces question in `needs_attention`).
- **Zero host-path leaks in telemetry:** `run_local_turns.agent_scripts_json`, API DTOs, and console `status` events store script basenames only (e.g. `validate-plan.mjs`), never host filesystem paths; migration v41 columns remain nullable / default `'[]'` for pre-v41 rows.
- **BYOC proof compatibility:** `LoadoutSpec` carries `plugin_directories: Vec<String>` and `selected_agent: Option<String>` defaulting to empty/`None` so empty-`/loadout` proofs stay green, while `Role::default_plugin_directory()` and `Role::default_agent_name()` supply canonical defaults for all 4 roles.
- **Container allowlist & quality gates:** Every new file allowlisted in `.containerignore`; `npm run check`, `npm run build`, `npm test`, UI browser tests, and `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner` MUST pass cleanly.

## Review Focus

1. **Shell write-redirection & mutation bypass against `allowedReadRoots`:** A shell command like `echo x > <pluginDir>/skills/factory-planner/SKILL.md` or `rm <pluginDir>/...` references a path inside `allowedReadRoots` — `permission-guard.ts` must reject mutating/redirecting commands targeting any `allowedReadRoot` while allowing `node "<pluginDir>/skills/.../scripts/validate-plan.mjs" --plan ...` (covered in Task 2).
2. **`ask_requester` triggering unwanted transient retries or stall timeouts:** Calling `ask_requester` during a local turn must abort the turn immediately with `AGENT_QUESTION` and `retryable: false` (never re-running `prepareRetry` or looping 2 transient retries), and preserve the owner-facing question + choices in `errorNote` (covered in Task 3 & Task 5).
3. **`submit_plan` / `submit_review` called before files exist or with invalid schemas:** Both tools must return structured `{ accepted: false, problem, diagnostics }` (never throwing unhandled exceptions or mutating git/store state) so the agent can fix its files and call `submit_*` again inside the same turn (covered in Task 3).
4. **Pre-v41 `run_local_turns` rows (null `agent_name`/`agent_package`, empty `agent_skills`/`agent_scripts`):** `run-store.ts`, `reads.ts`, `RunDetailPage.svelte`, and `SessionConsole.svelte` must render historical turns cleanly with no `"null"` text or empty badges (covered in Task 4 & Task 6).
5. **BYOC `configure!` parity on both `create` AND `resume`:** `session/adapter.rs` must apply `with_plugins` and `with_agents` identically on `CreateSessionOptions` and `ResumeSessionOptions`, and omit them cleanly when `LoadoutSpec` leaves them empty/`None` (covered in Task 7).

---

## File Structure

- **Modified — Phase 1 `.agent.md` frontmatter (Option 1A):**
  - `agents/factory-{planner,implementer,reviewer,merger}/com.github.copilot/agents/{planner,implementer,reviewer,merger}.agent.md`
- **Created — Factory-managed runtime modules & migration:**
  - `src/server/runs/factory-managed/agent-binding.ts` + `agent-binding.test.ts`
  - `src/server/runs/factory-managed/factory-tools.ts` + `factory-tools.test.ts`
  - `src/server/persistence/20261213230000-runs-local-turn-agent.sql`
- **Modified — Server & Shared:**
  - `src/server/runs/factory-managed/permission-guard.ts` + `permission-guard.test.ts`
  - `src/server/runs/factory-managed/local-sessions.ts` + `local-sessions.test.ts`
  - `src/server/runs/factory-managed/instructions.ts` + `instructions.test.ts`
  - `src/server/runs/factory-managed/planning.ts`, `pieces.ts`, `conflicts.ts` (+ their tests)
  - `src/server/runs/types.ts`, `src/server/persistence/run-store.ts` (+ `run-store.test.ts`), `src/server/persistence/migrations.ts` (+ `migrations.test.ts`, `main.test.ts`)
  - `src/server/runs/reads.ts` (+ `reads.test.ts`), `src/shared/api/schemas.ts` (+ `schemas.test.ts`)
  - `src/server/capabilities/builtins.test.ts`, `src/server/capabilities/agent-scripts.test.ts`
- **Modified — Portal UI:**
  - `src/web/runs/RunDetailPage.svelte` + `RunDetailPage.test.ts`
  - `src/web/runs/SessionConsole.svelte` + `SessionConsole.test.ts`
- **Modified — BYOC Rust Runner:**
  - `src-byoc/runner/src/policy.rs` + `policy/tests.rs`
  - `src-byoc/runner/src/factory_tools.rs` + `factory_tools/tests.rs`
  - `src-byoc/runner/src/session.rs` + `session/tests.rs`
  - `src-byoc/runner/src/session/adapter.rs` + `session/adapter/tests.rs`
- **Modified — Docs & Packaging:**
  - `docs/adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md`
  - `docs/adr/0030-factory-managed-local-sdk-orchestrator.md`
  - `docs/architecture/runtime-capability-matrix.md`
  - `docs/architecture/data-model.md`
  - `.containerignore`

---

### Task 1: Option 1A `.agent.md` Frontmatter, SDK Verification, & `agent-binding.ts`

**Files:**
- Modify: `agents/factory-planner/com.github.copilot/agents/planner.agent.md`
- Modify: `agents/factory-implementer/com.github.copilot/agents/implementer.agent.md`
- Modify: `agents/factory-reviewer/com.github.copilot/agents/reviewer.agent.md`
- Modify: `agents/factory-merger/com.github.copilot/agents/merger.agent.md`
- Modify: `src/server/capabilities/builtins.test.ts`
- Modify: `src/server/capabilities/agent-scripts.test.ts`
- Create: `src/server/runs/factory-managed/agent-binding.ts`
- Create: `src/server/runs/factory-managed/agent-binding.test.ts`

**Interfaces:**
- Consumes: `builtInAgentPackages`, `BuiltInAgentPackage` (`src/server/capabilities/builtins.ts`), `parseAgentMd` (`src/shared/agent-format.ts`), `LocalPassKind` (`src/server/runs/types.ts`).
- Produces:
  - `export interface ResolvedPhaseAgent { packageName: string; agentName: string; sdkAgentId: string; pluginDir: string; skills: readonly string[]; scripts: readonly { name: string; path: string }[]; customAgent: { name: string; description: string; prompt: string }; skillDir: string; rulesDir: string }`
  - `export function resolvePhaseAgent(passKind: LocalPassKind, packages?: readonly BuiltInAgentPackage[]): ResolvedPhaseAgent`
  - `export function buildPhaseSessionAgentConfig(resolved: ResolvedPhaseAgent): { enableConfigDiscovery: false; enableSkills: true; pluginDirectories: readonly string[]; agent: string; customAgents?: readonly { name: string; description: string; prompt: string }[] }`

- [ ] **Step 1: Verify `@github/copilot-sdk@1.0.34` `pluginDirectories` + `agent` wire contract**

Inspect `node_modules/@github/copilot-sdk/dist/client.js` (and `generated/rpc.d.ts`) for `pluginDirectories`, `agent`, `customAgents`, `enableSkills` handling in `mode: 'empty'`, and note in the task report whether `pluginDirectories` alone registers `agent: 'planner'` or whether `customAgents` must also be supplied so `session.create` accepts `agent: 'planner'`.

- [ ] **Step 2: Write failing tests in `src/server/runs/factory-managed/agent-binding.test.ts`**

Assert:
- All 9 `LocalPassKind` values map to the exact 4 packages (`planner_initial`/`planner_revise`/`planner_fix`/`planner_replan` → `factory-planner`/`planner` with `validate-plan.mjs`; `implement_piece`/`fix_piece`/`fix_visual_evidence` → `factory-implementer`/`implementer` with `['factory-implementer', 'factory-visual-evidence']` and `check-scope.mjs` + `stage-evidence.mjs`; `review_piece` → `factory-reviewer`/`reviewer` with `validate-verdict.mjs`; `resolve_conflicts` → `factory-merger`/`merger` with `check-merge-state.mjs`).
- `buildPhaseSessionAgentConfig(resolved)` sets `enableConfigDiscovery: false`, `enableSkills: true`, `pluginDirectories: [resolved.pluginDir]`, and `agent: resolved.sdkAgentId`.
- Throws a clear error when a custom `packages` array is missing the required package.

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run src/server/runs/factory-managed/agent-binding.test.ts`
Expected: FAIL (`agent-binding.js` not found).

- [ ] **Step 4: Update the 4 `.agent.md` frontmatter blocks (Option 1A) and implement `agent-binding.ts`**

- Remove `model: factory-default` and `tools: [...]` lines from the YAML frontmatter of all 4 `agents/factory-*/com.github.copilot/agents/*.agent.md` files (keeping `name`, `description`, `phase`, `skills` intact, and ensuring each agent's body still names its `software-factory` tools clearly).
- Align any `tools` frontmatter assertions in `src/server/capabilities/builtins.test.ts` and `src/server/capabilities/agent-scripts.test.ts` (asserting `model === null` and `tools` is `[]` so Copilot CLI inherits session model + authoritative tool allowlist).
- Implement `src/server/runs/factory-managed/agent-binding.ts` with `resolvePhaseAgent` and `buildPhaseSessionAgentConfig` (resolving `pluginDir` via `realpathSync(resolve(pkg.pluginDir))` and computing absolute `scripts` entries `{ name: basename(rel), path: resolve(pkg.pluginDir, 'skills', rel) }`).

- [ ] **Step 5: Run tests to verify pass**

Run: `npx vitest run src/server/runs/factory-managed/agent-binding.test.ts src/server/capabilities/builtins.test.ts src/server/capabilities/agent-scripts.test.ts src/server/capabilities/agent-store.test.ts`
Expected: All PASS.

- [ ] **Step 6: Commit Task 1**

```bash
git add agents/ src/server/capabilities/builtins.test.ts src/server/capabilities/agent-scripts.test.ts src/server/runs/factory-managed/agent-binding.ts src/server/runs/factory-managed/agent-binding.test.ts
git commit -m "feat(runs): add Copilot-CLI-native agent frontmatter and phase agent binding"
```

---

### Task 2: Read-Only `allowedReadRoots` in `permission-guard.ts`

**Files:**
- Modify: `src/server/runs/factory-managed/permission-guard.ts`
- Modify: `src/server/runs/factory-managed/permission-guard.test.ts`

**Interfaces:**
- Consumes: Existing `createPermissionGuard` (`permission-guard.ts`).
- Produces: `createPermissionGuard(workspaceRoot: string, options?: { onDecision?: (event: PermissionDecisionEvent) => void; allowedReadRoots?: readonly string[] }): (request: GuardPermissionRequest) => GuardPermissionResult`.

- [ ] **Step 1: Add failing tests to `src/server/runs/factory-managed/permission-guard.test.ts`**

Add tests covering:
- `read` inside an `allowedReadRoot` (e.g., `<pluginDir>/skills/factory-planner/SKILL.md`) returns `{ kind: 'approve-once' }`, while `read` of `.git/config` or symlink escaping out of `allowedReadRoot` returns `{ kind: 'reject' }`.
- `write` inside an `allowedReadRoot` ALWAYS returns `{ kind: 'reject' }`.
- `shell` with `resolvedWorkingDirectory` inside `workspaceRoot` and `possiblePaths`/`resolvedPaths` pointing to `<pluginDir>/skills/factory-planner/scripts/validate-plan.mjs` (running `node "<script>" --plan ...`) returns `{ kind: 'approve-once' }`.
- `shell` with `resolvedWorkingDirectory` inside `allowedReadRoot` returns `{ kind: 'reject' }`.
- `shell` command with output redirection (`>` / `>>`) or mutating commands (`rm`, `mv`, `cp`, `Set-Content`, `Out-File`, `Remove-Item`) targeting an `allowedReadRoot` path returns `{ kind: 'reject' }`.

- [ ] **Step 2: Run test to verify new cases fail**

Run: `npx vitest run src/server/runs/factory-managed/permission-guard.test.ts`
Expected: FAIL (`allowedReadRoots` unsupported / read denied).

- [ ] **Step 3: Implement `allowedReadRoots` in `src/server/runs/factory-managed/permission-guard.ts`**

- Canonicalize each valid `allowedReadRoots` entry with `realpathSync(resolve(root))` (deduplicated).
- In `checkFileRequest`: for `kind === 'read'`, allow path inside `canonicalRoot` OR inside any `canonicalReadRoot` (refusing `.git` in all roots); for `kind === 'write'`, allow strictly inside `canonicalRoot` only.
- In `checkShellRequest`: keep `resolvedWorkingDirectory` strictly inside `canonicalRoot`; allow `possiblePaths`/`resolvedPaths` inside `canonicalRoot` (excluding `.git`, `.github/workflows`) OR inside any `canonicalReadRoot` (excluding `.git`); reject shell command text that mutates or redirects output (`>`, `>>`, `tee`, `rm`, `mv`, `cp`, `chmod`, `chown`, `Set-Content`, `Add-Content`, `Out-File`, `Remove-Item`, `Move-Item`, `Copy-Item`, `New-Item`) targeting any `canonicalReadRoot` path (case-insensitive on Windows, slash-normalized).

- [ ] **Step 4: Run test to verify pass**

Run: `npx vitest run src/server/runs/factory-managed/permission-guard.test.ts`
Expected: All PASS.

- [ ] **Step 5: Commit Task 2**

```bash
git add src/server/runs/factory-managed/permission-guard.ts src/server/runs/factory-managed/permission-guard.test.ts
git commit -m "feat(runs): allow read-only bundled plugin roots in local permission guard"
```

---

### Task 3: Full 6-Tool `software-factory` Client Tools (`factory-tools.ts`)

**Files:**
- Create: `src/server/runs/factory-managed/factory-tools.ts`
- Create: `src/server/runs/factory-managed/factory-tools.test.ts`
- Modify: `src/server/runs/factory-managed/windows-shell-tool.ts` (broaden `LocalSdkTool.overridesBuiltInTool?: boolean` so non-override client tools share the same `LocalSdkTool` type cleanly)

**Interfaces:**
- Consumes: `validatePlanDocuments` (`src/server/instructions/plan-v2.ts`), `validateReviewDocument` (`src/server/instructions/verdict-v2.ts`), `documentPaths`/`reviewPath` (`src/server/runs/github-managed/documents.ts`), `LocalPassKind` (`src/server/runs/types.ts`).
- Produces:
  - `export interface LocalToolContextInput { issueNumber: number; issueTitle: string; repository: string; planSummary?: string | null; piece?: { id: string; title: string; scope: string; acceptanceChecks: readonly string[]; dependsOn: readonly string[] } | null; review?: { pieceId: string; round: number; headSha: string; acceptanceCheckCount: number } | null; conflict?: { pullNumber: number; baseBranch: string; expectedBaseSha: string; expectedHeadSha: string } | null }`
  - `export interface AgentQuestionEscalation { question: string; choices: readonly string[]; formatted: string }`
  - `export function createLocalFactoryTools(options: { role: 'planner' | 'implementer' | 'reviewer' | 'merger'; workspacePath: string; toolContext: LocalToolContextInput; recordActivity: (label: string) => void; recordConsoleEvent: (kind: LocalSessionEventKind, summary: string, data?: Record<string, unknown>) => void; onAskRequester: (escalation: AgentQuestionEscalation) => void; now?: () => number; maxFindings?: number }): LocalSdkTool[]`

- [ ] **Step 1: Write failing tests in `src/server/runs/factory-managed/factory-tools.test.ts`**

Test:
- Role tool sets match `factory_tools.rs` (`planner`: `get_run_context`, `submit_plan`, `ask_requester`, `report_finding`; `implementer`: `get_run_context`, `report_progress`, `ask_requester`, `report_finding`; `reviewer`: `get_run_context`, `submit_review`, `ask_requester`, `report_finding`; `merger`: `get_run_context`, `report_progress`, `ask_requester`, `report_finding`).
- `get_run_context` returns JSON with issue, plan summary, piece scope/acceptance checks, and conflict SHAs marked as data.
- `report_progress` records activity + console event, enforces 200-char limit, and rate-limits a second call within 60s without throwing.
- `report_finding` records out-of-scope finding (`path`, `summary`, `suggestion`), rejects invalid input, and caps at 20 findings per turn/run.
- `submit_plan` validates `<workspace>/docs/plans/issue-<N>/plan.md` + `adr.md` via `validatePlanDocuments`: returns `{ accepted: false, problem, diagnostics }` when missing/invalid and `{ accepted: true, pieceCount }` when valid.
- `submit_review` validates `<workspace>/docs/plans/issue-<N>/reviews/piece-<id>-round-<R>.md` via `validateReviewDocument`: returns `{ accepted: false, problem, diagnostics }` when missing/invalid and `{ accepted: true, verdict }` when valid.
- `ask_requester` validates `{ question, choices? }`, invokes `onAskRequester` with formatted owner question, records a console event, and returns `{ escalated: true }`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/server/runs/factory-managed/factory-tools.test.ts`
Expected: FAIL (`factory-tools.js` not found).

- [ ] **Step 3: Implement `src/server/runs/factory-managed/factory-tools.ts` and relax `LocalSdkTool.overridesBuiltInTool?: boolean`**

- In `windows-shell-tool.ts`, change `overridesBuiltInTool: true;` to `overridesBuiltInTool?: boolean;` (keeping `overridesBuiltInTool: true` on the PowerShell tool itself).
- Implement `createLocalFactoryTools` in `factory-tools.ts` with strict input validation matching `src-byoc/runner/src/factory_tools.rs` schemas and limits, `skipPermission: true`, `defer: 'never'`, and safe non-throwing JSON results (`HeadlessToolResult`).

- [ ] **Step 4: Run test to verify pass**

Run: `npx vitest run src/server/runs/factory-managed/factory-tools.test.ts src/server/runs/factory-managed/windows-shell-tool.test.ts`
Expected: All PASS.

- [ ] **Step 5: Commit Task 3**

```bash
git add src/server/runs/factory-managed/factory-tools.ts src/server/runs/factory-managed/factory-tools.test.ts src/server/runs/factory-managed/windows-shell-tool.ts
git commit -m "feat(runs): add role-scoped software-factory SDK client tools for factory-managed sessions"
```

---

### Task 4: Migration v41 (`run_local_turns` Agent Columns), `run-store.ts`, `reads.ts`, & Wire Schemas

**Files:**
- Create: `src/server/persistence/20261213230000-runs-local-turn-agent.sql`
- Modify: `src/server/persistence/migrations.ts`
- Modify: `src/server/persistence/migrations.test.ts`
- Modify: `src/server/main.test.ts`
- Modify: `src/server/runs/types.ts`
- Modify: `src/server/persistence/run-store.ts`
- Modify: `src/server/persistence/run-store.test.ts`
- Modify: `src/server/runs/reads.ts`
- Modify: `src/server/runs/reads.test.ts`
- Modify: `src/shared/api/schemas.ts`
- Modify: `src/shared/api/schemas.test.ts`

**Interfaces:**
- Produces:
  - Migration v41 adding `agent_package TEXT`, `agent_name TEXT`, `agent_skills_json TEXT NOT NULL DEFAULT '[]'`, `agent_scripts_json TEXT NOT NULL DEFAULT '[]'` to `run_local_turns`.
  - `LocalTurnRecord` fields: `agentPackage: string | null`, `agentName: string | null`, `agentSkills: string[]`, `agentScripts: string[]`.
  - `addLocalTurn` / `updateLocalTurn` accept optional `agentPackage`, `agentName`, `agentSkills`, `agentScripts`.
  - `localSessionDetail` wire DTO gains `agentPackage: nullable(nonempty)`, `agentName: nullable(nonempty)`, `agentSkills: Type.Array(nonempty)`, `agentScripts: Type.Array(nonempty)`; `runConsole.sessions[]` gains `agentName: nullable(nonempty)`.

- [ ] **Step 1: Add migration v41 SQL and update `migrations.ts`, `migrations.test.ts`, & `main.test.ts`**

- Create `src/server/persistence/20261213230000-runs-local-turn-agent.sql` with the 4 `ALTER TABLE run_local_turns ADD COLUMN ...` statements and `CHECK` constraints from spec §4.5.
- Register `{ version: 41, sql: readMigration('./20261213230000-runs-local-turn-agent.sql') }` in `migrations.ts`.
- Update `migrations.test.ts` (`schemaVersion` `40` → `41`, rollback helper dropping the 4 columns, plus a migration-41 upgrade test verifying existing pre-v41 `run_local_turns` rows backfill `NULL` / `'[]'`) and `main.test.ts` (`40` → `41`).

- [ ] **Step 2: Extend `types.ts`, `run-store.ts`, `reads.ts`, and `src/shared/api/schemas.ts` + unit tests**

- Add `agentPackage`, `agentName`, `agentSkills`, `agentScripts` to `LocalTurnRecord`, `run-store.ts` (`addLocalTurn`, `updateLocalTurn`, `toLocalTurn`), `reads.ts` (`localSessionDetail` + `console` session list `agentName`), and `src/shared/api/schemas.ts`.
- Add focused tests in `run-store.test.ts`, `reads.test.ts`, and `schemas.test.ts` covering both populated agent metadata and legacy null/empty rows.

- [ ] **Step 3: Run persistence, reads, and schema tests**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/main.test.ts src/server/persistence/run-store.test.ts src/server/runs/reads.test.ts src/shared/api/schemas.test.ts`
Expected: All PASS.

- [ ] **Step 4: Commit Task 4**

```bash
git add src/server/persistence/ src/server/main.test.ts src/server/runs/types.ts src/server/runs/reads.ts src/server/runs/reads.test.ts src/shared/api/schemas.ts src/shared/api/schemas.test.ts
git commit -m "feat(persistence): add migration v41 for local turn agent attribution and expose in run APIs"
```

---

### Task 5: Wire Open Plugins, `factory-tools`, & Bundled Script Paths into `local-sessions.ts` & Phase Orchestrators

**Files:**
- Modify: `src/server/runs/factory-managed/local-sessions.ts`
- Modify: `src/server/runs/factory-managed/local-sessions.test.ts`
- Modify: `src/server/runs/factory-managed/instructions.ts`
- Modify: `src/server/runs/factory-managed/instructions.test.ts`
- Modify: `src/server/runs/factory-managed/planning.ts` + `planning.test.ts`
- Modify: `src/server/runs/factory-managed/pieces.ts` + `pieces.test.ts`
- Modify: `src/server/runs/factory-managed/conflicts.ts` + `conflicts.test.ts`

**Interfaces:**
- Consumes: `resolvePhaseAgent`, `buildPhaseSessionAgentConfig` (Task 1), `createPermissionGuard` with `allowedReadRoots` (Task 2), `createLocalFactoryTools` (Task 3), `run_local_turns` agent columns (Task 4).
- Produces: Live Open Plugin + 6-tool + script-path wiring on every `factory-managed` turn, with `Loaded agent ...` console `status` event and clean non-retryable `AGENT_QUESTION` escalation.

- [ ] **Step 1: Add failing tests in `local-sessions.test.ts` and `instructions.test.ts`**

- In `local-sessions.test.ts`: assert `sessionConfig` includes `enableConfigDiscovery: false`, `enableSkills: true`, `pluginDirectories: [phaseAgent.pluginDir]`, `agent: phaseAgent.sdkAgentId`, role-scoped `custom:*` tools in `availableTools` + `tools`, `permissionGuard` approves `read` inside `pluginDir` and rejects `write` inside `pluginDir`, `run_local_turns` persists `agentPackage`/`agentName`/`agentSkills`/`agentScripts` (basenames only, no host paths), console emits `Loaded agent ...` `status` event, and invoking `ask_requester` aborts the turn with `errorCode: 'AGENT_QUESTION'`, formatted question in `errorNote`, and `retryCount === 0` (no auto-retry).
- In `instructions.test.ts`: assert passing `bundledScripts` renders the `Bundled verification scripts` block with the exact `node "<path>"` commands while preserving all `<untrusted-data>` fences.

- [ ] **Step 2: Run tests to verify new assertions fail**

Run: `npx vitest run src/server/runs/factory-managed/local-sessions.test.ts src/server/runs/factory-managed/instructions.test.ts`
Expected: FAIL.

- [ ] **Step 3: Wire `local-sessions.ts`, `instructions.ts`, `planning.ts`, `pieces.ts`, and `conflicts.ts`**

- In `local-sessions.ts`: resolve `phaseAgent = input.agent ?? resolvePhaseAgent(input.passKind)`; persist agent metadata on `run_local_turns` at enqueue/start; pass `allowedReadRoots: [phaseAgent.pluginDir]` to `createPermissionGuard`; register `createLocalFactoryTools(...)` when `input.toolContext` is present (and synthesize minimal `LocalToolContextInput` fallback from `input` when omitted in unit fixtures so every turn gets its role's `software-factory` tools); merge `buildPhaseSessionAgentConfig(phaseAgent)` into `sessionConfig`; record `Loaded agent <agentName> (<packageName>)` console `status` event with script basenames only; wire `onAskRequester` to record a non-retryable `AGENT_QUESTION` escalation and abort the attempt cleanly.
- In `instructions.ts`: add optional `bundledScripts?: readonly { name: string; path: string }[]` to planner, implementer, reviewer, and merger prompt builders.
- In `planning.ts`, `pieces.ts`, and `conflicts.ts`: resolve `phaseAgent = resolvePhaseAgent(passKind)`, pass `bundledScripts: phaseAgent.scripts` into prompt builders, pass `agent: phaseAgent` and `toolContext` into `ctx.supervisor.enqueue(...)`, and surface `AGENT_QUESTION` turn `errorNote` clearly when transitioning to `needs_attention`.

- [ ] **Step 4: Run all `factory-managed` tests**

Run: `npx vitest run src/server/runs/factory-managed/`
Expected: All PASS.

- [ ] **Step 5: Commit Task 5**

```bash
git add src/server/runs/factory-managed/
git commit -m "feat(runs): wire factory-default Open Plugins, client tools, and script paths into factory-managed turns"
```

---

### Task 6: Portal UI Attribution (`RunDetailPage.svelte` & `SessionConsole.svelte`)

**Files:**
- Modify: `src/web/runs/RunDetailPage.svelte`
- Modify: `src/web/runs/RunDetailPage.test.ts`
- Modify: `src/web/runs/SessionConsole.svelte`
- Modify: `src/web/runs/SessionConsole.test.ts`

**Interfaces:**
- Consumes: `runDetail.sessions[].local.{agentName, agentPackage, agentSkills, agentScripts}` and `runConsole.sessions[].agentName` (Task 4).
- Produces: Visible loaded-agent chip, Details card rows (`Agent`, `Skills`, `Scripts`), and console session selector label in Production Proof tokens.

- [ ] **Step 1: Add failing browser tests in `RunDetailPage.test.ts` and `SessionConsole.test.ts`**

- In `RunDetailPage.test.ts`: assert a local session row with `agentName: 'planner'`, `agentPackage: 'factory-planner'`, `agentSkills: ['factory-planner']`, `agentScripts: ['validate-plan.mjs']` renders the `planner` chip and, when expanded via `Details`, shows `Agent: planner (factory-planner)`, `Skills: factory-planner`, and `Scripts: validate-plan.mjs`; assert a legacy session with `agentName: null` renders cleanly with no `"null"` text.
- In `SessionConsole.test.ts`: assert session selector displays `Initial plan · planner (gpt-5)` when `agentName` is present and omits `·` when `agentName` is `null`.

- [ ] **Step 2: Run UI tests to verify new cases fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/runs/RunDetailPage.test.ts src/web/runs/SessionConsole.test.ts`
Expected: FAIL.

- [ ] **Step 3: Update `RunDetailPage.svelte` and `SessionConsole.svelte`**

- Update `RunDetailPage.svelte` Sessions table row + expanded `.session-kv` `<dl>` (using existing `.chip` / `.mono` Production Proof classes and `var(--text-*)` tokens so `type-floor.test.ts` stays 100% green).
- Update `SessionConsole.svelte` session option label to include ` · ${s.agentName}` when non-null.

- [ ] **Step 4: Run UI tests + `type-floor.test.ts` + `svelte-check`**

Run:
```bash
npx vitest run --config vitest.ui.config.ts src/web/runs/RunDetailPage.test.ts src/web/runs/SessionConsole.test.ts src/web/type-floor.test.ts
npm run check
```
Expected: All PASS, 0 errors/warnings.

- [ ] **Step 5: Commit Task 6**

```bash
git add src/web/runs/RunDetailPage.svelte src/web/runs/RunDetailPage.test.ts src/web/runs/SessionConsole.svelte src/web/runs/SessionConsole.test.ts
git commit -m "feat(web): display loaded agent, skills, and scripts on Run Detail and Session Console"
```

---

### Task 7: BYOC Rust Runner 4-Role, Policy, & Open Plugin Parity (`src-byoc/runner/`)

**Files:**
- Modify: `src-byoc/runner/src/policy.rs` + `src-byoc/runner/src/policy/tests.rs`
- Modify: `src-byoc/runner/src/factory_tools.rs` + `src-byoc/runner/src/factory_tools/tests.rs`
- Modify: `src-byoc/runner/src/session.rs` + `src-byoc/runner/src/session/tests.rs`
- Modify: `src-byoc/runner/src/session/adapter.rs` + `src-byoc/runner/src/session/adapter/tests.rs`
- Verify: any other `Role` exhaustive matches in `src-byoc/` (`gate.rs`, `proofs/`, etc.)

**Interfaces:**
- Produces:
  - `Role::Merger` alongside `Planner`, `Implementer`, `Reviewer`, plus `Role::default_agent_name(self) -> &'static str` and `Role::default_plugin_directory(self) -> &'static str`.
  - Uniform full workspace (`READ_TOOLS`, `SHELL_TOOLS`, `WRITE_TOOLS`, `SHARED_TOOLS`) permissions for all 4 roles in `policy.rs`.
  - `LoadoutSpec { mcp_servers, pinned, plugin_directories: Vec<String>, selected_agent: Option<String> }` (defaulting `plugin_directories: vec![]`, `selected_agent: None` via `#[derive(Default)]` or explicit fields so empty-`/loadout` proofs pass).
  - `configure!` in `session/adapter.rs` applying `.with_plugins(...)` and `.with_agents(...)` identically on `create` and `resume` when present.

- [ ] **Step 1: Update Rust unit tests first (TDD)**

- `policy/tests.rs`: assert all 4 roles (`Planner`, `Implementer`, `Reviewer`, `Merger`) receive `READ_TOOLS + SHELL_TOOLS + WRITE_TOOLS + SHARED_TOOLS`, allow `Permission::Shell` and `Permission::Write` inside `/workspace`, allow `Permission::Read` inside `/workspace` & `/loadout` (including `/loadout/plugins/factory-merger/...`), and deny writes outside `/workspace` (including `/loadout`), `Permission::Url`, and unpinned MCP tools.
- `factory_tools/tests.rs`: assert `Role::Merger` gets `["ask_requester", "get_run_context", "report_finding", "report_progress"]`.
- `session/tests.rs` & `session/adapter/tests.rs`: assert `Role::default_agent_name()` / `Role::default_plugin_directory()` for all 4 roles, `plan_session` forwards `plugin_directories` & `selected_agent`, and BOTH `create_options` and `resume_options` wire `options.plugins.directories` and `options.agents.selected` + `options.agents.local_discovery_only == Some(true)` when populated, while leaving them `None` when empty.

- [ ] **Step 2: Run `cargo test` to verify RED**

Run: `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner`
Expected: FAIL (missing `Role::Merger` / new fields).

- [ ] **Step 3: Implement `policy.rs`, `factory_tools.rs`, `session.rs`, `session/adapter.rs`, and update any exhaustive `Role` matches across `src-byoc/`**

Implement exact changes from spec §4.6 cleanly with zero `unsafe` and zero new dependencies.

- [ ] **Step 4: Run full `src-byoc` Cargo test suite**

Run: `cargo test --locked --manifest-path src-byoc/Cargo.toml`
Expected: All PASS (including `factory-runner` and `proofs` compilation & unit tests).

- [ ] **Step 5: Commit Task 7**

```bash
git add src-byoc/
git commit -m "feat(byoc): add Role::Merger, uniform workspace+shell policy, and Open Plugin wiring in runner"
```

---

### Task 8: ADR Amendments, Architecture Docs, `.containerignore`, & Full Verification

**Files:**
- Modify: `docs/adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md`
- Modify: `docs/adr/0030-factory-managed-local-sdk-orchestrator.md`
- Modify: `docs/architecture/runtime-capability-matrix.md`
- Modify: `docs/architecture/data-model.md`
- Modify: `.containerignore`

**Interfaces:**
- Consumes: All Phase 2 deliverables (Tasks 1–7).
- Produces: Synchronized ADRs/docs, complete `.containerignore` allowlist, and verified green check/build/server/UI/Rust gates.

- [ ] **Step 1: Update ADRs & architecture docs**

- Amend ADR 0010 (rule 8 amendment entry distinguishing factory-bundled core phase Open Plugins on `factory-managed` & `BYOC` from owner-uploaded BYOC-only customizations).
- Amend ADR 0030 (rule 5 bundled phase Open Plugin + 6-tool parity, rule 9 `allowedReadRoots` read-only guard, rule 20 migration v41 `run_local_turns` agent columns).
- Update `docs/architecture/runtime-capability-matrix.md` and `docs/architecture/data-model.md` (`run_local_turns` columns).

- [ ] **Step 2: Update `.containerignore` allowlist**

Allowlist every new Phase 2 file in sorted order:
- `!src/server/persistence/20261213230000-runs-local-turn-agent.sql`
- `!src/server/runs/factory-managed/agent-binding.ts`
- `!src/server/runs/factory-managed/agent-binding.test.ts`
- `!src/server/runs/factory-managed/factory-tools.ts`
- `!src/server/runs/factory-managed/factory-tools.test.ts`

- [ ] **Step 3: Run full verification gates**

Run:
```bash
npm run check && npm run build
npm test -- --testTimeout=15000 --maxWorkers=4
npx vitest run --config vitest.ui.config.ts --testTimeout=15000 src/web/runs/ src/web/settings/SkillsPage.test.ts src/web/settings/DefaultLoadouts.test.ts src/web/settings/AgentsPage.test.ts src/web/type-floor.test.ts
cargo test --locked --manifest-path src-byoc/Cargo.toml
```
Expected: All PASS cleanly (0 errors, 0 failures).

- [ ] **Step 4: Commit Task 8 (including Phase 2 spec & plan docs)**

```bash
git add docs/ .containerignore
git commit -m "docs(agents): amend ADRs 0010/0030, update data model and container allowlist for Phase 2"
```

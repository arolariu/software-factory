# Factory Default Agent Runtime Wiring — Phase 2 Design

**Date:** 2026-12-13  
**Status:** Draft for owner approval  
**Depends on:** [Bundled agent packages](../../../agents/).

> The [current matrix](../../architecture/runtime-capability-matrix.md) distinguishes local
> package loading from cloud instructions. No owner loadouts are injected into either mode.

**Scope:** Phase 2 — Wire the four factory-bundled standalone Open Plugin packages (`factory-planner`, `factory-implementer`, `factory-reviewer`, `factory-merger`) into every run phase on both `factory-managed` (end-to-end with live UI/console attribution) and `BYOC` (`src-byoc/runner` 4-role policy, tools, and SDK plugin/agent adapter parity).

---

## 1. Intent and Why

Phase 1 (PR #146) graduated Software Factory's four default phase agents into real, git-committed, product-bundled **Agent Plugins 1.0** packages (`agents/factory-{planner,implementer,reviewer,merger}/` → `dist/agents/`), each with its `.agent.md`, `rules/trust-boundaries.md`, built-in skills, and deterministic zero-dependency `.mjs` helper scripts.

Phase 2 makes those packages **live during runs**:

1. Whenever a **factory-managed** run executes a turn (`planning`, `implementation`, `review`, `resolving_conflicts`), the Copilot SDK session loads that phase's standalone Open Plugin directory via `pluginDirectories`, activates its named agent (`planner`, `implementer`, `reviewer`, `merger`), enables skills, allows read-only access to the bundled plugin directory so the agent can read its `SKILL.md`/`rules` and execute its bundled `.mjs` scripts, and records + displays the active agent and its capabilities on the Run Detail page and Live Console.
2. In the **BYOC Rust runner** (`src-byoc/runner/`), every phase session gains matching 4-role parity: `Role::Merger` joins `Planner`, `Implementer`, and `Reviewer`; all four roles receive full workspace + shell access under container path containment; and the Rust `copilot-sdk@2.0.4` adapter wires `with_plugins(...)` + `with_agents(...)` + `with_skills(...)` consistently for both session create and resume.
3. **ADR 0010** and **ADR 0030** are amended to distinguish **factory-bundled core phase Open Plugins** (delivered read-only to both `factory-managed` and `BYOC`) from **owner-uploaded customizations** (skills, plugins, MCP servers — still `BYOC`-only).

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals (Phase 2)

- **Always load the 4 default phase packages** (owner decision): map every `LocalPassKind` deterministically to its phase package:
  - `planner_initial`, `planner_revise`, `planner_fix`, `planner_replan` → `factory-planner` (`planner`)
  - `implement_piece`, `fix_piece`, `fix_visual_evidence` → `factory-implementer` (`implementer`)
  - `review_piece` → `factory-reviewer` (`reviewer`)
  - `resolve_conflicts` → `factory-merger` (`merger`)
- **Copilot-CLI-native `.agent.md` frontmatter (Option 1A — owner decision):**
  - Omit `model:` and `tools:` from the four default `agents/factory-*/com.github.copilot/agents/*.agent.md` frontmatter blocks so Copilot CLI natively inherits the session's configured model and authoritative tool allowlist (`availableTools` + `permission-guard` on `factory-managed`, `ToolGate` on `BYOC`) instead of risking `MODEL_UNAVAILABLE` on the `"factory-default"` sentinel or stripping built-in file/shell/skill and MCP tools.
  - `parseAgentMd` already normalizes omitted `model` to `null` ("Factory-configured") and omitted `tools` to `[]` ("Phase default tools" in the Agents UI).
  - Include a quick upfront verification spike against `@github/copilot-sdk@1.0.34` to confirm whether `pluginDirectories` registers the agent under the bare name (`planner`) or a plugin-prefixed name (`factory-planner:planner`) under `mode: 'empty'`; if `agent` cannot select a plugin-discovered agent directly in `mode: 'empty'`, fall back cleanly to `customAgents` + `skillDirectories` + `instructionDirectories` loaded from the same committed Phase 1 files.
- **Native Open Plugin wiring in `factory-managed`:**
  - Pass `pluginDirectories: [pkg.pluginDir]`, `agent: pkg.sdkAgentId`, `enableSkills: true`, `enableConfigDiscovery: false`, `customAgentsLocalOnly: true`, `mcpServers: {}` in `local-sessions.ts` (`LocalSdkSessionConfig`).
- **Full 6-tool `software-factory` client-tool parity in `factory-managed` (Option 2B-light — owner decision):**
  - Create `src/server/runs/factory-managed/factory-tools.ts` registering the exact role-scoped `software-factory` SDK client tools (`custom:<name>` in `availableTools` + `sessionConfig.tools`):
    - **`get_run_context`** (all 4 roles): returns structured JSON run context (parent issue, approved plan summary, piece scope/acceptance checks, review/conflict SHAs) already assembled by `planning.ts`/`pieces.ts`/`conflicts.ts`.
    - **`report_progress`** (`implementer`, `merger`): rate-limited (at most 1 per 60s), records a status line to `run_activity` and `run_local_session_events`.
    - **`report_finding`** (all 4 roles): capped at 20 per run, records out-of-scope `{ path, summary, suggestion }` findings to `run_activity` and `run_local_session_events`.
    - **`submit_plan`** (`planner`): validates `<workspace>/docs/plans/issue-<N>/plan.md` and `adr.md` immediately in-turn via `validatePlanDocuments(...)`, returning exact diagnostics on failure (so the planner fixes them in-session) or `{ accepted: true }` on pass; `planning.ts`'s existing post-turn commit/push/PR flow remains unchanged.
    - **`submit_review`** (`reviewer`): validates `<workspace>/docs/plans/issue-<N>/reviews/piece-<id>-round-<R>.md` immediately in-turn via `validateReviewDocument(...)`, returning exact diagnostics on failure or `{ accepted: true }` on pass; `pieces.ts`'s existing post-turn commit/push/round flow remains unchanged.
    - **`ask_requester`** (all 4 roles — escalating mode): records `{ question, choices }` into `run_local_session_events` and `run_local_turns` (`errorCode: 'AGENT_QUESTION'`, `errorNote: formattedQuestion`), transitions the run/piece cleanly into `needs_attention` with the question surfaced for the owner, and aborts/ends the turn so the owner can respond via retry guidance. (True mid-turn pause-and-resume parking remains a separate future project.)
- **Read-only plugin allowance in `permission-guard.ts`:**
  - Add `allowedReadRoots?: readonly string[]` to `createPermissionGuard(workspaceRoot, options)`.
  - Permit `read` and `shell` path arguments (`possiblePaths`, `resolvedPaths`) pointing inside an `allowedReadRoot` (read-only), while keeping `write` and `shell` `resolvedWorkingDirectory` strictly confined to `workspaceRoot` and preserving all `.git/**`, `.github/workflows/**`, `git push`/`git remote`, credential, MCP, and URL blocks.
- **Concrete bundled script paths in phase prompts (`factory-managed/instructions.ts`):**
  - Provide the active phase's resolved script path(s) in a compact `## Bundled verification scripts` section in each turn prompt so the agent can invoke `node "<scriptPath>" ...` directly on Windows, macOS, and Linux without guessing paths, while trimming redundant static role boilerplate already carried by the loaded `.agent.md` + `SKILL.md` (preserving all dynamic `<untrusted-data>` fenced issue, piece, review, and conflict context).
- **Durable per-turn agent attribution & UI visibility:**
  - Forward-only SQLite migration **v41** (`20261213230000-runs-local-turn-agent.sql`) adding `agent_package`, `agent_name`, `agent_skills_json`, and `agent_scripts_json` to `run_local_turns` (nullable / default `'[]'` so pre-v41 rows remain valid).
  - Emit a structured `status` console event (`Loaded agent <name> (<package>) · skills: <skills> · scripts: <scripts>`) into `run_local_session_events` when each local session starts.
  - Expose `agentPackage`, `agentName`, `agentSkills`, `agentScripts` on `runDetail.sessions[].local` (and `agentName` on `runConsole.sessions[]`) in `src/shared/api/schemas.ts` & `src/server/runs/reads.ts`.
  - Surface the loaded agent clearly in `src/web/runs/RunDetailPage.svelte` (Sessions tab row + expanded Details card) and `src/web/runs/SessionConsole.svelte` (session selector + startup `status` event).
- **BYOC Rust runner parity (`src-byoc/runner/`):**
  - Add `Role::Merger` to `policy.rs` and `factory_tools.rs` (`get_run_context`, `report_progress`, `ask_requester`, `report_finding`).
  - Grant all 4 roles (`Planner`, `Implementer`, `Reviewer`, `Merger`) full `READ_TOOLS + SHELL_TOOLS + WRITE_TOOLS + SHARED_TOOLS` and workspace `Read`/`Write`/`Shell` permissions in `policy.rs`, preserving `/workspace` write containment, `/workspace` + `/loadout` read containment, and `Url`/unpinned-MCP denials.
  - Extend `SessionSpec` / `SessionPlan` (`session.rs`) and `configure!` (`session/adapter.rs`) to configure `plugin_directories` (`/loadout/plugins/factory-<role>`) via `.with_plugins(...)` and active agent selection (`<role>`) via `.with_agents(|a| a.with_selected(...).with_local_discovery_only(true))` on both `create` and `resume`.
- **ADR updates:**
  - Amend `docs/adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md` and `docs/adr/0030-factory-managed-local-sdk-orchestrator.md` (plus `docs/architecture/runtime-capability-matrix.md` and `docs/architecture/data-model.md`).

### Non-Goals (deferred to Phase 3+)

- Per-run custom agent selection / overrides from the owner's custom agents catalog (`AgentsPage.svelte`).
- Implementing the factory↔runner BYOC run-dispatch iroh RPC protocol (`session.start` / `loadout.get` / `blob.get` on `src/server/byoc/protocol.ts`).
- Changing GitHub-managed runs (GitHub's cloud coding agent continues using GitHub-native APIs with no factory plugin injection).
- Syncing `run_local_turns` agent columns or `run_local_session_events` to `software-factory-artifacts-*` (local telemetry remains local-only per ADR 0030 rule 20).

### Anti-Goals

- **No writing into `dist/agents/` or `<repo>/agents/` by any session.** `allowedReadRoots` must NEVER grant `write` permission or allow `shell` `cwd` outside `<workspace>`.
- **No owner customizations leaking into `factory-managed`.** Only the single active phase's factory-bundled Open Plugin directory from `builtInAgentPackages` is passed in `pluginDirectories` — never `SkillStore` owner skills, `PluginStore` owner plugins, or `McpServerStore` servers.
- **No breaking pre-v41 persisted runs.** All new `run_local_turns` columns are nullable (or default `'[]'`), and API/UI render gracefully when `agentName` is `null` on historical turns.
- **No weakening post-turn validation.** `validateChanges` on `workspace.ts` still enforces that `planner_*` turns only modify `docs/plans/issue-<N>/**` and `review_piece` turns only modify `docs/plans/issue-<N>/reviews/**` (full workspace+shell access lets them run builds/tests/validators, while post-turn diff validation remains the authoritative commit gate!).

---

## 3. Approaches Considered

| Approach | Description | Trade-offs | Decision |
|---|---|---|---|
| **Approach 1: Native Open Plugin loading (`pluginDirectories` + `agent` selection)** | Pass `[pkg.pluginDir]` in `pluginDirectories`, `agent: pkg.agentName`, `enableSkills: true`, `enableConfigDiscovery: false` on Node and `with_plugins` + `with_agents` + `with_skills` on Rust. | Dogfoods Phase 1's exact Agent Plugins 1.0 packages through one unified SDK option on both runtimes; requires a quick upfront spike to verify exact agent-name resolution under `mode: 'empty'`. | **Chosen by owner** |
| **Approach 2: Explicit parts injection (`customAgents` + `skillDirectories` + `instructionDirectories`)** | Bypass `pluginDirectories` and feed parsed prompt, skill dirs, and rule dirs separately. | Guarantees bare agent names regardless of CLI plugin prefixing, but never exercises Open Plugin discovery at runtime and splits one plugin root into three separate SDK options. | Not chosen |

---

## 4. Detailed Component Design

### 4.1 Phase-to-Agent Package Resolver (`src/server/runs/factory-managed/agent-binding.ts`)

Create a small, focused helper module `agent-binding.ts` that maps `LocalPassKind` → `BuiltInAgentPackage`:

```ts
export interface ResolvedPhaseAgent {
  packageName: string;       // e.g. 'factory-planner'
  agentName: string;         // e.g. 'planner'
  sdkAgentId: string;        // verified by SDK spike: bare 'planner' or prefixed if required
  pluginDir: string;         // canonical absolute path to dist/agents/factory-<role> (or <repo>/agents/...)
  skills: readonly string[]; // e.g. ['factory-implementer', 'factory-visual-evidence']
  scripts: readonly { name: string; path: string }[]; // basename + absolute path
}

export function resolvePhaseAgent(
  passKind: LocalPassKind,
  packages?: readonly BuiltInAgentPackage[],
): ResolvedPhaseAgent;
```

Pass-kind mapping:
- `'planner_initial' | 'planner_revise' | 'planner_fix' | 'planner_replan'` → `'factory-planner'` (`'planner'`)
- `'implement_piece' | 'fix_piece' | 'fix_visual_evidence'` → `'factory-implementer'` (`'implementer'`)
- `'review_piece'` → `'factory-reviewer'` (`'reviewer'`)
- `'resolve_conflicts'` → `'factory-merger'` (`'merger'`)

### 4.2 Read-Only Plugin Root in `permission-guard.ts`

Extend `createPermissionGuard`:
```ts
export function createPermissionGuard(
  workspaceRoot: string,
  options?: {
    onDecision?: (event: PermissionDecisionEvent) => void;
    allowedReadRoots?: readonly string[];
  },
): (request: GuardPermissionRequest) => GuardPermissionResult;
```

Rules:
- Resolve each entry in `allowedReadRoots` once via `realpathSync(resolve(root))` (ignoring duplicates).
- **`read` requests:** Approve when every extracted path resolves inside `canonicalRoot` (and not `.git/**`) **OR** inside any `canonicalReadRoot` (and not `.git/**`).
- **`write` requests:** Unchanged — strictly inside `canonicalRoot` (never inside `allowedReadRoots`, never root itself, never `.git/**` or `.github/workflows/**`).
- **`shell` requests:**
  - `resolvedWorkingDirectory` MUST stay inside `canonicalRoot` (unchanged — never allows `cd` into `dist/agents`).
  - `possiblePaths` and `resolvedPaths`: allow paths inside `canonicalRoot` (excluding `.git/**`, `.github/workflows/**`) **OR** inside any `canonicalReadRoot` (excluding `.git/**`), so `node "<pluginDir>/skills/.../scripts/<script>.mjs" ...` is approved cleanly on both POSIX `bash` and Windows headless PowerShell (`windows-shell-tool.ts`).
  - Shell write-redirection protection *(builder call)*: because `dist/agents/` is a read-only product asset (and mounted read-only in containers), additionally reject shell commands containing output redirection (`>`, `>>`, `Set-Content`, `Out-File`, `rm`, `mv`, `cp`) targeting any `canonicalReadRoot` path as defense-in-depth on host runs!
  - All existing `DENIED_SHELL_PATTERNS` and `hasDeniedGitCommand` rules remain unchanged.

### 4.3 Local Session Wiring & `software-factory` Client Tools (`local-sessions.ts` + `factory-tools.ts`)

1. **`src/server/runs/factory-managed/factory-tools.ts`:**
   - Defines `LocalFactoryToolContext` (run/session IDs, `passKind`, `role`, `workspacePath`, structured `runContext` payload, `expectedPlan` / `expectedReview` metadata when applicable, `store`, `recordConsoleEvent`, `onQuestionEscalation` callback, `now`).
   - Builds the role-appropriate subset of the 6 `LocalSdkTool` definitions (`overridesBuiltInTool: false`, `skipPermission: true`, `defer: 'never'`):
     - `planner`: `get_run_context`, `submit_plan`, `ask_requester`, `report_finding`
     - `implementer`: `get_run_context`, `report_progress`, `ask_requester`, `report_finding`
     - `reviewer`: `get_run_context`, `submit_review`, `ask_requester`, `report_finding`
     - `merger`: `get_run_context`, `report_progress`, `ask_requester`, `report_finding`
   - Enforces the same input limits as `src-byoc/runner/src/factory_tools.rs` (`status` ≤ 200 chars, `question` ≤ 1,000 chars, `choices` ≤ 6 items ≤ 200 chars, `path` ≤ 300, `summary` ≤ 500, `suggestion` ≤ 1,000), rate-limits `report_progress` (60s window), caps `report_finding` at 20 per run, validates workspace plan/review documents in-turn for `submit_plan` and `submit_review` (accepting either no args or optional `{ plan }` / `{ verdict, headSha, findings }` while validating the workspace files as authoritative), and triggers clean turn escalation (`AGENT_QUESTION`) on `ask_requester`.
2. **`LocalSdkSessionConfig` (`local-sessions.ts`):**
   - Gains:
     ```ts
     enableConfigDiscovery: false;
     enableSkills: true;
     pluginDirectories: readonly string[];
     agent: string;
     ```
   - `availableTools` includes `'builtin:*'` plus `'custom:<toolName>'` for each registered `factory-tools` tool (and `'custom:powershell'` on Windows); `tools` combines the `factory-tools` array with `windowsHeadlessShell` (when on Windows).
   - *(If the upfront `@github/copilot-sdk@1.0.34` spike shows `pluginDirectories` cannot select `agent` directly under `mode: 'empty'`, `resolvePhaseAgent` switches `sessionConfig` cleanly to `customAgents` + `skillDirectories` + `instructionDirectories` built from the exact same committed Phase 1 files.)*
3. `LocalTurnLaunch` accepts optional `agent?: ResolvedPhaseAgent` (defaulting via `resolvePhaseAgent(input.passKind)`) and optional `toolContext?: LocalToolContextInput` (issue/plan/piece/review/conflict context provided by `planning.ts`, `pieces.ts`, `conflicts.ts`).
4. On enqueue (`store.createLocalTurn`) and/or attempt start (`store.updateLocalTurn`), persist `agentPackage`, `agentName`, `agentSkills`, `agentScripts` on `run_local_turns`.
5. Pass `allowedReadRoots: [phaseAgent.pluginDir]` to `createPermissionGuard(input.workspacePath, ...)`.
6. Immediately after `client.createSession(sessionConfig)` succeeds, record a `status` console event:
   - `summary`: `Loaded agent ${phaseAgent.agentName} (${phaseAgent.packageName})`
   - `detail`: `skills: ${phaseAgent.skills.join(', ')} · scripts: ${phaseAgent.scripts.map((s) => s.name).join(', ')}`
   - structured payload fields: `agentName`, `agentPackage`, `agentSkills`, `agentScripts` (zero secrets, zero prompts, zero host-user PII — script basenames only!).
7. When `ask_requester` fires during a turn, mark the local turn `failed` with `failureCategory: 'unknown'` (or explicit escalation code `AGENT_QUESTION` and `errorNote` containing the owner-facing question + choices), skip transient auto-retries, abort the active SDK attempt cleanly, and let the orchestrator transition the run/piece into `needs_attention` with that exact question visible on the Run Detail page.

### 4.4 Prompt Script-Path Injection (`src/server/runs/factory-managed/instructions.ts`)

- Keep the existing `InstructionBlueprint` structure, `<untrusted-data>` fencing, and per-phase dynamic data (issue, plan context, piece scope, acceptance checks, failing checks, review findings, conflict SHAs) intact so no existing blueprint/instruction contract breaks.
- Add an optional `bundledScripts?: readonly { name: string; path: string }[]` field to the 4 phase prompt inputs (supplied by `planning.ts`, `pieces.ts`, `conflicts.ts` from `resolvePhaseAgent(passKind).scripts`) that appends a concise `Bundled verification scripts` section naming the exact `node "<path>"` command(s) for that turn (e.g., `validate-plan.mjs`, `check-scope.mjs`, `stage-evidence.mjs`, `validate-verdict.mjs`, `check-merge-state.mjs --mode active-merge`).
- Trim only genuinely duplicated static role-preamble sentences where the loaded `.agent.md` + `SKILL.md` now owns them, without removing any dynamic schema examples or `<untrusted-data>` fences that existing instruction tests verify.

### 4.5 Persistence (Migration v41), Wire Schema, & Portal UI

- **Migration v41 (`src/server/persistence/20261213230000-runs-local-turn-agent.sql`):**
  ```sql
  ALTER TABLE run_local_turns ADD COLUMN agent_package TEXT
    CHECK (agent_package IS NULL OR length(agent_package) BETWEEN 1 AND 64);
  ALTER TABLE run_local_turns ADD COLUMN agent_name TEXT
    CHECK (agent_name IS NULL OR length(agent_name) BETWEEN 1 AND 64);
  ALTER TABLE run_local_turns ADD COLUMN agent_skills_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(agent_skills_json) AND length(agent_skills_json) <= 4096);
  ALTER TABLE run_local_turns ADD COLUMN agent_scripts_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(agent_scripts_json) AND length(agent_scripts_json) <= 4096);
  ```
  Registered as version `41` in `src/server/persistence/migrations.ts`, covered in `migrations.test.ts`, `main.test.ts` (`40` → `41`), and `.containerignore`.
- **Store & Reads (`run-store.ts`, `reads.ts`, `src/shared/api/schemas.ts`):**
  - `LocalTurnRecord` and `localSessionDetail` DTO gain:
    - `agentPackage: string | null`
    - `agentName: string | null`
    - `agentSkills: string[]`
    - `agentScripts: string[]` (basenames only, e.g. `['validate-plan.mjs']`)
  - `runConsole.sessions[]` gains `agentName: nullable(nonempty)` (optional or nullable — make `agentName: Type.Optional(nullable(nonempty))` or `nullable(nonempty)` consistently in `reads.ts` and `schemas.ts` so every console session selector knows its loaded agent).
- **Portal UI (`RunDetailPage.svelte`, `SessionConsole.svelte`):**
  - In `RunDetailPage.svelte` Sessions table: show a compact mono chip `{local.agentName}` beside `{passKindText(local.passKind)}` when `local?.agentName` is present; in the expanded Details card `<dl class="session-kv">`, render:
    - `Agent`: `{local.agentName} ({local.agentPackage})`
    - `Skills`: comma-separated or chips for `local.agentSkills` (when non-empty)
    - `Scripts`: mono chips for `local.agentScripts` (when non-empty)
  - In `SessionConsole.svelte`: include `· ${s.agentName}` in the session dropdown label when present, and render the `Loaded agent ...` `status` event naturally in the console stream.

### 4.6 BYOC Rust Runner Parity (`src-byoc/runner/`)

- **`src-byoc/runner/src/policy.rs`:**
  - Extend `pub enum Role { Planner, Implementer, Reviewer, Merger }` (`#[serde(rename_all = "lowercase")]`).
  - `builtin_tools(_role: Role)` returns `[READ_TOOLS, SHELL_TOOLS, WRITE_TOOLS, SHARED_TOOLS].concat()` for all 4 roles.
  - `decide(_role: Role, permission: &Permission, gate: &ToolGate)`:
    - `Permission::Shell` → `Decision::Allow` for all 4 roles.
    - `Permission::Write { path }` → `within(path, &[WORKSPACE])` for all 4 roles (still refuses writes outside `/workspace`, including `/loadout`).
    - `Permission::Read { path }` → `within(path, &[WORKSPACE, LOADOUT])` for all 4 roles (covers `/loadout/plugins/factory-<role>/**` automatically!).
    - `Permission::Mcp` / `Permission::ClientTool` → `gate.check(name)` (unchanged).
    - `Permission::Url` / `Permission::Other` → `Decision::Deny(...)` (unchanged).
- **`src-byoc/runner/src/factory_tools.rs`:**
  - `ALL_ROLES` includes `Role::Merger`.
  - `FactoryTool::ReportProgress` serves `&[Role::Implementer, Role::Merger]` (matching `agents/factory-merger/com.github.copilot/agents/merger.agent.md`!).
  - `GetRunContext`, `AskRequester`, `ReportFinding` already serve `ALL_ROLES` (now including `Merger`).
  - `SubmitPlan` stays `&[Role::Planner]`, `SubmitReview` stays `&[Role::Reviewer]`.
- **`src-byoc/runner/src/session.rs` & `src-byoc/runner/src/session/adapter.rs`:**
  - Define canonical default agent/plugin metadata helper on `Role` (`Role::default_agent_name()` / `Role::default_plugin_directory()`):
    - `Role::Planner` → agent `"planner"`, plugin dir `"/loadout/plugins/factory-planner"`
    - `Role::Implementer` → agent `"implementer"`, plugin dir `"/loadout/plugins/factory-implementer"`
    - `Role::Reviewer` → agent `"reviewer"`, plugin dir `"/loadout/plugins/factory-reviewer"`
    - `Role::Merger` → agent `"merger"`, plugin dir `"/loadout/plugins/factory-merger"`
  - Extend `LoadoutSpec` with `plugin_directories: Vec<String>` and `selected_agent: Option<String>` (defaulting to empty/`None` so existing `src-byoc/proofs` fixtures that mount an empty `/loadout` remain unbroken, while production BYOC sessions and new plugin tests pass `Role::default_plugin_directory()` + `Role::default_agent_name()`, and future ADR 0016 owner plugins append naturally to `plugin_directories`).
  - Carry `plugin_directories: Vec<String>` and `selected_agent: Option<String>` onto `SessionPlan` in `plan_session(spec)`.
  - In `adapter.rs` `configure!` macro (shared by `create` and `resume`), conditionally wire `.with_plugins(...)` when `plan.plugin_directories` is non-empty and `.with_agents(|a| a.with_selected(...).with_local_discovery_only(true))` when `plan.selected_agent` is `Some(...)`, alongside the existing `.with_skills(|skills| skills.with_enabled(true).with_directories(...))`.
- **Runner tests:** Update `policy/tests.rs`, `factory_tools/tests.rs`, `session/tests.rs`, `session/adapter/tests.rs` and run `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner`.

### 4.7 ADR & Architecture Documentation Updates

- **`docs/adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md`:** Add a dated amendment clarifying rule 8: factory-bundled default phase Open Plugins (`factory-planner`, `factory-implementer`, `factory-reviewer`, `factory-merger`) are part of the core run contract and load on both `factory-managed` and `BYOC`; owner-uploaded customizations (custom skills, plugins, MCP servers) remain `BYOC`-only.
- **`docs/adr/0030-factory-managed-local-sdk-orchestrator.md`:** Amend rule 5 (factory-managed sessions load only their phase's bundled Open Plugin read-only, never owner customizations or repo configs) and rule 9 (read-only allowance for the bundled plugin directory in `permission-guard.ts`, plus migration v41 `run_local_turns` agent columns).
- **`docs/architecture/runtime-capability-matrix.md` & `docs/architecture/data-model.md`:** Update capability notes and `run_local_turns` schema columns.

---

## 5. Verification Strategy

1. **Upfront SDK spike (Task 1):** Run a focused check against `@github/copilot-sdk@1.0.34` (using the installed runtime or RPC wire inspection) to confirm exact `pluginDirectories` + `agent` behavior in `mode: 'empty'`.
2. **Unit & integration tests (Node + Vitest):**
   - `src/server/runs/factory-managed/agent-binding.test.ts` (all 9 `LocalPassKind` values → 4 packages).
   - `src/server/runs/factory-managed/factory-tools.test.ts` (all 6 tools: `get_run_context`, `report_progress` rate limit, `report_finding` cap, in-turn `submit_plan` & `submit_review` validation pass/fail, escalating `ask_requester`, and role-based tool sets).
   - `src/server/runs/factory-managed/permission-guard.test.ts` (`allowedReadRoots` read/shell pass, write/cwd/redirection denial, symlink escape denial).
   - `src/server/runs/factory-managed/local-sessions.test.ts` (`pluginDirectories`, `agent`, `enableSkills: true`, `enableConfigDiscovery: false`, custom `software-factory` tools registration, persisted `run_local_turns` agent metadata, initial `Loaded agent ...` console `status` event, `ask_requester` non-retryable escalation).
   - `src/server/capabilities/builtins.test.ts` & `agent-scripts.test.ts` (updated for Option 1A `.agent.md` frontmatter without `model:`/`tools:`).
   - `src/server/persistence/migrations.test.ts`, `src/server/main.test.ts`, `src/server/persistence/run-store.test.ts`, `src/server/runs/reads.test.ts`, `src/shared/api/schemas.test.ts`.
3. **UI browser tests (Vitest browser mode):**
   - `src/web/runs/RunDetailPage.test.ts` & `src/web/runs/SessionConsole.test.ts` (agent chip, expanded Details card Agent/Skills/Scripts rows, console dropdown label, and null-safe rendering for legacy pre-v41 turns).
4. **Rust runner tests:**
   - `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner`.
5. **Full repo gates:** `npm run check`, `npm run build`, and `npm test`.

---

## 6. Left to the Builder

- Exact helper regexes for detecting shell write redirection targeting `allowedReadRoots` inside `permission-guard.ts`.
- Exact CSS spacing/chip styling inside `RunDetailPage.svelte`'s existing `.session-kv` grid (reusing Production Proof tokens from `portal.css`).
- Exact wording of the concise `Bundled verification scripts` block in `factory-managed/instructions.ts`.

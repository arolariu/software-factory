# Vertical Slice Architecture & Clean-Code Restructuring Design

**Date:** 2026-12-16  
**Status:** Approved (2026-12-16)  
**Relates to:** ADRs [`0000`](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md), [`0002`](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md), [`0003`](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md), [`0004`](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md), [`0010`](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md), [`0011`](../../adr/0011-one-owner-per-factory-and-every-capability-on.md), [`0021`](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md), [`0023`](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md), [`0024`](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md), [`0026`](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md)

---

## 1. Intent and Why

Software Factory's TypeScript and Svelte 5 codebase (`src/`, 667 files) grew rapidly across issues, multi-runtime runs, scheduled jobs, BYOC runners, customizations, artifact branches, and OpenTelemetry. While the runtime invariants are strong, the physical code layout mixes horizontal technical layers with partial domain folders:

1. **Horizontal bottlenecks on the backend (`src/server/`):**
   - `src/server/http/` centralizes HTTP routes away from their domains (`routes.ts` spans 779 lines across identity, repositories, issues, PRs, attachments, artifacts, tasks, operations, runs, and insights), duplicates Fastify route/CSRF/validation helpers across four route files (`routes.ts`, `capability-routes.ts`, `job-routes.ts`, `byoc-routes.ts`), and binds domains through a cross-cutting god-interface (`portal-modules.ts`).
   - `src/server/persistence/` mixes database lifecycle and `v45` SQL migrations with domain stores (`run-store.ts` at 2,046 lines, `run-effects.ts`, `task-*.ts`), while newer domains (`byoc`, `jobs`, `capabilities`, `identity`) keep stores inside their own folders.
   - `src/server/identity/portal.ts` (1,191 lines) acts as the entire application's composition root, worker supervisor, and issue-drafting coordinator while living inside `identity/`.
2. **Catch-all folders & monoliths in shared and frontend (`src/shared/` and `src/web/`):**
   - `src/shared/api/schemas.ts` (1,001 lines) combines primitives and wire DTOs for nearly every feature alongside loose root helpers (`src/shared/*.ts`).
   - `src/web/settings/` (38 files) bundles six distinct top-level rail capabilities (`Agents`, `Plugins`, `Skills`, `MCP servers`, `Runners`, `Settings`) plus `DefaultLoadouts` into a single folder, while loose views (`Workbench.svelte`, `ActiveSessions.svelte`, `IssueTaskLaunch.svelte`, `ReportFrame.svelte`) sit at `src/web/` root.
   - **20 implementation files exceed 1,000 lines** (up to 3,871 lines in `artifact-github.ts` and 2,350 lines in `JobsPage.svelte`), blending state machines, SQL queries, HTTP transport, UI markup, and inline constants.
3. **Scattered constants and uneven documentation:**
   - Zero `constants.ts` files exist in `src/`; ~176 `.ts` files inline magic timeouts, byte limits, regex patterns, storage keys, headers, and error codes.
   - Exported functions, module factories, and configuration contracts lack consistent JSDoc.

The owner wants to reorganize `src/` around a **bulletproof Vertical Slice Architecture** across `src/shared/`, `src/server/`, and `src/web/`, with **flat peer slices** matching product capabilities, colocated routes/schemas/stores/UI, dedicated `constants.ts` files, comprehensive JSDoc on configuration and methods, and every implementation file kept strictly at or below **1,000 lines of code** (with no size limit on test files).

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Tier-first, flat-peer vertical slices:** Keep `src/shared/`, `src/server/`, and `src/web/` as strict compiler/bundler boundaries while organizing features inside `slices/<slice>/` in each tier using identical canonical slice names aligned 1:1 with the portal rail and domain table owners.
- **Full colocation per slice:** Each slice owns its wire schemas (`shared/slices/<slice>/`), Fastify routes, SQLite store, and domain logic (`server/slices/<slice>/`), and Svelte 5 page, subcomponents, API client, and reactive view model (`web/slices/<slice>/`), alongside colocated `*.test.ts` files.
- **Thin, non-duplicated core kernel:** Consolidate shared Fastify route registration, TypeBox response validation, session/CSRF guards, SSE session lifecycle, and RFC-style problem handling once in `src/server/core/http/`, and move server composition + background worker loops to `src/server/core/composition/`.
- **Dedicated `constants.ts` everywhere:** Extract magic numbers, intervals, byte/count limits, regex patterns, cookie/header names, storage keys, and domain codes into typed `constants.ts` files in `core/`, `shell/`, and each slice.
- **≤ 1,000 LOC per implementation file:** Decompose all 20 implementation files currently exceeding 1,000 lines (and borderline 900–1,000 line files where touched) into cohesive, single-responsibility modules well below 1,000 lines. Test files (`*.test.ts`, `*.e2e.test.ts`) have **no line-count limit**.
- **Idiomatic JSDoc coverage:** Document all exported functions, methods, module factory options/configurations, route registrars, and non-trivial exported constants/types with concise, accurate JSDoc (`/** ... */`).
- **Automated architectural guardrails:** Enforce the ≤ 1,000-line implementation cap and slice dependency direction (`slices/*` never importing sibling `slices/*` internals) via a fast Vitest architecture test so drift cannot recur.

### Non-Goals
- Changing any HTTP endpoint URL, method, request/response wire payload, status code, problem code, cookie behavior, or browser URL route.
- Changing SQLite table schemas, column names, or artifact-branch wire formats.
- Restructuring `src-byoc/`, `src-tauri/`, or `agents/` (except updating any path references if needed; currently neither Rust workspace hardcodes `src/server/` TypeScript source paths).
- Introducing new runtime packages, DI containers, ORM/query builders, frontend routers, or CSS frameworks.

### Anti-Goals
- **Breaking the 95% coverage gates:** Neither server/shared (`vitest.config.ts`) nor portal UI (`vitest.ui.config.ts`) may drop below 95% lines, statements, functions, or branches at the end of any wave.
- **Pass-through barrel (`index.ts`) sprawl:** Do not add re-export-only `index.ts` files. Each server slice exposes its public contract through `module.ts` (and `routes.ts`); internal and cross-tier imports point directly to concrete modules so Vite tree-shaking and v8 coverage stay exact.
- **Touching merged SQL migrations:** Never rename, edit, or reorder the 45 merged SQL files or their contiguous version numbers (`1`–`45`) in `migrations.ts` (ADR 0021).
- **Rewriting accepted ADR Decision sections:** Follow ADR 0000 strictly — keep accepted ADR Decision prose intact, record a `proposed` ADR `0032` (`amends: ["0002", "0003", "0021"]`) with dated `## Amendments` signposts on ADRs `0002` and `0003`, and update `docs/adr/README.md`, `docs/architecture/`, diagrams, `GLOSSARY.md`, and `AGENTS.md` to reflect new implementation paths.
- **Cross-slice SQLite table writes or sideways store imports:** Every SQLite table has exactly one write-owning slice (`GLOSSARY.md` "Owner module", ADR 0021 Rule 12). No slice may issue `INSERT`, `UPDATE`, `DELETE`, or DDL against another slice's tables; cross-slice atomic writes invoke the owning slice's synchronous store port inside the shared `db.transaction(...)` boundary, and read-only projections use narrow ports or read-only queries without mutating unowned tables.
- **Runtime-name branching outside runtime adapters:** Runtime-specific logic remains confined to `src/server/slices/runs/runtimes/{github-managed,factory-managed,byoc}/` and `src/server/slices/jobs/runtimes/` (ADR 0010).

---

## 3. Constraints and Build/Packaging Touchpoints

Every structural move in `src/` must preserve the following repository invariants and build contracts:

1. **Compiler & Bundler Isolation (`tsconfig*.json`, `vite.config.ts`):**
   - `vite.config.ts` keeps `root: './src/web/'` and builds into `dist/web/`. `src/web/index.html`, `src/web/main.ts`, and `src/web/portal.css` remain at `src/web/` root.
   - Browser code under `src/web/` may import `src/shared/**` and `src/web/**`, never `src/server/**` (except Playwright `*.e2e.test.ts` files executed in Node).
   - `tsconfig.build.json` compiles `src/{server,shared}` into `dist/{server,shared}` using NodeNext ESM `.js` specifiers (`verbatimModuleSyntax: true`, `erasableSyntaxOnly: true`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`).
2. **Server Entrypoint Stability (`src/server/main.ts` -> `dist/server/main.js`):**
   - Keep `src/server/main.ts` as the thin CLI/process entrypoint so `package.json` (`"start": "node dist/server/main.js"`), `Containerfile` (`CMD ["node", "dist/server/main.js", "--container"]`), `playwright.config.ts`, and Tauri sidecar packaging continue launching `dist/server/main.js`.
3. **Container Allowlist (`.containerignore`):**
   - `.containerignore` starts with `**` (deny all) and explicitly allowlists every directory (`!dir/` followed by `dir/**`) and every file (`!dir/file.ts`) under `src/`. Every moved, split, or added file and directory must be updated in `.containerignore` in the same commit/wave.
4. **Hardcoded `src/` and `dist/` Paths in `Containerfile` & `scripts/*.sh`:**
   - `scripts/build-artifacts.sh`: copies SQL migrations into `dist/` (`cp src/server/core/persistence/migrations/*.sql dist/server/core/persistence/migrations/`).
   - `Containerfile` & `scripts/package-desktop-sidecar.sh`: strip dev-only trial/proof/sidecar artifacts from production/desktop images (`copilot-access.js`, `desktop-sidecar.js`, `copilot-cloud-trial.js`, `copilot-portal-trial.js`, `prove-team-runs.js`, `proof-steps.js`) and assert `desktop-sidecar.js` exists.
   - `scripts/check-copilot-access.sh`, `scripts/check-copilot-cloud.sh`, `scripts/start-copilot-portal-trial.sh`, `scripts/prove-team-runs.sh`, `scripts/prove-factory-managed.sh`, `scripts/container-smoke.sh`, and `scripts/test-byoc.sh`: invoke or check compiled/test files by path and must be updated atomically in the wave that moves each target file.

---

## 4. Approaches Considered

### Decision 1: Top-Level Tier vs. Slice Topology
| Option | Structure | Trade-offs | Outcome |
|---|---|---|---|
| **Option A: Tier-First, Mirrored Slices** | `src/{shared,server,web}/` at top level, with `core/` (or `shell/`) + `slices/<slice>/` inside each tier using matching slice names. | **For:** Hard `tsconfig` + Vite bundler fence prevents server/SQLite leaks into browser bundle; preserves `dist/web` and `dist/server` artifact layout; handles UI-only (`overview`, `information`, `workbench`) and server-only (`mcp-gateway`, `repositories`, `artifacts`) slices cleanly.<br>**Against:** Full-stack edits touch up to three parallel paths (`shared/slices/X`, `server/slices/X`, `web/slices/X`). | **Selected by owner** |
| **Option B: Slice-First Across Tiers** | `src/slices/<slice>/{shared,server,web}/` + `src/core/{shared,server,web}/`. | **For:** Single parent folder per feature.<br>**Against:** Requires complex glob exclusions across `vite.config.ts`, 4 `tsconfig` files, 2 `vitest` configs, and `Containerfile`; easy to accidentally cross-import Node modules into Svelte. | Rejected |

### Decision 2: Slice Granularity
| Option | Structure | Trade-offs | Outcome |
|---|---|---|---|
| **Choice 1: Flat Peer Slices (~19–21 slices, 1:1 with Rail & Table Owners)** | `agents`, `plugins`, `skills`, `mcp-servers`, `loadouts`, `runners`, `issues`, `pull-requests`, `runs`, `insights`, `jobs`, etc. sit as flat peers under `slices/`. | **For:** 1:1 mental map with the UI Rail; eliminates the 38-file `web/settings/` grab-bag; shallow directory paths; clear single-domain ownership.<br>**Against:** Shared cross-customization helpers (`hidden-characters`, `network-guard`) move to `server/core/security/`. | **Selected by owner** |
| **Choice 2: Bounded-Context Slices with Sub-Slices (~10 folders)** | Group `customizations/{agents,plugins,skills,mcp-servers,loadouts}`, `work-items/{issues,pull-requests}`, etc. | **For:** Fewer directories under `slices/`.<br>**Against:** Extra nesting depth; hides top-level rail screens inside umbrella folders. | Rejected |

### Decision 3: Internal Slice Seam & Delivery Strategy
| Approach | Summary | Trade-offs | Outcome |
|---|---|---|---|
| **Approach 1: Module-Seam Vertical Slices + Thin Core Kernel in Dependency Waves** | Each slice owns `routes.ts`, `store/`, domain modules, `constants.ts`, `types.ts`, and `module.ts` (its sole public seam). `server/core/http/` unifies route/CSRF/problem plumbing; `server/core/composition/` wires slice interfaces. Roll out in ordered, independently verified waves. | **For:** Preserves deep modules and SQLite transaction/effect invariants (ADR 0021); eliminates `portal-modules.ts` and duplicated HTTP boilerplate; keeps 95% coverage green after every wave.<br>**Against:** Temporary adapter wiring in `core/composition/` between waves until final cleanup. | **Selected by owner** |
| **Approach 2: Per-Use-Case CQRS Handler Files** | One file per HTTP endpoint/command containing route, validation, and raw SQL together. | **For:** Very small endpoint files.<br>**Against:** Scatters shared SQLite invariants and prepared statements needed by background engines, schedulers, and effect ledgers (`runs`, `jobs`, `artifacts`). | Rejected |
| **Approach 3: Flat Root Domain Folders + Single Big-Bang Cutover** | Omit `slices/` wrapper and move/split all 667 files in one giant step. | **For:** Less path churn.<br>**Against:** Mixes infrastructure (`core`, `shell`) with product slices at tier root; unreviewable blast radius if coverage or browser tests regress. | Rejected |

---

## 5. Target Folder Architecture

### 5.1 High-Level Directory Tree

```text
src/
├── shared/
│   ├── core/                        # Cross-slice wire primitives, pagination, opaque IDs, line-diff, telemetry-schemas, constants.ts
│   └── slices/
│       ├── agents/                  # Agent wire schemas, format validator, constants.ts
│       ├── artifacts/               # Artifact manifest, branch metadata schemas, drift DTOs, attachment schemas/limits, constants.ts
│       ├── identity/                # Auth, CSRF, OAuth, hosts, Copilot account/catalog DTOs, constants.ts
│       ├── insights/                # Analytics windows, cost buckets, attribution DTOs, constants.ts
│       ├── issues/                  # Issue list/detail/edit DTOs, AI draft schemas & error classifier, constants.ts
│       ├── jobs/                    # Job CRUD/sync/draft DTOs, YAML contract schema, cron parser, constants.ts
│       ├── loadouts/                # Default loadout & loadout preview DTOs, loadout limits, constants.ts
│       ├── mcp-servers/             # MCP server, secret, import, and tool-listing DTOs, constants.ts
│       ├── plugins/                 # Plugin CRUD, version files, ZIP import/preview DTOs, constants.ts
│       ├── pull-requests/           # Pull request query & snapshot DTOs, constants.ts
│       ├── repositories/            # Connection, sync, access-check, and operation DTOs, constants.ts
│       ├── runners/                 # BYOC runner, pairing, flow, and relay settings DTOs, constants.ts
│       ├── runs/                    # Run lifecycle, options, plan, merge, takeover, pull-file, activity DTOs, constants.ts
│       ├── settings/                # Setup status/pair, device flows, instance settings DTOs, constants.ts
│       ├── skills/                  # Skill CRUD, version files, AI skill generation DTOs, skill-name, constants.ts
│       └── tasks/                   # Legacy task, active-sessions, cloud-status, statistics DTOs, constants.ts
│
├── server/
│   ├── main.ts                      # Thin CLI & container/sidecar process entrypoint (-> dist/server/main.js)
│   ├── core/
│   │   ├── constants.ts             # Process, startup, worker-tick, and origin constants
│   │   ├── bootstrap.ts             # Early OpenTelemetry & fatal process error hook
│   │   ├── app.ts                   # Fastify instance factory (/healthz, /api/build, static SPA, error handling)
│   │   ├── copilot/                 # Shared Copilot SDK child-process runtime wrapper (copilot-runtime.ts, constants.ts)
│   │   ├── http/                    # Unified TypeBox route-builder, session/CSRF guards, SSE registry, problems.ts, navigation.ts
│   │   ├── persistence/             # open.ts, instance-lock.ts, migrations.ts + migrations/*.sql (immutable v1..v45)
│   │   ├── provider/                # provider-http.ts, github-rest.ts (shared low-level REST client + rate-limit telemetry)
│   │   ├── security/                # digest.ts, hidden-characters.ts, network-guard.ts, zip-archive.ts, text-neutralizer.ts, customization-audit.ts
│   │   ├── telemetry/               # OpenTelemetry SDK, domain spans/metrics, logger, sanitize, exporters/, sink, sqlite, routes.ts, constants.ts
│   │   └── composition/             # Portal & management composition root + worker loop supervisor (replaces identity/portal.ts)
│   └── slices/
│       ├── agents/                  # module.ts, routes.ts, store.ts, generation.ts, git-mirror.ts, builtins.ts, constants.ts
│       ├── artifacts/               # module.ts, routes.ts, branch-store.ts, effect-store.ts, attachments/, metadata-store.ts, metadata-sync/, github/, constants.ts
│       ├── identity/                # module.ts, routes.ts, store.ts, credentials.ts, oauth.ts, device-flow.ts, copilot-access.ts, copilot-catalog.ts, runner-grants.ts, constants.ts
│       ├── insights/                # module.ts, routes.ts, attribution.ts, reads.ts, constants.ts
│       ├── issues/                  # module.ts, routes.ts, updates-store.ts, mutations.ts, options.ts, drafting/, constants.ts
│       ├── jobs/                    # module.ts, routes.ts, store/, scheduler/, crud.ts, sync.ts, draft-publisher.ts, runtimes/, constants.ts
│       ├── loadouts/                # module.ts, routes.ts, default-store.ts, run-store.ts, constants.ts
│       ├── mcp-gateway/             # module.ts, remote-client.ts, audit.ts, constants.ts
│       ├── mcp-servers/             # module.ts, routes.ts, store.ts, format.ts, listing.ts, builtins.ts, tool-definitions.ts, constants.ts
│       ├── plugins/                 # module.ts, routes.ts, store.ts, format.ts, constants.ts
│       ├── pull-requests/           # module.ts, routes.ts, constants.ts
│       ├── repositories/            # module.ts, routes.ts, sync.ts, access-checks.ts, adapters.ts, github.ts, azure-devops.ts, documentation/, constants.ts
│       ├── runners/                 # module.ts, routes.ts, store/, leases.ts, scheduler.ts, protocol.ts, gateway-supervisor.ts, token-broker.ts, copilot-flows.ts, tools.ts, worker-artifacts.ts, constants.ts
│       ├── runs/                    # module.ts, routes.ts, types.ts, constants.ts, store/, engine/, commands/, reads/, activity/, instructions/, github/, runtimes/{github-managed,factory-managed,byoc}/, proofs/
│       ├── settings/                # module.ts, routes.ts, setup.ts, owner.ts, owner-rebind.ts, operator.ts, authorization.ts, instance.ts, settings.ts, vault-key.ts, desktop-sidecar.ts, constants.ts
│       ├── skills/                  # module.ts, routes.ts, store.ts, format.ts, generation.ts, builtins.ts, constants.ts
│       └── tasks/                   # module.ts, routes.ts, store/, supervised-launch.ts, cloud-launch.ts, cloud-task-status.ts, github-cloud-admission.ts, trials/, constants.ts
│
└── web/
    ├── index.html                   # SPA HTML entry (Vite root stays src/web/)
    ├── main.ts                      # Mounts AppShell + browser telemetry bootstrap
    ├── portal.css                   # Design tokens & base portal stylesheet
    ├── shell/
    │   ├── AppShell.svelte          # Root shell layout, lazy slice loader, keyboard & toast host
    │   ├── constants.ts             # Storage keys, poll intervals, shell layout & shortcut constants
    │   ├── context.ts               # Typed Svelte context for shell state, drafts, freshness
    │   ├── http/                    # client.ts (readPortal, requestVersion, problemCode, accessProblem)
    │   ├── routing/                 # routes.ts, navigation.svelte.ts, scope.ts, commands.ts, access.ts
    │   ├── layout/                  # Rail.svelte, RailCredits.svelte, rail-credits.ts, TopBar.svelte, PageHeader.svelte, PaneDivider.svelte, ScopePicker.svelte, AccountMenu.svelte, SignedOutPanel.svelte, PlaceholderPage.svelte, Freshness.svelte, freshness.ts
    │   ├── feedback/                # Toast.svelte, ToastHost.svelte, toast.ts, toasts.svelte.ts, CommandPalette.svelte, ShortcutsDialog.svelte, ShortcutSetting.svelte
    │   ├── telemetry/               # actions.ts, bootstrap/ (instrumentation + batch transport), fetch.ts, logger.ts, constants.ts
    │   └── ui/                      # StatusChip.svelte, status-families.ts, MarkdownPreview.svelte, MermaidDiagram.svelte, markdown.ts, When.svelte, when.ts, clock.svelte.ts, units.ts, FileTree.svelte, file-tree.ts, Coverage.svelte, ShareRing.svelte, ReportFrame.svelte, icons.ts, keys.ts, preferences.svelte.ts
    └── slices/
        ├── agents/                  # AgentsPage.svelte, AgentDetail.svelte, AgentEditor.svelte, AgentSource.svelte, api.ts, constants.ts
        ├── information/             # InformationPage.svelte, InformationReport.svelte, RuntimeSwitchyard.svelte, content.ts, model.ts, runtime-information.ts, constants.ts
        ├── insights/                # InsightsPage.svelte, components/ (analytics panels, Sankey, timeline, distribution, drawer), model.ts, constants.ts
        ├── issues/                  # IssuesPage.svelte, components/ (composer, list, detail, IssueEditDialog, AiAssistance, ChoicePicker), api.ts, model.ts, constants.ts
        ├── jobs/                    # JobsPage.svelte, components/ (rail, editor, contract, output, drift modal, JobRunEvidence), api.ts, model.ts, constants.ts
        ├── loadouts/                # DefaultLoadouts.svelte, api.ts, constants.ts
        ├── mcp-servers/             # McpServersPage.svelte, McpServerDetail.svelte, McpServerEditor.svelte, McpTelemetryRibbon.svelte, infographic.ts, api.ts, constants.ts
        ├── overview/                # OverviewPage.svelte, CreditsChart.svelte, constants.ts
        ├── plugins/                 # PluginsPage.svelte, PluginIde.svelte, api.ts, constants.ts
        ├── pull-requests/           # PullRequestsPage.svelte, constants.ts
        ├── runners/                 # RunnersPage.svelte, RelaySettings.svelte, api.ts, constants.ts
        ├── runs/                    # RunsPage.svelte, RunDetailPage.svelte, components/ (ActiveRuns, ConflictRecovery, PiecesBar, RunActivityTab, RunFiles, RunLaunch, CustomRunDialog, RunOverview, RunView, TakeoverDialog), api.ts, activity-client.ts, activity-model.ts, control-room-client.ts, model.ts, labels.ts, page-loader.svelte.ts, constants.ts
        ├── settings/                # SettingsPage.svelte, components/ (SetupFlowPanel, ConnectionsSection, AgenticSection, RuntimesSection), api.ts, constants.ts
        ├── skills/                  # SkillsPage.svelte, SkillDetail.svelte, components/, SkillEditor.svelte, inspection.ts, infographic.ts, api.ts, constants.ts
        ├── tasks/                   # ActiveSessionsPage.svelte, IssueTaskLaunch.svelte, report-read.svelte.ts, constants.ts
        └── workbench/               # WorkbenchPage.svelte (scoped /connections/:id/{issues,pull-requests,runs}), scope-sync.ts, constants.ts
```

### 5.2 Complete Slice Alignment & SQLite Write-Ownership Matrix

Every SQLite table in `factory.sqlite` has one **write-owning** server slice (enforcing ADR 0021 Rule 12 while keeping existing multi-table `db.transaction(...)` boundaries and read-only projection `JOIN`s intact):

| Canonical Slice / Kernel | Shared | Server | Web | Write-Owned SQLite Tables | HTTP Route Prefixes Owned |
|---|---|---|---|---|---|
| `core/telemetry` & `shell/telemetry` | `core/telemetry-schemas.ts` | `core/telemetry/` | `shell/telemetry/` | *(In-memory ring + NDJSON + OTLP; hoisted into `core`/`shell` so `core` never imports `slices`)* | `/api/telemetry/*` |
| `overview` | — | — | Yes | — | *(Reads `/api/runs` & `/api/connections`)* |
| `runs` | Yes | Yes | Yes | `run_defaults`, `runs`, `run_plan_revisions`, `run_pieces`, `run_sessions`, `run_review_rounds`, `run_effects`, `run_requests`, `run_activity`, `run_activity_events`, `run_conflict_stages`, `run_conflict_attempts`, `run_cost_checkpoints`, `run_takeover_intents`, `run_workspaces`, `run_local_turns`, `run_local_session_events` | `/api/runs/*`, `/api/connections/:id/runs`, `/api/connections/:id/run-options`, `/api/copilot/run-defaults` |
| `insights` | Yes | Yes | Yes | *(Read-only projection over `runs` cost/usage data)* | `/api/insights`, `/api/insights/runs` |
| `issues` | Yes | Yes | Yes | `repository_issue_updates` *(uses `artifacts` attachment port for `/attachments*`)* | `/api/connections/:id/issues*`, `/api/connections/:id/issue-create-options`, `/api/connections/:id/attachments*` |
| `pull-requests` | Yes | Yes | Yes | *(Reads `repository_rows` via `repositories` port)* | `/api/connections/:id/pull-requests` |
| `workbench` | — | — | Yes | — | *(Browser route `/connections/:id/*`)* |
| `information` | — | — | Yes | — | *(Browser route `/information`)* |
| `jobs` | Yes | Yes | Yes | `job_instance_meta`, `job_branch_sync`, `job_records`, `job_versions`, `job_runs`, `job_draft_publish_effects`, `job_github_launch_effects`, `job_pending_completions` | `/api/jobs*`, `/api/connections/:id/jobs*` |
| `agents` | Yes | Yes | Yes | `agents`, `agent_versions` | `/api/capabilities/agents*` |
| `plugins` | Yes | Yes | Yes | `plugins`, `plugin_versions`, `plugin_files` | `/api/capabilities/plugins*` |
| `skills` | Yes | Yes | Yes | `skills`, `skill_versions`, `skill_files` | `/api/capabilities/skills*` |
| `mcp-servers` | Yes | Yes | Yes | `mcp_servers`, `mcp_server_versions`, `mcp_server_secrets`, `mcp_tool_listings` | `/api/capabilities/mcp-servers*` |
| `loadouts` | Yes | Yes | Yes | `default_loadout_settings`, `default_loadout_skills`, `default_loadout_tools`, `default_loadout_plugins`, `run_loadouts`, `run_loadout_items`, `run_loadout_blobs` | `/api/capabilities/loadouts*` |
| `runners` | Yes | Yes | Yes | `byoc_settings`, `runners`, `runner_pairings`, `runner_copilot_flows`, `runner_artifact_publications`, `runner_artifact_snapshots`, `byoc_leases`, `byoc_questions`, `byoc_tool_audit` | `/api/runners*`, `/api/settings/byoc` |
| `mcp-gateway` | — | Yes | — | *(SQL-free; records tool audit rows through `runners` audit port)* | *(Internal RPC broker over runner link)* |
| `repositories` | Yes | Yes | — | `repositories`, `repo_connections`, `repo_snapshots`, `repository_sources`, `repository_rows`, `repository_sync` | `/api/connections`, `/api/connections/:id/sync`, `/api/connections/:id/remove`, `/api/access-checks`, `/api/operations/:id` |
| `artifacts` | Yes | Yes | — | `artifact_branches`, `artifact_effects`, `attachment_batches`, `work_item_metadata`, `synced_artifact_blobs`, `artifact_metadata_outbox` | `/api/connections/:id/artifacts/branch*` |
| `identity` | Yes | Yes | — | `users`, `identities`, `legacy_portal_claims`, `portal_sessions`, `oauth_intents`, `delegated_grants`, `connection_access`, `copilot_defaults`, `runner_copilot_grants` *(+ `credentials.sqlite` vault)* | `/api/auth/*`, `/auth/:provider/callback`, `/api/me`, `/api/copilot/accounts*` |
| `settings` | Yes | Yes | Yes | `management_owner`, `management_pairing`, `management_claims`, `management_pair_attempts`, `management_flows`, `management_flow_admission`, `management_settings`, `management_audit`, `factory_instance` | `/api/setup/*`, `/api/management/*` |
| `tasks` | Yes | Yes | Yes | `tasks`, `task_observations`, `task_starts`, `task_controls`, `task_sdk_usage`, `task_start_options` | `/api/tasks*`, `/api/connections/:id/tasks`, `/api/connections/:id/task-options`, `/api/active-sessions`, `/api/unlinked-sessions`, `/api/statistics` |

*(Note on `/api/operations/:id`: because an operation ID may belong to either a run command receipt or a repository sync receipt, `repositories/routes.ts` — or a tiny 30-line `core/http/operations-route.ts` wired in `composition/` — checks `runs.operation` first and falls back to `repositories.operation`, preserving exact wire behavior without coupling the two slices directly.)*

---

## 6. Clean-Code Rules, Anatomy of a Slice, `constants.ts`, and JSDoc

### 6.1 Standard Anatomy of a Slice

Not every slice needs every file (small slices keep flat files rather than premature subfolders), and no empty placeholder files are created:

```text
# Shared slice (src/shared/slices/<slice>/)
constants.ts        # Domain regexes, max lengths, wire enums, limits
schemas.ts          # TypeBox schemas + exported Static<typeof ...> wire types
types.ts            # Pure shared domain types (when distinct from TypeBox DTOs)
<validator>.ts      # Pure cross-tier parsers/validators (e.g., cron.ts, format.ts)
*.test.ts           # Colocated unit tests

# Server slice (src/server/slices/<slice>/)
constants.ts        # Timeouts, SQL batch sizes, retry budgets, reason/error maps
types.ts            # Internal & port interfaces for the slice
module.ts           # Public factory (`create<Slice>Module(deps)`) + exported Slice interface (the ONLY cross-slice seam)
routes.ts           # `register<Slice>Routes(app, deps)` using `server/core/http/route-builder.ts`
store.ts | store/   # SQLite prepared statements & transactions for tables owned by this slice
<domain>.ts         # Focused domain operations, schedulers, or runtime adapters (each <= 1,000 LOC)
*.test.ts           # Colocated unit/integration tests (no line-count limit)

# Web slice (src/web/slices/<slice>/)
constants.ts        # UI labels, poll intervals, default filter/tab tuples, layout dimensions
types.ts            # View-local state & component prop types
api.ts              # Typed HTTP/SSE calls wrapping `shell/http/client.ts`
model.ts            # Pure formatting, filtering, and derivation functions (easy to unit-test)
state.svelte.ts     # Optional reactive state controller when shared across slice subcomponents
<Slice>Page.svelte  # Top-level route view (orchestration + layout, <= 1,000 LOC)
components/         # Focused child `.svelte` panels/dialogs when a page has multiple sections
*.test.ts           # Colocated Vitest browser tests & `*.e2e.test.ts` Playwright specs (no line-count limit)
```

### 6.2 Dependency Direction Invariants

1. **Acyclic kernel (`core/` and `shell/` never import `slices/`):**
   - Cross-cutting runtime infrastructure used by both kernel and slices (`telemetry`, `copilot/runtime.ts`, `security/{digest,hidden-characters,network-guard,zip-archive,text-neutralizer,customization-audit}.ts`, `provider/{http,github-rest}.ts`) lives in `server/core/` and `web/shell/` so `core/` and `shell/` have **zero** imports from `slices/` (except `server/core/composition/` and `web/shell/AppShell.svelte`, which are the explicit composition roots).
2. **Allowed slice imports:**
   - `src/shared/slices/<X>` -> `src/shared/core/*` (and TypeBox schema/type references from another `src/shared/slices/<Y>` when a wire DTO embeds a shared reference such as `ArtifactBranchStatus`).
   - `src/server/slices/<X>` -> `src/server/core/*`, `src/shared/*`, and **type-only** port interfaces or public `module.ts` contracts injected via `src/server/core/composition/`. Standalone CLI/proof/trial entrypoints (`settings/desktop-sidecar.ts`, `tasks/trials/*.ts`, `runs/proofs/*.ts`) act as process composition roots and may compose `app.ts` and slice modules, but **no slice may ever import another slice's `store` or `routes` internals**.
   - `src/web/slices/<X>` -> `src/web/shell/*`, `src/shared/*`, and another web slice's explicitly exported public widgets/clients (`RunLaunch.svelte`, `CustomRunDialog.svelte`, `ActiveRuns.svelte`, `PiecesBar.svelte`, `IssueTaskLaunch.svelte`, `DefaultLoadouts.svelte`, `RelaySettings.svelte`, `control-room-client.ts`, `labels.ts`) — never reaching into internal helper subcomponents.
3. **No pass-through `index.ts` barrels:** Import concrete files (`../../core/http/route-builder.js`, `./store/runs-queries.js`).

### 6.3 Dedicated `constants.ts` Standard

- Every numeric threshold, polling interval, timeout, retry cap, SQL batch limit, HTTP body limit, regular expression, cookie/header name, `sessionStorage`/`localStorage` key, Git ref prefix, and fixed reason/problem map moves out of inline logic into the owning `constants.ts`.
- Naming: `SCREAMING_SNAKE_CASE` for primitive constants, regexes, and frozen lookup tables (`export const MAX_SKILL_BODY_BYTES = 8 * 1024 * 1024;`, `export const STUDIO_TABS = ['instructions', 'diff', 'last-run', 'history'] as const;`).
- Shared limits needed by both client/schema and server (e.g., `ATTACHMENT_MAX_BYTES`, `LOADOUT_MAX_SKILLS`, `RUN_SNAPSHOT_MAX_BYTES`) live in `src/shared/slices/<slice>/constants.ts` as the single source of truth; server-only or UI-only constants live in `src/server/slices/<slice>/constants.ts` or `src/web/slices/<slice>/constants.ts`.

### 6.4 File Size Rule (≤ 1,000 LOC for Implementation, Unlimited for Tests)

- **Hard ceiling:** Every non-test, non-SQL file under `src/` (`.ts`, `.svelte`, `.css`) — **excluding** `*.test.ts`, `*.e2e.test.ts`, `src/web/portal.css` (global design-system stylesheet), and `src/web/shell/ui/icons.ts` if SVG path data is static (though currently well under 1,000 lines) — MUST be **≤ 1,000 lines** (including JSDoc and comments).
- **Practical target:** Aim for **250–700 lines** when splitting existing monoliths so adding JSDoc and future features never pushes a file back over 1,000 lines.
- **Test files:** `*.test.ts` and `*.e2e.test.ts` have **no line-count ceiling**. Split or keep test files solely based on logical clarity and fast targeted execution.

### 6.5 JSDoc Standard

Every slice and core module applies consistent, high-signal JSDoc (`/** ... */`):
- **Configuration & Options interfaces:** JSDoc on the interface and on non-obvious properties (units like milliseconds/bytes, invariants, nullability semantics).
- **Exported functions, module factories, and store/service methods:** Summarize *what* the method guarantees, important preconditions/error modes (`@throws {ApiFailure}` where applicable), and side effects (e.g., effect reservation, vault compensation, SSE emission).
- **Constants in `constants.ts`:** Brief JSDoc explaining *why* a limit, regex, or timeout has its value (e.g., base64 expansion overhead on body limits, GitHub REST pagination limits, lease TTLs).
- **No noise comments:** Do not restate TypeScript types in `@param`/`@returns` tags when the signature already says it; focus on domain meaning, invariants, and edge cases.

---

## 7. Concrete Decomposition Map for All 20+ Oversized Implementation Files

Every implementation file currently over (or near) 1,000 lines is split along real cohesive responsibilities:

### 7.1 Server Monoliths
1. **`src/server/repositories/artifact-github.ts` (3,871 LOC) -> `src/server/slices/artifacts/github/`:**
   - `constants.ts` & `types.ts` — error classes (`ArtifactStaleHeadError`), tree/commit/input contracts, limits.
   - `git-data-client.ts` — low-level GitHub Git Data REST operations (refs, commits, trees, blobs, provenance verification).
   - `manifest-ops.ts` — manifest reading, validation, schema-artifact bootstrapping, and tree assembly.
   - `branch-lifecycle.ts` — `getBranchStatus`, `ensureBranch`, `recheckBranch`, `acknowledgeDrift`, owner-verified fast-forward checks.
   - `drift-inspector.ts` — `inspectBranchWithDelta`, `getDriftDiff`, line-diff pagination.
   - `commit-writer.ts` — `putArtifact`, `putMetadataBatch`, candidate-ref atomic commit + effect-ledger reconciliation.
   - `service.ts` — thin facade composing the above behind `ArtifactGitHubService`.
2. **`src/server/runs/factory-managed/local-sessions.ts` (2,204 LOC) -> `src/server/slices/runs/runtimes/factory-managed/sessions/`:**
   - `constants.ts` & `types.ts` — session supervisor options, turn envelopes, timeouts.
   - `client-pool.ts` — Copilot SDK child-process lifecycle, environment isolation, crash recovery, shutdown drain.
   - `event-bridge.ts` — SDK 158-event subscription, delta coalescing, usage extraction, `ActivityIngestPort` forwarding.
   - `turn-runner.ts` — single turn execution, tool registration, permission guard wiring, abort/timeout handling.
   - `supervisor.ts` — concurrency semaphore (`defaultMaxConcurrentLocalSessions`), active session registry, public `createLocalSessionSupervisor`.
3. **`src/server/persistence/run-store.ts` (2,046 LOC) -> `src/server/slices/runs/store/`:**
   - `constants.ts` & `row-mappers.ts` — row types and deterministic SQLite-to-domain mappers.
   - `defaults-queries.ts` — `run_defaults` reads/writes.
   - `lifecycle-queries.ts` — `runs`, `run_requests` receipts, `run_plan_revisions`, state transitions.
   - `pieces-and-reviews-queries.ts` — `run_pieces`, `run_sessions`, `run_review_rounds`, `run_local_turns`.
   - `conflicts-and-takeover-queries.ts` — `run_conflict_stages`, `run_conflict_attempts`, `run_takeover_intents`, `run_workspaces`.
   - `telemetry-and-costs-queries.ts` — `run_activity`, `run_activity_events`, `run_cost_checkpoints`.
   - `run-effects.ts` — moved from `persistence/run-effects.ts`.
   - `store.ts` — composes the sub-repositories on one `SQLite.Database` transaction boundary.
4. **`src/server/runs/engine.ts` (1,887 LOC) -> `src/server/slices/runs/engine/`:**
   - `constants.ts` & `types.ts` — engine ports, step context, backoff constants.
   - `dispatch.ts` — runtime-agnostic phase routing (`planning`, `implementing`, `reviewing`, `resolving_conflicts`, `ready_for_review`).
   - `reconcile.ts` — interrupted effect reconciliation, startup recovery, access-loss holds.
   - `completion.ts` — PR check evaluation, merge readiness, terminal transitions, snapshot enqueueing.
   - `engine.ts` — `createRunEngine` loop & single-run step coordinator.
5. **`src/server/byoc/module.ts` (1,687 LOC) -> `src/server/slices/runners/`:**
   - `pairing-ops.ts` — pairing ticket creation, redemption, runner listing, unpairing, relay settings.
   - `gateway-bridge.ts` — `factory-gateway` frame handling (`hello`, `heartbeat`, `lease.*`, `session.activity_batch`, `question.ask`, `tool.call`).
   - `lease-coordinator.ts` — run-session dispatch, question answering, stop/revocation, token rotation hooks.
   - `module.ts` — clean public `createRunnersModule` seam (< 400 LOC).
   - *(Also split `byoc/store.ts` [947 LOC] into `store/runners-store.ts` and `store/leases-questions-store.ts`, and `byoc/protocol.ts` [938 LOC] into `protocol/frames.ts` + `protocol/validators.ts` if JSDoc pushes them near 1,000 LOC.)*
6. **`src/server/runs/activity/normalize.ts` (1,361 LOC) -> `src/server/slices/runs/activity/`:**
   - `sdk-catalog.ts` — declarative classification table for the 158 Copilot SDK event types.
   - `payload-extractors.ts` — tool, subagent, skill, reasoning, and usage payload summarizers.
   - `normalize.ts` — `createSdkEventNormalizer` coordinator (< 450 LOC).
7. **`src/server/runs/module.ts` (1,349 LOC) & `commands.ts` (999 LOC) -> `src/server/slices/runs/`:**
   - Extract `byoc-bridge.ts` (BYOC lease/token/tool-audit callbacks), `pull-reads.ts` (head-bound PR & file diff reads), and split `commands/` into `start-command.ts`, `decision-and-action-commands.ts`, and `merge-and-takeover-commands.ts`.
8. **`src/server/jobs/scheduler.ts` (1,337 LOC) & `jobs/store.ts` (1,112 LOC) -> `src/server/slices/jobs/`:**
   - `scheduler/`: `slot-claims.ts`, `execution-runner.ts`, `recovery.ts`, `scheduler.ts`.
   - `store/`: `jobs-queries.ts`, `executions-and-effects-queries.ts`, `store.ts`.
9. **`src/server/identity/portal.ts` (1,191 LOC) -> Dissolved into proper owners:**
   - Issue creation, options, field/full drafting, and visual-evidence uploader move to `src/server/slices/issues/` (and `runs` visual-evidence adapter).
   - Owner principal lookup, module wiring, and background worker timers (`start()` / `stop()`) move to `src/server/core/composition/portal.ts` and `src/server/core/composition/workers.ts`.
10. **`src/server/runs/factory-managed/{instructions.ts [1,088], conflicts.ts [1,088], pieces.ts [1,017], workspace.ts [977], permission-guard.ts [952]}`:**
    - Split prompt templates/builders from execution coordinators (`instructions/prompts.ts` + `instructions/builders.ts`; `conflicts/merge-tree.ts` + `conflicts/resolver.ts`; `pieces/turn-executor.ts` + `pieces/pieces.ts`; `workspace/git-ops.ts` + `workspace/workspace.ts`; `permission-guard/rules.ts` + `permission-guard/guard.ts`).
11. **`src/server/http/routes.ts` (779 LOC) -> Dissolved into each slice's `routes.ts`:**
    - SSE streaming helper extracted cleanly to `src/server/slices/runs/activity-stream-route.ts` + `src/server/core/http/sse-registry.ts`.

### 7.2 Shared Monolith
12. **`src/shared/api/schemas.ts` (1,001 LOC) -> Dissolved into `src/shared/core/schemas.ts` + per-slice `schemas.ts`:**
    - Primitives (`strictObject`, `id`, `at`, `pagination`, `page`, `snapshot`, `availability`, `ApiProblem`, `build`, `health`) live in `src/shared/core/schemas.ts`.
    - Domain schemas move to `src/shared/slices/{identity,repositories,issues,pull-requests,tasks,runs,insights}/schemas.ts`.

### 7.3 Web (Svelte 5) Monoliths
13. **`src/web/jobs/JobsPage.svelte` (2,350 LOC) -> `src/web/slices/jobs/`:**
    - `JobsPage.svelte` (shell & 3-pane layout orchestration, < 500 LOC) + `components/JobsRailPane.svelte`, `components/JobInstructionStudio.svelte`, `components/JobContractPane.svelte`, `components/JobOutputDrawer.svelte`, `components/BranchDriftDialog.svelte`, `components/JobRunEvidence.svelte`.
14. **`src/web/work/IssuesPage.svelte` (1,823 LOC) -> `src/web/slices/issues/`:**
    - `IssuesPage.svelte` (< 500 LOC) + `components/IssueComposerPanel.svelte`, `components/AttachmentStrip.svelte`, `components/IssuesQueueList.svelte`, `components/IssueDetailPane.svelte` (alongside `IssueEditDialog.svelte`, `AiAssistance.svelte`, `ChoicePicker.svelte`).
15. **`src/web/runs/RunDetailPage.svelte` (1,550 LOC) & `RunActivityTab.svelte` (1,098 LOC) -> `src/web/slices/runs/`:**
    - `RunDetailPage.svelte` (< 500 LOC) + `components/RunPlanTab.svelte`, `components/RunPiecesTab.svelte`, `components/RunSessionsTab.svelte`, `components/RunCostTab.svelte`, `components/RunMergeDialog.svelte`.
    - `RunActivityTab.svelte` (< 550 LOC) + `components/ActivityFilterBar.svelte`, `components/ActivityEventTree.svelte`, `components/ActivityPayloadInspector.svelte`.
16. **`src/web/settings/Management.svelte` (1,540 LOC) -> `src/web/slices/settings/`:**
    - `SettingsPage.svelte` (< 450 LOC) + `components/SetupClaimPanel.svelte`, `components/ConnectionsSettingsTab.svelte`, `components/AgenticSettingsTab.svelte`, `components/RuntimesSettingsTab.svelte`.
17. **`src/web/settings/SkillDetail.svelte` (1,158 LOC) -> `src/web/slices/skills/`:**
    - `SkillDetail.svelte` (< 550 LOC) + `components/SkillFileBrowser.svelte`, `components/SkillInfographicPanel.svelte`, `components/SkillVersionDiff.svelte`.
18. **Borderline 900+ LOC UI/Telemetry files (`InsightsAnalytics.svelte` [978], `web/telemetry/bootstrap.ts` [936], `server/telemetry/exporters.ts` [919]):**
    - Split proactively (`InsightsAnalytics.svelte` extracts KPI summary cards / breakdown table; `web/telemetry/bootstrap.ts` separates span/error instrumentation from transport batching; `server/telemetry/exporters.ts` separates gRPC/HTTP/proto OTLP builders) so JSDoc additions keep them comfortably under 1,000 lines.

---

## 8. Phased Wave Execution Strategy

To guarantee zero regressions and preserve the 95% server and UI coverage gates at every checkpoint, implementation proceeds in **five self-contained, dependency-ordered waves**:

1. **Wave 1 — Core Kernel, Telemetry, Shell Foundation & Guardrails:**
   - Create `src/shared/core/` (`constants.ts`, `schemas.ts`, `opaque-id.ts`, `line-diff.ts`, `telemetry-schemas.ts`, `types.ts`).
   - Create `src/server/core/` (`constants.ts`, `bootstrap.ts`, `app.ts`, `copilot/runtime.ts`, `http/{constants,problems,route-builder,guards,sse-registry,navigation}.ts`, `persistence/` + `migrations/*.sql`, `provider/{http,github-rest}.ts`, `security/{digest,hidden-characters,network-guard,zip-archive,text-neutralizer,customization-audit}.ts`, `telemetry/` splitting 919-line `exporters.ts`).
   - Organize `src/web/shell/` (`constants.ts`, `http/client.ts`, `routing/`, `layout/`, `feedback/`, `telemetry/` splitting 936-line `bootstrap.ts`, `ui/`).
   - Update `scripts/build-artifacts.sh` (for SQL migration copy path), `scripts/container-smoke.sh` (for `open.image.test.ts`), and `.containerignore`.
2. **Wave 2 — Identity, Settings, Overview & Information Slices:**
   - Migrate and document `identity`, `settings` (decomposing 1,540-line `Management.svelte`), `overview`, and `information` across `shared/slices/`, `server/slices/`, and `web/slices/`.
   - Update `Containerfile`, `scripts/package-desktop-sidecar.sh`, and `scripts/check-copilot-access.sh` for `copilot-access.js` and `desktop-sidecar.js` paths.
3. **Wave 3 — Customizations, Runners & MCP Gateway Slices:**
   - Split `capabilities` + `web/settings/*` into flat peer slices: `agents`, `plugins`, `skills` (decomposing 1,158-line `SkillDetail.svelte`), `mcp-servers`, `loadouts`, `runners` (decomposing 1,687-line `byoc/module.ts`), and `mcp-gateway`.
   - Update `scripts/test-byoc.sh` and `.containerignore`.
4. **Wave 4 — Repositories, Artifacts, Issues, Pull Requests, Workbench, Jobs & Tasks Slices:**
   - Decompose 3,871-line `artifact-github.ts` into `server/slices/artifacts/github/`.
   - Move `repositories`, `issues` (decomposing 1,823-line `IssuesPage.svelte` and relocating drafting + attachments), `pull-requests`, `workbench`, `jobs` (decomposing 2,350-line `JobsPage.svelte`, 1,337-line `scheduler.ts`, and 1,112-line `store.ts`), and `tasks` (relocating `persistence/task-*.ts` and trials).
   - Update `Containerfile`, `scripts/package-desktop-sidecar.sh`, `scripts/check-copilot-cloud.sh`, and `scripts/start-copilot-portal-trial.sh` for task trial paths.
5. **Wave 5 — Runs & Insights Slices, Final Composition Cleanup, Architecture Test & Docs:**
   - Migrate and decompose `runs` (`run-store.ts` [2,046], `local-sessions.ts` [2,204], `engine.ts` [1,887], `normalize.ts` [1,361], `runs/module.ts` [1,349], `commands.ts` [999], factory-managed 1,000+ LOC modules, `RunDetailPage.svelte` [1,550], `RunActivityTab.svelte` [1,098]) and `insights` (`InsightsAnalytics.svelte` [978]).
   - Finalize `src/server/core/composition/` and delete legacy horizontal directories (`src/server/http/`, `src/server/persistence/`, `src/server/instructions/`, `src/shared/api/`, `src/web/work/`).
   - Update `Containerfile`, `scripts/package-desktop-sidecar.sh`, `scripts/prove-factory-managed.sh`, and `scripts/prove-team-runs.sh`.
   - Add `src/server/core/architecture.test.ts` enforcing: (a) every non-test, non-SQL source file under `src/` (except `src/web/portal.css`) is `<= 1,000` lines, (b) `core/` and `shell/` (outside composition roots) never import from `slices/`, and (c) no slice imports another slice's internal `store` or `routes`.
   - Record `proposed` ADR `0032-vertical-slice-architecture-across-shared-server-and-web.md` (`amends: ["0002", "0003", "0021"]`), append dated `## Amendments` implementation references to ADRs `0002` and `0003` (preserving their frozen Decision sections per ADR 0000), and update `docs/adr/README.md`, `AGENTS.md`, `GLOSSARY.md` links, `docs/architecture/README.md`, and affected `docs/architecture/diagrams/*.md`.

---

## 9. Architect Calls Recorded During Design Review

The following structural calls were settled against the codebase and ADRs so the implementation plan has zero ambiguity (override any of these if you prefer a different choice):

1. **Telemetry, Copilot SDK runtime, and security primitives live in `core/` and `shell/` (`server/core/telemetry/`, `server/core/copilot/`, `server/core/security/`, `web/shell/telemetry/`):** Every slice AND the Fastify/SPA shells emit spans and logs; keeping them in `core/`/`shell/` guarantees `core/` and `shell/` never reverse-import from `slices/`.
2. **SQLite write-ownership preserves shared `db.transaction(...)` atomicity:** `attachment_batches` stays paired with `artifact_effects` inside `artifacts` (consumed by `issues` via an attachment port), and `byoc_tool_audit` stays in `runners` (consumed by SQL-free `mcp-gateway` via an audit sink port). Cross-slice atomic mutations (e.g., `settings` setup/rebind clearing `identity` sessions, or customization stores writing `management_audit`) call synchronous store ports inside the existing SQLite transaction.
3. **Server entrypoints & ADR governance:** `src/server/main.ts` stays at its current path so `dist/server/main.js` never breaks Docker, `npm start`, Playwright, or Tauri; standalone CLI/trial/proof entrypoints (`desktop-sidecar.ts`, `copilot-*-trial.ts`, `prove-team-runs.ts`) are treated as composition roots alongside `server/core/composition/`; and Wave 5 records `proposed` ADR `0032` plus dated `## Amendments` notes on ADRs `0002` and `0003` per ADR 0000.

---

## 10. What Is Left to the Builder

Within the rules above, the planner and implementer decide:
- Exact helper filenames inside decomposed subfolders (e.g., inside `artifacts/github/`, `runs/store/`, or `jobs/components/`) so long as names use `kebab-case.ts` for TypeScript modules and `PascalCase.svelte` for Svelte components.
- Whether small slices with < 5 constants keep a concise `constants.ts` or omit an empty file when zero constants exist in that tier for that slice.
- Exact internal interface shapes between `src/server/core/composition/` and each slice's `module.ts`, provided no slice imports another slice's internal `store` or `routes` directly.
- Whether to split or keep existing large `*.test.ts` files when decomposing a monolith (guided by test readability and speed, with no line-count cap on tests).


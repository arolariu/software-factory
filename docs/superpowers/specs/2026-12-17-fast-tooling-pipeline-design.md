# Fast Tooling Pipeline: TypeScript 7, Build, Unit/UI Tests, and E2E Proofs

**Date:** 2026-12-17  
**Status:** Approved (2026-12-17)  
**Relates to:** ADRs [`0000`](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md), [`0002`](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md), [`0003`](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md), [`0004`](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md), [`0011`](../../adr/0011-one-owner-per-factory-and-every-capability-on.md), [`0024`](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md), [`0031`](../../adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md), [`0032`](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md)

---

## 1. Intent and Why

Software Factory's verification and build feedback loops have grown slow enough to bottleneck both interactive engineering and agent-driven development runs. Measured on `origin/main` (`e228187`, Node `24.22.3`, 909 files / ~325.3k LOC under `src/`):

1. **Typechecking (`npm run check`) takes `221.2s` (~3m 41s):**
   - Runs three single-threaded TypeScript 6 checks **sequentially** (`&&`) with **no incremental `.tsbuildinfo` or `svelte-check` cache**:
     - `tsc --noEmit`: **68.4s** (1,607 files, 107.9k TS LOC + 100.9k `.d.ts` LOC, 4.26M instantiations)
     - `tsc -p tsconfig.test.json`: **90.2s** (2,042 files, 257.4k TS LOC + 218.3k `.d.ts` LOC, 5.08M instantiations — re-typechecks all 107.9k production LOC from scratch)
     - `svelte-check --tsconfig ./tsconfig.web.json`: **62.6s** (103 `.svelte` + 76 `.ts` files, running TS6 without `--tsgo` or `--incremental`)
2. **Building (`npm run build`) takes `25.8s` standalone and contributes to `~8m+` container builds:**
   - `vite build` already finishes in **4.8s** (Vite `8.3.8` / Rolldown), but `tsc -p tsconfig.build.json` runs **sequentially** afterward and spends **20.6s** repeating full TS6 typechecking before emitting `.js` into `dist/`.
   - `Containerfile` executes `npm run check && npm test && npm run build` inside `docker build`, compounding all three sequential costs.
3. **Server/shared unit tests (`npm test`) take `247.8s` (~4m 08s across 226 files / 3,816 tests) with CPU-contention timeout flakes:**
   - Four long-pole files dictate wall-clock runtime:
     - `src/server/slices/agents/agent-scripts.test.ts` (**196.8s**): spawns synchronous `node` child processes (`execFileSync`) hundreds of times in loops to test 5 standalone `.mjs` validator scripts.
     - `src/server/slices/runs/runtimes/factory-managed/workspace/workspace.test.ts` (**190.5s**): executes sequential `git` subprocess workflows and serial temp-directory teardown across 22 cases.
     - `src/server/slices/artifacts/github/artifact-github.test.ts` (**134.7s**, 108 tests) and `src/server/core/composition/portal.test.ts` (**96.3s**, 45 tests): re-run all **45 SQLite DDL migrations** (`migrate(db)`) and recompile ~100+ Fastify/TypeBox route schemas on every test case, while `instrumentDatabase` (`src/server/core/telemetry/sqlite.ts`) allocates OpenTelemetry meters, counters, histograms, and spans on every synchronous query even when `OTEL_SDK_DISABLED === 'true'`.
   - Default 5s test timeout in `vitest.config.ts` causes spurious failures under 226-file CPU contention (whereas `npm run coverage` explicitly passes `--testTimeout=15000`).
4. **Portal UI tests (`vitest.ui.config.ts`) take `65.2s` (79 files / 1,271 tests):**
   - **88% of wall-clock (`57.4s`)** is a single 4,329-LOC file (`src/web/slices/issues/WorkPages.test.ts`, 80 tests) running serially in one browser tab long after all other UI test files finish (~25s).
5. **Browser E2E (`npm run test:browser`, `37.9s`) and Live Proofs (`scripts/prove-*.sh`) have build tax and state/port hazards:**
   - `playwright.config.ts` defaults to `http://127.0.0.1:3000` with `reuseExistingServer: true` and `node dist/server/main.js` (with no isolated `FACTORY_DATA_DIR`), failing when `dist/` is unbuilt, port `3000` is occupied, or `./data` already has a claimed owner (breaking `/setup` assertions in `AppShell.e2e.test.ts`).
   - `scripts/prove-factory-managed.sh` and `scripts/prove-team-runs.sh` require a full `dist/` build before running server-only TypeScript proofs, even though Node `24.22.3` strips TypeScript types natively and `tsconfig.base.json` already enforces `erasableSyntaxOnly: true` and `verbatimModuleSyntax: true`.

The goal of this design is to deliver **5×–30× faster typechecking, builds, unit/UI test runs, and E2E/live-proof startup** without weakening type strictness, test coverage gates, runtime behavior, or ADR 0024's exact-pin discipline.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Sub-12s cold / sub-3s warm `npm run check`:** Upgrade `tsc` to **TypeScript `7.0.2`** (native multi-threaded Go compiler) side-by-side with `@typescript/typescript6@6.0.2` for `svelte-check`, enable `--tsgo --incremental` and `.tsbuildinfo` caching, and run all three checks concurrently.
- **~5s `npm run build`:** Run `vite build` (`dist/web/`) and native TS7 `tsc -p tsconfig.build.json` (`dist/server/` + `dist/shared/`) concurrently, followed by `scripts/build-artifacts.sh`.
- **Sub-35s `npm test` and sub-25s UI Vitest with zero contention flakes:**
  - Execute `agents/*/skills/*/scripts/*.mjs` validations in-process during unit matrices while keeping real subprocess CLI smoke checks.
  - Clone pre-migrated `v45` in-memory SQLite databases via `better-sqlite3`'s `db.serialize()` (`<0.1ms` per test DB) instead of replaying 45 SQL migrations per test.
  - Eliminate per-query OpenTelemetry object churn in `instrumentDatabase` (fast-pathing `OTEL_SDK_DISABLED === 'true'` and hoisting instruments/attributes when active) and cache compiled TypeBox validators in `route-builder.ts` and `github-rest.ts`.
  - Parallelize isolated cases in `workspace.test.ts` and split `WorkPages.test.ts` into balanced colocated spec files.
- **Deterministic ~10–15s `npm run test:browser` & zero-build inner-loop Live Proofs:**
  - Isolate Playwright's default webServer onto an ephemeral loopback port and disposable `FACTORY_DATA_DIR` (`reuseExistingServer: false`), while keeping `FACTORY_SMOKE_URL` intact for `scripts/container-smoke.sh --browser`.
  - Add a zero-dependency Node 24 `module.registerHooks` loader (`scripts/ts-loader.mjs`) so `prove-factory-managed.sh` and `prove-team-runs.sh` can run `.ts` entrypoints directly without waiting for `npm run build` (while supporting `--dist` / packaged `dist/` execution).
- **Leaner CI runs:** Cache Rust build artifacts in GitHub Actions workflows and remove duplicate back-to-back server Vitest runs in `desktop-ci.yml`.

### Non-Goals
- Broad `src/` application feature refactoring, API schema redesign, or UI component library changes (deferred to separate workstreams).
- Changing any HTTP route, wire schema, SQLite schema/migration, or runtime capability behavior.
- Replacing `tsc` emit with SWC/Oxc/esbuild or adopting pre-release compilers (`typescript@7.1.1-rc`).
- Removing provider/network safety waits in live Copilot/GitHub/BYOC proofs that verify real external state transitions (e.g., 70-minute token rotation proof).

### Anti-Goals
- **Weakening TypeScript strictness:** Do **not** disable `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `skipLibCheck: false`, `erasableSyntaxOnly`, or `verbatimModuleSyntax`, and do **not** add `@ts-ignore` / `@ts-expect-error` / `ignoreDeprecations` to paper over TypeScript 7 diagnostics.
- **Splitting or lowering the 95% coverage gates:** Both `vitest.config.ts` (server/shared) and `vitest.ui.config.ts` (portal UI) must continue enforcing ≥95% lines, statements, functions, and branches in a unified gate.
- **Using unmaintained or range-pinned dependencies:** Do **not** adopt `svelte-check-rs` (sunset/archived September 2026) and do **not** use semver ranges (`^` / `~`) in `package.json` (ADR 0024).
- **Breaking `.containerignore`, `Containerfile`, or `architecture-rules.ts`:** Every added, moved, or split file under `src/` or `scripts/` must satisfy `scanArchitectureViolations` (≤1,000 LOC for non-test implementation files, no `index.ts` barrels) and be allowlisted in `.containerignore`.

---

## 3. Constraints and Architectural Touchpoints

1. **Exact Dependency Pinning ([ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md)):**
   - Every dependency in `package.json` uses an exact version pin (`7.0.2`, `6.0.2`, `4.7.9`), never `^` or `~`, with `package-lock.json` updated via `npm install --save-exact --ignore-scripts --strict-peer-deps` and verified via `npm ci --ignore-scripts --strict-peer-deps`.
   - GitHub Actions steps in `.github/workflows/*.yml` remain pinned by full 40-char commit SHA.
2. **TypeScript 7.0 API Compatibility:**
   - `typescript@7.0.2` ships the native Go `tsc` binary (`engines.node >= 16.20.0`, compatible with pinned Node `24.22.3`), but does **not** export the legacy JavaScript `ts` compiler API.
   - Zero files in `src/` or `scripts/` import `typescript` programmatically, **except** `svelte-check`, which imports `typescript` for Svelte/CSS AST plumbing and resolves `@typescript/native` when `--tsgo` is passed.
   - Therefore `package.json` must use Microsoft's official side-by-side exact-pin layout:
     ```json
     "@typescript/native": "npm:typescript@7.0.2",
     "typescript": "npm:@typescript/typescript6@6.0.2"
     ```
     Under this layout, `tsc` invokes TypeScript `7.0.2` (`@typescript/native/bin/tsc`), `tsc6` invokes TypeScript `6.0.2`, `import ts from 'typescript'` resolves to `@typescript/typescript6@6.0.2`, and `svelte-check --tsgo` spawns `@typescript/native`'s `tsc`.
3. **Container & Desktop Artifact Contracts:**
   - `Containerfile` runs `RUN --network=none npm run check && npm test && npm run build` and then removes exact dev-only files from `dist/server/slices/...` (`copilot-access.js`, `desktop-sidecar.js`, `copilot-cloud-trial.js`, `copilot-portal-trial.js`, `prove-team-runs.js`, `proof-steps.js`).
   - `scripts/package-desktop-sidecar.sh` expects `dist/server/main.js`, `dist/server/slices/settings/desktop-sidecar.js`, `dist/web/index.html`, `dist/agents/`, `dist/build.json`, and `dist/server/core/persistence/migrations/*.sql`.
   - Incremental caches (`.tsbuildinfo/`, `.svelte-check/`) must never be written inside `dist/` and must be ignored by `.gitignore` and excluded by `.containerignore`'s default `**` deny rule.
4. **OpenTelemetry Invariants ([ADR 0031](../../adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md)):**
   - When telemetry is enabled (`OTEL_SDK_DISABLED !== 'true'`), `instrumentDatabase` must continue emitting identical span names (`sqlite.<op>.<table>`, `sqlite.transaction`, `sqlite.backup`), parent-child W3C trace correlation, `db.rows_changed` / `db.slow` attributes, `DB_SLOW_QUERY` logs, and `factory.db.query.count` / `factory.db.query.duration` / `factory.db.errors` metrics (`telemetry.e2e.test.ts` and `sqlite.test.ts` verify all of these).

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs | Outcome |
|---|---|---|---|
| **1. Compiler & Config Only** | Side-by-side TS `7.0.2` + `svelte-check --tsgo --incremental`, `.tsbuildinfo`, parallel `check`/`build`, and Vitest `threads` config only; no test or script edits. | **For:** Smallest diff; `check` drops `221s → ~10–14s` and `build` drops `26s → ~5.5s`.<br>**Against:** Leaves `npm test` (~195s), UI tests (~58s), and E2E/proof workflows bottlenecked by subprocess spawns, 45×N SQLite migrations, and `WorkPages.test.ts`. | Rejected |
| **2. Native TS7 + Surgical Bottleneck Elimination** | Approach 1 **plus** in-process `.mjs` validator exports, `db.serialize()` migrated DB cloning, low-overhead SQLite OTel + cached TypeBox compilation, `workspace.test.ts` & `WorkPages.test.ts` parallelization, isolated ephemeral Playwright webServer, and Node 24 native `.ts` execution for live proofs. | **For:** 5×–30× speedups across **every** workflow while keeping stable exact pins, `skipLibCheck: false`, unified 95% coverage gates, and `Containerfile` self-verification.<br>**Against:** Moderate surgical edits across configs, test helpers, 5 `.mjs` scripts, and E2E/proof runners. | **Selected by owner** |
| **3. Tiered Suites + Experimental TS `7.1-rc` + SWC/Oxc Emit** | Use `typescript@7.1.1-rc` + `@sveltejs/ts-content-mapper`, replace `tsc` emit with transpile-only bundler, split `test:unit` vs `test:integration`, and remove `check && test` from `Containerfile`. | **For:** Lowest theoretical cold ceiling.<br>**Against:** Violates ADR 0024 exact stable pin policy (`7.1.1-rc` and content-mappers are experimental), fragments the 95% coverage gate, and weakens `Containerfile`'s offline build verification. | Rejected |

---

## 5. Detailed Design

### 5.1 Parallel Task Runner (`scripts/run-parallel.mjs`)

*(Builder call: keep concurrency orchestration in one tiny zero-dependency Node script rather than adding `concurrently` or `npm-run-all2`.)*

- Create `scripts/run-parallel.mjs` (~80–100 LOC, Node 24 built-ins only) accepting named commands (e.g., `node scripts/run-parallel.mjs "tsc:server=tsc --noEmit" "tsc:test=tsc -p tsconfig.test.json" "svelte=svelte-check --tsconfig ./tsconfig.web.json --tsgo --incremental"`):
  - Spawns all child commands concurrently using local `node_modules/.bin` prepended to `PATH` (resolving `.cmd` cleanly on Windows or invoking JS/native entrypoints cross-platform without extra npm wrapper overhead).
  - Buffers each task's `stdout`/`stderr` and prints complete, non-interleaved output blocks as tasks finish (always printing any failing task's output clearly with its label and duration).
  - On failure or cancellation, stop each detached POSIX process group with `SIGTERM`, allow one second for shutdown, and escalate surviving groups to `SIGKILL`. Wait for bounded cleanup even if the shell exits first. Windows uses tree termination.
  - The source entry wrapper shares the terminal with its child, so it waits on Ctrl+C instead of sending a second `SIGINT`. It still forwards a directed `SIGTERM`.
  - Allowlist `!scripts/run-parallel.mjs` in `.containerignore` because `Containerfile` runs `npm run check` and `npm run build`.

### 5.2 Fast Typechecking (`npm run check`)

1. **Dependencies (`package.json`):**
   - Pin `"@typescript/native": "npm:typescript@7.0.2"`, `"typescript": "npm:@typescript/typescript6@6.0.2"`, and upgrade `"svelte-check"` to `"4.7.9"` (and `@types/node` / `@sveltejs/vite-plugin-svelte` only if required by clean TS7 checks, pinned to exact versions).
2. **`tsconfig` Incremental Caching (`tsconfig.json`, `tsconfig.test.json`, `tsconfig.build.json`, `tsconfig.web.json`):**
   - Keep `tsconfig.base.json` strictness flags unchanged (`skipLibCheck: false`, `strict: true`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`, `erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`).
   - Add `"incremental": true` with distinct cache paths so parallel processes never contend on the same `.tsbuildinfo` file:
     - `tsconfig.json`: `"incremental": true`, `"tsBuildInfoFile": "./.tsbuildinfo/server.tsbuildinfo"`
     - `tsconfig.test.json`: `"incremental": true`, `"tsBuildInfoFile": "./.tsbuildinfo/test.tsbuildinfo"`
     - `tsconfig.build.json`: `"incremental": true`, `"tsBuildInfoFile": "./.tsbuildinfo/build.tsbuildinfo"` (outside `dist/` so `dist/` stays clean for packaging!)
   - Do **not** enable `composite: true` / `.d.ts` project references between `tsconfig.test.json` and `tsconfig.json`: under native Go `tsc` 7.0.2, running both `noEmit` checks concurrently with independent `.tsbuildinfo` caches finishes in ~4–6s cold / <1s warm without serializing on `.d.ts` emit or polluting `dist/`.
   - Fix any new hard errors surfaced by TypeScript `7.0.2` or `svelte-check --tsgo` in source/test files cleanly without suppression comments.
3. **Script & Ignore Wiring:**
   - Update `package.json` `"check"` to run `tsc --noEmit`, `tsc -p tsconfig.test.json`, and `svelte-check --tsconfig ./tsconfig.web.json --tsgo --incremental` in parallel via `node scripts/run-parallel.mjs`.
   - Add `/.tsbuildinfo/`, `/.svelte-check/`, and `*.tsbuildinfo` to `.gitignore`.

### 5.3 Fast Project Build (`npm run build`)

- `vite.config.ts` writes exclusively to `dist/web/` (`emptyOutDir: true` is scoped to `dist/web/`), while `tsc -p tsconfig.build.json` writes exclusively to `dist/server/` and `dist/shared/`.
- Update `package.json` `"build"` to:
  1. Run `vite build` and `tsc -p tsconfig.build.json` **in parallel** via `node scripts/run-parallel.mjs`.
  2. Run `bash scripts/build-artifacts.sh` immediately after both succeed (copying SQL migrations into `dist/server/core/persistence/migrations/`, `agents/` into `dist/agents/`, and writing `dist/build.json`).
- Because native Go `tsc` 7.0.2 finishes `tsconfig.build.json` in ~1.5–2s (completely hidden underneath `vite build`'s ~4.8s), total `npm run build` wall-clock drops from **25.8s → ~5.0s**.

### 5.4 Fast Server, Shared, and Portal Unit Tests (`npm test` & `npm run coverage`)

1. **In-Process Execution for Bundled Agent Scripts (`agent-scripts.test.ts`: `196.8s → ~2s`):**
   - Refactor the five standalone agent scripts under `agents/`:
     - `agents/factory-planner/skills/factory-planner/scripts/validate-plan.mjs`
     - `agents/factory-reviewer/skills/factory-reviewer/scripts/validate-verdict.mjs`
     - `agents/factory-implementer/skills/factory-implementer/scripts/check-scope.mjs`
     - `agents/factory-implementer/skills/factory-visual-evidence/scripts/stage-evidence.mjs`
     - `agents/factory-merger/skills/factory-merger/scripts/check-merge-state.mjs`
   - Each `.mjs` file remains zero-dependency Node ESM and preserves exact CLI behavior when executed as a child process (`isMainModule` guard comparing `realpathSync` / `pathToFileURL` of `process.argv[1]` against `import.meta.url`), while exporting `runCli(argv, options?: { cwd?: string; env?: NodeJS.ProcessEnv }): { exitCode: number; stdout: string; stderr: string }`.
   - Replace `process.exit(...)`, `process.cwd()`, `process.env`, and direct `process.stdout.write` / `process.stderr.write` inside validation logic with an execution context `{ cwd, env, stdout, stderr }` wired to real `process.*` only in the `isMainModule` entrypoint.
   - In `src/server/slices/agents/agent-scripts.test.ts`, switch `runScript(...)` to invoke the cached imported `runCli` in-process, and add one dedicated `runScriptSubprocess(...)` smoke test per `.mjs` script (5 spawns total) verifying real `node <script>.mjs` CLI exit codes and JSON output.

2. **Pre-Migrated SQLite Snapshot Helper (`src/server/core/persistence/test-db.ts`):**
   - Create `src/server/core/persistence/test-db.ts` (allowlisted in `.containerignore`, excluded from production imports or kept tiny and clean under `core/persistence/`):
     - Lazily creates one in-memory `SQLite(':memory:')` per worker thread, runs `migrate(templateDb)` to current `schemaVersion` (`v45`), stores `const templateBytes = templateDb.serialize()`, and closes `templateDb`.
     - Exports `openMigratedTestDb(options?: { instrument?: DbInstance }): SQLite.Database` returning `new SQLite(templateBytes)` with `foreign_keys = ON` (and optional `instrumentDatabase` wrapper when `options.instrument` is requested).
   - Adopt `openMigratedTestDb()` across high-volume test suites (`artifact-github.test.ts`, `portal.test.ts`, `portal-routes.test.ts`, `management-routes.test.ts`, `runs/engine/engine.test.ts`, `runs/module.test.ts`, `runners/module.test.ts`, `jobs/scheduler/scheduler.test.ts`, etc.), while **keeping** real `migrate(db)` calls in `migrations.test.ts`, `open.test.ts`, and `main*.test.ts` so every migration path remains 100% covered.

3. **Zero-Waste SQLite Telemetry & Pre-Compiled TypeBox Schemas:**
   - **`src/server/core/telemetry/sqlite.ts` (`instrumentDatabase`):**
     - Hoist `queryCount`, `queryDuration`, and `queryErrors` metric instruments once per meter instead of calling `metrics.getMeter(...).createCounter(...)` / `createHistogram(...)` on every statement execution.
     - Precompute base `Attributes` (`{ 'db.system': 'sqlite', 'db.instance': instance, 'db.operation': summary.operation, 'db.table': summary.table }`) once at `db.prepare()` time inside `wrapStatement` instead of allocating fresh attribute objects per `.get()` / `.all()` / `.run()`.
     - Fast-path `traceSync` and `iterate` when `process.env['OTEL_SDK_DISABLED'] === 'true'` **and** no active custom tracer/meter provider is registered (specifically: check a lightweight `isSqliteTelemetryNoop()` condition that is `true` only when using the disabled SDK from `startBackendTelemetry({ OTEL_SDK_DISABLED: 'true' })` and no active recording span exists, so unit tests in `sqlite.test.ts` that register an `InMemorySpanExporter` or `InMemoryMetricExporter` and `telemetry.e2e.test.ts` continue recording 100% of spans, metrics, and slow-query logs!).
   - **`src/server/core/http/route-builder.ts` & `src/server/core/provider/github-rest.ts`:**
     - Introduce a small cached validator helper using `Compile(schema)` from `typebox/compile` stored in a `WeakMap<TSchema, ReturnType<typeof Compile>>` (falling back safely if a dynamic non-compilable schema ever occurs), speeding up `sendJson`, `sendAccepted`, and `payload` validation across both production traffic and thousands of route test assertions.

4. **Workspace Git Integration Test Optimization (`workspace.test.ts`: `190.5s → ~20–35s`):**
   - Separate pure input-rejection tests (invalid `runId` patterns, non-HTTPS remote URLs in strict mode) into a single fast `it` that needs zero per-iteration repo cloning.
   - Scope temporary directories per test (`using` / `try...finally` helper) instead of a file-global `tempDirs` array mutated in `afterEach`, enabling independent `createGitWorkspacePort` integration scenarios to run with `it.concurrent` (bounded concurrency) across local bare clones.

5. **Vitest Configuration & UI Test Sharding (`vitest.config.ts`, `vitest.ui.config.ts`):**
   - In `vitest.config.ts`: set `pool: 'threads'` and `testTimeout: 15_000` (aligning `npm test` with `npm run coverage` and eliminating 5s CPU-starvation flakes).
   - Split the 4,329-LOC `src/web/slices/issues/WorkPages.test.ts` into balanced colocated test files (e.g., `IssuesQueue.test.ts`, `IssuesComposer.test.ts`, `IssuesActions.test.ts`, and `src/web/slices/pull-requests/PullRequestsQueue.test.ts` or colocated under `src/web/slices/issues/` alongside shared non-barrel fixture helpers `work-pages-fixtures.ts`), updating `.containerignore` accordingly so Vitest Browser schedules them across parallel Chromium tabs.

### 5.5 Fast, Deterministic Browser E2E & Live Proofs

1. **Zero-Dependency Node 24 TypeScript Loader (`scripts/ts-loader.mjs`):**
   - Create `scripts/ts-loader.mjs` (~25 LOC) using Node 24's built-in synchronous `registerHooks` from `node:module`:
     - When `nextResolve(specifier, context)` throws `ERR_MODULE_NOT_FOUND` for a relative `.js` specifier (`specifier.startsWith('./') || specifier.startsWith('../')`) imported from a file under the repo, retry `nextResolve` with `.ts`.
     - Invoke via `--import ./scripts/ts-loader.mjs` (or `pathToFileURL` when invoked from arbitrary working directories in Bash scripts) so Windows, macOS, and Linux resolve `file://` URLs identically.
   - Allowlist `!scripts/ts-loader.mjs` in `.containerignore` if referenced by any allowlisted script, or keep container production runtime strictly on `node dist/server/main.js`.

2. **Isolated Playwright WebServer & Fast Telemetry E2E (`playwright.config.ts`, `*.e2e.test.ts`):**
   - Create `scripts/playwright-webserver.mjs` used by `playwright.config.ts` when `FACTORY_SMOKE_URL` is **not** set:
     - The config selects a loopback port once (`FACTORY_PLAYWRIGHT_PORT` can supply one). Playwright global setup builds missing artifacts and forks the compiled server with a temporary `FACTORY_DATA_DIR`. The runner waits for that child to report its listening address over IPC before checking `/healthz`; another service on the same port is never considered ready.
     - The runner stops the child and removes its directory on teardown, failed startup or cancellation. The Vitest smoke test uses the same launcher with the TypeScript entry and fixture web assets so `npm test` does not trigger a build.
     - When `FACTORY_SMOKE_URL` **is** set (`scripts/container-smoke.sh --browser`), `playwright.config.ts` continues targeting `FACTORY_SMOKE_URL` with no local `webServer`.
   - In `src/web/shell/telemetry/telemetry.e2e.test.ts`:
     - Lower `OTEL_METRIC_EXPORT_INTERVAL` from `'1000'` to `'200'`, poll `/healthz` every `50ms` instead of `150ms`, and start `expect.poll` intervals at `[50, 100, 250]` instead of `[250, 500, 1000]`.
     - Clean up `dataDir` reliably in `finally` and locate `dataDir` under `os.tmpdir()` rather than the repo root (`.playwright-telemetry-e2e-*`).

3. **Zero-Build Inner-Loop Live Proofs (`scripts/prove-factory-managed.sh`, `scripts/prove-team-runs.sh`, `docs/live-proofs.md`):**
   - Update `scripts/prove-team-runs.sh` and `scripts/prove-factory-managed.sh` (plus `scripts/check-copilot-access.sh`, `scripts/check-copilot-cloud.sh`, `scripts/start-copilot-portal-trial.sh` if applicable):
     - By default in a source checkout (`src/` present and `--dist` / `FACTORY_USE_DIST=1` not set), execute `src/server/.../*.ts` directly on Node `24.22.3` via `--import <file-url-to-scripts/ts-loader.mjs>`, skipping the 26s `npm run build` step completely.
     - Support `--dist` (or `FACTORY_USE_DIST=1`, or automatic fallback when `src/` is absent) to run against `dist/server/.../*.js` when proving compiled release artifacts.
     - Update `docs/live-proofs.md` to document direct source execution vs `--dist`.

### 5.6 CI Workflow Hygiene (`.github/workflows/desktop-ci.yml`, `.github/workflows/byoc-runner-ci.yml`)

- Add `Swatinem/rust-cache` (pinned by exact commit SHA) for `src-tauri` in `desktop-ci.yml` and `src-byoc` in `byoc-runner-ci.yml`.
- In `desktop-ci.yml`'s `quality` job, remove the redundant `npm test -- --run` step immediately preceding `npm run coverage`, because `npm run coverage` already executes the full `vitest run --coverage` server/shared suite (plus the UI browser coverage suite) and fails on any test failure or <95% coverage threshold.

---

## 6. What Is Left to the Builder

The builder has full autonomy over the following implementation details without needing further sign-off:

1. **Exact file split boundaries for `WorkPages.test.ts`:** Whether to divide into 3 or 4 spec files and exact helper naming (as long as no `index.ts` barrel is introduced, tests stay colocated in `src/web/slices/issues/` or `src/web/slices/pull-requests/`, `.containerignore` is updated, and UI coverage remains ≥95%).
2. **Placement of `openMigratedTestDb`:** Whether it lives in a dedicated `*.test-helper.ts` / `test-db.ts` module under `src/server/core/persistence/` (watching the 95% server coverage gate if not excluded from coverage — naming it or structuring tests so coverage stays ≥95% is the builder's call) and exactly which mid-sized test files beyond the top 10 slowest adopt it to reach the sub-35s target.
3. **Exact CLI/arg format of `scripts/run-parallel.mjs` and `scripts/playwright-webserver.mjs`:** Internal process-spawning and signal-handling details, provided Windows (`win32` / Git Bash) and Linux (`Containerfile` `--network=none`, Ubuntu CI) both work cleanly.
4. **Concurrency cap inside `workspace.test.ts`:** Choosing Vitest `maxConcurrency` (e.g., 4–6) so parallel `git` child processes saturate cores without starving Windows/Linux file handles.
5. **Fixing any minor TypeScript 7.0.2 or `svelte-check --tsgo` diagnostic differences:** Adjusting explicit type annotations where TS 7.0.2 is stricter, while adhering strictly to the Forbidden Fixes rule (no `@ts-ignore`, `any`, or disabled `tsconfig` flags).

---

## 7. Verification & Acceptance Criteria

Before the implementation is considered complete:

1. `npm ci --ignore-scripts --strict-peer-deps` succeeds cleanly with exact pins in `package.json` and `package-lock.json`.
2. `npx tsc --version` reports `Version 7.0.2` and `npx tsc6 --version` reports `Version 6.0.2`.
3. `npm run check` passes with 0 errors and 0 warnings across server, tests, and Svelte web (`--tsgo --incremental`), and repeat warm runs verify `.tsbuildinfo/` and `.svelte-check/` cache hits.
4. `npm run build` succeeds and produces the exact `dist/` layout expected by `Containerfile` and `scripts/package-desktop-sidecar.sh`.
5. `npm test` and `npm exec -- vitest run --config vitest.ui.config.ts` pass 100% of tests (including `architecture-rules.test.ts` and the 5 `.mjs` subprocess smoke tests) with zero timeout flakes.
6. `npm run coverage` passes both separate ≥95% lines/statements/functions/branches gates (server/shared and UI).
7. `npm run test:browser` passes all Playwright E2E tests deterministically without requiring a pre-running `:3000` server and without failing when `./data` is already claimed.
8. Offline live-proof checks (`GITHUB_TOKEN="" COPILOT_GITHUB_TOKEN="" bash scripts/prove-factory-managed.sh`) pass directly from source without pre-building `dist/` and also pass with `--dist`.
9. Baseline vs. final wall-clock timings are recorded for `npm run check` (cold & warm), `npm run build`, `npm test`, UI Vitest, and `npm run test:browser`.

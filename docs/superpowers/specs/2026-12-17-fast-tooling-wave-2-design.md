# Fast Tooling Pipeline (Wave 2): Sub-30s Server Tests, Sub-20s UI Tests, and Sub-7s Builds

**Date:** 2026-12-17  
**Status:** Draft (pending owner approval)  
**Base branch:** `agents/codebase-refactor-analysis-tools` ([PR #156](https://github.com/arolariu/software-factory/pull/156))  
**Relates to:** [`2026-12-17-fast-tooling-pipeline-design.md`](2026-12-17-fast-tooling-pipeline-design.md), ADRs [`0000`](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md), [`0002`](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md), [`0003`](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md), [`0024`](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md), [`0031`](../../adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md), [`0032`](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md)

---

## 1. Intent and Why

Wave 1 ([PR #156](https://github.com/arolariu/software-factory/pull/156)) upgraded Software Factory to TypeScript `7.0.2` (`npm run check`: `221.2s → 6.6s` warm / `20.4s` cold), eliminated all baseline test failures, sharded `WorkPages.test.ts`, and enabled zero-build source execution for live proofs.

Post-Wave-1 per-file and per-test profiling (`960.9s` cumulative server file time across `230` files = `169.7s` wall-clock; `299.3s` cumulative UI file time across `82` files = `35.8s` wall-clock; `14.4s–19.5s` `npm run build`; `26.1s` `npm run test:browser`) revealed six remaining bottlenecks that explain **>85% of all remaining test and build latency**:

1. **Hidden 1-Second `GITHUB_WRITE_SPACING_MS` Real-Time Sleeps in Unit Tests (`~120s+` idle wait):**
   - `src/server/core/provider/github-rest.ts` spaces consecutive non-`GET` calls per token by `1,000ms` using `setTimeout` from `node:timers/promises`. Six test files manually mocked `node:timers/promises`, while `portal.test.ts` (`64.4s`: individual tests sleeping `8,288ms`, `7,190ms`, `3,966ms`, `3,202ms`), `metadata-sync.test.ts` (`28.9s`), `repositories/sync.test.ts` (`15.8s`), and `hydrate-costs.test.ts` (`15.0s`) sleep for dozens of real seconds against mocked `fetch` transports.
2. **Quadratic Draft 2020-12 Meta-Schema Validation & Uncached Static Schema Artifacts (`28.0s` standalone CPU in `artifact-github.test.ts`):**
   - In `src/shared/slices/artifacts/branch-metadata.ts`, `assertSupportedJsonSchema()` calls `CheckSchema(jsonSchemaMeta, schema)` recursively at **every node depth** (`~250` sub-schemas on `RunBranchSnapshot`) even though `CheckSchema` at `depth === 0` already validates the entire tree recursively, and `getBranchMetadataSchemaArtifacts()` re-serializes and re-parses both static schema definitions on every call instead of memoizing them. `parseWorkItemBranchMetadata` and `parseRunBranchSnapshot` also use dynamic `Value.Check` rather than pre-compiled validators.
3. **Eager Static Import of `@grpc/grpc-js` + 9 OTLP Exporters + Auto-Instrumentations (`27%` of `npm test` = `~260 CPU-sec`):**
   - `src/server/core/telemetry/sdk.ts` statically imports all 9 `@opentelemetry/exporter-*-otlp-*` packages (`@grpc/grpc-js`, `protobufjs`), `@opentelemetry/instrumentation-http`, `@opentelemetry/instrumentation-undici`, and `@fastify/otel` at module load time (~363ms per isolated worker context), even when `startBackendTelemetry({ OTEL_SDK_DISABLED: 'true' })` returns a no-op sink on line 461.
4. **70 Remaining Server Test Files Calling `migrate(db)` Per Test (`~180 CPU-sec`):**
   - Wave 1 converted 8 test files to `openMigratedTestDb()`. Seventy additional server test files — led by `github-managed/conflicts.test.ts` (`47.3s`, 103 × 45 DDL migrations), `github-managed/pieces.test.ts` (`35.5s`, 68 × 45 migrations), `factory-managed/conflicts/conflicts.test.ts` (`31.4s`), and `runs/store/run-store.test.ts` (`19.4s`) — still replay all 45 SQL migrations per test.
5. **Synchronous `execFileSync('git')` & Cold `git init` in Agent Script Git Suites (`63.0s` / `54.2s` / `26.8s` long-pole tail):**
   - `agent-merge-scripts-b.test.ts` (`63.0s`), `agent-merge-scripts-a.test.ts` (`54.2s`), and `agent-scope-scripts.test.ts` (`26.8s`) block each worker thread with synchronous `execFileSync('git', ...)` calls and run `git init` + initial commits from scratch in every test instead of cloning a `beforeAll` template repo and running concurrently via async `execFile`.
6. **Git Bash Subprocess Tax in `npm run build` (`~8–12s` on Windows) & Serial UI/E2E Bottlenecks:**
   - `bash scripts/build-artifacts.sh` adds `7.5s–12.5s` on Windows after Vite (`4.4s`) and TS7 `tsc` (`4.8s`) finish.
   - `vitest.ui.config.ts` runs single-tab sequential execution on large files like `SkillsPage.test.ts` (`26.9s`) and `AppShell.test.ts` (`20.6s`). (Frontend `client.ts` CSRF token caching is intentionally deferred to a separate `src/web` refactoring track so existing UI fetch-sequence assertions and CSRF lifecycle rules remain untouched here.)

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **5×–8× faster `npm test` (`169.7s → ~22–35s`, down from `247.8s` on `main`):** Eliminate 1s write-spacing sleeps in unit tests, fix quadratic schema validation in `branch-metadata.ts`, lazy-load OTLP exporters/instrumentations in `telemetry/sdk.ts`, roll out `openMigratedTestDb()` across remaining non-migration test suites, and convert `agent-*-scripts` git fixtures to async `execFile` + `cpSync` template cloning + `describe.concurrent`.
- **Sub-7s `npm run build` (`14.4s–19.5s → ~5.5–7.0s`):** Replace Bash + multi-node subprocess copying in `build` with a zero-dependency Node script (`scripts/build-artifacts.mjs`), invoked directly by `package.json` and delegated to by `scripts/build-artifacts.sh`.
- **Faster UI Vitest (`35.8s → ~15–22s`) & `npm run coverage` (`236s → ~55–75s`):** Parallelize/shard the remaining large UI test files (`SkillsPage.test.ts`, `AppShell.test.ts`).
- **Faster production startup & cross-device metadata sync:** Lazy OTLP loading in `telemetry/sdk.ts` and root-only Draft 2020-12 meta-schema validation + memoized schema artifacts in `branch-metadata.ts` directly improve production startup time and event-loop responsiveness.

### Non-Goals
- Changing any HTTP endpoint, wire contract, browser `client.ts` / CSRF request behavior, or SQLite schema/migration.
- Replacing `@opentelemetry/sdk-node`'s `NodeSDK` when telemetry is actively enabled (`config.disabled === false`).
- Removing real `1,000ms` GitHub write spacing in production (`createGitHubRest` still defaults to 1,000ms spacing outside Vitest unless overridden) or removing explicit write-spacing unit tests in `github-rest.test.ts`.
- Disabling Vitest per-file isolation (`isolate: true` remains enabled across all server/shared tests).

### Anti-Goals
- Lowering or splitting either 95% coverage threshold (`server/shared` and `web` UI).
- Weakening `branch-metadata.ts` validation security (corrupt, oversized, unsupported-keyword, or non-Draft-2020-12 schemas must still throw `TypeError` identically).
- Introducing new npm dependencies or unpinned versions ([ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md)).

---

## 3. Approaches Considered

| Option | Summary | Trade-offs | Outcome |
|---|---|---|---|
| **Option A: Full Stack Wave 2 (Test Harnesses + `scripts/build-artifacts.mjs` + Lazy OTLP in `sdk.ts` + `branch-metadata.ts` Caching)** | Address all 6 measured bottlenecks across test setup, build script, lazy synchronous `createRequire` OTLP loading in `sdk.ts`, and `branch-metadata.ts` O(N) meta-schema + validator caching, stacked on PR #156. | **For:** Unlocks the full 5×–8× `npm test` reduction (`~22–35s`), `~6s` `npm run build`, and faster production startup/sync with zero wire changes.<br>**Against:** Touches two shared/core production modules (`telemetry/sdk.ts`, `artifacts/branch-metadata.ts`), requiring thorough regression coverage. | **Selected by owner** |
| **Option B: Test & Build Scripts Only** | Apply test-only sleep mocking, `openMigratedTestDb` rollout, async git fixtures, and `build-artifacts.mjs`, leaving `telemetry/sdk.ts` and `branch-metadata.ts` untouched. | **For:** Zero production code edits.<br>**Against:** Leaves `@grpc/grpc-js` + 9 OTLP exporters loading in ~150 workers and leaves quadratic `CheckSchema` burning 25s+ CPU in artifact/sync tests and production. | Rejected |

---

## 4. Detailed Design

### 4.1 Zero-Delay `node:timers/promises` Test Setup (`src/server/core/test-timers.test-helper.ts`)

- Only 5 production files in `src/server/` import `setTimeout` from `node:timers/promises` (`github-rest.ts` write spacing plus 4 CLI/proof entrypoints). Six test files already mock `node:timers/promises` ad-hoc (`artifact-github.test.ts`, `artifacts/routes.test.ts`, `attachments/service.test.ts`, `worker-artifacts.test.ts`, `owner-rebind.test.ts`, `prove-team-runs.test.ts`), while `github-rest.test.ts` injects an explicit `sleep = vi.fn()` spy to test write spacing.
- Create `src/server/core/test-timers.test-helper.ts` registered via `setupFiles: ['./src/server/core/test-timers.test-helper.ts']` in `vitest.config.ts`:
  - Uses `vi.mock('node:timers/promises', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:timers/promises')>()), setTimeout: async (_ms?: number, value?: unknown, options?: { signal?: AbortSignal }) => { options?.signal?.throwIfAborted(); return value; } }))`.
  - Respecting `options?.signal?.throwIfAborted()` ensures any test verifying aborted `setTimeout` signals still rejects with `AbortError` immediately!
  - Also clear `lastWrites` or isolate write-spacing state cleanly, while `github-rest.test.ts`'s explicit `sleep` spy tests continue verifying exact `GITHUB_WRITE_SPACING_MS` math (`slot - current`).
  - Remove redundant duplicate `vi.mock('node:timers/promises', ...)` blocks in the 6 test files if desired or leave compatible.

### 4.2 O(N) Schema Verification & Cached Validators in `src/shared/slices/artifacts/branch-metadata.ts`

1. **Eliminate quadratic `CheckSchema(jsonSchemaMeta, ...)` recursion:**
   - `CheckSchema(jsonSchemaMeta, schema)` validates the entire JSON Schema tree against Draft 2020-12 recursively. Calling it only at the root (`if (depth === 0 && !CheckSchema(jsonSchemaMeta, schema))`) while keeping the full recursive `supportedSchemaKeywords`, `depth <= 64`, and structural node checks at every depth preserves **100% identical acceptance/rejection behavior** in `O(nodes)` instead of `O(nodes²)`.
2. **Memoize canonical serialized strings & `getBranchMetadataSchemaArtifacts()`:**
   - Precompute `canonicalJson` and `canonicalParsed` once per `branchMetadataSchemaDefinitions` entry, and cache the verified artifact templates in `getBranchMetadataSchemaArtifacts()`, returning `{ ...cached, bytes: cached.bytes.slice() }` so each caller receives a fresh defensive `Uint8Array` copy (preserving immutability if a test mutates returned bytes!) in `<0.01ms` instead of `~250ms`.
3. **Pre-compile `WorkItemBranchMetadata` and `RunBranchSnapshot` validators:**
   - Use `Compile(WorkItemBranchMetadata)` and `Compile(RunBranchSnapshot)` from `typebox/schema` (already imported on line 2 of `branch-metadata.ts`!) inside `parseWorkItemBranchMetadata` and `parseRunBranchSnapshot` instead of dynamic `Value.Check(...)`.

### 4.3 Lazy Synchronous OTel SDK, OTLP & Auto-Instrumentation Loading in `src/server/core/telemetry/sdk.ts`

*(Engineering call: keep `NodeSDK` from `@opentelemetry/sdk-node` rather than hand-wiring `TracerProvider`/`MeterProvider`/`LoggerProvider` or adding new `@opentelemetry/*` direct pins; because `@opentelemetry/sdk-node` itself loads OTLP exporters when required, lazy-loading `NodeSDK`, the 9 `@opentelemetry/exporter-*-otlp-*` packages, `@fastify/otel`, and HTTP/Undici instrumentations behind `if (!config.disabled)` eliminates 100% of `@grpc/grpc-js` / `protobufjs` / `NodeSDK` load cost across the ~95% of test files and disabled-telemetry runs where `config.disabled === true`, with zero new dependencies.)*

- Keep `startBackendTelemetry` **100% synchronous** with an unchanged type signature and return contract.
- Replace top-level value imports of heavy SDK packages (`@opentelemetry/sdk-node`, `@opentelemetry/exporter-{logs,metrics,trace}-otlp-{grpc,http,proto}`, `@opentelemetry/instrumentation-http`, `@opentelemetry/instrumentation-undici`, `@fastify/otel`) with `import type` declarations plus a lazy loader backed by `createRequire(import.meta.url)` from `node:module` invoked **only after** `if (config.disabled)` returns early:
  - When `config.disabled === true` (`OTEL_SDK_DISABLED: 'true'`, the default in `buildApp` and unit tests), `startBackendTelemetry` returns `noopSink` immediately **without loading `NodeSDK`, `@grpc/grpc-js`, `protobufjs`, `@fastify/otel`, or HTTP/Undici instrumentations**.
  - When `config.disabled === false`, `NodeSDK` and active instrumentations load lazily on first enabled startup, and the specific `@opentelemetry/exporter-*-otlp-*` constructor is required only when that signal's exporter is `'otlp'` and no test override was supplied.
  - All existing `sdk.test.ts`, `exporters.test.ts`, `fastify.test.ts`, and `telemetry.e2e.test.ts` cases pass unchanged.

### 4.4 Repo-Wide Rollout of `openMigratedTestDb()` Across Remaining Test Suites

- Replace remaining `new SQLite(':memory:')` + `migrate(db)` (and non-migration `openDatabase(...)` + `migrate(db)`) setup boilerplate across server slice test files — prioritizing all high-count suites (`github-managed/conflicts.test.ts` [103], `github-managed/pieces.test.ts` [68], `runs/store/run-store.test.ts` [64], `repositories/sync.test.ts` [44], `runs/commands/commands.test.ts` [41], `factory-managed/conflicts/conflicts.test.ts` [40], `runs/reads.test.ts` [36], `factory-managed/pieces/pieces.test.ts` [34], `github-managed/planning.test.ts` [30], `factory-managed/sessions/local-sessions.test.ts` [29], `artifacts/metadata-sync/metadata-sync.test.ts` [18], `runs/hydrate-costs.test.ts` [16], `byoc/conflicts.test.ts` [10], `factory-managed/visual-evidence.test.ts` [9], plus remaining slice store/route/module tests).
- **Explicitly preserve real `migrate()` calls** in `src/server/core/persistence/migrations.test.ts`, `src/server/core/persistence/open.test.ts`, `src/server/core/persistence/open.image.test.ts`, `src/server/core/app.test.ts` (if testing schema-version readiness), and `src/server/main*.test.ts` so forward migrations `v1..v45` remain 100% tested.

### 4.5 Async Concurrent Git Fixtures & Template Cloning for Agent Script Suites

- In `src/server/slices/agents/agent-scripts.test-helper.ts`:
  - Add an async `gitAsync(cwd, args)` helper using `execFile` (`node:child_process`) and a `createSeededGitTemplate()` / `cloneGitTemplate(templateDir, destDir)` helper using `fs.cpSync` so tests copy an already-initialized `main` repo in `<2ms` instead of spawning `git init` + `git checkout -B main` + `git add` + `git commit` per test.
- Convert `agent-scope-scripts.test.ts` (`26.8s`), `agent-merge-scripts-a.test.ts` (`54.2s`), and `agent-merge-scripts-b.test.ts` (`63.0s`) to async `describe.concurrent` using per-test `({ onTestFinished })` temp directory cleanup (matching `workspace.test.ts` from Wave 1).

### 4.6 Fast Node Artifact Builder (`scripts/build-artifacts.mjs`) & UI/Browser Parallelism

1. **`scripts/build-artifacts.mjs`:**
   - Implement exact parity with `scripts/build-artifacts.sh` in pure Node (`BUILD_REVISION` 40-hex validation or `git rev-parse HEAD` fallback, `BUILD_RUN_URL` regex validation, `BUILD_TIMESTAMP` ISO-8601 `.000Z` normalization and round-trip Date check, copying `src/server/core/persistence/migrations/*.sql` → `dist/server/core/persistence/migrations/`, replacing `dist/agents` via `fs.rmSync` + `fs.cpSync('agents', 'dist/agents', { recursive: true })`, and writing `dist/build.json`).
   - Update `scripts/build-artifacts.sh` to `exec node "$root/scripts/build-artifacts.mjs"` so external callers of `scripts/build-artifacts.sh` keep working identically, and update `package.json` `"build"` to call `node scripts/build-artifacts.mjs` directly (eliminating Git Bash startup on Windows).
   - Allowlist `!scripts/build-artifacts.mjs` in `.containerignore` and add unit tests in `src/server/core/tooling-scripts.test.ts` covering valid/invalid `BUILD_REVISION`, `BUILD_TIMESTAMP`, and `BUILD_RUN_URL`.
2. **UI Vitest Parallelism (`vitest.ui.config.ts`):**
   - Configure parallel browser execution / shard the two remaining 20s+ UI monoliths (`src/web/slices/skills/SkillsPage.test.ts` [62 tests, `26.9s`] and `src/web/shell/AppShell.test.ts` [88 tests, `20.6s`]) or configure multi-tab concurrency in `vitest.ui.config.ts` so UI wall-clock drops from `35.8s` into the `~15–22s` range while preserving ≥95% UI coverage.

---

## 5. What Is Left to the Builder

1. Exact list of smaller (<2s) slice test files beyond the top 25 slowest to convert to `openMigratedTestDb()`, provided `migrations.test.ts`, `open*.test.ts`, and `main*.test.ts` keep direct `migrate()` coverage.
2. Whether `SkillsPage.test.ts` / `AppShell.test.ts` speedup comes primarily from `vitest.ui.config.ts` parallel worker settings, splitting `SkillsPage.test.ts` into 2 files, or both (preserving 100% of existing assertions and `.containerignore` parity).
3. Internal structure of the lazy `createRequire` helper inside `src/server/core/telemetry/sdk.ts` (keeping `sdk.ts` well below the 1,000-line ceiling enforced by `architecture-rules.ts`).

---

## 6. Verification & Acceptance Criteria

1. `npm run check` passes with `0` errors and `0` warnings (`skipLibCheck: false` intact).
2. `npm run build` succeeds after `rm -rf dist` in `<9s` on Windows and produces identical `dist/build.json`, `dist/agents/`, `dist/web/`, and `dist/server/` outputs; invalid `BUILD_REVISION` / `BUILD_TIMESTAMP` / `BUILD_RUN_URL` values exit non-zero in unit tests.
3. `branch-metadata.test.ts` (and new regression assertions) confirm malformed/unsupported/non-Draft-2020-12 schemas still throw `TypeError` and mutating `getBranchMetadataSchemaArtifacts()[0].bytes` does not corrupt subsequent calls.
4. `sdk.test.ts`, `exporters.test.ts`, and `telemetry.e2e.test.ts` pass 100%, and a new unit assertion verifies `@grpc/grpc-js` is not loaded into `Module._cache` when `startBackendTelemetry({ OTEL_SDK_DISABLED: 'true' })` runs.
5. `npm test`, `npm exec -- vitest run --config vitest.ui.config.ts`, `npm run coverage` (both ≥95% gates), and `npm run test:browser` pass 100% with zero flakes, recording before/after wall-clock benchmarks.

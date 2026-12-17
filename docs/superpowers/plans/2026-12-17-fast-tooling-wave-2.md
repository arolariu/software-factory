# Fast Tooling Pipeline (Wave 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut server/shared unit tests from `169.7s` into the `~22–35s` range, UI Vitest from `35.8s` into `~15–22s`, and `npm run build` from `14.4s–19.5s` to `~5.5–7.0s` while speeding up production startup and cross-device metadata validation.

**Architecture:** Register a shared `node:timers/promises` zero-delay test setup helper (`src/server/core/test-timers.test-helper.ts`), replace Git Bash artifact copying with `scripts/build-artifacts.mjs`, reduce `branch-metadata.ts` schema validation from `O(nodes²)` to `O(nodes)` with memoized schema byte templates and pre-compiled validators, lazy-load `NodeSDK` and OTLP/Fastify/HTTP instrumentations via `createRequire` in `telemetry/sdk.ts`, convert `agent-*-scripts` git suites to async `describe.concurrent` with `cpSync` repo templates, roll out `openMigratedTestDb()` across remaining non-migration test suites, and shard `SkillsPage.test.ts`.

**Tech Stack:** Node.js `24.22.3`, TypeScript `7.0.2` (`@typescript/native`) + `@typescript/typescript6@6.0.2`, `svelte-check@4.7.9`, Vite `8.3.8`, Vitest `5.1.1`, Playwright `1.65.1`, `better-sqlite3` `13.2.0`, TypeBox `1.4.7`, OpenTelemetry JS.

**Spec:** [`docs/superpowers/specs/2026-12-17-fast-tooling-wave-2-design.md`](../specs/2026-12-17-fast-tooling-wave-2-design.md)

## Implementation notes

The step timings below are targets. On Windows the final server/shared run
took 91.56s without `dist/` (169.7s in Wave 1), and a clean build took
7.76s (14.4–19.5s in Wave 1). Chromium took 37.47s versus 35.8s; the five
polling cases improved in isolation, not the full UI suite. Playwright took
25.2s versus 26.1s. The full suites did not reach the 5x target.

- Keep each Vitest file isolated. Sharing workers leaked fake timers across
  suites. Prebundling TypeBox instead cut the 27 shared suites from 10.30s
  to 1.85s warm on this machine.
- Run the Git fixtures in parallel across files, not within a file.
  Synchronous validator calls otherwise consume sibling tests' deadlines.
  Clone the real conflicting merge and diverged branches per scenario.
- Exercise the real server from source with temporary web assets in Vitest.
  Only the Playwright command should build missing production assets.
  Use Playwright global setup and its returned teardown function: a force-killed
  web server wrapper cannot remove the temporary instance on Windows.
- Advance virtual time for the Issues and Settings polling tests, then wait
  for the browser to finish decoding responses and rendering.

## Global Constraints

- Base branch is `agents/codebase-refactor-analysis-tools` ([PR #156](https://github.com/arolariu/software-factory/pull/156)); do not add new npm dependencies or semver ranges (`^`/`~`, ADR 0024).
- Preserve all `tsconfig.base.json` strictness flags (`skipLibCheck: false`, `strict: true`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`) with zero `@ts-ignore`/`@ts-expect-error`/`any` suppressions.
- Preserve Vitest per-file isolation (`isolate: true`) across server/shared tests and both separate ≥95% coverage gates (`server/shared` and `web` UI).
- Satisfy `scanArchitectureViolations` (`≤ 1,000` LOC on non-test/non-SQL files under `src/`, no `index.ts` barrels) and keep `.containerignore` updated in every task that adds, moves, splits, or deletes files.
- Keep `startBackendTelemetry` synchronous with identical behavior whenever `config.disabled === false`, and keep `branch-metadata.ts` validation rejecting every malformed/unsupported/non-Draft-2020-12 schema identically.
- Include `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>` on every commit.

## Review Focus

1. **Aborted `AbortSignal` handling in `test-timers.test-helper.ts`:** An already-aborted or mid-wait aborted signal must reject with an `AbortError` and preserve the abort reason as its cause. *(Tested in Task 1.)*
2. **Invalid build stamp rejection & clean `dist/agents` replacement in `scripts/build-artifacts.mjs`:** Invalid `BUILD_REVISION` (non-40-hex), `BUILD_RUN_URL`, or non-canonical `BUILD_TIMESTAMP` (e.g. `2026-02-30T00:00:00.000Z`) exits non-zero with `Invalid BUILD_*`, and stale files inside an existing `dist/agents/` directory are removed before copying `agents/`. *(Tested in Task 1.)*
3. **Defensive byte-slice immutability & nested invalid-schema rejection in `branch-metadata.ts`:** Mutating `bytes[0]` on an artifact returned by `getBranchMetadataSchemaArtifacts()` never corrupts subsequent calls, and an invalid nested property keyword or bad Draft 2020-12 type deep inside `properties`/`items`/`anyOf` still throws `TypeError` when `CheckSchema` runs once at `depth === 0`. *(Tested in Task 2.)*
4. **Zero `@grpc/grpc-js` / `NodeSDK` load when `OTEL_SDK_DISABLED: 'true'` while preserving active OTLP exporters:** In a fresh child Node process importing `sdk.ts` and calling `startBackendTelemetry({ OTEL_SDK_DISABLED: 'true' })`, `@grpc/grpc-js` is never loaded, while calling `startBackendTelemetry` with `OTEL_TRACES_EXPORTER: 'otlp'` still instantiates the gRPC/HTTP/Proto exporter cleanly. *(Tested in Task 2.)*
5. **Concurrent git temp-directory isolation in `agent-*-scripts` suites:** Under `describe.concurrent`, per-test `onTestFinished` cleanup never deletes a sibling test's active git repository directory while `gitAsync` / `runScript` is running. *(Tested in Task 3.)*

---

## File Map

- **Create:**
  - `src/server/core/test-timers.test-helper.ts` — Vitest `setupFiles` helper stubbing `node:timers/promises` `setTimeout` to zero-delay while honoring `AbortSignal`.
  - `scripts/build-artifacts.mjs` — zero-dependency Node implementation of `scripts/build-artifacts.sh` using `fs.cpSync`.
  - `src/web/slices/skills/skills-page.test-helper.ts` — shared fixture builders and `mountSkills`/`serve` helpers extracted from `SkillsPage.test.ts`.
  - `src/web/slices/skills/SkillsCatalogAndCreate.test.ts` — listing, upload, AI generation, and cancellation tests split from `SkillsPage.test.ts`.
  - `src/web/slices/skills/SkillsVersionsAndBundle.test.ts` — version diffing, CRLF handling, archive/delete, copy, and bundle file-tree tests split from `SkillsPage.test.ts`.
- **Delete:**
  - `src/web/slices/skills/SkillsPage.test.ts` — replaced by the two balanced spec files above.
- **Modify:**
  - `scripts/build-artifacts.sh` & `package.json` — delegate `build-artifacts.sh` to `scripts/build-artifacts.mjs` and invoke `node scripts/build-artifacts.mjs` directly in `"build"`.
  - `vitest.config.ts` & `.containerignore` — register `setupFiles: ['./src/server/core/test-timers.test-helper.ts']` and allowlist added/split files.
  - `src/server/core/tooling-scripts.test.ts` and `src/server/core/provider/github-rest.test.ts` — build, server lifecycle and promise timer tests.
  - `src/shared/slices/artifacts/branch-metadata.ts` & `src/shared/slices/artifacts/branch-metadata.test.ts` — root-only `CheckSchema`, memoized `getBranchMetadataSchemaArtifacts` with `.slice()` defensive copies, and pre-compiled `WorkItemBranchMetadata` / `RunBranchSnapshot` validators.
  - `src/server/core/telemetry/sdk.ts` & `src/server/core/telemetry/sdk.test.ts` — lazy synchronous `createRequire` loading of `NodeSDK`, OTLP exporters, `@fastify/otel`, and HTTP/Undici instrumentations behind `if (!config.disabled)`.
  - `src/server/slices/agents/agent-scripts.test-helper.ts`, `agent-scope-scripts.test.ts`, `agent-merge-scripts-a.test.ts`, `agent-merge-scripts-b.test.ts` — `beforeAll` Git templates, `cpSync`, asynchronous Git commands and per-test cleanup.
  - Remaining non-migration server test files (`github-managed/conflicts.test.ts`, `github-managed/pieces.test.ts`, `runs/store/run-store.test.ts`, `repositories/sync.test.ts`, `runs/commands/commands.test.ts`, `factory-managed/conflicts/conflicts.test.ts`, `runs/reads.test.ts`, `factory-managed/pieces/pieces.test.ts`, `github-managed/planning.test.ts`, `factory-managed/sessions/local-sessions.test.ts`, `artifacts/metadata-sync/metadata-sync.test.ts`, `runs/hydrate-costs.test.ts`, `byoc/conflicts.test.ts`, `factory-managed/visual-evidence.test.ts`, plus remaining `:memory:` + `migrate(db)` slice tests).

---

### Task 1: Zero-Delay `node:timers/promises` Test Setup & Fast Node `scripts/build-artifacts.mjs`

**Files:**
- Create: `src/server/core/test-timers.test-helper.ts`
- Create: `scripts/build-artifacts.mjs`
- Modify: `scripts/build-artifacts.sh`
- Modify: `package.json`
- Modify: `vitest.config.ts`
- Modify: `.containerignore`
- Modify: `src/server/core/tooling-scripts.test.ts`

**Interfaces:**
- Produces:
  - `src/server/core/test-timers.test-helper.ts`: Vitest setup module mocking `node:timers/promises` `setTimeout(delay?, value?, options?)` to resolve immediately with `value` while throwing on aborted `options?.signal`.
  - `scripts/build-artifacts.mjs`: CLI & exported `buildArtifacts(options?: { rootDir?: string; env?: NodeJS.ProcessEnv }): { revision: string | null; builtAt: string | null; runUrl: string | null }`.

- [ ] **Step 1: Add failing tests in `src/server/core/tooling-scripts.test.ts` for `buildArtifacts` and zero-delay `timers/promises` `AbortSignal` semantics**

Add tests in `src/server/core/tooling-scripts.test.ts`:
1. `buildArtifacts` copies `src/server/core/persistence/migrations/*.sql`, replaces stale files in `dist/agents`, normalizes `2026-12-17T10:00:00Z` → `2026-12-17T10:00:00.000Z` in `dist/build.json`, and throws `Invalid BUILD_REVISION` / `Invalid BUILD_TIMESTAMP` / `Invalid BUILD_RUN_URL` on malformed values (including calendar-invalid `2026-02-30T00:00:00.000Z`, Review Focus #2).
2. Calling `setTimeout(5_000, 'ok')` from `node:timers/promises` inside Vitest resolves `'ok'` in `< 100ms`, while `setTimeout(5_000, 'ok', { signal: AbortSignal.abort() })` rejects with an abort error (Review Focus #1).

- [ ] **Step 2: Run `tooling-scripts.test.ts` to verify RED failure**

Run: `npx vitest run src/server/core/tooling-scripts.test.ts`
Expected: FAIL (`Cannot find module '.../scripts/build-artifacts.mjs'` and `setTimeout(5_000)` takes 5s).

- [ ] **Step 3: Implement `src/server/core/test-timers.test-helper.ts`, `scripts/build-artifacts.mjs`, `scripts/build-artifacts.sh`, `package.json`, `vitest.config.ts`, and `.containerignore`**

- `src/server/core/test-timers.test-helper.ts`: substitute the native promise-based `setImmediate(value, options)` for `setTimeout`. Keep the real `node:timers/promises` module in the tooling suite.
- `vitest.config.ts`: Add `setupFiles: ['./src/server/core/test-timers.test-helper.ts']` under `test`.
- `scripts/build-artifacts.mjs`: Match `scripts/build-artifacts.sh` 1:1 using `node:fs` (`mkdirSync`, `readdirSync`, `copyFileSync`, `rmSync`, `cpSync`, `writeFileSync`) and `execFileSync('git', ['rev-parse', 'HEAD'])` fallback when `BUILD_REVISION` is empty.
- `scripts/build-artifacts.sh`: Replace body with `root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"` + `exec node "$root/scripts/build-artifacts.mjs"`.
- `package.json`: Change `"build"` tail from `&& bash scripts/build-artifacts.sh` to `&& node scripts/build-artifacts.mjs`.
- `.containerignore`: Add `!scripts/build-artifacts.mjs` and `!src/server/core/test-timers.test-helper.ts`.

- [ ] **Step 4: Run `tooling-scripts.test.ts`, `portal.test.ts`, `architecture-rules.test.ts`, and `npm run build` to verify GREEN and measure speedup**

Run:
```bash
npx vitest run src/server/core/tooling-scripts.test.ts src/server/core/architecture-rules.test.ts src/server/core/composition/portal.test.ts
npm run build
```
Expected: All tests pass, `portal.test.ts` drops from `64.4s` into `~5–10s`, and `npm run build` completes in `~5.5–8.0s`.

- [ ] **Step 5: Commit**

```bash
git add .containerignore package.json vitest.config.ts scripts/build-artifacts.mjs scripts/build-artifacts.sh src/server/core/test-timers.test-helper.ts src/server/core/tooling-scripts.test.ts
git commit -m "perf(build,tests): add Node build-artifacts runner and zero-delay timers/promises test setup" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 2: O(N) Schema Validation & Artifact Caching in `branch-metadata.ts` + Lazy SDK Loading in `telemetry/sdk.ts`

**Files:**
- Modify: `src/shared/slices/artifacts/branch-metadata.ts`
- Modify: `src/shared/slices/artifacts/branch-metadata.test.ts`
- Modify: `src/server/core/telemetry/sdk.ts`
- Modify: `src/server/core/telemetry/sdk.test.ts`

**Interfaces:**
- Preserves all existing exported signatures in `branch-metadata.ts` and `sdk.ts`.

- [ ] **Step 1: Add failing regression & isolation tests in `branch-metadata.test.ts` and `sdk.test.ts`**

1. In `src/shared/slices/artifacts/branch-metadata.test.ts`:
   - Add a test asserting that mutating `first[0]!.bytes[0] ^= 0xff` on the result of `getBranchMetadataSchemaArtifacts()` does not alter `getBranchMetadataSchemaArtifacts()[0]!.bytes` on a subsequent call, that 50 consecutive calls to `getBranchMetadataSchemaArtifacts()` complete in `< 200ms` (currently `> 10,000ms` due to quadratic `CheckSchema`!), and that nested unsupported keywords / invalid Draft 2020-12 types inside `properties` still throw `TypeError` (Review Focus #3).
2. In `src/server/core/telemetry/sdk.test.ts`:
   - Add a test spawning a clean Node child process (`node --import ./scripts/ts-loader.mjs -e ...`) and observing resolution via `node:module`'s `registerHooks` before importing the SDK wrapper. Require zero `@grpc/grpc-js` or `@opentelemetry/sdk-node` resolutions on the disabled path (Review Focus #4).

- [ ] **Step 2: Run `branch-metadata.test.ts` and `sdk.test.ts` to confirm RED failure**

Run: `npx vitest run src/shared/slices/artifacts/branch-metadata.test.ts src/server/core/telemetry/sdk.test.ts`
Expected: FAIL (50× `getBranchMetadataSchemaArtifacts()` exceeds `200ms` and `@grpc/grpc-js` / `sdk-node` are eagerly loaded).

- [ ] **Step 3: Optimize `branch-metadata.ts` and lazy-load heavy packages in `telemetry/sdk.ts`**

- `src/shared/slices/artifacts/branch-metadata.ts`:
  - In `assertSupportedJsonSchema(value, depth = 0)`: guard `CheckSchema(jsonSchemaMeta, schema)` with `if (depth === 0 && !CheckSchema(jsonSchemaMeta, schema))` while preserving all recursive `depth > 64`, `supportedSchemaKeywords`, and `properties`/`items`/`additionalProperties`/`anyOf` checks at every depth.
  - Precompute canonical JSON strings/objects and lazily cache verified `BranchMetadataSchemaArtifact` entries in `getBranchMetadataSchemaArtifacts()`, returning `{ ...entry, bytes: entry.bytes.slice() }` on each call.
  - Pre-compile `const compiledWorkItemValidator = Compile(WorkItemBranchMetadata)` and `const compiledRunSnapshotValidator = Compile(RunBranchSnapshot)` once at module load and use `.Check(parsed)` in `parseWorkItemBranchMetadata` and `parseRunBranchSnapshot`.
- `src/server/core/telemetry/sdk.ts`:
  - Convert top-level value imports of `@fastify/otel`, `@opentelemetry/exporter-{logs,metrics,trace}-otlp-{grpc,http,proto}`, `@opentelemetry/instrumentation-http`, `@opentelemetry/instrumentation-undici`, and `@opentelemetry/sdk-node` to `import type`.
  - Use `const lazyRequire = createRequire(import.meta.url)` inside `startBackendTelemetry` **after** `if (config.disabled) { ... return ...; }`, requiring `@opentelemetry/sdk-node` (`NodeSDK`), instrumentations (only when `!overrides.instrumentations`), and the specific OTLP exporter package (only when `config.*Exporter === 'otlp'` and no override exporter was passed).

- [ ] **Step 4: Run `branch-metadata.test.ts`, `sdk.test.ts`, `exporters.test.ts`, and `artifact-github.test.ts` to verify GREEN and measure speedup**

Run: `npx vitest run src/shared/slices/artifacts/branch-metadata.test.ts src/server/core/telemetry/sdk.test.ts src/server/core/telemetry/exporters.test.ts src/server/slices/artifacts/github/artifact-github.test.ts`
Expected: PASS; `artifact-github.test.ts` drops from `28.0s` standalone into `< 4s`.

- [ ] **Step 5: Commit**

```bash
git add src/shared/slices/artifacts/branch-metadata.ts src/shared/slices/artifacts/branch-metadata.test.ts src/server/core/telemetry/sdk.ts src/server/core/telemetry/sdk.test.ts
git commit -m "perf(telemetry,artifacts): lazy-load OTel SDK/OTLP packages and memoize O(N) branch schema validation" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 3: Async Concurrent Git Fixtures & Seeded Repo Templates in Agent Script Suites

**Files:**
- Modify: `src/server/slices/agents/agent-scripts.test-helper.ts`
- Modify: `src/server/slices/agents/agent-scope-scripts.test.ts`
- Modify: `src/server/slices/agents/agent-merge-scripts-a.test.ts`
- Modify: `src/server/slices/agents/agent-merge-scripts-b.test.ts`

**Interfaces:**
- Produces (`src/server/slices/agents/agent-scripts.test-helper.ts`):
  - `gitAsync(cwd: string, args: string[]): Promise<string>`
  - `gitCommitAsync(cwd: string, message: string): Promise<string>`
  - `createGitTemplate(files: Record<string, string | Buffer>, branch?: string): Promise<{ root: string; headSha: string; dispose: () => void }>`
  - `cloneTempGitDir(templateDir: string, prefix: string, registerCleanup: OnTestFinishedHandlerRegistrar): string`

- [ ] **Step 1: Add async git + template helpers to `agent-scripts.test-helper.ts` and convert `agent-scope-scripts.test.ts`, `agent-merge-scripts-a.test.ts`, and `agent-merge-scripts-b.test.ts` to `describe.concurrent`**

- In `agent-scripts.test-helper.ts`:
  - Implement `gitAsync(cwd, args)` via `promisify(execFile)('git', [...], { cwd, env: ..., windowsHide: true })`.
  - Implement `gitCommitAsync(cwd, message)` running `await gitAsync(cwd, ['commit', '-m', message])` + `await gitAsync(cwd, ['rev-parse', 'HEAD'])`.
  - Implement `createGitTemplate` (used in `beforeAll` / `afterAll`) and `cloneTempGitDir(templateRoot, prefix, onTestFinished)` using `cpSync(templateRoot, dir, { recursive: true })` and registering per-test `onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))` (Review Focus #5).
- Convert tests in `agent-scope-scripts.test.ts`, `agent-merge-scripts-a.test.ts`, and `agent-merge-scripts-b.test.ts` to `describe.concurrent`, replacing `makeDir()` + `git(dir, ['init'])` + `git(dir, ['checkout', '-B', 'main'])` with `cloneTempGitDir` (or `makeScopedTempDir(prefix, onTestFinished)`) and `await gitAsync(...)` / `await gitCommitAsync(...)`.

- [ ] **Step 2: Run all four `agent-*.test.ts` suites together and verify GREEN + wall-clock drop**

Run: `npx vitest run src/server/slices/agents/agent-scripts.test.ts src/server/slices/agents/agent-scope-scripts.test.ts src/server/slices/agents/agent-merge-scripts-a.test.ts src/server/slices/agents/agent-merge-scripts-b.test.ts`
Expected: All 35 tests PASS with zero directory races in `~10–18s` (down from `55–63s` per file).

- [ ] **Step 3: Commit**

```bash
git add src/server/slices/agents/agent-scripts.test-helper.ts src/server/slices/agents/agent-scope-scripts.test.ts src/server/slices/agents/agent-merge-scripts-a.test.ts src/server/slices/agents/agent-merge-scripts-b.test.ts
git commit -m "perf(tests): convert agent git script suites to async concurrent template clones" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 4: Roll Out `openMigratedTestDb()` Across Remaining Server Test Suites

**Files:**
- Modify: Remaining server slice/core `.test.ts` files calling `new SQLite(':memory:')` + `migrate(db)` or `openDatabase(...)` + `migrate(db)` (excluding `src/server/core/persistence/migrations.test.ts`, `src/server/core/persistence/open.test.ts`, `src/server/core/persistence/open.image.test.ts`, `src/server/core/app.test.ts`, and `src/server/main*.test.ts`).

**Interfaces:**
- Consumes: `openMigratedTestDb` and `openMigratedFileTestDb` from `src/server/core/persistence/test-db.test-helper.ts`.

- [ ] **Step 1: Replace `migrate(db)` test boilerplate with `openMigratedTestDb()` / `openMigratedFileTestDb()` across remaining non-migration test suites**

Target all remaining high-volume suites first and sweep clean `:memory:` + `migrate` test files across `src/server/slices/` and `src/server/core/telemetry/routes.test.ts`, ensuring:
- `migrations.test.ts`, `open.test.ts`, `open.image.test.ts`, `app.test.ts`, `main.test.ts`, and `main-telemetry.test.ts` **keep** their direct `migrate()` calls untouched so migration execution and unmigrated-DB health guards stay 100% covered.
- Unused `migrate` or value `SQLite` imports are cleaned up (`import type SQLite` retained where type annotations exist) so `npm run check` passes with `noUnusedLocals: true`.

- [ ] **Step 2: Run `npm run check` and `npm test` to verify 100% pass and measure new server test wall-clock**

Run:
```bash
npm run check
npm test
```
Expected: `npm run check` exits `0` with 0 errors/warnings; `npm test` passes all `230` test files (`3,830+` tests, `0` failed) in `~25–45s` (down from `169.7s` in Wave 1 and `247.8s` on `main`).

- [ ] **Step 3: Commit**

```bash
git add src/server/
git commit -m "perf(tests): adopt pre-migrated SQLite snapshots across remaining slice test suites" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 5: Shard `SkillsPage.test.ts` & Run Full Wave 2 Completion Benchmark Gate

**Files:**
- Create: `src/web/slices/skills/skills-page.test-helper.ts`
- Create: `src/web/slices/skills/SkillsCatalogAndCreate.test.ts`
- Create: `src/web/slices/skills/SkillsVersionsAndBundle.test.ts`
- Delete: `src/web/slices/skills/SkillsPage.test.ts`
- Modify: `.containerignore`

**Interfaces:**
- Produces: Two colocated UI spec files preserving all 48 cases (46 `it(...)` tests and two `it.each` cases) with zero dropped assertions.

- [ ] **Step 1: Extract shared helpers into `skills-page.test-helper.ts`, split `SkillsPage.test.ts` into two balanced spec files, and update `.containerignore`**

- Extract `serve`, `skill`, `planner`, `otherBuiltIns`, `conventions`, `listing`, `summary`, `detailOf`, `saved`, `conventionsMd`, `versionOf`, `spaces`, `tabs`, and row/file helpers into `src/web/slices/skills/skills-page.test-helper.ts`.
- Split at the CRLF helper into `SkillsCatalogAndCreate.test.ts` (25 cases) and `SkillsVersionsAndBundle.test.ts` (23 cases). Check the concatenated test bodies against the original.
- Delete `src/web/slices/skills/SkillsPage.test.ts` and update `.containerignore` (`!src/web/slices/skills/SkillsCatalogAndCreate.test.ts`, `!src/web/slices/skills/SkillsVersionsAndBundle.test.ts`, `!src/web/slices/skills/skills-page.test-helper.ts`, removing `!src/web/slices/skills/SkillsPage.test.ts`).

- [ ] **Step 2: Run the complete Wave 2 verification & benchmark gate**

Run:
```bash
npm run check
npm run build
npm test
npm exec -- vitest run --config vitest.ui.config.ts
npm run coverage
npm run test:browser
env -u COPILOT_TOKEN -u GITHUB_TOKEN bash scripts/prove-factory-managed.sh
```
Expected: Every command exits `0` with 0 errors/warnings, both server/shared and UI coverage gates ≥95% across lines/statements/functions/branches, and recorded wall-clock timings confirming the Wave 2 speedup.

- [ ] **Step 3: Commit**

```bash
git add .containerignore src/web/slices/skills/
git commit -m "perf(web-tests): shard SkillsPage UI suite across parallel browser workers" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

# Fast Tooling Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut Software Factory's typecheck (`221s → <12s` cold / `<3s` warm), build (`26s → ~5s`), server/UI unit tests (`248s / 65s → <35s / <25s`), and browser/live E2E startup times by 5×–30× while preserving exact pins, strictness, and 95% coverage gates.

**Architecture:** Install TypeScript `7.0.2` (`@typescript/native`) side-by-side with `@typescript/typescript6@6.0.2` and run incremental `tsc` and `svelte-check --tsgo --incremental` checks and builds concurrently via a zero-dependency runner (`scripts/run-parallel.mjs`). Eliminate unit/UI test bottlenecks through in-process `.mjs` validator exports, `better-sqlite3` `db.serialize()` pre-migrated DB cloning, low-overhead SQLite OTel + cached TypeBox compilation, and test sharding/concurrency; isolate Playwright E2E onto ephemeral ports/data dirs and run dev live proofs directly from `.ts` source via Node 24 `module.registerHooks` (`scripts/ts-loader.mjs`).

**Tech Stack:** Node.js `24.22.3`, npm `12.2.3`, TypeScript `7.0.2` (`@typescript/native`) + `@typescript/typescript6` `6.0.2`, `svelte-check` `4.7.9`, Vite `8.3.8`, Vitest `5.1.1`, Playwright `1.65.1`, `better-sqlite3` `13.2.0`, TypeBox `1.4.7`, OpenTelemetry JS.

**Spec:** [`docs/superpowers/specs/2026-12-17-fast-tooling-pipeline-design.md`](../specs/2026-12-17-fast-tooling-pipeline-design.md)

## Global Constraints

- Pin Node `24.22.3` and npm `12.2.3`; install with `npm ci --ignore-scripts --strict-peer-deps` and add packages with exact versions only (never `^` or `~`, ADR 0024).
- Use side-by-side exact TypeScript pins: `"@typescript/native": "npm:typescript@7.0.2"`, `"typescript": "npm:@typescript/typescript6@6.0.2"`, `"svelte-check": "4.7.9"`.
- Never weaken `tsconfig.base.json` flags (`strict: true`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`, `skipLibCheck: false`, `erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`) and never add `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `ignoreDeprecations`, or `any` to silence compiler errors.
- Preserve both separate 95% coverage gates (`lines`, `statements`, `functions`, `branches`) in `vitest.config.ts` (server/shared) and `vitest.ui.config.ts` (portal UI).
- Satisfy `scanArchitectureViolations` (`src/server/core/architecture-rules.ts`): non-test, non-SQL implementation files under `src/` must stay ≤ `1,000` lines and no `index.ts` barrel files may exist.
- Update `.containerignore` in the same task for every added, moved, split, or deleted file under `src/` or `scripts/`.
- Preserve `dist/` output paths expected by `Containerfile` and `scripts/package-desktop-sidecar.sh`; never write `.tsbuildinfo` or `.svelte-check` caches into `dist/`.
- Pin GitHub Actions by full 40-character commit SHA (`Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0` for `v2.9.3`).
- Include `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>` on every commit.

## Review Focus

1. **Parallel runner failure & signal cleanup:** When one task in `scripts/run-parallel.mjs` exits non-zero while sibling tasks are still running, `run-parallel.mjs` terminates remaining children without leaving orphan processes, prints the failing task's buffered output intact, and exits non-zero. *(Tested in Task 1.)*
2. **TypeScript loader boundary & Windows URL safety:** When a module inside `node_modules/` triggers `ERR_MODULE_NOT_FOUND` for a `.js` path or when `scripts/ts-loader.mjs` runs from a Windows path containing spaces, `ts-loader.mjs` never rewrites `node_modules` specifiers and resolves repo `.ts` files via valid `file://` URLs. *(Tested in Task 1.)*
3. **Serialized SQLite snapshot isolation & `foreign_keys` pragma:** Because SQLite's `PRAGMA foreign_keys` is connection-scoped rather than stored in `db.serialize()` bytes, every DB returned by `openMigratedTestDb()` enforces `foreign_keys = 1` and mutations in one cloned DB never bleed into subsequent clones. *(Tested in Task 4.)*
4. **SQLite OpenTelemetry meter resets across tests:** When `metrics.disable()` / `trace.disable()` runs between tests (`sqlite.test.ts`) and a new `MeterProvider` or `TracerProvider` is registered, `instrumentDatabase` binds instruments per `Meter` instance rather than caching stale dead instruments globally, and still records spans/metrics whenever an active provider is registered even if `OTEL_SDK_DISABLED` was set earlier. *(Tested in Task 4.)*
5. **In-process agent script `cwd` and `env` isolation:** Calling `runCli(argv, { cwd, env })` across the 5 `agents/*/skills/*/scripts/*.mjs` validators never calls `process.exit()`, never mutates `process.env`, and resolves all relative files and `git` commands against `options.cwd` rather than `process.cwd()`. *(Tested in Task 3.)*

---

## File Map

- **Create:**
  - `scripts/run-parallel.mjs` — zero-dependency concurrent task runner with per-task buffered output and child cleanup.
  - `scripts/ts-loader.mjs` — Node 24 `module.registerHooks` loader rewriting relative `.js` imports in repo source to `.ts`, plus `scripts/run-ts-entry.mjs` CLI launcher supporting `--dist` / `FACTORY_USE_DIST=1`.
  - `scripts/playwright-webserver.mjs` — isolated ephemeral-port + temp `FACTORY_DATA_DIR` server wrapper for Playwright E2E.
  - `src/server/core/tooling-scripts.test.ts` — unit tests for `scripts/run-parallel.mjs` and `scripts/ts-loader.mjs` / `scripts/run-ts-entry.mjs`.
  - `src/server/core/persistence/test-db.test-helper.ts` — `openMigratedTestDb()` helper cloning a `db.serialize()` `v45` snapshot per test.
  - `src/web/slices/issues/work-pages.test-helper.ts` — shared fixtures and DOM helpers extracted from `WorkPages.test.ts`.
  - `src/web/slices/issues/IssuesComposer.test.ts` — composer drafting, AI field generation, labels, and screenshot upload tests split from `WorkPages.test.ts`.
  - `src/web/slices/issues/IssuesQueue.test.ts` — open/archived issue queue, filtering, inline editing, and detail tests split from `WorkPages.test.ts`.
  - `src/web/slices/issues/IssuesSyncAndLaunch.test.ts` — auto/manual sync recovery, run launch, and collision banner tests split from `WorkPages.test.ts`.
  - `src/web/slices/pull-requests/PullRequestsQueue.test.ts` — pull-request queue, cross-filtering, and runs-overview single-flight tests split from `WorkPages.test.ts`.
- **Delete:**
  - `src/web/slices/issues/WorkPages.test.ts` — replaced by the four balanced spec files above.
- **Modify:**
  - `package.json` & `package-lock.json` — TypeScript `7.0.2` side-by-side pins, `svelte-check@4.7.9`, parallel `check` and `build` scripts.
  - `tsconfig.json`, `tsconfig.test.json`, `tsconfig.build.json` — `incremental: true`, `.tsbuildinfo/*.tsbuildinfo`, and `**/*.test-helper.ts` exclusion from production build.
  - `.gitignore` & `.containerignore` — ignore `.tsbuildinfo/` and `.svelte-check/`; allowlist new/split scripts and test files.
  - `agents/factory-planner/skills/factory-planner/scripts/validate-plan.mjs`
  - `agents/factory-reviewer/skills/factory-reviewer/scripts/validate-verdict.mjs`
  - `agents/factory-implementer/skills/factory-implementer/scripts/check-scope.mjs`
  - `agents/factory-implementer/skills/factory-visual-evidence/scripts/stage-evidence.mjs`
  - `agents/factory-merger/skills/factory-merger/scripts/check-merge-state.mjs`
  - `src/server/slices/agents/agent-scripts.test.ts` — in-process `runCli` execution + 5 subprocess smoke tests.
  - `src/server/core/architecture-rules.ts` & `src/server/core/architecture-rules.test.ts` — recognize `*.test-helper.ts` alongside `*.test.ts`.
  - `src/server/core/telemetry/sqlite.ts` & `src/server/core/telemetry/sqlite.test.ts` — per-`Meter` hoisted instruments, prebuilt statement attributes, and disabled-SDK no-op fast path.
  - `src/server/core/http/route-builder.ts` & `src/server/core/provider/github-rest.ts` — `WeakMap`-cached `Compile(schema)` validators.
  - `vitest.config.ts` & `vitest.ui.config.ts` — `pool: 'threads'`, `testTimeout: 15_000`, `maxConcurrency`, and `**/*.test-helper.ts` exclusion.
  - Heavy SQLite server test files (`artifact-github.test.ts`, `portal.test.ts`, `portal-routes.test.ts`, `management-routes.test.ts`, `runs/engine/engine.test.ts`, `runs/module.test.ts`, `runners/module.test.ts`, `jobs/scheduler/scheduler.test.ts`) & `workspace.test.ts`.
  - `playwright.config.ts`, `src/web/shell/telemetry/telemetry.e2e.test.ts`, `scripts/prove-factory-managed.sh`, `scripts/prove-team-runs.sh`, `scripts/check-copilot-access.sh`, `scripts/check-copilot-cloud.sh`, `scripts/start-copilot-portal-trial.sh`, `docs/live-proofs.md`.
  - `.github/workflows/desktop-ci.yml` & `.github/workflows/byoc-runner-ci.yml`.

---

### Task 1: Parallel Task Runner and Node 24 TypeScript Entrypoint Loader

**Files:**
- Create: `scripts/run-parallel.mjs`
- Create: `scripts/ts-loader.mjs`
- Create: `scripts/run-ts-entry.mjs`
- Create: `src/server/core/tooling-scripts.test.ts`
- Modify: `.containerignore`

**Interfaces:**
- Produces:
  - `scripts/run-parallel.mjs`: CLI `node scripts/run-parallel.mjs "<label>=<command>" ...` and exported `runParallelTasks(tasks: readonly { label: string; command: string }[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; write?: (chunk: string) => void }): Promise<{ exitCode: number }>`
  - `scripts/ts-loader.mjs`: ESM `--import` hook via `registerHooks` from `node:module` resolving relative `.js` → `.ts` outside `node_modules`
  - `scripts/run-ts-entry.mjs`: CLI `node scripts/run-ts-entry.mjs [--dist] <relative-path-without-ext> [...args]` running `src/<path>.ts` (via `ts-loader.mjs`) by default or `dist/<path>.js` when `--dist` / `FACTORY_USE_DIST=1` is set or `src/<path>.ts` does not exist

- [ ] **Step 1: Ensure dependencies are installed in the worktree**

Run: `npm ci --ignore-scripts --strict-peer-deps`
Expected: `added ... packages` with exit code `0`.

- [ ] **Step 2: Write the failing unit tests in `src/server/core/tooling-scripts.test.ts`**

```ts
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const runParallelPath = resolve(repoRoot, 'scripts/run-parallel.mjs');
const tsLoaderUrl = pathToFileURL(resolve(repoRoot, 'scripts/ts-loader.mjs')).href;
const runTsEntryPath = resolve(repoRoot, 'scripts/run-ts-entry.mjs');

describe('tooling scripts', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('runs multiple tasks concurrently without interleaving output and exits 0 when all pass', async () => {
    const { runParallelTasks } = (await import(pathToFileURL(runParallelPath).href)) as {
      runParallelTasks: (
        tasks: readonly { label: string; command: string }[],
        options?: { cwd?: string; env?: NodeJS.ProcessEnv; write?: (text: string) => void },
      ) => Promise<{ exitCode: number }>;
    };
    const chunks: string[] = [];
    const res = await runParallelTasks(
      [
        { label: 'a', command: `${JSON.stringify(process.execPath)} -e "console.log('alpha-1\\nalpha-2')"` },
        { label: 'b', command: `${JSON.stringify(process.execPath)} -e "console.log('beta-1\\nbeta-2')"` },
      ],
      { write: (t) => chunks.push(t) },
    );
    expect(res.exitCode).toBe(0);
    const full = chunks.join('');
    expect(full).toContain('[a]');
    expect(full).toContain('alpha-1\nalpha-2');
    expect(full).toContain('[b]');
    expect(full).toContain('beta-1\nbeta-2');
  });

  it('terminates sibling tasks, prints failing output, and returns non-zero when a task fails', async () => {
    const { runParallelTasks } = (await import(pathToFileURL(runParallelPath).href)) as {
      runParallelTasks: (
        tasks: readonly { label: string; command: string }[],
        options?: { write?: (text: string) => void },
      ) => Promise<{ exitCode: number }>;
    };
    const chunks: string[] = [];
    const start = Date.now();
    const res = await runParallelTasks(
      [
        { label: 'fail-fast', command: `${JSON.stringify(process.execPath)} -e "console.error('boom-msg'); process.exit(2)"` },
        { label: 'slow-sibling', command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"` },
      ],
      { write: (t) => chunks.push(t) },
    );
    expect(res.exitCode).toBe(2);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(chunks.join('')).toContain('boom-msg');
  });

  it('rewrites relative .js imports to .ts in source files without rewriting node_modules imports, including paths with spaces', () => {
    const root = mkdtempSync(join(tmpdir(), 'sf loader space '));
    tempDirs.push(root);
    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(root, 'dep.ts'), 'export interface Item { readonly n: number }\nexport const item: Item = { n: 99 };\n');
    mkdirSync(join(root, 'node_modules/fake-pkg'), { recursive: true });
    writeFileSync(join(root, 'node_modules/fake-pkg/package.json'), '{"name":"fake-pkg","type":"module","main":"index.js"}\n');
    writeFileSync(join(root, 'node_modules/fake-pkg/missing.ts'), 'export const wrong = true;\n');
    writeFileSync(
      join(root, 'node_modules/fake-pkg/index.js'),
      "export async function probe() { try { await import('./missing.js'); return 'rewrote-node-modules'; } catch (e) { return e.code; } }\n",
    );
    writeFileSync(
      join(root, 'entry.ts'),
      "import { item } from './dep.js';\nimport { probe } from 'fake-pkg';\nconsole.log(JSON.stringify({ n: item.n, nm: await probe() }));\n",
    );
    const out = execFileSync(process.execPath, ['--import', tsLoaderUrl, join(root, 'entry.ts')], { encoding: 'utf8' });
    expect(JSON.parse(out.trim())).toEqual({ n: 99, nm: 'ERR_MODULE_NOT_FOUND' });
  });

  it('dispatches src/<entry>.ts by default and dist/<entry>.js when --dist is passed in run-ts-entry.mjs', () => {
    const root = mkdtempSync(join(tmpdir(), 'sf-entry-'));
    tempDirs.push(root);
    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'src/tool.ts'), 'const label: string = "from-src"; console.log(label, process.argv.slice(2).join(","));\n');
    writeFileSync(join(root, 'dist/tool.js'), 'console.log("from-dist", process.argv.slice(2).join(","));\n');

    const srcOut = execFileSync(process.execPath, [runTsEntryPath, 'tool', '--flag', '1'], {
      cwd: root,
      env: { ...process.env, FACTORY_REPO_ROOT: root },
      encoding: 'utf8',
    });
    expect(srcOut.trim()).toBe('from-src --flag,1');

    const distBeforeOut = execFileSync(process.execPath, [runTsEntryPath, '--dist', 'tool', '--flag', '2'], {
      cwd: root,
      env: { ...process.env, FACTORY_REPO_ROOT: root },
      encoding: 'utf8',
    });
    expect(distBeforeOut.trim()).toBe('from-dist --flag,2');

    const distAfterOut = execFileSync(process.execPath, [runTsEntryPath, 'tool', '--dist', '--flag', '3'], {
      cwd: root,
      env: { ...process.env, FACTORY_REPO_ROOT: root },
      encoding: 'utf8',
    });
    expect(distAfterOut.trim()).toBe('from-dist --flag,3');
  });
});
```

- [ ] **Step 3: Run the new test file to verify it fails**

Run: `npx vitest run src/server/core/tooling-scripts.test.ts`
Expected: FAIL (`Cannot find module '.../scripts/run-parallel.mjs'`).

- [ ] **Step 4: Implement `scripts/run-parallel.mjs`, `scripts/ts-loader.mjs`, `scripts/run-ts-entry.mjs`, and update `.containerignore`**

Implementation details:
- `scripts/run-parallel.mjs`: Parse CLI arguments `"<label>=<command>"` (splitting on the first `=`). Prepend `resolve(cwd, 'node_modules/.bin')` to `PATH` (`Path` on Windows). Spawn each command with `shell: true`, buffer `stdout` and `stderr` per child, print `=== [label] (Xs) ===\n<output>` on completion, and on first non-zero exit terminate remaining active children (`child.kill()` / `taskkill /PID <pid> /T /F` fallback if needed on Windows when `shell: true` spawns subshells — or spawn via `sh`/`cmd` cleanly and kill process tree) and resolve with that non-zero `exitCode`. Also hook `SIGINT`/`SIGTERM` when invoked as main module.
- `scripts/ts-loader.mjs`: Call `registerHooks({ resolve(specifier, context, nextResolve) { ... } })` from `node:module`. Only retry `specifier.slice(0, -3) + '.ts'` when `err?.code === 'ERR_MODULE_NOT_FOUND'`, `(specifier.startsWith('./') || specifier.startsWith('../'))`, `specifier.endsWith('.js')`, and `context.parentURL` does **not** contain `/node_modules/`.
- `scripts/run-ts-entry.mjs`: Accept `--dist` either immediately before `<entry>` or immediately after `<entry>` (or `process.env.FACTORY_USE_DIST === '1'`), resolve `root = process.env.FACTORY_REPO_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), '..')`, pick `src/<entry>.ts` when `!useDist && existsSync(srcTarget)` else `dist/<entry>.js`, and spawn `process.execPath` with `['--import', pathToFileURL(tsLoaderPath).href, srcTarget, ...restArgs]` (or `[distTarget, ...restArgs]` in dist mode) inheriting `stdio: 'inherit'` and propagating exit code/signals.
- `.containerignore`: Add `!scripts/run-parallel.mjs`, `!scripts/ts-loader.mjs`, `!scripts/run-ts-entry.mjs`, and `!src/server/core/tooling-scripts.test.ts` in alphabetical position within their sections.

- [ ] **Step 5: Run tests and architecture check to verify they pass**

Run: `npx vitest run src/server/core/tooling-scripts.test.ts src/server/core/architecture-rules.test.ts`
Expected: PASS (all tests green).

- [ ] **Step 6: Commit**

```bash
git add .containerignore scripts/run-parallel.mjs scripts/ts-loader.mjs scripts/run-ts-entry.mjs src/server/core/tooling-scripts.test.ts
git commit -m "feat(tooling): add parallel task runner and Node 24 TS source loader" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 2: TypeScript 7.0.2 Side-by-Side Upgrade, Incremental Caches & Parallel `check` / `build`

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `tsconfig.json`
- Modify: `tsconfig.test.json`
- Modify: `tsconfig.build.json`
- Modify: `.gitignore`
- Modify: `src/server/core/architecture-rules.ts`
- Modify: `src/server/core/architecture-rules.test.ts`

**Interfaces:**
- Consumes: `scripts/run-parallel.mjs` from Task 1.
- Produces:
  - `npx tsc --version` → `Version 7.0.2`
  - `npx tsc6 --version` → `Version 6.0.2`
  - `npm run check` → runs `tsc:server`, `tsc:test`, and `svelte` (`svelte-check --tsconfig ./tsconfig.web.json --tsgo --incremental`) concurrently with `.tsbuildinfo/` and `.svelte-check/` caches.
  - `npm run build` → runs `web` (`vite build`) and `server` (`tsc -p tsconfig.build.json`) concurrently, then `bash scripts/build-artifacts.sh`.
  - `*.test-helper.ts` convention recognized as test-only by `tsconfig.json` (`exclude`), `tsconfig.test.json` (`include`), and `architecture-rules.ts` (`isTestFile`).

- [ ] **Step 1: Write the failing test in `src/server/core/architecture-rules.test.ts` for `*.test-helper.ts` recognition**

Add an assertion inside `describe('scanArchitectureViolations', ...)` in `src/server/core/architecture-rules.test.ts`:
```ts
  it('treats *.test-helper.ts files as test files for line limits and cross-slice test setup', () => {
    const root = makeTempRoot();
    writeTree(root, {
      'src/server/core/persistence/test-db.test-helper.ts': lines(1200),
    });
    expect(scanArchitectureViolations({ rootDir: root })).toEqual([]);
  });
```

- [ ] **Step 2: Run `architecture-rules.test.ts` to verify the new test fails**

Run: `npx vitest run src/server/core/architecture-rules.test.ts`
Expected: FAIL (`max-file-lines` violation on `test-db.test-helper.ts`).

- [ ] **Step 3: Update `isTestFile` in `src/server/core/architecture-rules.ts`**

Change `isTestFile` in `src/server/core/architecture-rules.ts` to:
```ts
function isTestFile(fileName: string): boolean {
  return /\.(?:test|test-helper)\.[cm]?[jt]sx?$/.test(fileName);
}
```

- [ ] **Step 4: Install TypeScript `7.0.2` side-by-side, `@typescript/typescript6@6.0.2`, and `svelte-check@4.7.9` with exact pins**

Update `package.json` `devDependencies` and `scripts`:
- In `devDependencies`:
  - Add `"@typescript/native": "npm:typescript@7.0.2"`
  - Change `"typescript"` to `"npm:@typescript/typescript6@6.0.2"`
  - Change `"svelte-check"` to `"4.7.9"`
- In `scripts`:
  - `"build": "node scripts/run-parallel.mjs \"web=vite build\" \"server=tsc -p tsconfig.build.json\" && bash scripts/build-artifacts.sh"`
  - `"check": "node scripts/run-parallel.mjs \"tsc:server=tsc --noEmit\" \"tsc:test=tsc -p tsconfig.test.json\" \"svelte=svelte-check --tsconfig ./tsconfig.web.json --tsgo --incremental\""`

Refresh `package-lock.json` cleanly:
Run: `npm install --ignore-scripts --strict-peer-deps && npm ci --ignore-scripts --strict-peer-deps`
Expected: clean install with exact pins in `package.json` and `package-lock.json`.

- [ ] **Step 5: Configure incremental `.tsbuildinfo` paths in `tsconfig*.json` and ignore caches in `.gitignore`**

- `tsconfig.json`:
  ```json
  {
    "extends": "./tsconfig.base.json",
    "compilerOptions": {
      "lib": ["ES2024"],
      "module": "NodeNext",
      "noEmit": true,
      "incremental": true,
      "tsBuildInfoFile": "./.tsbuildinfo/server.tsbuildinfo",
      "types": ["node"]
    },
    "include": ["src/server/**/*.ts", "src/shared/**/*.ts"],
    "exclude": ["src/**/*.test.ts", "src/**/*.test-helper.ts"]
  }
  ```
- `tsconfig.build.json`:
  ```json
  {
    "extends": "./tsconfig.json",
    "compilerOptions": {
      "noEmit": false,
      "tsBuildInfoFile": "./.tsbuildinfo/build.tsbuildinfo",
      "rootDir": "src",
      "outDir": "dist"
    }
  }
  ```
- `tsconfig.test.json`:
  ```json
  {
    "extends": "./tsconfig.json",
    "compilerOptions": {
      "lib": ["ES2024", "DOM", "DOM.Iterable"],
      "tsBuildInfoFile": "./.tsbuildinfo/test.tsbuildinfo"
    },
    "include": [
      "src/server/**/*.test.ts",
      "src/server/**/*.test-helper.ts",
      "src/shared/**/*.test.ts",
      "src/shared/**/*.test-helper.ts",
      "playwright.config.ts",
      "vitest.config.ts"
    ],
    "exclude": []
  }
  ```
- `.gitignore`: Append `/.tsbuildinfo/`, `/.svelte-check/`, and `*.tsbuildinfo`.

- [ ] **Step 6: Verify compiler versions, fix any genuine TS 7.0.2 / `svelte-check --tsgo` diagnostics without suppressions, and verify `check` + `build`**

Run:
```bash
npx tsc --version
npx tsc6 --version
npm run check
npm run check
npm run build
npx vitest run src/server/core/architecture-rules.test.ts
```
Expected: `tsc` prints `Version 7.0.2`, `tsc6` prints `Version 6.0.2`, both cold and warm `npm run check` exit `0` with 0 errors/warnings, `npm run build` exits `0` with `dist/server/main.js`, `dist/web/index.html`, `dist/agents/`, and `dist/build.json` intact (and no `.tsbuildinfo` inside `dist/`), and `architecture-rules.test.ts` passes.

- [ ] **Step 7: Commit**

```bash
git add .gitignore package.json package-lock.json tsconfig.json tsconfig.build.json tsconfig.test.json src/server/core/architecture-rules.ts src/server/core/architecture-rules.test.ts
git commit -m "build(typescript): upgrade to TypeScript 7.0.2 with incremental parallel check and build" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 3: In-Process Bundled Agent Script Exports & `agent-scripts.test.ts` Acceleration

**Files:**
- Modify: `agents/factory-planner/skills/factory-planner/scripts/validate-plan.mjs`
- Modify: `agents/factory-reviewer/skills/factory-reviewer/scripts/validate-verdict.mjs`
- Modify: `agents/factory-implementer/skills/factory-implementer/scripts/check-scope.mjs`
- Modify: `agents/factory-implementer/skills/factory-visual-evidence/scripts/stage-evidence.mjs`
- Modify: `agents/factory-merger/skills/factory-merger/scripts/check-merge-state.mjs`
- Modify: `src/server/slices/agents/agent-scripts.test.ts`

**Interfaces:**
- Produces (exported from all 5 `.mjs` files):
  ```js
  export function runCli(
    argv,
    options = {}, // { cwd?: string, env?: Record<string, string | undefined> }
  ) // => { exitCode: number, stdout: string, stderr: string }
  ```

- [ ] **Step 1: Add the failing in-process contract & isolation tests to `src/server/slices/agents/agent-scripts.test.ts`**

Add a `describe('in-process runCli contract and subprocess smoke parity', ...)` block in `src/server/slices/agents/agent-scripts.test.ts` that:
1. Imports `runCli` from all 5 `.mjs` paths via `pathToFileURL(resolve(repoRoot, scriptRelPath)).href`.
2. Asserts that calling `runCli(['--help-bad-flag'], { cwd: someTempDir, env: { PATH: process.env['PATH'] } })` on each script returns `{ exitCode: number (>0), stdout: string, stderr: string }` without throwing, without mutating `process.cwd()` or `process.env`, and resolving relative paths against `options.cwd` rather than `repoRoot`.
3. Keeps `runScriptSubprocess` (`execFileSync(process.execPath, ...)`) and asserts CLI stdout/exitCode parity on one smoke invocation per `.mjs` script (5 subprocess spawns total).

- [ ] **Step 2: Run `agent-scripts.test.ts` to verify the new `runCli` tests fail**

Run: `npx vitest run src/server/slices/agents/agent-scripts.test.ts -t "in-process runCli contract"`
Expected: FAIL (`runCli is not a function`).

- [ ] **Step 3: Refactor the 5 `.mjs` scripts to export `runCli(argv, options)` and switch `runScript` in `agent-scripts.test.ts` to in-process calls**

Implementation requirements for all 5 `.mjs` files:
- Keep zero external dependencies (Node built-ins only; these scripts are copied into `dist/agents/` and mounted into agent workspaces).
- Thread `{ cwd = process.cwd(), env = process.env }` into every `resolve(cwd, ...)`, `execFileSync('git', ..., { cwd, env: sanitizedEnvFrom(env) })`, and `parseArgs({ args: argv, ... })` call instead of reading global `process.argv.slice(2)`, `process.cwd()`, or `process.env` directly.
- Capture output strings `{ exitCode, stdout, stderr }` inside `runCli` instead of calling `process.exit(...)` or writing directly to `process.stdout`/`process.stderr`.
- Guard direct CLI execution at module bottom:
  ```js
  const isMain = process.argv[1] !== undefined &&
    realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  if (isMain) {
    const result = runCli(process.argv.slice(2));
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exit(result.exitCode);
  }
  ```
- In `src/server/slices/agents/agent-scripts.test.ts`, update `runScript(...)` to call the cached module's `runCli(args, { cwd: cwd ?? repoRoot, env: extraEnv ? { ...process.env, ...extraEnv } : process.env })` synchronously (preload the 5 ESM modules once in `beforeAll` via `await import(...)` so `runScript` remains synchronous for all existing callers!).

- [ ] **Step 4: Run `agent-scripts.test.ts` and measure execution time**

Run: `npx vitest run src/server/slices/agents/agent-scripts.test.ts`
Expected: PASS in **< 5 seconds** (down from `196.8s`), with all existing test cases plus the 5 subprocess smoke tests green.

- [ ] **Step 5: Commit**

```bash
git add agents/ src/server/slices/agents/agent-scripts.test.ts
git commit -m "perf(tests): run bundled agent script validations in-process with CLI smoke parity" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 4: Pre-Migrated SQLite Snapshot Helper, Low-Overhead SQLite OTel & Cached TypeBox Validators

**Files:**
- Create: `src/server/core/persistence/test-db.test-helper.ts`
- Modify: `src/server/core/persistence/open.test.ts`
- Modify: `src/server/core/telemetry/sqlite.ts`
- Modify: `src/server/core/telemetry/sqlite.test.ts`
- Modify: `src/server/core/http/route-builder.ts`
- Modify: `src/server/core/provider/github-rest.ts`
- Modify: `vitest.config.ts`
- Modify: `.containerignore`
- Modify: `src/server/slices/artifacts/github/artifact-github.test.ts`
- Modify: `src/server/core/composition/portal.test.ts`
- Modify: `src/server/core/composition/portal-routes.test.ts`
- Modify: `src/server/core/composition/management-routes.test.ts`
- Modify: `src/server/slices/runs/engine/engine.test.ts`
- Modify: `src/server/slices/runs/module.test.ts`
- Modify: `src/server/slices/runners/module.test.ts`
- Modify: `src/server/slices/jobs/scheduler/scheduler.test.ts`

**Interfaces:**
- Produces (`src/server/core/persistence/test-db.test-helper.ts`):
  ```ts
  export function openMigratedTestDb(options?: {
    readonly instrument?: DbInstance | undefined;
  }): SQLite.Database;
  ```

- [ ] **Step 1: Write failing tests in `src/server/core/persistence/open.test.ts` and `src/server/core/telemetry/sqlite.test.ts`**

1. In `src/server/core/persistence/open.test.ts`, add tests asserting:
   - `openMigratedTestDb()` returns an in-memory database at `hasCurrentSchema(db) === true` with `db.pragma('foreign_keys', { simple: true }) === 1` (Review Focus #3).
   - Inserting rows or dropping a table in one `openMigratedTestDb()` instance does not affect the next `openMigratedTestDb()` instance.
   - `openMigratedTestDb({ instrument: 'factory' })` emits `sqlite.*` spans when an `InMemorySpanExporter` is active.
2. In `src/server/core/telemetry/sqlite.test.ts`, add a test asserting that when `instrumentDatabase(db, 'factory')` is used across a `metrics.disable()` + fresh `MeterProvider` reset (or when `process.env.OTEL_SDK_DISABLED = 'true'` is set while an explicit `InMemorySpanExporter` / `InMemoryMetricExporter` is registered), queries still record both spans and `factory.db.query.count` metrics on the new provider (Review Focus #4).

- [ ] **Step 2: Run both test files to verify they fail**

Run: `npx vitest run src/server/core/persistence/open.test.ts src/server/core/telemetry/sqlite.test.ts`
Expected: FAIL (`Cannot find module './test-db.test-helper.js'`).

- [ ] **Step 3: Implement `test-db.test-helper.ts`, optimize `sqlite.ts`, `route-builder.ts`, `github-rest.ts`, and update `vitest.config.ts` & `.containerignore`**

- `src/server/core/persistence/test-db.test-helper.ts`:
  - Lazily initialize `let migratedSnapshot: Buffer | null = null` using `const seed = new SQLite(':memory:'); migrate(seed); migratedSnapshot = seed.serialize(); seed.close();`.
  - In `openMigratedTestDb(options)`: construct `const db = new SQLite(migratedSnapshot); db.pragma('foreign_keys = ON');` and return `options?.instrument ? instrumentDatabase(db, options.instrument) : db`.
- `src/server/core/telemetry/sqlite.ts`:
  - Cache `{ queryCount, queryDuration, queryErrors }` in a `WeakMap<object, ...>` keyed on the `Meter` object returned by `metrics.getMeter(SQLITE_TELEMETRY_SCOPE)` so normal execution allocates zero counters/histograms per query while `metrics.disable()` test resets transparently create instruments on the new `Meter`.
  - Precompute `const baseAttrs: Attributes = Object.freeze({ 'db.system': 'sqlite', 'db.instance': instance, 'db.operation': summary.operation, 'db.table': summary.table })` once inside `wrapStatement` at `db.prepare()` time.
  - Fast-path skip `startActiveSpan` + `performance.now()` when `isTelemetrySuppressed()` **or** when `startBackendTelemetry({ OTEL_SDK_DISABLED: 'true' })` was used **and** neither the global `trace.getTracer(SQLITE_TELEMETRY_SCOPE)` nor `metrics.getMeter(SQLITE_TELEMETRY_SCOPE)` belongs to an active SDK provider (verify by checking `span.isRecording()` or non-noop meter identity so `sqlite.test.ts` and `telemetry.e2e.test.ts` stay 100% intact).
- `src/server/core/http/route-builder.ts` & `src/server/core/provider/github-rest.ts`:
  - Replace repeated `Value.Check(schema, value)` calls with a shared `WeakMap<TSchema, { Check(value: unknown): boolean }>` backed by `Compile(schema)` from `typebox/compile`.
- `vitest.config.ts`:
  - Set `pool: 'threads'`, `testTimeout: 15_000`, and add `'**/*.test-helper.ts'` to `coverage.exclude`.
- `.containerignore`: Add `!src/server/core/persistence/test-db.test-helper.ts`.
- Replace `new SQLite(':memory:')` + `migrate(db)` setup pairs in `artifact-github.test.ts`, `portal.test.ts`, `portal-routes.test.ts`, `management-routes.test.ts`, `runs/engine/engine.test.ts`, `runs/module.test.ts`, `runners/module.test.ts`, and `jobs/scheduler/scheduler.test.ts` with `openMigratedTestDb()` (keeping direct `migrate()` tests in `migrations.test.ts`, `open.test.ts`, and `main*.test.ts`).

- [ ] **Step 4: Run targeted tests to verify green behavior**

Run: `npx vitest run src/server/core/persistence/open.test.ts src/server/core/persistence/migrations.test.ts src/server/core/telemetry/sqlite.test.ts src/server/core/http/route-builder.test.ts src/server/core/provider/github-rest.test.ts src/server/core/composition/portal.test.ts src/server/slices/artifacts/github/artifact-github.test.ts`
Expected: PASS with zero failures and significantly reduced duration on `portal.test.ts` and `artifact-github.test.ts`.

- [ ] **Step 5: Commit**

```bash
git add .containerignore vitest.config.ts src/server/core/persistence/test-db.test-helper.ts src/server/core/persistence/open.test.ts src/server/core/telemetry/sqlite.ts src/server/core/telemetry/sqlite.test.ts src/server/core/http/route-builder.ts src/server/core/provider/github-rest.ts src/server/slices/artifacts/github/artifact-github.test.ts src/server/core/composition/portal.test.ts src/server/core/composition/portal-routes.test.ts src/server/core/composition/management-routes.test.ts src/server/slices/runs/engine/engine.test.ts src/server/slices/runs/module.test.ts src/server/slices/runners/module.test.ts src/server/slices/jobs/scheduler/scheduler.test.ts
git commit -m "perf(server,tests): add serialized SQLite test snapshots, hoist OTel instruments, and cache TypeBox validators" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 5: Parallelize `workspace.test.ts` and Shard `WorkPages.test.ts` Across Browser Workers

**Files:**
- Modify: `src/server/slices/runs/runtimes/factory-managed/workspace/workspace.test.ts`
- Modify: `vitest.ui.config.ts`
- Create: `src/web/slices/issues/work-pages.test-helper.ts`
- Create: `src/web/slices/issues/IssuesComposer.test.ts`
- Create: `src/web/slices/issues/IssuesQueue.test.ts`
- Create: `src/web/slices/issues/IssuesSyncAndLaunch.test.ts`
- Create: `src/web/slices/pull-requests/PullRequestsQueue.test.ts`
- Delete: `src/web/slices/issues/WorkPages.test.ts`
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `*.test-helper.ts` exclusion rule from Tasks 2 & 4.
- Produces:
  - `withRepoFixture<T>(fn: (fixture: TestFixture) => Promise<T>): Promise<T>` inside `workspace.test.ts` for concurrent-safe temp-directory lifecycle.
  - Shared fixture builders & mount helpers in `src/web/slices/issues/work-pages.test-helper.ts` consumed by the 4 split UI test suites (preserving all 80 tests from `WorkPages.test.ts` with zero dropped assertions).

- [ ] **Step 1: Refactor `workspace.test.ts` for per-test isolated cleanup and bounded `it.concurrent` execution**

In `src/server/slices/runs/runtimes/factory-managed/workspace/workspace.test.ts`:
- Replace the file-global `tempDirs` array + `afterEach` loop with a per-test `withRepoFixture(async (fixture) => { ... })` helper whose `finally` removes `fixture.root` (`rmSync(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })`), so concurrent tests never tear down each other's directories.
- Extract the pure strict-remote and invalid-`runId` rejection loops (which fail before running `git clone`) into a dedicated synchronous/fast `it('rejects non-HTTPS remotes in strict mode and unsafe runId values without cloning', ...)` that uses a lightweight empty temp dir instead of cloning `repoTemplate`.
- Mark independent `createGitWorkspacePort` integration tests `it.concurrent(...)` and set `maxConcurrency: 4` in `vitest.config.ts` (or on the `describe` suite) so parallel `git` processes saturate cores without exhausting handles.

- [ ] **Step 2: Run `workspace.test.ts` to verify all 22+ tests pass concurrently**

Run: `npx vitest run src/server/slices/runs/runtimes/factory-managed/workspace/workspace.test.ts`
Expected: PASS in **~20–40s** (down from `190.5s`).

- [ ] **Step 3: Split `src/web/slices/issues/WorkPages.test.ts` into 4 balanced colocated spec files and update `vitest.ui.config.ts` + `.containerignore`**

- Update `tsconfig.web.json` (if needed, already includes `src/web/**/*.ts`) and `vitest.ui.config.ts` `coverage.exclude` to `['**/*.test.ts', '**/*.test-helper.ts', '**/*.e2e.test.ts']`.
- Extract shared fixtures, mock fetch routers, and mount/cleanup helpers from `WorkPages.test.ts` into `src/web/slices/issues/work-pages.test-helper.ts` (ensure `afterEach` cleanup hooks remain registered in each spec file or exported via a `registerWorkPagesLifecycle()` helper called in each spec file!).
- Partition all tests from `WorkPages.test.ts` cleanly with zero deleted assertions across:
  1. `src/web/slices/issues/IssuesComposer.test.ts` (~22 tests: drafts, AI whole/field generation, labels, screenshot attachment uploads/recovery/batches)
  2. `src/web/slices/issues/IssuesQueue.test.ts` (~20 tests: open/archived views, search, keyboard selection, inline issue creation/editing, leave guards, badges)
  3. `src/web/slices/issues/IssuesSyncAndLaunch.test.ts` (~22 tests: auto/manual sync episodes, run launch options/retries, duplicate-run collision banner, traceparent propagation)
  4. `src/web/slices/pull-requests/PullRequestsQueue.test.ts` (~11 tests: PR filtering, closing PR in place, runs-overview single-flight, signed-out panels, PR banners)
- Delete `src/web/slices/issues/WorkPages.test.ts`.
- Update `.containerignore`: remove `!src/web/slices/issues/WorkPages.test.ts` and add `!src/web/slices/issues/work-pages.test-helper.ts`, `!src/web/slices/issues/IssuesComposer.test.ts`, `!src/web/slices/issues/IssuesQueue.test.ts`, `!src/web/slices/issues/IssuesSyncAndLaunch.test.ts`, and `!src/web/slices/pull-requests/PullRequestsQueue.test.ts`.

- [ ] **Step 4: Run both full Vitest suites and both 95% coverage gates**

Run:
```bash
npm test
npm exec -- vitest run --config vitest.ui.config.ts
npm run coverage
```
Expected: 100% of server/shared and UI tests pass (including `architecture-rules.test.ts`), total UI assertion count matches or exceeds baseline (`1,271+`), and both server/shared and UI coverage gates pass ≥95% lines, statements, functions, and branches.

- [ ] **Step 5: Commit**

```bash
git add .containerignore vitest.config.ts vitest.ui.config.ts src/server/slices/runs/runtimes/factory-managed/workspace/workspace.test.ts src/web/slices/issues/ src/web/slices/pull-requests/PullRequestsQueue.test.ts
git commit -m "perf(tests): parallelize workspace git suite and shard WorkPages UI tests" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 6: Isolated Playwright E2E WebServer, Source-Mode Live Proofs & CI Rust Caching

**Files:**
- Create: `scripts/playwright-webserver.mjs`
- Modify: `playwright.config.ts`
- Modify: `src/web/shell/telemetry/telemetry.e2e.test.ts`
- Modify: `scripts/prove-factory-managed.sh`
- Modify: `scripts/prove-team-runs.sh`
- Modify: `scripts/check-copilot-access.sh`
- Modify: `scripts/check-copilot-cloud.sh`
- Modify: `scripts/start-copilot-portal-trial.sh`
- Modify: `docs/live-proofs.md`
- Modify: `.github/workflows/desktop-ci.yml`
- Modify: `.github/workflows/byoc-runner-ci.yml`
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `scripts/ts-loader.mjs` and `scripts/run-ts-entry.mjs` from Task 1.
- Produces:
  - Isolated Playwright E2E runs (`npm run test:browser`) using an ephemeral port and clean temp `FACTORY_DATA_DIR` (`reuseExistingServer: false`) while preserving `FACTORY_SMOKE_URL`.
  - Zero-build source execution across all 5 dev proof/trial shell scripts with `--dist` / `FACTORY_USE_DIST=1` opt-in for compiled `dist/` verification.

- [ ] **Step 1: Create `scripts/playwright-webserver.mjs` and update `playwright.config.ts` + `telemetry.e2e.test.ts`**

- `playwright.config.ts`:
  - When `process.env['FACTORY_SMOKE_URL']` is set, preserve current behavior (`baseURL: externalBaseUrl`, no `webServer`).
  - When unset, allocate or read an ephemeral port (`process.env['FACTORY_PLAYWRIGHT_PORT']`, picked once in `playwright.config.ts` when `!process.env['FACTORY_PLAYWRIGHT_PORT']` and exported into `process.env['FACTORY_PLAYWRIGHT_PORT']` so worker processes read the exact same `baseURL`!), set `baseURL = http://127.0.0.1:${port}`, and configure `webServer`:
    ```ts
    webServer: {
      command: `node scripts/playwright-webserver.mjs ${port}`,
      url: `http://127.0.0.1:${port}/healthz`,
      reuseExistingServer: false,
      timeout: 120_000,
    }
    ```
- `scripts/playwright-webserver.mjs`:
  - Ensures `dist/server/main.js` and `dist/web/index.html` exist (running `npm run build` once only if either is missing).
  - Creates a fresh `const dataDir = mkdtempSync(join(tmpdir(), 'sf-playwright-web-'))`.
  - Spawns `process.execPath` running `dist/server/main.js` with `PORT = String(port)`, `FACTORY_DATA_DIR = dataDir`, `FACTORY_PUBLIC_ORIGIN = http://127.0.0.1:${port}`, forwards `SIGINT`/`SIGTERM` cleanly to the child process, awaits child exit, and removes `dataDir`.
- `src/web/shell/telemetry/telemetry.e2e.test.ts`:
  - Create `dataDir` in `mkdtempSync(join(tmpdir(), 'sf-playwright-telemetry-e2e-'))` (instead of repo root) and ensure `rmSync(dataDir, { recursive: true, force: true })` runs in `finally` after `await stopProcess(child)`.
  - Lower `OTEL_METRIC_EXPORT_INTERVAL` from `'1000'` to `'200'`, `waitForHealthz` sleep from `150ms` to `50ms`, and `expect.poll` intervals to `[50, 100, 250]`.

- [ ] **Step 2: Update live proof & trial scripts to use `scripts/run-ts-entry.mjs` (and `ts-loader.mjs` in `prove-factory-managed.sh`) + update `docs/live-proofs.md`**

- Update `scripts/prove-team-runs.sh`, `scripts/check-copilot-access.sh`, `scripts/check-copilot-cloud.sh`, and `scripts/start-copilot-portal-trial.sh` to invoke `exec node "$root/scripts/run-ts-entry.mjs" "<relative-entry>" "$@"`.
- Update `scripts/prove-factory-managed.sh`:
  - Support optional `--dist` flag (or `FACTORY_USE_DIST=1`).
  - When not in `--dist` mode and `$root/src/server` exists, skip the `npm run build` check and run the inline ESM proof script with `"$node_bin" --import "$ts_loader_url" --input-type=module - "$scratch_name" "src"`, importing from `src/.../*.ts` instead of `dist/.../*.js`; when `--dist` or `FACTORY_USE_DIST=1` is set (or `src/` is absent), preserve the `dist/` build check and import from `dist/.../*.js`.
  - Tighten the local turn readiness poll interval from fixed `500ms` to adaptive `100ms` → `250ms` → `500ms`.
- Update `docs/live-proofs.md` to note that proofs run directly from `src/` on Node 24 without a prior `npm run build` (and accept `--dist` / `FACTORY_USE_DIST=1` to verify compiled `dist/` output).
- Allowlist `!scripts/playwright-webserver.mjs` in `.containerignore`.

- [ ] **Step 3: Update `.github/workflows/desktop-ci.yml` and `.github/workflows/byoc-runner-ci.yml`**

- In `.github/workflows/desktop-ci.yml`:
  - Add `Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 # v2.9.3` with `workspaces: "src-tauri -> target"` right after `dtolnay/rust-toolchain` in both `quality` and `package` jobs.
  - In `quality`, remove the redundant `- run: npm test -- --run` step directly above `- run: npm run coverage` (since `npm run coverage` runs the exact same server/shared suite + UI suite with `--coverage`).
- In `.github/workflows/byoc-runner-ci.yml`:
  - Add `Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 # v2.9.3` with `workspaces: "src-byoc -> target"` right after `dtolnay/rust-toolchain` in both `test` and `package` jobs.

- [ ] **Step 4: Run Playwright E2E (even with a claimed `./data` directory present!) and run `prove-factory-managed.sh` in both source and `--dist` modes**

Run:
```bash
npm run build
mkdir -p data
npm run test:browser
rm -rf dist
env -u COPILOT_TOKEN -u GITHUB_TOKEN bash scripts/prove-factory-managed.sh
npm run build
env -u COPILOT_TOKEN -u GITHUB_TOKEN bash scripts/prove-factory-managed.sh --dist
```
Expected:
- All 13 Playwright E2E tests in `npm run test:browser` PASS (`0 failed`) in ~10–18s even when `./data` exists.
- `prove-factory-managed.sh` passes with `dist/` absent (zero `npm run build` triggered!) AND passes with `--dist` against compiled `dist/`.

- [ ] **Step 5: Run the full Completion Gate and record final wall-clock timings**

Run:
```bash
rm -rf .tsbuildinfo .svelte-check
npm ci --ignore-scripts --strict-peer-deps
npx tsc --version
npx tsc6 --version
npm run check
npm run check
npm run build
npm test
npm exec -- vitest run --config vitest.ui.config.ts
npm run coverage
npm run test:browser
```
Expected: Every command exits `0` with 0 errors, ≥95% server/shared and UI coverage, and clean `git status` (after removing any temporary local `./data` created in Step 4).

- [ ] **Step 6: Commit**

```bash
git add .containerignore .github/workflows/desktop-ci.yml .github/workflows/byoc-runner-ci.yml docs/live-proofs.md playwright.config.ts scripts/playwright-webserver.mjs scripts/prove-factory-managed.sh scripts/prove-team-runs.sh scripts/check-copilot-access.sh scripts/check-copilot-cloud.sh scripts/start-copilot-portal-trial.sh src/web/shell/telemetry/telemetry.e2e.test.ts
git commit -m "perf(e2e,ci): isolate Playwright webServer, run live proofs from TS source, and cache Rust CI" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

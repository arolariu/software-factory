# Architecture Rules Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every pull request checks slice boundaries, table ownership, what sits in
`src/` and forgotten promises, with no file list to keep by hand.

**Architecture:** One function in the server tests reads every import with the
TypeScript and Svelte parsers already installed and compares it with a
`fence.json` in each slice. A separate, faster test guards what may sit in `src/`,
so `.containerignore` can allow the whole folder. A linter covers what types can't.

**Tech Stack:** TypeScript, Svelte 5, Vitest, typebox, better-sqlite3, Podman,
oxlint.

**Spec:** [Architecture rules for every slice](../specs/2026-12-24-architecture-rules-design.md)

## Global Constraints

- Run everything on Node 24.22.3. Change the lock file with `npx npm@12.2.3`.
- The only new packages are `oxlint@1.98.0` and `oxlint-tsgolint@7.0.2009`, both for
  development and pinned exactly.
- The app behaves the same. Moved code keeps its names and values, and the old place
  doesn't re-export it.
- Every failure message says what to do next.
- Files stay under 1,000 lines. Limits for single files keep today's numbers.
- Repository scripts stay in Bash. Coverage stays above 95% in both suites.
- Three pull requests, in this order, each from an up-to-date `main`. The last one
  removes the spec and this plan.

## Review Focus

1. **A mistake in a fence**, such as `"export"` for `"exports"` or broken JSON. The
   check names the file and the mistake, and doesn't crash or skip it. (Task 8)
2. **A secret or database left in `src/`.** It never reaches the image, and the local
   test says to move it. (Task 1)
3. **An import that's easy to miss:** `export … from`, `import('…')` in Svelte markup
   or the type `import('…').Name`. The fences see all three. (Task 7)
4. **A new slice that only one tier has, or that nothing uses yet.** It needs a fence
   with its tag and nothing else. (Task 8)
5. **A migration that adds a table nobody claims.** The check names the table and
   asks for an owner. (Task 9)

---

## Pull request 1: `agents/container-inputs`

Start by cherry-picking `82deaae94`, the wording fix left over from #179.

### Task 1: Let the image take `src/` as one folder

**Files:**
- Create: `src/server/core/source-files.test.ts`
- Modify: `.containerignore`, `Containerfile:23`, `.gitignore`, `scripts/container-smoke.sh`
- Modify: `src/server/core/architecture-rules.test.ts:686-724` (delete that test)
- Docs: `AGENTS.md:42-44,59`, `CONTRIBUTING.md:50-51,111-116`,
  `docs/architecture/data-model.md:326-329`, ADR 0032 lines 110-113

**Interfaces:**
- Produces: `strayFiles(srcDir: string): string[]`, private to the test file.

- [x] **Step 1: Write the failing test**

```ts
const source = /\.(?:css|html|sql|svelte|ts|test\.json)$/;

it('holds only files the build uses', () => {
  expect(strayFiles(resolve(import.meta.dirname, '../..'))).toEqual([]);
});

it('names stray files and secrets', () => {
  // The tree: server/main.ts, server/schema.test.json, server/.env, server/service-account.json, web/notes.txt, web/.DS_Store
  expect(strayFiles(tree)).toEqual([
    "src/server/.env isn't a file the build uses. Delete it or move it out of src/.",
    "src/server/service-account.json isn't a file the build uses. Delete it or move it out of src/.",
    "src/web/notes.txt isn't a file the build uses. Delete it or move it out of src/.",
  ]);
});
```

- [x] **Step 2: Run it.** `npm test -- src/server/core/source-files.test.ts`.
  Expected: FAIL, `strayFiles is not defined`.
- [x] **Step 3: Implement `strayFiles`.** A file is stray if its name doesn't match
  `source`. Skip `.DS_Store`. Run the test again. Expected: PASS.
- [x] **Step 4: Replace every line in `.containerignore` that starts with `src/` or
  `!src/`** with `!src/`, and delete the equality test. The file goes from 1,413
  lines to 152. Add `**/.DS_Store`, `**/*.key`, `**/*.pem`, `**/*.p12`, `**/*.pfx`,
  `**/*.crt` and `**/*.cer` to the rules at its end, which already block `.env` files,
  databases and `.npmrc`. The architecture test's check of build inputs also covers two
  source files and these secrets.

- [x] **Step 5: Stop the image build early.** Add this above the
  `RUN --network=none npm run check …` line:

```dockerfile
# Nothing else would notice a stray file or a secret in src/. Stop at one before the slow checks.
RUN --network=none npm test -- src/server/core/source-files.test.ts
```

- [x] **Step 6: Turn the smoke script's expectation around.** Move the build into a
  function `build_image`. Plant `src/server/$token.txt` and
  `src/server/.env.$token`, and call it: it must fail, and its output must name
  `$token.txt`. Delete only that file and call it again: it must pass with the
  secret still in place, which proves the secret was left out. `cleanup` removes
  both. Drop the later checks for `/$token.txt`. Ignore both files in Git.
- [x] **Step 7: Update the docs.** The allowlist now matters only for build inputs
  outside `src/`. Remove the advice about writing `[` as `[[]`.
- [x] **Step 8: Check it for real.** `npm test -- src/server/core`, then
  `bash scripts/container-smoke.sh podman ~/.npmrc`. Expected last line:
  `podman smoke passed: …`.
- [x] **Step 9: Commit.** `build: let the container take src as one folder`

### Task 2: One table of size limits instead of the inventory

**Files:**
- Modify: `src/server/core/architecture-rules.ts` (options and the length rule)
- Modify: `src/server/core/architecture-rules.test.ts:62-76,226-251,270-685`
- Modify: `src/server/slices/{artifacts,issues,jobs,pull-requests,repositories}/routes.test.ts`

**Interfaces:**
- Produces:

```ts
export interface ScanArchitectureOptions {
  readonly rootDir: string;
  /** The most lines a file may have. A path ending in `/` covers a folder, and the longest match decides. */
  readonly limits?: Readonly<Record<string, number>>; // default: { 'src/': 1000 }
}
```

`scopedDirs` and `maxImplementationLines` go: nothing uses them after this task.

- [x] **Step 1: Write the failing test**

```ts
it('applies the most specific limit and reports one that no file needs', () => {
  // The tree: src/a/one.ts and src/a/two.ts, 4 lines each
  const limits = { 'src/': 1000, 'src/a/': 3, 'src/a/two.ts': 4, 'src/b/': 5 };
  expect(scanArchitectureViolations({ rootDir, limits })).toMatchObject([
    { rule: 'max-file-lines', file: 'src/a/one.ts', lineCount: 4 },
    { rule: 'unused-limit', file: 'src/b/' },
  ]);
});
```

- [x] **Step 2: Run it.** `npm test -- src/server/core/architecture-rules.test.ts`.
  Expected: FAIL.
- [x] **Step 3: Implement `limits`, then replace the inventory test** (lines 270-685)
  with two tests. A limit is unused when no file is at or under its path. One expects no violations in the whole tree with this table; the
  other keeps the exact folder lists for `src/shared` and `src/server`.

```ts
const limits = {
  'src/': 1000,
  'src/server/core/composition/': 650,
  'src/server/core/composition/management-runtime.ts': 600,
  'src/server/core/composition/workers.ts': 400,
  'src/server/slices/artifacts/': 750,
  'src/server/slices/jobs/scheduler/': 750,
  'src/server/slices/jobs/store/': 750,
  'src/server/slices/runs/activity/normalize.ts': 450,
  'src/server/slices/runs/module.ts': 500,
  'src/server/slices/runs/store/': 550,
  'src/shared/slices/artifacts/': 750,
  'src/web/slices/issues/IssuesPage.svelte': 500,
  'src/web/slices/jobs/JobsPage.svelte': 500,
  'src/web/slices/mcp-servers/McpServerDetail.svelte': 650,
  'src/web/slices/runs/RunDetailPage.svelte': 500,
  'src/web/slices/runs/components/RunActivityTab.svelte': 550,
  'src/web/slices/settings/SettingsPage.svelte': 500,
  'src/web/slices/skills/SkillDetail.svelte': 600,
};
```

- [x] **Step 4: Remove the architecture checks from the five route tests.** They
  repeat this one for a single slice. Keep the table check in
  `artifacts/routes.test.ts` until Task 9.
- [x] **Step 5: Run** `npm run check && npm test`. Expected: PASS.
- [x] **Step 6: Commit.** `test: keep file size limits in one table`

---

## Pull request 2: `agents/slice-fences`

### Task 3: Name two test helpers as test helpers

`repo-connectors/local-git/fixtures.ts` and `runs/fake-ports.ts` are used only by
tests, but count as production code in the coverage gate.

**Files:**
- Rename to `fixtures.test-helper.ts` and `fake-ports.test-helper.ts`
- Modify: the 41 test files that import them

- [ ] **Step 1: Rename both with `git mv` and update the imports.**
- [ ] **Step 2: Run** `npm run check && npm run coverage:server`. Expected: PASS, with
  every number at 95% or more.
- [ ] **Step 3: Commit.** `test: name two test helpers as test helpers`

### Task 4: Move the four pieces that close a cycle

| What | From | To |
|---|---|---|
| `TriageStepperBar.svelte` | `src/web/slices/overview/` | `src/web/slices/runs/components/` |
| `HOUR_MS`, `DAY_MS`, `AnalyticsTimeWindow`, `AnalyticsTimeRange`, `ANALYTICS_TIME_WINDOWS`, `ANALYTICS_TIME_WINDOW_IDS`, `ANALYTICS_TIME_WINDOW_SPECS` | `src/shared/slices/insights/constants.ts` | new `src/shared/core/time-windows.ts` |
| `ATTACHMENT_MAX_COUNT` | `src/shared/slices/artifacts/constants.ts` | `src/shared/core/constants.ts` |
| `RUN_WORK_MODES` | `src/shared/slices/runs/constants.ts` | `src/shared/core/constants.ts` |

- [ ] **Step 1: Make each move and point every importer at the new place.** The type
  checker finds the ones you miss.
- [ ] **Step 2: Run** `npm run check && npm test`, then
  `npm exec -- vitest run --config vitest.ui.config.ts`. Expected: PASS.
- [ ] **Step 3: Commit.** `refactor: move shared pieces out of the slices they tie together`

### Task 5: Let runs say what they need from Classic Git

**Files:**
- Create: `src/server/slices/runs/local-git-port.ts`
- Modify: `src/server/slices/runs/{access,local-checkpoint,local-recovery,module}.ts`

**Interfaces:**
- Produces: `LocalGitPort`, in place of `LocalGitConnector` in those four files.
  Nothing changes in `repo-connectors`. The compiler checks that the connector fits
  where `portal.ts` hands it to runs. I tried this: it type-checks, and a wrong
  signature fails there.

```ts
/** The Classic Git repository a run is bound to, once the connector has checked it. */
export interface LocalGitBinding {
  readonly repositoryId: string;
  readonly generation: number;
  readonly targetBranch: string;
}

/** The run records kept on the repository's factory branch. */
export interface LocalGitCheckpoints {
  write(run: RunRecord, build: (source: { issueRevision: number; baseSha: string }) => {
    summary: LocalCheckpoint; history: LocalEntry[];
  }): Promise<string>;
  read(runId: string): Promise<LocalRunArchive>;
  hadPullMarker(head: string, pull: LocalPull, tag: string): Promise<boolean>;
  claim(runId: string, expectedHead: string, bytes: Buffer, targetSha: string, runRef: string,
    runSha: string | null): Promise<{ commitSha: string; blobSha: string }>;
}

/** What runs need from Classic Git. The repo-connectors slice provides it. */
export interface LocalGitPort {
  resolve(connectionId: string, requester: Requester): Extract<RunConnection, { provider: 'local_git' }> | undefined;
  verify(connectionId: string, requester: Requester): Promise<LocalGitBinding>;
  requireBinding(connectionId: string, requester: Requester): LocalGitBinding;
  checkpoints(binding: LocalGitBinding): LocalGitCheckpoints;
  runHost(requester: Requester, connectionId: string, run?: RunRecord): Promise<{
    host: GitHubPort & PullRequestHostPort; transport: LocalGitTransport | null;
  }>;
  bindRunHistory(handler: {
    atomic<T>(work: () => T): T;
    hydrate(owner: Requester, connectionId: string, archive: LocalRunArchive): void;
  }): void;
}
```

- [ ] **Step 1: Add the file and switch the four imports.**
- [ ] **Step 2: Run** `npm run check && npm test -- src/server/slices/runs src/server/core/composition`.
  Expected: PASS.
- [ ] **Step 3: Commit.** `refactor: let runs say what they need from Classic Git`

### Task 6: Move the desktop entry point next to the assembling code

**Files:**
- Move: `src/server/slices/settings/desktop-sidecar.ts` and its test to
  `src/server/core/composition/`
- Modify: `tsconfig.build.json:11`, `Containerfile:24`,
  `scripts/package-desktop-sidecar.sh:283`,
  `src-tauri/supervisor/src/platform/mod.rs:38-44`,
  `src-tauri/supervisor/src/tests.rs:239-246`
- Modify: `src/server/core/architecture-rules.ts` (drop its exemption, and the test for it)
- Docs: ADR 0031 lines 24 and 39, `docs/architecture/threat-model.md:235`

- [ ] **Step 1: Change the path in the Rust test first** to
  `dist/server/core/composition/desktop-sidecar.js`, then run
  `cargo +1.95.0 test --locked --manifest-path src-tauri/Cargo.toml -p factory-desktop-supervisor`.
  Expected: FAIL.
- [ ] **Step 2: Move the files and change the other paths.** Run it again. Expected:
  PASS.
- [ ] **Step 3: Run** `npm run check && npm run build`. Expected: the file is in
  `dist/server/core/composition/`, and no longer in `dist/server/slices/settings/`.
- [ ] **Step 4: Run** `npm run desktop:smoke -- x86_64-pc-windows-msvc` **on Windows.**
  Expected: PASS. No pull request check covers this.
- [ ] **Step 5: Commit.** `refactor: move the desktop entry point next to the assembling code`

### Task 7: Read imports with the parsers already installed

**Files:**
- Create: `src/server/core/architecture-imports.ts` and its test
- Modify: `src/server/core/architecture-rules.ts` (use it, and delete the hand-written
  comment and string masking)

**Interfaces:**
- Produces:

```ts
export interface SourceImport { readonly specifier: string; readonly typeOnly: boolean }
export function readImports(fileName: string, text: string): SourceImport[];
```

- [ ] **Step 1: Write the failing test**, as one table of source text and expected
  result:

| Source | Expected |
|---|---|
| `import a from './a.js'`, `import './a.js'`, `export * from './a.js'`, `export { a } from './a.js'`, `await import('./a.js')` | `./a.js`, a value |
| `import type { A } from './a.js'`, `import { type A } from './a.js'`, `export type { A } from './a.js'`, `let a: import('./a.js').A` | `./a.js`, a type |
| `import a, { type B } from './a.js'` | `./a.js`, a value |
| The same text in a comment, a string or a template | nothing |
| Svelte: `<script module>`, `<script lang="ts">` and `{#await import('./A.svelte')}` | one import each |
| Svelte: a script inside `<!-- -->` | nothing |

- [ ] **Step 2: Run it.** `npm test -- src/server/core/architecture-imports.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement `readImports`.** Walk `ts.createSourceFile`. For Svelte,
  call `parse(text, { modern: true })` from `svelte/compiler`, do the same for the
  text of both scripts, and look for `ImportExpression` in `fragment`.
- [ ] **Step 4: Use it in the scanner. Run** `npm test -- src/server/core`. Expected:
  PASS, with the existing rule tests unchanged.
- [ ] **Step 5: Commit.** `refactor: read imports with the real parsers`

### Task 8: Fences for every slice

**Files:**
- Create: `fence.json` in each of the 41 slice folders and in
  `src/server/slices/runs/proofs/`
- Modify: `src/server/core/architecture-rules.ts` and its test
- Docs: ADR 0032 (rules 6, 10 and 15, and the options), `GLOSSARY.md` (Fence),
  `CONTRIBUTING.md:43-46`, `docs/architecture/README.md:626-628`

**Interfaces:**
- Consumes: `readImports` from Task 7 and `limits` from Task 2.
- Produces: the fence format, and these rules:

```ts
interface Fence {
  tags: [string];                                    // 'server/artifacts'
  exports?: (string | { modules: string | string[]; accessibleTo: string | string[] })[];
  imports?: string[];                                // tags in the same tier
  tables?: string[];                                 // server only, Task 9
}
```

`exports` holds paths inside the slice without `.ts`. Svelte files keep `.svelte`.
Unknown fields fail.

| Rule | Message |
|---|---|
| `missing-fence` | `src/web/slices/x has no fence.json. Add one with "tags": ["web/x"].` |
| `invalid-fence` | `src/web/slices/x/fence.json isn't valid: <where and why>.` |
| `private-file` | The two-line message in the spec |
| `assembly-only` | `… uses runs/routes, which is only for the code that assembles the app.` |
| `undeclared-slice` | `… uses runs/module, but skills doesn't list "server/runs". If it should, add it to "imports" in src/server/slices/skills/fence.json.` |
| `slice-cycle` | `Slices use each other in a circle: runs → overview → runs. Move what they share into one of them, or into core.` |
| `unused-entry` | `src/web/slices/x/fence.json lists "y", which nothing uses. Remove it.` |
| `server-public-file` | `… offers "store" to other slices. A server slice offers only "module" and "types".` |
| `shared-imports-app` | `… is shared code, so it can't use the server or the portal.` |

Three rules the spec leaves open:

- Assembling code has two tags. `server/composition` is `src/server/main.ts` and
  `src/server/core/composition/`. `web/composition` is `src/web/routes/` and
  `src/web/shell/AppShell.svelte`.
- A folder with its own fence may use any file of the slice around it.
  `runs/proofs/` does.
- Files used only by tests don't belong in `exports`, because tests are exempt.

This is what each slice may use, from today's imports after Tasks 4 to 6. Slices
that use no other are left out:

| Tier | Slice → slices it may use |
|---|---|
| Shared | agents → skills · artifacts → issues · insights → repo-connectors, repositories, runs · issues → identity, repo-connectors · jobs → artifacts · mcp-servers → skills · plugins → mcp-servers, skills · pull-requests → identity, repo-connectors · repo-connectors → identity · repositories → artifacts, identity, repo-connectors · runs → repo-connectors, repositories |
| Server | agents → settings, skills · artifacts → identity, settings · insights → runs · issues → artifacts, repo-connectors, repositories, runs · jobs → artifacts, repositories, runs · mcp-servers → settings · plugins → mcp-servers, settings, skills · repo-connectors → artifacts, identity, repositories, runs, settings · repositories → artifacts, identity · runs → agents, artifacts, repositories, settings · runs/proofs → identity · settings → identity · skills → settings |
| Portal | agents → skills · insights → runs · issues → runs · overview → insights, runs · plugins → mcp-servers · pull-requests → runs · settings → repo-connectors, runs |

- [ ] **Step 1: Write a failing test for each rule** on a small tree, expecting the
  file, the rule and the exact message. Include a fence with `"export"`, one with
  broken JSON, a slice with only a tag, and a nested folder that uses its own slice.
  Include two things that must pass: the server and the portal using a shared file
  that no fence mentions. Keep today's tests for barrels, tiers, `core` and `shell`.
- [ ] **Step 2: Run** `npm test -- src/server/core/architecture-rules.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement the rules.** Check the format with typebox. Find cycles in
  the `imports` lists. Delete the exemptions for standalone tools.
- [ ] **Step 4: Write the 42 fences** with a throwaway script that reads today's
  imports. Compare its `imports` with the table above, and don't commit the script.
- [ ] **Step 5: Run it again.** Expected: PASS, in under 15 seconds.
- [ ] **Step 6: Break it on purpose.** Import `../runs/model.js` in `JobsPage.svelte`
  and check that the message matches the spec. Undo it.
- [ ] **Step 7: Update the docs.** ADR 0032 keeps the comparison of the three tools,
  because the spec goes away.
- [ ] **Step 8: Commit.** `test: check slice boundaries in every tier`

### Task 9: One owner for every table

**Files:**
- Modify: `src/server/core/architecture-rules.ts` and its test, the 12 server fences
  that own tables, `src/server/slices/artifacts/routes.test.ts` (delete its check)
- Docs: ADR 0032 rule 11, `docs/architecture/data-model.md`

**Interfaces:**
- Produces: `ScanArchitectureOptions.tables?: { names: readonly string[]; sharedReads: Readonly<Record<string, readonly string[]>> }`

| Rule | Message |
|---|---|
| `unowned-table` | `No slice owns the table "x". Add it to "tables" in the fence of the slice that writes it.` |
| `shared-table` | `The table "x" is in two fences: server/a and server/b. Keep it in one.` |
| `foreign-table` | `… uses the table "x", which server/a owns. Ask that slice through its module.` |
| `unused-shared-read` | `server/b no longer reads "x". Remove it from the list of shared reads.` |

A table used by one slice belongs to it. `repo_snapshots`, which nothing uses, goes
to `repositories`. These eleven have outside readers, and the list allows only
reads:

| Table | Owner | Also read by |
|---|---|---|
| `artifact_branches` | artifacts | repo-connectors, repositories |
| `delegated_grants` | identity | settings, `workers.ts`, `telemetry/routes.ts` |
| `identities` | identity | repo-connectors, settings, `workers.ts`, `telemetry/routes.ts` |
| `management_flows` | settings | identity |
| `management_owner` | settings | identity, repo-connectors, `workers.ts`, `telemetry/routes.ts` |
| `mcp_server_secrets` | mcp-servers | identity |
| `portal_sessions` | identity | artifacts |
| `repo_connections` | identity | artifacts, jobs, repo-connectors |
| `repositories` | identity | repo-connectors, runs |
| `repository_rows` | repositories | artifacts |
| `users` | identity | settings, `workers.ts` |

- [ ] **Step 1: Write a failing test for each rule.** Include an outside `DELETE FROM`
  on a table whose reads are allowed: it must fail.
- [ ] **Step 2: Run it.** Expected: FAIL.
- [ ] **Step 3: Implement it.** Read the table names from a migrated database in the
  test. In string and template literals, `INTO`, `UPDATE` and `DELETE FROM` before a
  known table are writes; `FROM` and `JOIN` are reads. Skip tests and
  `core/persistence/migrations.ts`.
- [ ] **Step 4: Run** `npm run check && npm run coverage:server`. Expected: PASS.
- [ ] **Step 5: Commit.** `test: give every table one owner`

---

## Pull request 3: `agents/lint`

### Task 10: A linter for production code

**Files:**
- Create: `.oxlintrc.json`
- Modify: `package.json`, `package-lock.json`, `.containerignore` (allow the config)
- Modify: the files with findings
- Docs: `CONTRIBUTING.md` (the check table)

- [ ] **Step 1: Install.**
  `npx npm@12.2.3 install --save-dev --save-exact oxlint@1.98.0 oxlint-tsgolint@7.0.2009`.
  Check that the lock file has entries for Linux, macOS and Windows.
- [ ] **Step 2: Add the config and the command.**

```json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "plugins": ["typescript", "unicorn", "oxc", "import", "promise"],
  "categories": { "correctness": "error" },
  "options": { "typeAware": true, "reportUnusedDisableDirectives": "error" },
  "rules": {
    "typescript/no-floating-promises": "error",
    "typescript/no-misused-promises": ["error", { "checksVoidReturn": { "properties": false } }],
    "typescript/await-thenable": "error",
    "typescript/switch-exhaustiveness-check": ["error", { "considerDefaultExhaustiveForUnions": true }],
    "typescript/no-explicit-any": "error",
    "typescript/unbound-method": "off",
    "no-control-regex": "off",
    "unicorn/no-useless-spread": "off"
  },
  "ignorePatterns": ["**/*.test.ts", "**/*.test-helper.ts", "**/*.test-helper.svelte"]
}
```

  `lint` runs `svelte-kit sync`, then these two through `scripts/run-parallel.mjs`:
  `oxlint --tsconfig tsconfig.server.json src/server src/shared` and
  `oxlint --tsconfig tsconfig.json src/web`. `check` ends with `&& npm run lint`.

  `no-useless-spread` is off because 10 of its 12 findings are copies that protect a
  loop whose callbacks change the collection.
- [ ] **Step 3: Run** `npm run lint`. Expected: FAIL with 44 findings, 33 on the
  server and 11 in the portal.
- [ ] **Step 4: Fix each one without changing what the code does.** Where the code is
  right, suppress that one line and say why:
  `// oxlint-disable-next-line <rule> -- <reason>`. Two need care:
  - `main.ts:373,385`: register one wrapper for both signals, so that `process.off`
    still removes it.
  - The two missing `switch` cases: list the states and do nothing for them.
- [ ] **Step 5: Run** `npm run check && npm run coverage`. Expected: PASS.
- [ ] **Step 6: Break it on purpose.** Drop an `await` in `src/server/main.ts`.
  `npm run check` must fail and name the line. Undo it.
- [ ] **Step 7: Commit.** `build: lint for forgotten promises and likely mistakes`

### Task 11: The promise rules in tests

**Files:**
- Modify: `.oxlintrc.json` and the test files with findings

- [ ] **Step 1: Replace `ignorePatterns` with an override** for the same three
  patterns. It turns off every rule that fires in tests, apart from the three promise
  rules. Run `npm run lint`. Expected: FAIL with 40 findings, 6 on the server and 34
  in the portal.
- [ ] **Step 2: Add the missing `await` or `void`.** Look at each one: a forgotten
  `await` can hide a test that never checked anything. Mention any you find in the
  pull request.
- [ ] **Step 3: Remove the spec and this plan**, and their link in `docs/README.md`.
  Check that ADR 0032 and `CONTRIBUTING.md` hold what's still needed.
- [ ] **Step 4: Run** `npm run check && npm run coverage && npm run build && npm run test:browser`.
  Expected: PASS.
- [ ] **Step 5: Commit.** `test: await every promise`

---

## Before each merge

- All pull request checks pass, and the branch is up to date with `main`.
- **Pull request 1:** the smoke script passed on Windows.
- **Pull request 2:** the desktop smoke and the Rust tests passed on Windows. After
  the merge, watch the Desktop workflow on `main`.
- **Pull request 3:** the smoke script passed again, because the image now runs the
  linter.

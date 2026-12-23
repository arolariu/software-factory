# Type Consolidation (PR 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give each TypeScript concept one definition, one name and one home, and make `npm test` stop new duplicates.

**Architecture:** Add a compiler-based check first, with today's failures as a shrinking baseline. Then merge shared vocabulary, merge duplicates slice by slice, and make single-file types private. Remove the baseline at the end.

**Tech Stack:** Node 24, TypeScript 6 compiler API (already installed), TypeBox, Svelte 5, Vitest.

**Spec:** [Type consolidation design](../specs/2026-12-22-type-consolidation-design.md). This plan covers PR 1 only. Stored JSON is PR 2 and gets its own plan.

## Global Constraints

- Base: `main` at `5b2e4c2be`, after PR #177 and #178. Names below were checked there on 2026-12-23; the check's own output is the current list.
- No change to API responses, artifact files, database schema or anything the owner sees.
- No new dependency. No runtime schema for an internal type.
- Non-test source files stay at or below 1,000 lines (`architecture-rules.ts`).
- Do not rename a clear, unique type. Do not refactor functions while moving types.
- `shell/` may import only types from `shared/slices/`; `server/core/` outside `composition/` may not import slices at all.
- Every added, moved or deleted file needs its `.containerignore` line updated.
- Server and UI coverage each stay at or above **95%** on all four metrics.
- `$ui` means `npm exec -- vitest run --config vitest.ui.config.ts`.
- End commit messages with `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

**Proof for type-only steps.** Build before and after, then compare. Expected: no output.

```bash
npm exec -- tsc -p tsconfig.build.json --removeComments --outDir "$proof_dir/before"   # before the change
npm exec -- tsc -p tsconfig.build.json --removeComments --outDir "$proof_dir/after"    # after the change
git diff --no-index --stat "$proof_dir/before" "$proof_dir/after"
```

`import { type X } from './x.js'` still leaves an empty runtime import. Use `import type { X }`.

## Review Focus

1. **A type used only in a `.svelte` file**, including inside a generic, must not be reported as unused. (Task 1)
2. **A schema constant and its type that share a name**, such as `SkillRow`, are one concept and must not be reported as duplicates. (Task 1)
3. **A type a session adds to get past the check**, by renaming a copy, must still fail on shape. (Task 1)
4. **An exception whose reason no longer applies** must fail, so the list cannot only grow. (Task 1)
5. **A merged value list with a different order or an extra value** would change validation or menus without a compile error. (Task 2)

---

### Task 1: Add the type check

**Files:**
- Create: `src/server/core/type-rules.ts`, `src/server/core/type-rules.test.ts`, `src/server/core/type-rules.exceptions.ts`, `src/server/core/type-rules.baseline.test.json`

**Interfaces:**
- Produces:

```ts
export type TypeRuleId = 'duplicate-name' | 'duplicate-shape' | 'unused-export' | 'renamed-type' | 'unchecked-json';
export interface TypeViolation {
  readonly rule: TypeRuleId;
  /** Stable across line changes: type names or `file#function`, sorted and joined with ` = `. */
  readonly subject: string;
  readonly locations: readonly string[];
  readonly message: string;
}
export interface TypeRuleException { readonly rule: TypeRuleId; readonly subject: string; readonly reason: string }
export function scanTypeViolations(options: { rootDir: string; exceptions?: readonly TypeRuleException[] }): TypeViolation[];
```

- [ ] **Step 1:** Write tests on small temporary source trees, following `architecture-rules.test.ts`. Each row is one test:

| Source | Expected |
|---|---|
| Two files export `Thing` | `duplicate-name`, both locations |
| Two files have a private `Row` | nothing |
| One file exports constant `Thing` and `type Thing = Static<typeof Thing>` | nothing |
| Exported `A` and `B`, same three fields, one `readonly` | `duplicate-shape` |
| Same, but one field optional in only one type | nothing |
| Same shape, both derived from schemas | nothing |
| Same shape, a field is a function | nothing |
| Exported type used only in a `.svelte` generic, or only in a test | nothing |
| Exported type used only in its own file | `unused-export` |
| `export type B = A` | `renamed-type` |
| `JSON.parse(x) as T`, `const v: T = JSON.parse(x)`, `JSON.parse(x).length`, `return JSON.parse(x)` from a typed function | `unchecked-json` each |
| `JSON.parse(x) as unknown`, `const v: unknown = JSON.parse(x)`, or any of these under `src/web` | nothing |
| An exception that matches nothing | a violation whose message says to delete it |

- [ ] **Step 2:** Run `npm test -- type-rules.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement with one `ts.createProgram` over production `.ts` files under `src/`, using `tsconfig.server.json` plus the DOM libraries. Compare shapes only between types with the same field names, using `checker.isTypeAssignableTo` in both directions. Find Svelte and test uses by matching the name as a whole word in the file text. Messages name the fix, for example: "Use `FindingDto` from src/shared/slices/runs/schemas.ts, or add an exception with a reason."
- [ ] **Step 4:** Add a repository test. Violations must equal the baseline exactly, so a fixed problem must also be removed from it. Write the baseline from the current output, sorted. Give this test a 120-second timeout, because `npm run coverage` and CI are slower.
- [ ] **Step 5:** Run `npm test -- type-rules.test.ts architecture-rules.test.ts`. Expected: PASS, with the repository test under 20 seconds.
- [ ] **Step 6:** Commit: `test: check for duplicate, unused and unchecked types`

### Task 2: Share the fixed value lists

**Files:**
- Modify: `src/shared/slices/runs/constants.ts`, `src/shared/slices/jobs/constants.ts`, `src/server/slices/runs/{types,capabilities}.ts`, `runs/activity/types.ts`, `factory-managed/factory-tools.ts`, `src/server/slices/jobs/types.ts`, `src/web/slices/{runs,settings}/types.ts`, `src/web/slices/jobs/{model,constants}.ts`, `src/web/shell/ui/preferences.svelte.ts`
- Test: a temporary test in `src/server/slices/runs/activity/`, which may import both lists

**Interfaces:**
- Produces in shared `runs/constants.ts`: `MODEL_ROLES = ['planner', 'implementer', 'reviewer', 'merger'] as const`; types `ModelRole`, `MergeMethod`, `ActivityCategory`, `ActivityStatus`, `RuntimeSource`, `ActivityLevelName`
- Produces in shared `jobs/constants.ts`: types `JobRuntime`, `JobStatus`, `ReasoningEffort`, `OutputPolicy`, `ExecutionOutcome`, each derived from its existing list

- [ ] **Step 1:** Before deleting a second list, add a temporary test that it equals the shared one with `toEqual`, including order: `ACTIVITY_LEVEL_NAMES`, `ACTIVITY_CATEGORIES`, `ACTIVITY_STATUSES` and `RUNTIME_SOURCES` against `RUN_ACTIVITY_LEVELS`, `RUN_ACTIVITY_CATEGORIES`, `RUN_ACTIVITY_STATUSES` and `RUN_ACTIVITY_RUNTIME_SOURCES`. All four matched on 2026-12-22. Run it. If a list differs, stop and report it: that is an existing bug, not a duplicate.
- [ ] **Step 2:** Derive the types from the shared lists. Delete `FactoryToolRole`, `PhaseTab`, `MergeMethodPref` and the server and web copies of the names above. Delete the temporary test with the second lists.
- [ ] **Step 3:** Update imports, using `import type` in the shell. Remove the fixed entries from the baseline.
- [ ] **Step 4:** Run `npm run check`, `npm test`, `$ui`. Expected: PASS.
- [ ] **Step 5:** Commit: `refactor: define shared run and job values once`

### Task 3: Merge run, issue, insight and identity types

**Files:** the files in the table, their importers, and the baseline

| Today | Keep |
|---|---|
| `ControlRoomRun`, `PendingItem`, `RunStage` (server and web) | `ControlRoomRunDto`, `PendingItemDto`, `RunStageDto` in shared `runs/schemas.ts` |
| `TimeRange` (server and web) | `AnalyticsTimeRange` |
| `RunDefaults` (server and web), and web `RunDetail`, `RunsOverview` | The `…Dto` each one renames |
| `Watched` (both runtimes) | One `Watched` in server `runs/types.ts` |
| `WorkspaceSnapshot` (planning and pieces) | One, in `factory-managed/workspace/workspace.ts` |
| `RawSdkEvent`, `LocalSdkEvent` | `RawSdkEvent` |
| `RuntimeOptions`, `LocalSdkClientOptions` | `RuntimeOptions` in `core/copilot/runtime.ts` |
| `MergeRunInput` | `MergeRunDto` |
| `IssueRow` (server and web) | `IssueRowDto` |
| `InsightsRun` (server) | Rename to `AttributedRun`; it is a different concept |
| `InsightsRun` (web) | One `InsightsRunDto` in shared `insights/schemas.ts`, replacing `InsightsRunItemDto` |
| `CatalogModel` (web) | `CatalogModelDto` beside `CopilotCatalogDto`; the server's `CatalogModel` stays |
| `Connection` (web, two files) | The existing `ConnectionItemDto`; the server's row stays `Connection` |
| `Pending` (server identity) | Rename to `PendingAuthorization`; the web's `Pending<T>` stays |
| `ArtifactRepositoryAccess` | `RepositoryAccess` in `repositories/types.ts` |
| `JobBranchSyncRecord`, `SetJobBranchSyncInput` | `JobBranchSyncRecord` |
| `BuildMetadata` | `BuildDto` |

- [ ] **Step 1:** Work one slice at a time. Take the "before" build, make the change, remove the fixed baseline entries.
- [ ] **Step 2:** After each slice, run `npm run check`, `npm test -- type-rules.test.ts architecture-rules.test.ts slices/<slice>` and `$ui src/web/slices/<slice>`. Expected: PASS, and the compiled JavaScript comparison prints nothing.
- [ ] **Step 3:** Commit per slice: `refactor(<slice>): use one definition per type`

### Task 4: Merge customization types

**Files:**
- Create: `src/server/core/customization.ts`, `src/server/core/copilot/generation.ts`
- Modify: `store.ts`, `format.ts` and `generation.ts` in server `agents`, `skills`, `mcp-servers` and `plugins`; `mcp-servers/tool-definitions.ts`; `jobs/types.ts`; `src/shared/slices/agents/format.ts`

**Interfaces:**
- Produces in `customization.ts`: `CustomizationOrigin = 'builtin' | 'owner'`, `CustomizationAuthor = 'owner' | 'release'`, `FileEncoding = 'text' | 'base64'`, `RevisionProvenance { author; sourceRelease: string | null; note: string | null; at: number }`, and `CustomizationStoreDeps`, the shape now repeated by the MCP server, plugin and skill stores
- Produces in `generation.ts`: `GenerationEvent`, `GenerationClient`, `MarkdownGenerator`, `DenyPermission`

- [ ] **Step 1:** Replace `Origin`, `Author`, `Encoding`, `Provenance`, `Deny` and the three identical store dependency types. Agents use `RevisionProvenance & { gitBranch: string; gitPath: string; gitCommitSha: string | null }`. MCP servers keep only `'owner'` through `Extract<CustomizationOrigin, 'owner'>`.
- [ ] **Step 2:** Replace `AgentGenerationClient`/`SkillGenerationClient` and `AgentGenerator`/`SkillGenerator` with the shared types, and `CopilotAgentGenerationEvent`/`CopilotSkillGenerationEvent` with `GenerationEvent`. Drafting, brainstorming, jobs and runs keep their own clients unless the check reports the same shape.
- [ ] **Step 3:** Use `DeclaredToolDto`, `ToolDto` and the shared `SkillFrontmatter`. In `agents/format.ts`, import `AgentPhase` and `AgentFrontmatter` as types from `schemas.ts`.
- [ ] **Step 4:** Run the Task 3 checks for these four slices, `jobs` and `core`. Expected: PASS, and the JavaScript comparison shows no difference apart from the two new files, if emitted.
- [ ] **Step 5:** Commit: `refactor(customizations): share provenance and generation types`

### Task 5: Make single-file types private

**Files:** every file listed under `unused-export` in the baseline

- [ ] **Step 1:** For each entry, remove `export` if its own file uses the type; otherwise delete the type. If the compiler then reports it unused, delete it. Do not add a use to keep an export.
- [ ] **Step 2:** Types used only by tests may stay exported. They are not reported.
- [ ] **Step 3:** After each slice, run the Task 3 checks. Expected: PASS, and no difference in compiled JavaScript.
- [ ] **Step 4:** Commit per slice: `refactor(<slice>): keep local types private`

### Task 6: Finish the rules

**Files:** `type-rules.exceptions.ts`, `type-rules.baseline.test.json`, `type-rules.test.ts`

- [ ] **Step 1:** Fix what remains in the first four rules using the design's table of homes. Add an exception only when two types match by chance but mean different things. The expected one is `CreatePublishedDraftIssueInput = DraftedIssueDto`: "One is a request to create an issue; the other is a generated draft." If there are more than 10, stop and show the owner the list.
- [ ] **Step 2:** The baseline must now contain only `unchecked-json` entries. Add a test for that, so no other rule can be added back.
- [ ] **Step 3:** Run `npm test -- type-rules.test.ts`. Expected: PASS.
- [ ] **Step 4:** Commit: `test: enforce one definition per type`

### Task 7: Document, verify and open the PR

**Files:** `docs/adr/0032-…md` and `0002-…md` (`## Amendments` only), `docs/adr/README.md`, `AGENTS.md`, `CONTRIBUTING.md`, `docs/architecture/README.md`

- [ ] **Step 1:** Add dated amendments. ADR 0032: the table of homes and the five rules. ADR 0002: wire types now live in `src/shared/slices/*/schemas.ts`. Leave Decision text unchanged.
- [ ] **Step 2:** Add one invariant to `AGENTS.md`: "Search for an existing type before adding one. Use the `…Dto` for API data, keep single-file types private, and add an exception only with a reason." Put the table of homes in `CONTRIBUTING.md` and link to it.
- [ ] **Step 3:** Retire this plan, as `docs/README.md` asks. Keep the design for PR 2, and mark its PR 1 part as done.
- [ ] **Step 4:** Compare the bytes from `getBranchMetadataSchemaArtifacts()` on `main` and on this branch. Expected: identical.
- [ ] **Step 5:** Run `npm run check`, `npm run coverage`, `npm run build` and `npm run test:browser`. Expected: PASS. Deleting types does not affect coverage, but the new check's own branches need tests.
- [ ] **Step 6:** Open the PR with the repository template. Include the counts before and after for each rule, the exceptions and their reasons, the JavaScript comparison, and the time added to `npm test`. Do not merge without the owner.

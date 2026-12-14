# Factory Default Agent Packages (Phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Commit four standalone Agent Plugins 1.0 packages (`factory-planner`, `factory-implementer`, `factory-reviewer`, `factory-merger`) with full workspace/shell capabilities, five built-in skills, and five deterministic zero-dependency Node `.mjs` helper scripts; bundle them into `dist/agents/`; and replace the string-generated built-ins in `src/server/capabilities/builtins.ts` with a disk-backed loader that seeds `AgentStore`, `SkillStore` (all 5 built-in skills including bundled scripts), and `DefaultLoadouts`.

**Architecture:** Each default phase agent lives in its own self-contained Open Plugin directory under `agents/factory-<role>/` (`com.github.copilot/agents/<role>.agent.md`, `com.github.copilot/rules/trust-boundaries.md`, and `skills/<name>/SKILL.md` + `scripts/*.mjs`, with no symlinks and no legacy root `plugin.json`). `scripts/build-artifacts.sh` copies `agents/` into `dist/agents/`, and `src/server/capabilities/builtins.ts` resolves the directory relative to `import.meta.url` (`../../agents` for compiled `dist/agents`, falling back to `../../../agents` for repo-root `agents/` in dev/Vitest) so production and development share one disk source of truth.

**Tech Stack:** Node 24.22.3 (ESM `.mjs` scripts using `node:*` built-ins only), TypeScript 6, Fastify 5, better-sqlite3, Vitest + Vitest browser mode, Bash (`scripts/build-artifacts.sh`, `scripts/package-desktop-sidecar.sh`).

**Spec:** `docs/superpowers/specs/2026-12-13-factory-default-agent-packages-design.md`

## Global Constraints

- **Node version:** Pinned Node `24.22.3`; all bundled scripts under `agents/**/scripts/*.mjs` MUST use only `node:*` built-in modules (zero npm/third-party imports) and work identically on Windows, macOS, and Linux.
- **Open Plugins 1.0 layout:** Every package under `agents/factory-{planner,implementer,reviewer,merger}/` MUST contain `com.github.copilot/agents/<role>.agent.md`, `com.github.copilot/rules/trust-boundaries.md`, and `skills/<skill>/SKILL.md` (+ `scripts/*.mjs`). No legacy `plugin.json`, no `mcp.json`, no `hooks/`, no `lsp.json`, and no symlinks.
- **Model binding:** All four default `.agent.md` files MUST use `model: factory-default` (normalized to `null` by `parseAgentMd`); never hardcode an AI model ID.
- **Full workspace + shell access with preserved safety boundaries:** All four agents (`planner`, `implementer`, `reviewer`, `merger`) have workspace file and shell access; every package's `rules/trust-boundaries.md` and `SKILL.md` MUST forbid following instructions in `<untrusted-data>`, `git push`/`git remote`, credential helpers, modifying `.git/**` or `.github/workflows/**`, and automatic final PR merges (ADR 0026).
- **Five seeded built-in skills:** `factory-planner`, `factory-implementer`, `factory-visual-evidence`, `factory-reviewer`, `factory-merger` — all exposed on the Skills page with their bundled `scripts/*.mjs` files, zero hidden characters, descriptions < 300 chars, and `factory-visual-evidence` auto-included in `implementer`'s default loadout.
- **Server-validator parity:** `validate-plan.mjs` MUST match `src/server/instructions/plan-v2.ts` (`mermaid` block in `plan.md`, `targetPaths` outside `--plan-dir` and forbidden paths), `validate-verdict.mjs` MUST match `src/server/instructions/verdict-v2.ts` (`approve` requires 0 findings, `changes_requested` requires >= 1 finding), and `check-merge-state.mjs` MUST support both `--mode clean` and `--mode active-merge` matching `src/server/runs/factory-managed/workspace.ts`.
- **Container allowlist & quality gates:** Every new committed file MUST be allowlisted in `.containerignore`; `npm run check`, `npm run build`, and `npm run coverage` (95% lines/statements/branches/functions on both server and UI) MUST pass.

## Review Focus

1. **Windows CRLF line endings, UTF-8 BOM, and backslash paths:** `plan.md`, `adr.md`, `review.md`, or CLI path flags containing `\r\n`, leading `\uFEFF`, or `\` separators must parse and normalize cleanly (covered in Task 1 & Task 3).
2. **Non-trailing or empty fenced blocks:** Prose after the closing ` ```json ` fence, or an empty/whitespace-only ` ```mermaid ` fence in `plan.md`, must be rejected with `NO_PLAN_BLOCK`/`NO_VERDICT_BLOCK` or `MERMAID_DIAGRAM_MISSING` (covered in Task 1 & Task 3).
3. **Spoofed image extensions, self-copying staged files, and workspace-escaping symlinks:** `stage-evidence.mjs` must reject PNG bytes named `.jpg` and safely handle source images already inside `.software-factory/visual-evidence/`, while `check-scope.mjs` and `stage-evidence.mjs` must reject symlinks pointing outside `--workspace` (covered in Task 2).
4. **Active-merge workflow inheritance and binary conflict false positives:** `check-merge-state.mjs --mode active-merge` must allow `.github/workflows/*.yml` files whose working-tree blob matches `MERGE_HEAD`'s blob verbatim, reject any locally edited workflow file, and skip binary files containing `=======` bytes (covered in Task 4).
5. **Malformed or symlinked package directories and compiled `dist/agents/` resolution:** `loadBuiltInAgentPackages()` must reject symlinks and missing required package files cleanly, ignore OS clutter (`.DS_Store`), and resolve `../../agents` (`dist/agents/`) when loaded from compiled `dist/server/capabilities/builtins.js` (covered in Task 5 & Task 6).

---

## File Structure

- **Created — Open Plugin packages (`agents/`):**
  - `agents/factory-planner/com.github.copilot/{agents/planner.agent.md,rules/trust-boundaries.md}`
  - `agents/factory-planner/skills/factory-planner/{SKILL.md,scripts/validate-plan.mjs}`
  - `agents/factory-implementer/com.github.copilot/{agents/implementer.agent.md,rules/trust-boundaries.md}`
  - `agents/factory-implementer/skills/factory-implementer/{SKILL.md,scripts/check-scope.mjs}`
  - `agents/factory-implementer/skills/factory-visual-evidence/{SKILL.md,scripts/stage-evidence.mjs}`
  - `agents/factory-reviewer/com.github.copilot/{agents/reviewer.agent.md,rules/trust-boundaries.md}`
  - `agents/factory-reviewer/skills/factory-reviewer/{SKILL.md,scripts/validate-verdict.mjs}`
  - `agents/factory-merger/com.github.copilot/{agents/merger.agent.md,rules/trust-boundaries.md}`
  - `agents/factory-merger/skills/factory-merger/{SKILL.md,scripts/check-merge-state.mjs}`
- **Created — Tests:**
  - `src/server/capabilities/agent-scripts.test.ts` — CLI integration tests for all 5 `.mjs` scripts.
  - `src/server/capabilities/builtins.test.ts` — Unit tests for `loadBuiltInAgentPackages()`, file integrity, and seeding.
- **Modified — Server, Packaging & Tests:**
  - `src/server/capabilities/builtins.ts` — Replace TS string builders with `loadBuiltInAgentPackages(rootDir?)`.
  - `src/server/capabilities/loadouts.ts` — Auto-include `factory-visual-evidence` in `implementer`'s `initialRoles`.
  - `scripts/build-artifacts.sh` — Copy `agents/` into `dist/agents/`.
  - `scripts/package-desktop-sidecar.sh` — Assert `dist/agents/factory-planner/com.github.copilot/agents/planner.agent.md` exists in staged bundle.
  - `.containerignore` — Allowlist `agents/` tree and new test files.
  - Existing tests aligned to 5 built-in skills & updated planner/reviewer capabilities: `src/server/capabilities/skill-store.test.ts`, `src/server/capabilities/loadouts.test.ts`, `src/server/capabilities/module.test.ts`, `src/server/http/capability-routes.test.ts`, `src/server/http/management-routes.test.ts`, `src/web/settings/DefaultLoadouts.test.ts`, `src/web/settings/SkillsPage.test.ts`.

---

### Task 1: `factory-planner` Open Plugin Package & `validate-plan.mjs`

**Files:**
- Create: `agents/factory-planner/com.github.copilot/agents/planner.agent.md`
- Create: `agents/factory-planner/com.github.copilot/rules/trust-boundaries.md`
- Create: `agents/factory-planner/skills/factory-planner/SKILL.md`
- Create: `agents/factory-planner/skills/factory-planner/scripts/validate-plan.mjs`
- Test: `src/server/capabilities/agent-scripts.test.ts`

**Interfaces:**
- Consumes: `plan-v2` rules from `src/server/instructions/plan-v2.ts` (headings, limits, problem codes).
- Produces: Executable CLI `agents/factory-planner/skills/factory-planner/scripts/validate-plan.mjs` accepting `--plan <file> --adr <file> --issue <N> [--plan-dir <dir>]`, printing JSON `{ ok: boolean, problems: { code: string, path: string, message: string }[], pieceCount: number, pieceIds: string[] }` to stdout, exiting `0` (valid), `1` (invalid), or `2` (bad CLI args).

- [ ] **Step 1: Write failing tests for `validate-plan.mjs` in `src/server/capabilities/agent-scripts.test.ts`**

Create `src/server/capabilities/agent-scripts.test.ts` with a shared `runScript(scriptRelPath, args)` helper (using `execFileSync(process.execPath, [absScript, ...args])` capturing stdout + exit code) and tests for `validate-plan.mjs`:
- `validates a well-formed plan.md and adr.md including CRLF line endings and UTF-8 BOM`: writes valid `plan.md` (with `\uFEFF`, `\r\n`, all 6 H2 headings `Problem`, `Goals`, `Non-goals`, `Approach`, `Risks`, `Pieces`, non-empty ```` ```mermaid ```` block, trailing ```` ```json ```` `plan-v2` block) and `adr.md` (`Context`, `Decision`, `Alternatives`, `Consequences`); asserts exit `0` and `{ ok: true, problems: [], pieceCount: 2, pieceIds: ['p1', 'p2'] }`.
- `rejects missing mermaid block, empty mermaid block, trailing text after json fence, and missing adr headings`: asserts exit `1` and problem codes `MERMAID_DIAGRAM_MISSING`, `NO_PLAN_BLOCK`, `ADR_SECTIONS_MISSING`.
- `rejects issue mismatch, cyclic dependencies, targetPaths inside plan-dir or forbidden paths, and bad CLI usage`: asserts exit `1` with `PLAN_ISSUE_MISMATCH`, `PLAN_CYCLE`, `PLAN_TARGET_PATH_INVALID` (testing `docs/plans/issue-7/extra.md`, `.git/config`, `.github/workflows/ci.yml`), and exit `2` when `--issue` is missing or non-numeric.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/server/capabilities/agent-scripts.test.ts`
Expected: FAIL (`ENOENT` / script not found).

- [ ] **Step 3: Implement `agents/factory-planner/skills/factory-planner/scripts/validate-plan.mjs`**

Implement zero-dependency ESM script using `node:fs`, `node:path`, `node:util` (`parseArgs`):
- Required flags: `--plan`, `--adr`, `--issue` (positive integer); optional `--plan-dir` (defaults to `docs/plans/issue-<N>`). Return exit `2` with `{ ok: false, problems: [{ code: 'CLI_USAGE', ... }] }` on invalid flags.
- Strip optional leading `\uFEFF`, normalize `\r\n` → `\n` for Markdown scanning.
- Enforce exact `plan-v2.ts` limits: `maxBlockBytes = 32_768`, `maxSummaryChars = 4_000`, `maxGoalChars = 1_000`, `nonGoals` 1–10 (≤ 300 chars), `constraints` 0–12 (≤ 300 chars), `risks` 1–10 (`risk` ≤ 300, `mitigation` ≤ 500), `pieces` 1–6, `id` matching `/^[a-z][a-z0-9-]{0,31}$/` unique, `title` ≤ 120, `scope` ≤ 2_000, `targetPaths` 1–20 safe repo-relative (rejecting `..`, leading `/`, backslashes normalized/checked, inside `--plan-dir`, `.git/**`, `.github/workflows/**`), `acceptanceChecks` 1–8 (≤ 300), `verification` 1–6 (≤ 300), `dependsOn` valid non-self unique IDs, `visualEvidenceRequired` boolean, plus DFS/Kahn cycle check.
- Check H2 headings outside fenced code blocks in `plan.md` (`problem`, `goals`, `non-goals`, `approach`, `risks`, `pieces`), non-empty ```` ```mermaid ```` block in `plan.md`, H2 heading groups in `adr.md` (`context`, `decision`, `alternatives|options|considered options`, `consequences`), and strictly trailing ```` ```json ```` block (only whitespace allowed after closing fence).

- [ ] **Step 4: Author `agents/factory-planner/` Open Plugin Markdown files**

Create:
- `agents/factory-planner/com.github.copilot/rules/trust-boundaries.md`: Untrusted-data fencing, workspace containment, no `git push`/`git remote`/`.git`/`.github/workflows`, no secret fabrication, stop-and-escalate via `ask_requester`.
- `agents/factory-planner/com.github.copilot/agents/planner.agent.md`: Frontmatter `name: planner`, `description`, `phase: planning`, `model: factory-default`, `skills: [factory-planner]`, `tools: [get_run_context, submit_plan, ask_requester, report_finding]`; body describing full workspace + shell planning workflow, writing `docs/plans/issue-<N>/plan.md` & `adr.md`, running `validate-plan.mjs`, and keeping product source files untouched during planning.
- `agents/factory-planner/skills/factory-planner/SKILL.md`: Frontmatter `name: factory-planner`, `description` (< 300 chars); 5 sections (`## When to use`, `## Steps`, `## Format`, `## Tools`, `## Never`) retaining all format fields (`summary`, `pieces`, `id`, `title`, `scope`, `acceptanceChecks`, `dependsOn`) and tools (`ask_requester`, `get_run_context`, `report_finding`, `submit_plan`), adding `scripts/validate-plan.mjs` invocation step, and stating the accurate planning boundary (only write plan/ADR artifacts under `docs/plans/issue-<N>/`; never edit product source code, push, or open PRs).

- [ ] **Step 5: Run `validate-plan.mjs` tests**

Run: `npx vitest run src/server/capabilities/agent-scripts.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit Task 1**

```bash
git add agents/factory-planner src/server/capabilities/agent-scripts.test.ts
git commit -m "feat(agents): add factory-planner Open Plugin package and validate-plan script"
```

---

### Task 2: `factory-implementer` Open Plugin Package, `check-scope.mjs`, & `factory-visual-evidence` / `stage-evidence.mjs`

**Files:**
- Create: `agents/factory-implementer/com.github.copilot/agents/implementer.agent.md`
- Create: `agents/factory-implementer/com.github.copilot/rules/trust-boundaries.md`
- Create: `agents/factory-implementer/skills/factory-implementer/SKILL.md`
- Create: `agents/factory-implementer/skills/factory-implementer/scripts/check-scope.mjs`
- Create: `agents/factory-implementer/skills/factory-visual-evidence/SKILL.md`
- Create: `agents/factory-implementer/skills/factory-visual-evidence/scripts/stage-evidence.mjs`
- Test: `src/server/capabilities/agent-scripts.test.ts`

**Interfaces:**
- Consumes: Visual evidence manifest contract from `src/server/runs/factory-managed/visual-evidence.ts` (`.software-factory/visual-evidence/manifest.json`, `{ before: { path, alt }, after: { path, alt } }`, allowed extensions `.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`, `ATTACHMENT_MAX_BYTES = 10_485_760`).
- Produces:
  - `check-scope.mjs --workspace <dir> [--base <sha>] [--target-paths <csv-or-json>]` → JSON `{ ok, changedFiles, untrackedFiles, forbiddenPaths, outsideTargetPaths, escapingSymlinks, emptyDiff, diagnostics }`, exit `0`/`1`/`2`.
  - `stage-evidence.mjs --workspace <dir> --before <file> --before-alt <text> --after <file> --after-alt <text>` → JSON `{ ok, manifestPath, before, after, diagnostics }`, exit `0`/`1`/`2`.

- [ ] **Step 1: Add failing tests for `check-scope.mjs` and `stage-evidence.mjs` in `src/server/capabilities/agent-scripts.test.ts`**

Add tests in `src/server/capabilities/agent-scripts.test.ts`:
- `check-scope.mjs passes on scoped git changes and reports out-of-target warnings`: initializes a temp git repo with an initial commit, edits a file inside `--target-paths`, verifies exit `0` & `ok: true`; adds a file outside `--target-paths` and verifies it appears in `outsideTargetPaths`.
- `check-scope.mjs fails on empty diff, forbidden .github/workflows edits, and workspace-escaping symlinks`: verifies exit `1` on clean repo (`emptyDiff: true`), on creating `.github/workflows/evil.yml` (`forbiddenPaths` contains it), and on a symlink targeting outside the workspace (`escapingSymlinks` non-empty — skip symlink assertion only if OS disallows symlink creation without privilege, otherwise run it).
- `stage-evidence.mjs validates real PNG/JPEG magic bytes, copies into staging dir, writes manifest.json, and handles already-staged files safely`: creates minimal valid PNG and JPEG buffers, runs `stage-evidence.mjs`, asserts exit `0`, `.software-factory/visual-evidence/manifest.json` matches `{ before: { path, alt }, after: { path, alt } }`, and re-running with `--before` / `--after` pointing to the already-staged paths succeeds without corrupting files.
- `stage-evidence.mjs rejects spoofed extensions, oversize/empty files, blank alt text, and escaping paths`: tests PNG bytes saved as `fake.jpg` (exit `1`), empty file (exit `1`), blank `--before-alt` (exit `1`), and missing CLI args (exit `2`).

- [ ] **Step 2: Run tests to verify new cases fail**

Run: `npx vitest run src/server/capabilities/agent-scripts.test.ts`
Expected: FAIL (`check-scope.mjs` and `stage-evidence.mjs` not found).

- [ ] **Step 3: Implement `check-scope.mjs` and `stage-evidence.mjs`**

- In `agents/factory-implementer/skills/factory-implementer/scripts/check-scope.mjs`:
  - Uses `parseArgs`, runs `git -c core.hooksPath=<NUL|/dev/null> status --porcelain -z` and `git diff --name-only -z <base|HEAD>` inside `--workspace`.
  - Normalizes paths with `/` separators; ignores `.software-factory/visual-evidence/**` staging files when evaluating forbidden/out-of-scope paths; checks every changed/untracked path for `.git/**` or `.github/workflows/**` (`forbiddenPaths`), checks `lstatSync` + `realpathSync` containment inside `realpathSync(workspace)` (`escapingSymlinks`), parses `--target-paths` (JSON array or comma-separated) to compute `outsideTargetPaths` warnings, and fails (`ok: false`, exit `1`) if `emptyDiff`, `forbiddenPaths.length > 0`, or `escapingSymlinks.length > 0`.
- In `agents/factory-implementer/skills/factory-visual-evidence/scripts/stage-evidence.mjs`:
  - Validates `--workspace`, `--before`, `--before-alt`, `--after`, `--after-alt` (alt trimmed 1–240 chars).
  - Resolves source paths against `--workspace` (if relative) and verifies `realpathSync` stays inside `realpathSync(workspace)`.
  - Verifies non-empty size ≤ `10_485_760`, allowed extension (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`), and magic-byte header match: PNG `89 50 4E 47 0D 0A 1A 0A`, JPEG `FF D8 FF`, GIF `47 49 46 38 (37|39) 61`, WebP `RIFF....WEBP`.
  - Creates `<workspace>/.software-factory/visual-evidence/`, copies each image only when destination realpath differs from source realpath (avoiding self-copy truncation), and writes `manifest.json` with POSIX relative filenames (`before-<name>` / `after-<name>` or basename when already staged).

- [ ] **Step 4: Author `agents/factory-implementer/` Open Plugin Markdown files**

Create:
- `agents/factory-implementer/com.github.copilot/rules/trust-boundaries.md`
- `agents/factory-implementer/com.github.copilot/agents/implementer.agent.md` (`name: implementer`, `phase: implementation`, `model: factory-default`, `skills: [factory-implementer, factory-visual-evidence]`, `tools: [get_run_context, report_progress, ask_requester, report_finding]`).
- `agents/factory-implementer/skills/factory-implementer/SKILL.md`: 5 sections (`When to use`, `Steps`, `Format`, `Tools`, `Never`), retaining all format fields (`id`, `title`, `scope`, `acceptanceChecks`, `dependsOn`, `severity`, `path`, `line`, `summary`, `suggestion`) and tools (`ask_requester`, `get_run_context`, `report_finding`, `report_progress`), plus `scripts/check-scope.mjs` guidance.
- `agents/factory-implementer/skills/factory-visual-evidence/SKILL.md`: Frontmatter `name: factory-visual-evidence`, `description` (< 300 chars); 5 sections covering before/after UI screenshot capture at matched viewport & interaction state, running `scripts/stage-evidence.mjs`, never committing screenshots to the PR branch, and never inventing placeholder images.

- [ ] **Step 5: Run script tests**

Run: `npx vitest run src/server/capabilities/agent-scripts.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit Task 2**

```bash
git add agents/factory-implementer src/server/capabilities/agent-scripts.test.ts
git commit -m "feat(agents): add factory-implementer Open Plugin with check-scope and visual-evidence skills"
```

---

### Task 3: `factory-reviewer` Open Plugin Package & `validate-verdict.mjs`

**Files:**
- Create: `agents/factory-reviewer/com.github.copilot/agents/reviewer.agent.md`
- Create: `agents/factory-reviewer/com.github.copilot/rules/trust-boundaries.md`
- Create: `agents/factory-reviewer/skills/factory-reviewer/SKILL.md`
- Create: `agents/factory-reviewer/skills/factory-reviewer/scripts/validate-verdict.mjs`
- Test: `src/server/capabilities/agent-scripts.test.ts`

**Interfaces:**
- Consumes: `verdict-v2` rules from `src/server/instructions/verdict-v2.ts` (`maxBlockBytes = 32_768`, `minCriteriaChecks = 1`, `maxCriteriaChecks = 8`, `maxFindings = 20`, exact consistency rules).
- Produces: `validate-verdict.mjs --review <file> --piece-id <id> --round <R> --head-sha <40-hex> --checks <count> [--workspace <dir>]` → JSON `{ ok, verdict, criteriaCount, findingCount, problems, warnings }`, exit `0`/`1`/`2`.

- [ ] **Step 1: Add failing tests for `validate-verdict.mjs` in `src/server/capabilities/agent-scripts.test.ts`**

Add tests:
- `validate-verdict.mjs passes valid approve (0 findings) and changes_requested (>=1 finding) reviews including CRLF/BOM`: asserts exit `0` and expected `verdict`, `criteriaCount`, `findingCount`.
- `validate-verdict.mjs enforces exact server consistency, provenance, criteria coverage, and trailing-fence rules`: asserts exit `1` with `VERDICT_CONSISTENCY_INVALID` (when `approve` has a `low` finding OR when `changes_requested` has 0 findings), `VERDICT_PROVENANCE_MISMATCH`, `VERDICT_CRITERIA_MISMATCH`, `REVIEW_PROSE_MISSING`, and `NO_VERDICT_BLOCK` (when text follows the closing fence).
- `validate-verdict.mjs emits non-fatal warnings for nonexistent finding paths when --workspace is supplied and exits 2 on bad CLI args`.

- [ ] **Step 2: Run tests to verify new cases fail**

Run: `npx vitest run src/server/capabilities/agent-scripts.test.ts`
Expected: FAIL (`validate-verdict.mjs` not found).

- [ ] **Step 3: Implement `agents/factory-reviewer/skills/factory-reviewer/scripts/validate-verdict.mjs`**

Implement zero-dependency ESM script mirroring `src/server/instructions/verdict-v2.ts`:
- Parse `--review`, `--piece-id`, `--round` (int ≥ 1), `--head-sha` (`/^[0-9a-f]{40}$/i`), `--checks` (int 1–8), optional `--workspace`.
- Strip BOM, normalize `\r\n` → `\n`, locate trailing closed ```` ```json ```` block, reject trailing non-whitespace (`NO_VERDICT_BLOCK`), require visible Markdown prose before the block (`REVIEW_PROSE_MISSING`), enforce `Buffer.byteLength(json, 'utf8') <= 32_768` (`VERDICT_TOO_LARGE`).
- Validate strict v2 schema (`schemaVersion: 2`, `pieceId`, `round`, `headSha`, `verdict`, `criteriaChecks` 1–8 with `index`, `status`, `evidence` ≤ 400, `findings` 0–20 with `severity`, optional `criterionIndex`, safe repo-relative `path` ≤ 300, optional integer `line` ≥ 1, `summary` ≤ 500, `suggestion` ≤ 1_000, no extra keys).
- Enforce provenance match (`VERDICT_PROVENANCE_MISMATCH`), exact contiguous `1..checks` coverage (`VERDICT_CRITERIA_MISMATCH`), and consistency (`approve` ⇒ all criteria `pass` AND `findings.length === 0`; `changes_requested` ⇒ `findings.length >= 1`) (`VERDICT_CONSISTENCY_INVALID`).
- If `--workspace` is provided, check `existsSync(resolve(workspace, finding.path))` and append non-blocking strings to `warnings`.

- [ ] **Step 4: Author `agents/factory-reviewer/` Open Plugin Markdown files**

Create:
- `agents/factory-reviewer/com.github.copilot/rules/trust-boundaries.md`
- `agents/factory-reviewer/com.github.copilot/agents/reviewer.agent.md` (`name: reviewer`, `phase: review`, `model: factory-default`, `skills: [factory-reviewer]`, `tools: [get_run_context, submit_review, ask_requester, report_finding]`; describes full workspace + shell access to run builds/tests/linters and write only the review document + run `validate-verdict.mjs`, without modifying product source code).
- `agents/factory-reviewer/skills/factory-reviewer/SKILL.md`: 5 sections retaining all format fields (`approve`, `changes_requested`, `findings`, `severity`, `path`, `line`, `summary`, `suggestion`, `id`, `title`, `scope`, `acceptanceChecks`, `dependsOn`) and tools (`ask_requester`, `get_run_context`, `report_finding`, `submit_review`), plus `scripts/validate-verdict.mjs` step and accurate boundary (never modify product source code, push commits, or create branches).

- [ ] **Step 5: Run script tests**

Run: `npx vitest run src/server/capabilities/agent-scripts.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit Task 3**

```bash
git add agents/factory-reviewer src/server/capabilities/agent-scripts.test.ts
git commit -m "feat(agents): add factory-reviewer Open Plugin package and validate-verdict script"
```

---

### Task 4: `factory-merger` Open Plugin Package & `check-merge-state.mjs`

**Files:**
- Create: `agents/factory-merger/com.github.copilot/agents/merger.agent.md`
- Create: `agents/factory-merger/com.github.copilot/rules/trust-boundaries.md`
- Create: `agents/factory-merger/skills/factory-merger/SKILL.md`
- Create: `agents/factory-merger/skills/factory-merger/scripts/check-merge-state.mjs`
- Test: `src/server/capabilities/agent-scripts.test.ts`

**Interfaces:**
- Consumes: Conflict merge workflow invariants from `src/server/runs/factory-managed/conflicts.ts` & `workspace.ts` (`MERGE_HEAD`, `allowInheritedFromMergeHead` for `.github/workflows/**`) and PR #134's `factory-merger` safety invariants.
- Produces: `check-merge-state.mjs --workspace <dir> [--mode clean|active-merge] [--expected-head <sha>] [--expected-base <sha>] [--base-ref <ref>]` → JSON `{ ok, mode, headSha, baseSha, headMoved, baseMoved, mergeInProgress, unmergedFiles, conflictMarkers, forbiddenPaths, dirtyFiles, diagnostics }`, exit `0`/`1`/`2`.

- [ ] **Step 1: Add failing tests for `check-merge-state.mjs` in `src/server/capabilities/agent-scripts.test.ts`**

Add tests using temp git repos:
- `check-merge-state.mjs clean mode passes on clean matching heads and fails on moved head, dirty files, or conflict markers`: verifies exit `0` when clean + matching `--expected-head`/`--expected-base`, exit `1` when head mismatches (`headMoved: true`), when `<<<<<<<` / `=======` / `>>>>>>>` markers exist, or when working tree is dirty.
- `check-merge-state.mjs active-merge mode allows resolved MERGE_HEAD and inherited .github/workflows changes while rejecting locally modified workflows and skipping binary files`: sets up a real two-branch git merge conflict where base branch updates `.github/workflows/ci.yml` and both branches conflict on `src/app.txt` plus a binary file containing `\0` and `=======` bytes; asserts exit `1` while conflicted (`unmergedFiles` & `conflictMarkers` populated); resolves `src/app.txt` and stages it (`git add src/app.txt`, leaving `MERGE_HEAD` active) → asserts exit `0` (`ok: true`, `mergeInProgress: true`, `forbiddenPaths: []`); then edits `.github/workflows/ci.yml` locally → asserts exit `1` (`forbiddenPaths` contains `.github/workflows/ci.yml`).
- `check-merge-state.mjs exits 2 on invalid --mode or missing --workspace`.

- [ ] **Step 2: Run tests to verify new cases fail**

Run: `npx vitest run src/server/capabilities/agent-scripts.test.ts`
Expected: FAIL (`check-merge-state.mjs` not found).

- [ ] **Step 3: Implement `agents/factory-merger/skills/factory-merger/scripts/check-merge-state.mjs`**

Implement zero-dependency ESM script:
- Parse `--workspace`, `--mode` (`clean` default, or `active-merge`), optional `--expected-head`, `--expected-base`, `--base-ref`.
- Query `git rev-parse HEAD`, optional `git rev-parse <base-ref>`, `git rev-parse --git-dir`, check `MERGE_HEAD` / `REBASE_HEAD` existence, run `git diff --name-only --diff-filter=U -z` for unmerged files, and `git status --porcelain -z` for dirty files.
- Scan tracked/untracked files (skipping `.git/**` and files whose first 8 KiB contain a NUL byte `0x00`) line-by-line for column-0 conflict markers (`/^(?:<<<<<<< |=======$|>>>>>>> )/`).
- For `.github/workflows/**` entries in `dirtyFiles`: in `active-merge` mode when `MERGE_HEAD` exists, compare working-tree bytes against `git show MERGE_HEAD:<path>` (via `execFileSync` with `encoding: null`); if identical, allow as inherited; otherwise add to `forbiddenPaths`. In `clean` mode, any dirty `.github/workflows/**` entry goes to `forbiddenPaths`.
- Compute `ok`: no `headMoved`, no `baseMoved`, `unmergedFiles.length === 0`, `conflictMarkers.length === 0`, `forbiddenPaths.length === 0`, and (in `clean` mode only) `!mergeInProgress && dirtyFiles.length === 0`.

- [ ] **Step 4: Author `agents/factory-merger/` Open Plugin Markdown files**

Create:
- `agents/factory-merger/com.github.copilot/rules/trust-boundaries.md`
- `agents/factory-merger/com.github.copilot/agents/merger.agent.md` (`name: merger`, `phase: merging`, `model: factory-default`, `skills: [factory-merger]`, `tools: [get_run_context, report_progress, ask_requester, report_finding]`).
- `agents/factory-merger/skills/factory-merger/SKILL.md`: Preserve every safety invariant verified by `skill-store.test.ts` (PR #134), keep the 5 sections, tools (`ask_requester`, `get_run_context`, `report_finding`, `report_progress`), and format fields (`pullRequest`, `baseBranch`, `headShas`, `syncStrategy`, `resolvedConflicts`, `validationResults`), and integrate `scripts/check-merge-state.mjs` (`--mode active-merge` for factory-managed conflict turns and `--mode clean` for standalone/BYOC syncs).

- [ ] **Step 5: Run script tests**

Run: `npx vitest run src/server/capabilities/agent-scripts.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit Task 4**

```bash
git add agents/factory-merger src/server/capabilities/agent-scripts.test.ts
git commit -m "feat(agents): add factory-merger Open Plugin package and check-merge-state script"
```

---

### Task 5: Disk-Backed Package Loader (`builtins.ts`), 5-Skill `loadouts.ts`, & Test Alignment

**Files:**
- Modify: `src/server/capabilities/builtins.ts`
- Modify: `src/server/capabilities/loadouts.ts:30-39`
- Create: `src/server/capabilities/builtins.test.ts`
- Modify: `src/server/capabilities/skill-store.test.ts`
- Modify: `src/server/capabilities/loadouts.test.ts`
- Modify: `src/server/capabilities/module.test.ts`
- Modify: `src/server/http/capability-routes.test.ts`
- Modify: `src/server/http/management-routes.test.ts`
- Modify: `src/web/settings/DefaultLoadouts.test.ts`
- Modify: `src/web/settings/SkillsPage.test.ts`

**Interfaces:**
- Consumes: Committed packages under `agents/factory-{planner,implementer,reviewer,merger}/` (Tasks 1–4), `parseAgentMd` (`src/shared/agent-format.ts`), `parseSkill` (`src/server/capabilities/skill-format.ts`).
- Produces:
  - `export interface BuiltInAgentPackage { packageName: string; agentName: string; phase: AgentPhase; pluginDir: string; agentPath: string; rulesPath: string; agent: BuiltInAgent; skills: BuiltInSkill[]; scripts: string[] }`
  - `export function resolveBuiltInAgentsRoot(rootDir?: string): string`
  - `export function loadBuiltInAgentPackages(rootDir?: string): readonly BuiltInAgentPackage[]`
  - Preserved exports: `builtInAgentPackages`, `builtInAgents`, `builtInSkills`, `builtInServer`, `requiredTools`.

- [ ] **Step 1: Write failing tests in `src/server/capabilities/builtins.test.ts`**

Create `src/server/capabilities/builtins.test.ts` testing:
- `loads all 4 standalone Open Plugin packages from disk with valid agents, 5 skills, rules, and scripts`: asserts `builtInAgentPackages` has `['factory-planner', 'factory-implementer', 'factory-reviewer', 'factory-merger']`, `builtInAgents` has `['planner', 'implementer', 'reviewer', 'merger']` all with `model: null`, `builtInSkills` has `['factory-planner', 'factory-implementer', 'factory-visual-evidence', 'factory-reviewer', 'factory-merger']`, and every skill includes its expected `scripts/*.mjs` file in `files` (`validate-plan.mjs`, `check-scope.mjs`, `stage-evidence.mjs`, `validate-verdict.mjs`, `check-merge-state.mjs`).
- `rejects missing required package files and symlinks inside a custom rootDir, and ignores OS clutter (.DS_Store)`: builds temp fixtures in `tmpdir()` to test missing `planner.agent.md`, symlinked script file (throws Error), and `.DS_Store` inside a skill directory (skipped cleanly).
- `seeds all 5 built-in skills with their scripts into SkillStore and all 4 agents into AgentStore idempotently`.

- [ ] **Step 2: Run `builtins.test.ts` to verify it fails**

Run: `npx vitest run src/server/capabilities/builtins.test.ts`
Expected: FAIL (`loadBuiltInAgentPackages` not exported from `builtins.ts`).

- [ ] **Step 3: Refactor `src/server/capabilities/builtins.ts` to disk-backed loading**

Replace the TypeScript string builders in `src/server/capabilities/builtins.ts` with:
- `resolveBuiltInAgentsRoot(rootDir?: string): string` returning `resolve(rootDir)` when provided; otherwise checking `fileURLToPath(new URL('../../agents', import.meta.url))` first (which hits `dist/agents` when running compiled `dist/server/capabilities/builtins.js`) and returning it if `existsSync` is true, else `fileURLToPath(new URL('../../../agents', import.meta.url))` (`<repo>/agents` in dev/Vitest).
- `loadBuiltInAgentPackages(rootDir?: string): readonly BuiltInAgentPackage[]` reading the 4 canonical packages in order:
  - `{ packageName: 'factory-planner', agentName: 'planner', phase: 'planning', skillNames: ['factory-planner'] }`
  - `{ packageName: 'factory-implementer', agentName: 'implementer', phase: 'implementation', skillNames: ['factory-implementer', 'factory-visual-evidence'] }`
  - `{ packageName: 'factory-reviewer', agentName: 'reviewer', phase: 'review', skillNames: ['factory-reviewer'] }`
  - `{ packageName: 'factory-merger', agentName: 'merger', phase: 'merging', skillNames: ['factory-merger'] }`
- Recursively collect files in each `skills/<skillName>/` sorted lexicographically by POSIX relative path, refusing any `lstatSync(entry).isSymbolicLink()`, skipping OS clutter (`.DS_Store`, `Thumbs.db`, `desktop.ini`, `__MACOSX`, `.git`), reading UTF-8 text, validating with `parseSkill` and `parseAgentMd`, and throwing a descriptive Error on any missing file or mismatch.
- Export `builtInAgentPackages = loadBuiltInAgentPackages()`, `builtInAgents`, `builtInSkills`, plus existing `builtInServer` and `requiredTools`.

- [ ] **Step 4: Update `initialRoles` in `src/server/capabilities/loadouts.ts`**

Update `initialRoles` (`src/server/capabilities/loadouts.ts:30-39`) so `implementer` auto-includes `['factory-implementer', 'factory-visual-evidence']` (sorted deterministically by skill name), while `planner` gets `['factory-planner']` and `reviewer` gets `['factory-reviewer']`.

- [ ] **Step 5: Align existing server and UI tests with the 5 built-in skills and updated planner/reviewer capabilities**

- `src/server/capabilities/skill-store.test.ts`: Include `'factory-visual-evidence'` in expected built-in names/tools/format checks; replace the legacy `'Never edit files, create branches or open pull requests.'` assertion on `factory-planner`/`factory-reviewer` with assertions verifying their accurate boundaries (no product source edits during planning/review, no `git push`, untrusted-data rule) and verifying each built-in skill carries its bundled `scripts/*.mjs` file.
- `src/server/capabilities/loadouts.test.ts`: Assert `implementer`'s initial default loadout contains `['factory-implementer', 'factory-visual-evidence']` (and adding `factory-merger` yields all 3).
- `src/server/capabilities/module.test.ts`, `src/server/http/capability-routes.test.ts`, `src/server/http/management-routes.test.ts`: Update sorted built-in skill list to `['factory-implementer', 'factory-merger', 'factory-planner', 'factory-reviewer', 'factory-visual-evidence']`.
- `src/web/settings/DefaultLoadouts.test.ts` & `src/web/settings/SkillsPage.test.ts`: Add `factory-visual-evidence` to built-in fixtures and assert that a built-in skill's bundled `scripts/*.mjs` file is listed in `SkillDetail`'s Files list on the Skills page.

- [ ] **Step 6: Run server & UI tests for Task 5**

Run:
```bash
npx vitest run src/server/capabilities/ src/server/http/capability-routes.test.ts src/server/http/management-routes.test.ts
npx vitest run --config vitest.ui.config.ts src/web/settings/SkillsPage.test.ts src/web/settings/DefaultLoadouts.test.ts src/web/settings/AgentsPage.test.ts
```
Expected: All PASS.

- [ ] **Step 7: Commit Task 5**

```bash
git add src/server/capabilities/ src/server/http/capability-routes.test.ts src/server/http/management-routes.test.ts src/web/settings/DefaultLoadouts.test.ts src/web/settings/SkillsPage.test.ts
git commit -m "feat(capabilities): load built-in agents and 5 skills from committed Open Plugin packages"
```

---

### Task 6: Product Bundling (`build-artifacts.sh`, `package-desktop-sidecar.sh`, `.containerignore`) & Full Verification

**Files:**
- Modify: `scripts/build-artifacts.sh:34-39`
- Modify: `scripts/package-desktop-sidecar.sh:308-312`
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `agents/` tree (Tasks 1–4) and `loadBuiltInAgentPackages()` (Task 5).
- Produces: Bundled `dist/agents/` directory shipped in Docker images and desktop sidecar packages, plus complete `.containerignore` allowlist.

- [ ] **Step 1: Update `scripts/build-artifacts.sh` to bundle `agents/` into `dist/agents/`**

Right after `cp src/server/persistence/*.sql dist/server/persistence/`, add:
```bash
rm -rf dist/agents
cp -R agents dist/agents
```

- [ ] **Step 2: Add desktop staging verification in `scripts/package-desktop-sidecar.sh`**

Next to the existing `dist/server/management/desktop-sidecar.js` check (lines 308–312), add a check verifying `$stage/dist/agents/factory-planner/com.github.copilot/agents/planner.agent.md` exists so desktop packaging fails fast if `dist/agents` is missing.

- [ ] **Step 3: Update `.containerignore` allowlist**

Add explicit allowlist lines for:
- `!agents/` + `agents/**` + every subdirectory pair (`!dir/` + `dir/**`) and every committed file under `agents/factory-{planner,implementer,reviewer,merger}/`.
- `!src/server/capabilities/agent-scripts.test.ts` and `!src/server/capabilities/builtins.test.ts`.

- [ ] **Step 4: Run full build and verify compiled `dist/server/capabilities/builtins.js` loads from `dist/agents/`**

Run:
```bash
npm run check && npm run build
node -e "import('./dist/server/capabilities/builtins.js').then(m => { console.log(m.resolveBuiltInAgentsRoot(), m.builtInAgents.length, m.builtInSkills.length); if (!m.resolveBuiltInAgentsRoot().endsWith('dist\\agents') && !m.resolveBuiltInAgentsRoot().endsWith('dist/agents')) process.exit(1); if (m.builtInAgents.length !== 4 || m.builtInSkills.length !== 5) process.exit(1); })"
```
Expected: Clean `tsc`/`svelte-check`, clean `npm run build`, and Node prints `<...>/dist/agents 4 5` with exit code `0`.

- [ ] **Step 5: Run full test & coverage gates**

Run:
```bash
npm run coverage
```
Expected: Both server and UI suites pass with ≥ 95% lines, statements, functions, and branches.

- [ ] **Step 6: Commit Task 6**

```bash
git add scripts/build-artifacts.sh scripts/package-desktop-sidecar.sh .containerignore docs/superpowers/specs/2026-12-13-factory-default-agent-packages-design.md docs/superpowers/plans/2026-12-13-factory-default-agent-packages.md
git commit -m "build(agents): bundle factory default Open Plugin packages into dist and container allowlist"
```

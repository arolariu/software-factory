# Information Page Evidence Field Report Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild `/information` as a read-only evidence field report with an interactive runtime switchyard, three detailed accordion reports and complete unit/browser coverage.

**Architecture:** Keep the existing route and lazy shell wiring. Expand local typed information data, isolate record-selection logic in a pure module, render the route diagram and report as focused Svelte components, and compose them in `InformationPage.svelte`.

**Tech Stack:** Svelte 5, TypeScript 6, Vite 8, Vitest 5 browser mode, Playwright 1.65, existing portal CSS variables and SVG.

**Spec:** [2026-12-09-information-page-evidence-field-report-design.md](../specs/2026-12-09-information-page-evidence-field-report-design.md)

## Global Constraints

- Run every validation on pinned Node `24.22.3` and npm `12.2.3`.
- Preserve exactly three runtimes: GitHub-managed, Factory-managed and BYOC.
- Preserve the issue #44 comparison facts and required strings, including `AHP`.
- The Information page performs no `fetch`, API read, URL write, runtime selection or product-state mutation.
- The only page state is local presentation state for one open report and one selected record.
- Use native buttons, existing portal tokens and no new dependency, global token or theme.
- Keep one report expanded at a time and keep all three report headers visible.
- Use finite route/report motion and provide a complete no-animation
  `prefers-reduced-motion` state.
- Every new file under `src/` that ships in the container is added to
  `.containerignore`.
- UI coverage remains at or above 95% for lines, statements, branches and
  functions.

## Review Focus

- **Issue #44 wording versus deeper architecture copy:** the original runtime comparison, especially Factory-managed's `AHP`, must remain exact while richer SDK/capability copy stays in separate fields. `information-content.test.ts` pins both layers.
- **Skipped stages becoming false parity:** Factory-managed's first station must explicitly say there is no separate plan, while its second and third stations map to one local session and owner review. `information-model.test.ts` and the map/report browser tests pin all nine route-specific records.
- **Disclosure behaving like operation:** repeated button activation must preserve one open report, move no route, call no fetch and render no editable control. The page integration test owns this.
- **Keyboard and focus state drifting from visual state:** native buttons must expose one selected map record and one expanded report, with stable `aria-controls`. The component browser tests own this.
- **Dense infographic breaking at the laptop/narrow widths:** the switchyard must scroll locally when needed and the report must stack without clipping. The Information page responsive test and Impeccable screenshots/motion captures own this.

## Execution Preflight

Work in an isolated branch worktree, not the user's dirty working tree.

- [ ] **Step 1: Create the implementation worktree with `using-git-worktrees`**

Create branch `feat/information-field-report` from `main` at
`C:\Users\aolariu\source\repos\software-factory-information-field-report`.

- [ ] **Step 2: Copy the approved design artifacts into the new worktree**

Copy these files unchanged:

- `docs/superpowers/specs/2026-12-09-information-page-evidence-field-report-design.md`
- `docs/superpowers/plans/2026-12-09-information-page-evidence-field-report.md`
- `.impeccable/surfaces/src-web-information-informationpage-svelte.md`

Then confirm `git status --short` in the worktree contains only those task artifacts.

Implementation uses the native approach in this session: the worktree stays
isolated, each task ends in one atomic commit, and independent Impeccable and
code-review passes run only after the whole implementation is assembled.

---

### Task 1: Land the approved design contract and amend the original Information decision

**Files:**
- Add:
  `docs/superpowers/specs/2026-12-09-information-page-evidence-field-report-design.md`
- Add:
  `docs/superpowers/plans/2026-12-09-information-page-evidence-field-report.md`
- Add:
  `.impeccable/surfaces/src-web-information-informationpage-svelte.md`
- Modify: `docs/plans/issue-44/adr.md`

**Interfaces:**
- Consumes: the approved Evidence field report design.
- Produces: the durable route contract and an amendment allowing read-only
  disclosure controls while retaining the no-mutation/no-network constraints.

- [ ] **Step 1: Add an amendment to `docs/plans/issue-44/adr.md`**

Add a dated `2026-12-09` amendment stating:

- The Information page may use local native buttons, one open accordion report
  and presentation-only state.
- Those controls MUST NOT select a runtime for a run, mutate product state,
  navigate away or make a network request.
- The original issue #44 runtime facts, comparison dimensions and no-runtime
  behavior remain authoritative.

- [ ] **Step 2: Verify the design, plan and amendment agree**

Run:

```bash
git diff --check
rg "fetch|mutation|runtime selection|AHP" docs/superpowers/specs/2026-12-09-information-page-evidence-field-report-design.md docs/plans/issue-44/adr.md
```

Expected: no whitespace errors; AHP and the read-only boundary appear in both the
spec and decision.

- [ ] **Step 3: Commit the approved design artifacts**

```bash
git add docs/superpowers/specs/2026-12-09-information-page-evidence-field-report-design.md docs/superpowers/plans/2026-12-09-information-page-evidence-field-report.md docs/plans/issue-44/adr.md .impeccable/surfaces/src-web-information-informationpage-svelte.md
git commit -m "docs: define Information field report" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

### Task 2: Define the typed report content and record-selection model

**Files:**
- Modify: `src/web/information/runtime-information.ts`
- Create: `src/web/information/information-content.ts`
- Create: `src/web/information/information-model.ts`
- Test: `src/web/information/information-content.test.ts`
- Test: `src/web/information/information-model.test.ts`
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `runtime-information.ts` and the spec's exact copy.
- Produces:

```ts
type InformationSectionId = 'factory' | 'runtimes' | 'path';
type InformationRecordId =
  | 'factory' | 'scope' | 'destination'
  | 'runtime-contract' | 'github-managed' | 'factory-managed' | 'byoc'
  | 'production-path'
  | 'github-plan' | 'github-implement' | 'github-review'
  | 'factory-direct' | 'factory-implement' | 'factory-review'
  | 'byoc-plan' | 'byoc-implement' | 'byoc-review';

interface InformationSelection {
  section: InformationSectionId;
  record: InformationRecordId;
}

type InformationRuntimeId = 'github' | 'factory' | 'byoc';

function selectionForRecord(record: InformationRecordId): InformationSelection;
function defaultRecordForSection(section: InformationSectionId): InformationRecordId;
function runtimeForRecord(record: InformationRecordId): InformationRuntimeId | null;
```

- Produces `informationRecords`, `informationMapNodes`, `informationSections`
  and the expanded typed runtime data consumed by the two Svelte components.

- [ ] **Step 1: Write the content tests**

Add tests in `information-content.test.ts` that assert:

- exactly three runtimes with names `GitHub-managed`, `Factory-managed`,
  `BYOC (Bring-Your-Own-Compute)`;
- every original repository, task-size, session, compute and communication field;
- `Factory-managed` still contains the exact AHP sentence;
- every `InformationRecordId` resolves to one section and non-empty title,
  summary and evidence;
- the comparison exposes the five additional behavior fields used by the richer
  report: `sessionModel`, `plan`, `review`, `customizations` and
  `pullRequestOutput`, without duplicating the five issue #44 fields.

- [ ] **Step 2: Write the selection-model tests**

Add tests in `information-model.test.ts` that assert:

- the 15 map nodes resolve to 15 route records and the expected section;
- `runtimeForRecord('github-plan')`, `runtimeForRecord('factory-direct')` and
  `runtimeForRecord('byoc-review')` return `github`, `factory` and `byoc`;
- `defaultRecordForSection(...)` returns `factory`, `runtime-contract` and
  `production-path`;
- each of the nine route-specific stage ids is reachable and no generic
  `plan`/`implement`/`review` record exists;
- repeated `selectionForRecord(...)` calls are value-stable.

- [ ] **Step 3: Run the focused tests and confirm red**

Run:

```bash
npx vitest run --config vitest.ui.config.ts src/web/information/information-content.test.ts src/web/information/information-model.test.ts
```

Expected: FAIL because the new modules and exports do not exist.

- [ ] **Step 4: Implement the content and model modules**

Expand the `RuntimeInformation` shape only with data required by the approved
report. Keep the original five fields unchanged.

Create `information-content.ts` with one typed `informationRecords` table for all
factory, runtime and production records, plus the three `informationSections`
definitions and 15 `informationMapNodes`.

Create `information-model.ts` with the pure selection helpers. It must not import
Svelte, access browser APIs or duplicate runtime copy.

- [ ] **Step 5: Add the shipping files to `.containerignore`**

Add explicit entries for:

- `src/web/information/information-content.ts`
- `src/web/information/information-model.ts`
- `src/web/information/information-content.test.ts`
- `src/web/information/information-model.test.ts`

- [ ] **Step 6: Run the focused tests to green**

Run the same Vitest command from Step 3.

Expected: PASS.

- [ ] **Step 7: Commit the content and selection model**

```bash
git add .containerignore src/web/information/runtime-information.ts src/web/information/information-content.ts src/web/information/information-model.ts src/web/information/information-content.test.ts src/web/information/information-model.test.ts
git commit -m "feat: model Information field report content" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

### Task 3: Build the traceable runtime switchyard

**Files:**
- Create: `src/web/information/RuntimeSwitchyard.svelte`
- Test: `src/web/information/RuntimeSwitchyard.test.ts`
- Modify: `.containerignore`

**Interfaces:**
- Consumes:

```ts
interface RuntimeSwitchyardProps {
  selectedRecord: InformationRecordId;
  onSelect(record: InformationRecordId): void;
}
```

- Consumes `informationMapNodes` and `runtimeForRecord`.
- Produces 15 native map buttons, SVG route emphasis and a finite route-selection
  animation contract.

- [ ] **Step 1: Write the switchyard browser tests**

Add tests that mount `RuntimeSwitchyard.svelte` and assert:

- one accessible region named `Software Factory runtime switchyard`;
- exactly 15 map buttons and no `input`, `select` or `textarea`;
- all three runtime names, work item, runtime junction and pull request are
  present;
- activating GitHub, Factory and BYOC route buttons calls `onSelect` with the
  matching record id;
- activating each of the nine stage buttons returns the correct route-specific
  record id;
- exactly one map button has `aria-pressed="true"`;
- the BYOC selection sets the visible SVG route state to `byoc`, while the
  GitHub and factory paths remain present but de-emphasized;
- repeated activation keeps the selection stable and does not change
  `location.href`.

- [ ] **Step 2: Run the component test and confirm red**

Run:

```bash
npx vitest run --config vitest.ui.config.ts src/web/information/RuntimeSwitchyard.test.ts
```

Expected: FAIL because `RuntimeSwitchyard.svelte` does not exist.

- [ ] **Step 3: Implement `RuntimeSwitchyard.svelte`**

Render a responsive SVG route field with three named paths. Layer native HTML
buttons for every `informationMapNodes` item so text, focus and hit targets stay
accessible.

Use `selectedRecord` to set `aria-pressed` and `data-runtime-route`. Dim inactive
routes with opacity and draw only the selected route trace. Do not add
JavaScript timers; drive the finite animation entirely with CSS classes.

- [ ] **Step 4: Add the component to `.containerignore`**

Add:

```text
!src/web/information/RuntimeSwitchyard.svelte
!src/web/information/RuntimeSwitchyard.test.ts
```

- [ ] **Step 5: Run the switchyard tests to green**

Run the Step 2 command again.

Expected: PASS with all 15 map controls covered.

- [ ] **Step 6: Commit the switchyard**

```bash
git add .containerignore src/web/information/RuntimeSwitchyard.svelte src/web/information/RuntimeSwitchyard.test.ts
git commit -m "feat: add Information runtime switchyard" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

### Task 4: Build the three-section evidence report

**Files:**
- Create: `src/web/information/InformationReport.svelte`
- Test: `src/web/information/InformationReport.test.ts`
- Modify: `.containerignore`

**Interfaces:**
- Consumes:

```ts
interface InformationReportProps {
  selection: InformationSelection;
  onSelectSection(section: InformationSectionId): void;
}
```

- Consumes `informationRecords`, `informationSections` and `runtimeInformation`.
- Produces exactly three accordion headers, one open narrative/facts/proof
  report, and the semantic runtime comparison table.

- [ ] **Step 1: Write the report browser tests**

Add tests that assert:

- exactly three report header buttons with names `The factory`, `The runtimes`
  and `Production path`;
- exactly one expanded report and one `[data-record]` panel;
- selecting a section button calls `onSelectSection`;
- the runtime record renders all three runtime identities and the existing five
  comparison columns;
- Factory-managed direct, GitHub plan, BYOC implementation and BYOC review
  records render the route-specific text from the typed content;
- every header exposes `aria-expanded` and `aria-controls`; the open panel has
  the matching id and only the selected `[data-record]` is exposed;
- the report contains no `input`, `select`, `textarea`, anchor or fetch.

- [ ] **Step 2: Run the component test and confirm red**

Run:

```bash
npx vitest run --config vitest.ui.config.ts src/web/information/InformationReport.test.ts
```

Expected: FAIL because `InformationReport.svelte` does not exist.

- [ ] **Step 3: Implement `InformationReport.svelte`**

Render the three section buttons from `informationSections`. Keep one panel open
according to `selection.section`. Resolve the displayed record from
`informationRecords[selection.record]`.

Use an article with a narrative column, fact rows and proof list. When the open
section is `runtimes`, render a semantic comparison table with:

- Runtime
- Repository support
- Recommended task size
- Compute location
- Communication
- Session shape
- Plan
- Review
- Customizations
- Pull-request output

The first five columns retain the original issue #44 wording exactly.

- [ ] **Step 4: Add the component to `.containerignore`**

Add:

```text
!src/web/information/InformationReport.svelte
!src/web/information/InformationReport.test.ts
```

- [ ] **Step 5: Run the report tests to green**

Run the Step 2 command again.

Expected: PASS.

- [ ] **Step 6: Commit the report component**

```bash
git add .containerignore src/web/information/InformationReport.svelte src/web/information/InformationReport.test.ts
git commit -m "feat: add Information evidence report" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

### Task 5: Compose and style the Information field report

**Files:**
- Modify: `src/web/information/InformationPage.svelte`
- Modify: `src/web/information/InformationPage.test.ts`

**Interfaces:**
- Consumes:
  - `RuntimeSwitchyard` from Task 3;
  - `InformationReport` from Task 4;
  - `selectionForRecord` and `defaultRecordForSection` from Task 2.
- Produces the `/information` page selected by the existing lazy route.

- [ ] **Step 1: Replace the existing page tests with failing integration tests**

Update `InformationPage.test.ts` to assert:

- the field-report h1 and product thesis are visible;
- the page starts on the runtime contract report;
- exactly 15 map buttons and exactly three report headers render;
- selecting BYOC route opens the `BYOC` runtime record and highlights only the
  BYOC route;
- selecting the Factory-managed first station opens the explicit
  `No separate plan` record;
- selecting a production stage opens Production path and the route-specific
  content;
- selecting The factory and Production path headers opens their default
  records;
- repeated activation is stable and one report remains open;
- `fetch` is not called, `location.href` is unchanged and no editable controls
  exist;
- all original AHP, Copilot SDK, Rust worker and bi-directional copy remains;
- the comparison table is semantic and scrolls locally when narrow.

Add a responsive test with viewports `1080 x 720`, `767 x 900` and `480 x 720`
that asserts no viewport-root horizontal overflow, a locally scrollable
switchyard at the narrow viewport and all three report headers remain visible.

- [ ] **Step 2: Run the integration test and confirm red**

Run:

```bash
npx vitest run --config vitest.ui.config.ts src/web/information/InformationPage.test.ts
```

Expected: FAIL because the old three-card page does not provide the field-report
structure.

- [ ] **Step 3: Rebuild `InformationPage.svelte`**

Own:

```ts
let selectedRecord = $state<InformationRecordId>('runtime-contract');
```

Derive:

```ts
const selection = $derived(selectionForRecord(selectedRecord));
```

Implement callbacks:

```ts
function selectRecord(record: InformationRecordId): void;
function selectSection(section: InformationSectionId): void;
```

Compose, in order:

1. `PageHeader`
2. product thesis and evidence chain
3. `RuntimeSwitchyard`
4. `InformationReport`

Add component-local CSS for the full-width field-report rhythm, local report
reveal, flat borders, token-only colors, focus and responsive stacking. Keep the
switchyard in a labeled local scroll region at narrow widths.

- [ ] **Step 4: Run the integration test to green**

Run the Step 2 command again.

Expected: PASS, including the responsive assertions.

- [ ] **Step 5: Commit the composed field-report page**

```bash
git add src/web/information/InformationPage.svelte src/web/information/InformationPage.test.ts
git commit -m "feat: assemble Information field report" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

### Task 6: Verify, review and prepare the pull request

**Files:**
- No fixed implementation files; fix only findings from review and verification.

**Interfaces:**
- Consumes all five prior commits.
- Produces verified code, review evidence and a clean branch ready to push.

- [ ] **Step 1: Run focused Information tests together**

Run:

```bash
npx vitest run --config vitest.ui.config.ts src/web/information/InformationPage.test.ts src/web/information/RuntimeSwitchyard.test.ts src/web/information/InformationReport.test.ts src/web/information/information-content.test.ts src/web/information/information-model.test.ts
```

Expected: all Information tests PASS.

- [ ] **Step 2: Run type and Svelte checks**

Run:

```bash
npm run check
```

Expected: PASS with no TypeScript or Svelte diagnostics.

- [ ] **Step 3: Run coverage and the production build**

Run:

```bash
npm run coverage
npm run build
```

Expected: all tests PASS; server and UI thresholds remain at least 95% in every
category; production build completes.

- [ ] **Step 4: Render and inspect the real page**

Start the local build through the repository's standard workflow and use
Impeccable `shot` at:

- 1440 x 900
- 1080 x 720
- 480 x 720

Verify the route, report density, contrast, focus treatment and overflow
behavior match the approved Evidence field report.

- [ ] **Step 5: Capture motion normally and with reduced motion**

Use `motion-capture` for:

1. selecting BYOC in the switchyard;
2. opening Production path from the report headers.

Expected: normal mode has a finite route/record transition; reduced mode has no
animated duration and preserves the same selected state and text.

- [ ] **Step 6: Run the Impeccable finish review**

Invoke `impeccable:impeccable-finish-reviewer` against the approved comp and
surface brief. Apply every material fix in a new atomic commit.

- [ ] **Step 7: Run an independent code review**

Invoke the code-review agent on the complete branch diff against `main`. Apply
high-confidence correctness, accessibility, test and documentation fixes only.

- [ ] **Step 8: Re-run verification after review fixes**

Repeat Steps 1-3. Re-render only the viewport or motion evidence changed by the
fixes.

Expected: every command remains PASS and the review findings are resolved.

- [ ] **Step 9: Commit review fixes, if any**

```bash
git add .containerignore src/web/information docs/plans/issue-44/adr.md
git commit -m "fix: address Information page review findings" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

- [ ] **Step 10: Push the branch and create the PR**

Create
`C:\Users\aolariu\.copilot\session-state\e11ce196-f587-45dc-9286-a9c12321a91d\files\information-field-report-pr.md`
outside the repository. The body must contain:

- one summary paragraph;
- the approved design and issue #44 ADR links;
- the exact verification commands and their results;
- review outcomes;
- a statement that `/information` remains local, read-only and network-free.

```bash
git push -u origin feat/information-field-report
gh pr create --base main --head feat/information-field-report --title "Redesign Information page as an evidence field report" --body-file C:\Users\aolariu\.copilot\session-state\e11ce196-f587-45dc-9286-a9c12321a91d\files\information-field-report-pr.md
```

The PR body must name the approved design and issue #44 ADR amendment, list the
verification commands and results, and state that the page remains local,
read-only and network-free.

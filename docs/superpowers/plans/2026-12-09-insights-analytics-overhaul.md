# Insights Analytics Overhaul Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Insights table stack with a responsive, chart-led analytics workspace that preserves its current drill, freshness, loading, error, and pagination behavior.

**Architecture:** Keep network state and request-version handling in `InsightsPage.svelte`. Extract display types, exact number formatting, chart ratios, and contribution rows into a small `insights-view.ts` module, then render the visual analytics surface through a focused `InsightsAnalytics.svelte` child component. The page retains ownership of filters and the matching-run inspector.

**Tech Stack:** Svelte 5, TypeScript, semantic SVG/CSS, Vitest browser mode with Playwright, Playwright end-to-end checks, and the existing portal CSS tokens. No new dependency or API/schema change.

**Spec:** [2026-12-09-insights-analytics-overhaul-design.md](../specs/2026-12-09-insights-analytics-overhaul-design.md)

## Global Constraints

- Use the existing aggregate Insights API; do not add a time-series endpoint or change the wire schema.
- Do not add a chart dependency.
- Preserve exact, truncated lower-bound credit formatting; unknown and unmeasured values must never appear as zero.
- Preserve the existing model, stage, and bucket drill labels and the matching-run request, retry, snapshot, pagination, scope, and focus behavior.
- Use Production Proof tokens: flat ruled sheets, action indigo, lilac/violet surfaces, tabular figures, and no amber for ordinary analytics.
- The page must reflow without horizontal page overflow at 1080, 390, and 320 CSS pixels.
- Run JavaScript validation with the pinned Node `24.22.3`.
- Read `reference/craft-floor.md` immediately before the first Svelte UI edit.

## Review Focus

1. All or part of the usage is unmeasured: show explicit lower-bound or `Not measured` copy and keep chart geometry safe.
2. Credits are tiny, huge, or floating-point artifacts: preserve truncating exact formatting and cap chart ratios at a finite 0-1 range.
3. A user chooses another dimension while a summary or run request is in flight: stale responses must not replace the active result.
4. A long model name or narrow viewport pressures a chart label: the page must not overflow and the full value must remain available to assistive technology.
5. Keyboard or reduced-motion use: chart marks, table toggles, filters, retries, and load-more remain operable without hover-only behavior or required motion.

---

## File Structure

- Create `src/web/insights/insights-view.ts`: shared types, stage labels, exact credit/value formatting, bounded ratios, and lens-to-row projection.
- Create `src/web/insights/InsightsAnalytics.svelte`: headline measures, contribution chart, stage mix, measurement coverage, cost distribution, matrix, and chart/table alternatives.
- Modify `src/web/insights/InsightsPage.svelte`: remove table-stack presentation, consume `InsightsAnalytics`, and retain the data lifecycle plus the redesigned matching-runs inspector.
- Create `src/web/insights/insights-view.test.ts`: focused tests for formatting and chart-safe projection, including lower-bound and extreme inputs.
- Create `src/web/insights/InsightsAnalytics.test.ts`: browser tests for visual semantics, all-unmeasured content, chart drills, table alternatives, and keyboard controls.
- Modify `src/web/insights/InsightsPage.test.ts`: integration tests for preserved loader/drill behavior, chart-triggered requests, and responsive reflow.

### Task 1: Define the analytics view model

**Files:**
- Create: `src/web/insights/insights-view.test.ts`
- Create: `src/web/insights/insights-view.ts`

**Interfaces:**
- Consumes: `ApiDto<'insights'>`, `CostBucketId`, and the five Insight aggregate fields already returned by the API.
- Produces: `InsightsSummary`, `InsightsRun`, `InsightsFilter`, `ContributionLens`, `ContributionRow`, `stageNames`, `formatValue(number | null)`, `formatCredits(number | null, number)`, `boundedRatio(number | null, number)`, `measurementRatio(number, number)`, and `contributionRows(InsightsSummary, ContributionLens)`.

- [ ] **Step 1: Write failing view-model tests**

  Add tests asserting:

  - `formatValue(0.1 + 0.2)` returns `≈ 0.3`; `formatValue(1e-25)` returns `1E-25`; `formatCredits(5.499, 1)` returns `≥ 5.499`; `formatCredits(null, 0)` returns `Not measured`.
  - `boundedRatio(null, 10)`, `boundedRatio(5, 0)`, `boundedRatio(-1, 10)`, and `boundedRatio(12, 10)` return `0`, `0`, `0`, and `1`.
  - `measurementRatio(1, 2)` returns `0.5`, `measurementRatio(0, 0)` returns `0`, and the value never leaves the 0-1 range.
  - `contributionRows(summary, 'models')`, `contributionRows(summary, 'stages')`, and `contributionRows(summary, 'buckets')` preserve row counts, labels, exact aggregate references, and drill filters; a null-credit row remains present with a valid zero chart ratio rather than being discarded.

- [ ] **Step 2: Run the test to verify it fails**

  Run: `npx vitest run --config vitest.ui.config.ts src/web/insights/insights-view.test.ts`

  Expected: FAIL because `insights-view.ts` does not exist.

- [ ] **Step 3: Implement `src/web/insights/insights-view.ts`**

  Export the interfaces and functions above. Use the current `InsightsPage.svelte` truncating `Intl.NumberFormat` configuration for `formatValue` and `formatCredits`. Project model, stage, and bucket aggregates into `ContributionRow` without reordering the API's stable rows; normalize only chart geometry.

- [ ] **Step 4: Run the view-model test**

  Run: `npx vitest run --config vitest.ui.config.ts src/web/insights/insights-view.test.ts`

  Expected: PASS with no `NaN` or `Infinity` values.

- [ ] **Step 5: Commit the view model**

  Run:

  ```bash
  git add src/web/insights/insights-view.ts src/web/insights/insights-view.test.ts
  git commit -m "test: define insights analytics view model"
  ```

### Task 2: Build the chart-led analytics surface

**Files:**
- Create: `src/web/insights/InsightsAnalytics.test.ts`
- Create: `src/web/insights/InsightsAnalytics.svelte`

**Interfaces:**
- Consumes: `InsightsSummary`, `InsightsFilter`, `ContributionLens`, `stageNames`, `formatValue`, `formatCredits`, `boundedRatio`, `measurementRatio`, and `contributionRows` from Task 1.
- Produces: a component with props `{ summary: InsightsSummary; filter: InsightsFilter | null; onSelect: (filter: InsightsFilter) => void }`; it emits only the drill filter and owns only presentation-local lens/table state.

- [ ] **Step 1: Write failing component tests**

  Mount `InsightsAnalytics` with a summary containing measured and unmeasured models. Assert:

  - the named landmark `Insights overview` contains five aligned measures for runs, measured runs, credits, sessions, and premium requests;
  - headings `Models`, `Stages`, `Models by stage`, and `Credits per run` are present, with each chart's role/name exposed;
  - keyboard Enter on `Drill into model model-a` calls `onSelect({ model: 'model-a' })` and does not remove focus;
  - selecting `Stages` in the primary contribution control changes the chart lens, and selecting `Table` exposes a named, focusable table region with exact row values;
  - a completely unmeasured summary renders `Not measured`, no empty-bars-only message, and no `NaN`/`Infinity`.

- [ ] **Step 2: Run the component test to verify it fails**

  Run: `npx vitest run --config vitest.ui.config.ts src/web/insights/InsightsAnalytics.test.ts`

  Expected: FAIL because `InsightsAnalytics.svelte` does not exist.

- [ ] **Step 3: Read the craft floor immediately before UI editing**

  Read `C:\Users\aolariu\.copilot\installed-plugins\impeccable\impeccable\skills\impeccable\reference\craft-floor.md`, then confirm the component will use existing tokens, flat ruled surfaces, no amber analytics treatment, and no hover-only information.

- [ ] **Step 4: Implement `InsightsAnalytics.svelte`**

  Build a one-sheet headline strip followed by a two-column evidence grid:

  - a primary contribution chart with model/stage/cost-band lens buttons and chart/table views;
  - a stage-mix segmented chart with session and run counts;
  - a measurement-coverage chart that distinguishes measured runs from unmeasured runs;
  - a cost-band distribution with four ordered bars;
  - a model-by-stage heatmap whose cells use an exact-value tooltip, text value, and the existing drill label.

  Keep every drill target a real `button`, preserve focus after selection, use full labels in `aria-label`/`title`, cap visual bars with `boundedRatio`, and make labels wrap or truncate without widening the page. Add reduced-motion-safe one-time bar reveals only.

- [ ] **Step 5: Run the component tests**

  Run: `npx vitest run --config vitest.ui.config.ts src/web/insights/InsightsAnalytics.test.ts`

  Expected: PASS, including keyboard drills and the all-unmeasured state.

- [ ] **Step 6: Commit the analytics surface**

  Run:

  ```bash
  git add src/web/insights/InsightsAnalytics.svelte src/web/insights/InsightsAnalytics.test.ts
  git commit -m "feat: add insights analytics charts"
  ```

### Task 3: Integrate analytics and redesign the run inspector

**Files:**
- Modify: `src/web/insights/InsightsPage.svelte`
- Modify: `src/web/insights/InsightsPage.test.ts`

**Interfaces:**
- Consumes: `InsightsAnalytics` props from Task 2 and the shared types/formatters from Task 1.
- Produces: the existing summary fetch lifecycle, `selectFilter(next)` callback, and paginated run inspector with unchanged request URLs and focus behavior.

- [ ] **Step 1: Add failing integration expectations**

  In `InsightsPage.test.ts`, add assertions that:

  - the `Insights overview` landmark appears before `Matching runs` after selecting a chart model;
  - clicking a chart model starts exactly one `/api/insights/runs` request for that model and leaves focus on the chart button;
  - the matching-run inspector exposes active model/stage/bucket chips and combined selects without duplicating a filter in the request;
  - a cost-bucket filter still explains why the model-by-stage breakdown is unavailable;
  - long labels and a 320 CSS pixel container do not make the page itself scroll sideways, while evidence tables remain locally scrollable and keyboard focusable.

  Update obsolete expectations that rely on the old seven-table ordering, while keeping every stale, auth, timeout, exact-value, pagination, and scope assertion.

- [ ] **Step 2: Run the Insights page test to verify the new expectations fail**

  Run: `npx vitest run --config vitest.ui.config.ts src/web/insights/InsightsPage.test.ts`

  Expected: FAIL because the current page has no chart landmark/inspector chips and no `InsightsAnalytics` integration.

- [ ] **Step 3: Integrate `InsightsAnalytics` and simplify page presentation**

  Import the shared types/formatters, remove the duplicated local formatting and aggregate table markup, and render `<InsightsAnalytics summary={summary} filter={filter} onSelect={selectFilter} />` after freshness/coverage notices. Keep the visible line `N runs · M measured · <credits> credits` in the analytics surface so exact lower-bound behavior remains readable.

- [ ] **Step 4: Redesign the matching-runs inspector**

  Convert the matching-runs block into one ruled inspector with:

  - a compact header and active filter chips;
  - model, stage, and cost-bucket controls in one responsive filter rail;
  - a contextual model/stage breakdown that uses the existing `Show runs for ...` drill buttons;
  - a ruled run table with state, credits, and unmeasured-session evidence;
  - explicit loading, retry, stale-snapshot, no-results, and end-of-pages states.

  Keep `clearButton`, `loadMoreButton`, and `staleRefresh` as stable focus targets. Do not alter `loadRuns`, request versioning, auth transition, or poll deferral semantics.

- [ ] **Step 5: Run all Insights browser tests**

  Run:

  ```bash
  npx vitest run --config vitest.ui.config.ts \
    src/web/insights/insights-view.test.ts \
    src/web/insights/InsightsAnalytics.test.ts \
    src/web/insights/InsightsPage.test.ts
  ```

  Expected: PASS, including the full pre-existing Insights regression set.

- [ ] **Step 6: Commit the integrated page**

  Run:

  ```bash
  git add src/web/insights/InsightsPage.svelte src/web/insights/InsightsPage.test.ts
  git commit -m "feat: overhaul insights analytics workspace"
  ```

### Task 4: Verify responsive behavior and finish the page

**Files:**
- Modify if required: `src/web/insights/InsightsAnalytics.svelte`
- Modify if required: `src/web/insights/InsightsPage.svelte`
- Modify if required: `src/web/insights/InsightsPage.test.ts`
- Verify: `src/web/AppShell.e2e.test.ts`

**Interfaces:**
- Consumes: the completed page from Tasks 1-3.
- Produces: a visually verified page at desktop and narrow widths with no global overflow and all keyboard drill paths intact.

- [ ] **Step 1: Run the focused Insights checks**

  Run:

  ```bash
  npx vitest run --config vitest.ui.config.ts \
    src/web/insights/insights-view.test.ts \
    src/web/insights/InsightsAnalytics.test.ts \
    src/web/insights/InsightsPage.test.ts
  npm run check
  ```

  Expected: all focused tests pass; TypeScript and Svelte checks report no errors.

- [ ] **Step 2: Run the shell overflow regression**

  Run: `npm run test:browser -- src/web/AppShell.e2e.test.ts --grep "serves the signed-out shell"`

  Expected: PASS at 1080, 390, and 320 CSS pixels; Insights navigation and signed-out states still render.

- [ ] **Step 3: Capture and inspect rendered evidence**

  With the current server at `http://127.0.0.1:3000`, run the Impeccable shot command for `/insights` at 1080 x 720 and 1440 x 900, then inspect narrow Chromium at 390 x 844 and 320 x 720. Confirm chart labels, table fallbacks, local scroll regions, the first-run drill, and the no-global-overflow contract.

- [ ] **Step 4: Fix only evidence-backed visual issues and rerun**

  Make surgical CSS/markup changes for problems visible in the captures. Re-run the focused tests, `npm run check`, and the shot checks until the captures agree at all target widths.

- [ ] **Step 5: Run completion verification**

  Run:

  ```bash
  npm run test
  npx vitest run --config vitest.ui.config.ts
  ```

  Expected: server/shared and UI browser suites both pass. If the full coverage command is practical in the execution window, run `npm run coverage` and confirm each tracked threshold remains at or above 95%.

- [ ] **Step 6: Commit any final visual fixes**

  Run:

  ```bash
  git add src/web/insights
  git commit -m "fix: finish responsive insights polish"
  ```

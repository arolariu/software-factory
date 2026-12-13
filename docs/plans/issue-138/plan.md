# Persist Insights filters and sorting in the URL

## Problem

The Insights page does not currently read any of its view state from the page URL. `InsightsPage.svelte` owns `range`, `metric`, `excludeUnknown`, the composed `InsightsFilter`, `drawerOpen`, `highlightRunId`, and a separate `drillScope` snapshot. Chart, matrix, runtime, outcome, time-bucket, repository, and top-run interactions update that local state, and the page then constructs `/api/insights` or `/api/insights/runs` query strings independently.

The current filter dimensions are model, Insights stage, cost bucket, a paired `from`/`to` time slice, work mode, and run state. `excludeUnknown` is an additional run-query filter. `run` has special local behavior: inspecting a distribution dot or a top run moves that run to the front of the drawer. There is no user-selectable sort control in the current Insights UI: aggregate and drill ordering is fixed by server projections, with that inspected-run promotion as the only client-side reordering. The implementation must not invent a new sort feature.

Presentation-only state is separate from the issue: contribution lens, chart/table toggles, heatmap metric, timeline stacking/overlays, expanded pane, hover, and transient drawer loading/pagination state. Those controls should remain local and survive same-page URL transitions without remounting.

The repository is a Svelte 5 SPA rather than SvelteKit. ADR 0002 selects the shell's hand-written routing and the History API for URL-backed views; the existing navigation helper and scope logic already own browser history and `repo`. Backend Insights contracts already accept every current filter, so no server or API change is required.

## Goals

- Make the URL the single source of truth for existing Insights filters, the primary metric, Unknown exclusion, and inspected-run ordering.
- Define one typed, documented, human-readable parameter schema with canonical parsing and serialization.
- Restore the same filtered Insights view on reload, copied links, and browser Back/Forward.
- Route every chart, chip, drawer, and run-inspection drill through URL updates instead of bespoke local filter mutation.
- Use push history for discrete drill/filter navigation and replace history for high-frequency or URL-cleanup updates.
- Preserve `repo`, unrelated query parameters, the hash and selected visual tab state.
- Omit defaults, ignore unknown keys safely, and fall back from malformed or invalid owned values without console errors.
- Remove redundant local filter, range, metric, exclusion, drill-scope and highlighted-run state while retaining request-version and stale-response protections.
- Cover codec behavior and browser restore/drill/navigation behavior with the existing Vitest browser suite.

## Non-goals

- Adding new filter or sort types, including a visible run sort selector.
- Changing Insights aggregation, API contracts, pagination cursors, pricing, database state, or provider behavior.
- Moving presentation-only chart/table, lens, stacking, overlay, expansion, hover, loading, or pagination state into the URL.
- Refactoring unrelated pages or replacing the repository's hand-written Svelte router.
- Persisting private browser state in local storage, session storage, or a new client store.

## Approach

### Current state and ownership

`InsightsPage.svelte` is the coordinator. It currently reads the Insights summary by `range` and shell scope, then locally manages cross-filter composition and paginated run evidence. `InsightsAnalytics.svelte`, `InsightsTimeline.svelte`, `InsightsSankey.svelte`, `InsightsDistribution.svelte`, and `InsightsRunsDrawer.svelte` emit filter patches; the page is responsible for toggling, merging, loading, resetting, and focus. The server read in `src/server/runs/insights-reads.ts` already validates and applies `range`, `repoId`, `model`, `stage`, `bucket`, `from`, `to`, `workMode`, `state`, and `excludeUnknown`. This change stays in the portal.

### URL parameter schema

One codec owns all recognized Insights parameters:

| Parameter | State | Default / omission | Validation |
|---|---|---|---|
| `range` | Analytics window | `7d` | Shared analytics time-window ids |
| `metric` | Primary metric | `credits` | `credits`, `usd`, `sessions`, `runs` |
| `excludeUnknown` | Exclude Unknown | false | Only exact `1` enables it |
| `model` | Model filter | absent | Non-empty text within the existing API length bound |
| `stage` | Pipeline stage | absent | Shared Insights stage ids |
| `bucket` | Cost band | absent | Shared cost-bucket ids |
| `from`, `to` | Time slice | absent | Both or neither; valid ISO timestamps with `from <= to` |
| `workMode` | Runtime filter | absent | `github_managed`, `factory_managed` |
| `state` | Run outcome/state filter | absent | Values accepted by the existing `runState` wire schema |
| `run` | Inspected/highlighted run | absent | Existing opaque run-id format |

The `repo` parameter remains owned by AppShell scope resolution and is preserved by the Insights codec. Unknown query keys and the URL hash are also preserved. The codec removes duplicate owned values, treats invalid recognized values as the default/absent state, and serializes canonical URLs so defaults do not appear. A time label is derived from the matching summary bucket or formatted from `from`/`to`; it is not duplicated in the URL as another truth source.

The current page has no sort option and therefore no `sort` parameter. Existing server order remains unchanged. A `run` parameter records the only existing client ordering effect: it identifies the inspected item moved to the front of the drawer. If a real sortable option is added later, it must join this codec rather than create another state path.

### URL-first transitions

The page derives view state by parsing the current URL on mount and after `popstate`. Updating a control produces the next typed state, serializes it from the current `URL`, and writes through `history.pushState` or `history.replaceState`, followed by the existing shell `locationChanged` notification. These same-page updates do not increment the shell visit/remount key, so the selected contribution, timeline, chart/table, heatmap, and expansion controls remain selected.

Discrete range, metric, filter, chip, chart, drawer-select, and inspected-run changes use push history. Replace history is used for canonical cleanup of invalid/default values and is exposed for future high-frequency controls such as a text input; the current Insights page has no text-input filter to debounce. Background refreshes and summary/runs responses continue to use request-version tickets; a URL/popstate transition aborts or ignores stale reads and resets pagination for the newly selected view.

Filter callbacks become URL patches rather than local setters. `filter`, `drillScope`, and the highlighted run are derived from the parsed URL, while loading data remains transient. The drawer's presence is derived from active filter or `run` state. Clear/remove actions delete only their owned dimensions; scope, hash, unknown parameters, and visual tabs are untouched.

```mermaid
flowchart LR
  U["Current URL"] --> P["Typed Insights URL codec"]
  P --> V["Derived range, metric, filters, inspected run"]
  V --> S["Summary and paginated run reads"]
  C["Chart / drawer / chip interaction"] --> N["Serialize next URL state"]
  N --> H["pushState for discrete or replaceState for cleanup"]
  H --> P
  H --> B["Back / Forward restores prior state"]
  B --> P
```

### Dependency order

The codec and its exhaustive parsing tests land first. The page then adopts that codec for top-level controls and browser restoration. Drill/filter interactions are moved to the same URL transitions and redundant local state is deleted. Final browser and shell regressions prove copied URLs, Back/Forward, scope/unknown-parameter preservation, tab retention, and the unchanged default view.

## Risks

- **History churn can make Back navigation noisy.** Use push only for meaningful discrete view changes, use replace for canonicalization and future continuous inputs, and assert exact history behavior in browser tests.
- **AppShell may canonicalize `repo` while Insights updates another parameter.** Build each URL from the current address, never own or delete `repo`, and preserve the shell history state and `locationChanged` contract.
- **A parsed deep link could trigger invalid API requests.** Validate enums, duplicate values, paired dates, and run identifiers before issuing the run read; invalid owned values become defaults and are cleaned with replace history.
- **Popstate could apply a late response from the prior filter state.** Keep existing request-version checks, bind summary/drill reads to the parsed URL state, reset cursors, and cover Back during pending responses.
- **Chart controls could be reset by a remount.** Keep URL writes on the current page without incrementing the visit key and test that visual tab state remains selected.
- **A broad helper could affect non-Insights pages.** Limit the owned key set and all mutations to `InsightsPage` and a focused `insights-url` module; preserve every unrelated key by construction.

## Pieces

1. **Define the Insights URL contract and codec.** Add the typed state, owned-key list, validation, default omission, round-trip serialization, and invalid/default tests. This piece also removes any ambiguity around the absence of a current sort selector.
2. **Derive the page controls from the URL.** Bind range, primary metric, and Unknown exclusion to parsed URL state; add shell-synchronized push/replace updates and popstate restoration without remounting.
3. **Move cross-filters and drills to URL navigation.** Compose/remove every filter, inspect runs, derive the drawer, clear `drillScope`/local filter mirrors, and derive time labels.
4. **Prove shell and browser integration.** Test copied/reloaded URLs, chart and drawer drills, run highlighting, invalid input, Back/Forward, scope/hash/tab retention, default URLs, and the full quality gates.

```json
{
  "schemaVersion": 2,
  "issueNumber": 138,
  "summary": "Make the Insights URL the typed source of truth for its existing filters, metric, Unknown exclusion, and inspected-run ordering. Add a pure URL codec, then migrate page controls and all chart/drawer drills to push or replace History API updates while preserving AppShell scope, unrelated parameters, hashes, and local presentation tabs. Remove redundant local filter state, keep the backend unchanged, and prove parsing, restoration, drill, and Back/Forward behavior.",
  "goal": "Persist and restore every existing Insights filter and ordering effect in stable URL parameters with safe defaults and no backend or unrelated-page refactor.",
  "nonGoals": [
    "Do not add a new filter or visible sort control, because the current Insights UI has none.",
    "Do not change Insights APIs, aggregation, pagination semantics, database state, pricing, or provider behavior.",
    "Do not persist presentation-only chart modes, hover, expansion, loading, or cursor state.",
    "Do not refactor other pages or replace the hand-written Svelte navigation layer."
  ],
  "constraints": [
    "Use the Svelte 5 SPA History API conventions from ADR 0002, not SvelteKit or direct window.location assignment.",
    "Preserve AppShell-owned repo, unrelated query parameters, the hash, and selected visual tab state.",
    "Default values must be absent from the URL, and invalid recognized values must fall back without a request or console error.",
    "Keep the codec typed, pure, and reusable by unit tests; do not introduce another client store or dependency.",
    "Keep backend contracts unchanged and retain existing stale-response, authentication, focus, and polling behavior."
  ],
  "risks": [
    {
      "risk": "History updates for frequent controls could make Back/Forward noisy.",
      "mitigation": "Push only discrete view changes and use replace for canonical cleanup or future continuous inputs; assert history length and destinations in browser tests."
    },
    {
      "risk": "AppShell scope canonicalization could be lost while Insights changes its own parameters.",
      "mitigation": "Serialize from the current URL, leave repo untouched, preserve history state, and notify the existing navigation layer without remounting."
    },
    {
      "risk": "A stale drill response could overwrite the restored Back/Forward view.",
      "mitigation": "Tie request versions to URL state, reset cursors on transitions, and test Back/Forward while summary and run reads are pending."
    },
    {
      "risk": "Invalid enum, duplicate, or paired-date parameters could reach the API.",
      "mitigation": "Validate and canonicalize all owned values in the codec before deriving state, with defaults, malformed-value, unknown-key, and round-trip tests."
    }
  ],
  "pieces": [
    {
      "id": "define-url-state",
      "title": "Define and test the Insights URL contract",
      "scope": "Add a pure, typed insights-url codec that owns range, metric, excludeUnknown, model, stage, bucket, from, to, workMode, state, and inspected run. Reuse shared analytics values and typed wire unions, validate duplicates, enums, opaque ids, and paired timestamps, omit defaults, preserve repo/unrelated params/hash, and canonicalize invalid values. Document in code and tests that the current UI has no selectable sort and that inspected run is the only client ordering state.",
      "targetPaths": [
        "src/web/insights/insights-url.ts",
        "src/web/insights/insights-url.test.ts",
        "src/web/insights/insights-view.ts"
      ],
      "acceptanceChecks": [
        "Every existing Insights filter and the inspected-run ordering state has a stable documented parameter.",
        "Defaults and malformed owned values serialize to a clean URL while unrelated parameters, repo, and hash remain unchanged.",
        "Valid states round-trip without changing their meaning, including model text, paired dates, and multi-filter combinations.",
        "Unknown query keys are ignored by the typed state but preserved in serialization.",
        "The codec proves there is no invented sort parameter and does not expose transient chart or pagination state."
      ],
      "verification": [
        "npx vitest run --config vitest.ui.config.ts src/web/insights/insights-url.test.ts",
        "npm run check"
      ],
      "dependsOn": [],
      "visualEvidenceRequired": false
    },
    {
      "id": "bind-page-controls",
      "title": "Derive page controls and history from the URL",
      "scope": "Refactor InsightsPage to derive range, primary metric, Unknown exclusion, and inspected run from the codec plus a lightweight URL revision signal. On control changes, push a canonical URL and notify AppShell without remounting; on canonical cleanup use replace. Parse on popstate, load the matching summary, clear stale pagination, and preserve request-version, polling, signed-out, focus, and default-view behavior. Add focused browser coverage for initial restore, reload, and Back/Forward on top-level controls.",
      "targetPaths": [
        "src/web/insights/InsightsPage.svelte",
        "src/web/insights/InsightsPage.test.ts"
      ],
      "acceptanceChecks": [
        "A copied URL restores range, metric, and Unknown exclusion without local initialization duplicating them.",
        "Top-level discrete changes create usable Back/Forward entries, while cleanup replaces rather than adds history.",
        "The no-param default view remains range 7d, credits, and Unknown included with a clean URL.",
        "URL transitions do not remount the page or drop selected visual chart tabs.",
        "Existing request cancellation, stale refresh, auth, retry, and focus behavior remains intact."
      ],
      "verification": [
        "npx vitest run --config vitest.ui.config.ts src/web/insights/InsightsPage.test.ts",
        "npm run check"
      ],
      "dependsOn": [
        "define-url-state"
      ],
      "visualEvidenceRequired": false
    },
    {
      "id": "move-drills-to-url",
      "title": "Move all Insights drills to URL navigation",
      "scope": "Replace local cross-filter setters with URL patch operations across chart, matrix, timeline, runtime/outcome, cost, drawer-select, chip, clear, and inspected-run interactions. Derive active filters, time labels, drawer state, and inspected-run ordering from the codec; remove filter, drillScope, and highlightRunId mirrors plus now-redundant merge/toggle branches. Keep requests, cursors, and errors transient, and preserve keyboard focus and load-more behavior.",
      "targetPaths": [
        "src/web/insights/InsightsPage.svelte",
        "src/web/insights/InsightsAnalytics.svelte",
        "src/web/insights/InsightsTimeline.svelte",
        "src/web/insights/InsightsRunsDrawer.svelte",
        "src/web/insights/InsightsPage.test.ts",
        "src/web/insights/InsightsAnalytics.test.ts"
      ],
      "acceptanceChecks": [
        "Every current drill updates the exact owned URL dimensions and opens the matching run view from the restored state.",
        "Removing a chip or clearing filters deletes only its dimensions and keeps repo, unrelated params, hash, and selected tab.",
        "A deep link with model/stage/bucket/time/runtime/outcome filters reloads and requests the same run set.",
        "Inspecting a run uses the run parameter for highlighting without reintroducing a local sort mirror.",
        "Back/Forward abandons stale cursors and responses and restores the previous filter and highlighted-run state.",
        "Dead local filter, drill-scope, and highlighted-run branches are removed."
      ],
      "verification": [
        "npx vitest run --config vitest.ui.config.ts src/web/insights/InsightsPage.test.ts src/web/insights/InsightsAnalytics.test.ts",
        "npm run check"
      ],
      "dependsOn": [
        "bind-page-controls"
      ],
      "visualEvidenceRequired": false
    },
    {
      "id": "verify-url-integration",
      "title": "Verify URL integration and unchanged Insights behavior",
      "scope": "Complete AppShell and Insights browser regressions for URL restore, copied links, invalid/default cleanup, unknown-key and hash retention, repository scope, Back/Forward, selected visual tabs, high-level and drill interactions, pending-response races, and the unchanged default presentation. Fix only issues found by this evidence and ensure the implementation PR description summarizes the current Insights state inventory and schema without backend changes.",
      "targetPaths": [
        "src/web/insights/insights-url.test.ts",
        "src/web/insights/InsightsPage.test.ts",
        "src/web/insights/InsightsAnalytics.test.ts",
        "src/web/AppShell.test.ts"
      ],
      "acceptanceChecks": [
        "Reload and a new tab with a copied URL restore the identical filter set, metric, Unknown setting, and inspected run.",
        "Browser Back and Forward restore prior filter states, including when navigation occurs during an in-flight read.",
        "Invalid and malformed owned params fall back silently and disappear on canonicalization; unknown params, repo, hash, and visual tabs survive.",
        "The default no-param view and all existing keyboard/focus, polling, stale-data, loading, empty, and auth behavior still pass.",
        "The PR description includes the required state-code analysis and documents the final parameter ownership and defaults.",
        "Check, all unit/browser tests, coverage thresholds, and build pass."
      ],
      "verification": [
        "npx vitest run --config vitest.ui.config.ts src/web/insights/insights-url.test.ts src/web/insights/InsightsPage.test.ts src/web/insights/InsightsAnalytics.test.ts src/web/AppShell.test.ts",
        "npm run check",
        "npm test",
        "npm run coverage",
        "npm run build"
      ],
      "dependsOn": [
        "move-drills-to-url"
      ],
      "visualEvidenceRequired": false
    }
  ]
}
```

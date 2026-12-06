# Expand Insights into run-cost analytics

## Problem

The Insights page currently combines an unwindowed legacy `/api/statistics` read with `/api/runs` summary data from the Overview projection. It shows repository outcomes and a small model list, but it cannot explain how models spend credits by stage, place a run in a fixed cost bucket, or open the runs behind an aggregate. The current `/api/runs` response also omits the stage attribution and paginated detail list that those drills need.

The Overview page and its server projection already own the accepted time-window ids, labels and durations. The runs module already owns durable source-aware cost checkpoints, and each checkpoint identifies a run session, model-bearing session, stage and normalized usage. Issue #98 should build a dedicated Insights read model on those facts rather than derive a new analytics model in Svelte or change how costs are captured and priced.

## Goals

- Use exactly the Overview time windows and reuse one shared definition on the server, API contract and portal.
- Aggregate model, stage, model-by-stage work and fixed credit-per-run buckets server-side for the selected window and optional repository scope.
- Let the owner move from an aggregate to the model/stage intersection and then to a paginated list of individual runs.
- Keep every widget on the same window and the same finite, non-negative run-cost projection.
- Handle empty periods and missing measurements explicitly, without `NaN`, invented zeroes or a color-only drilldown.
- Preserve Overview behavior, the credit-recording path and the run lifecycle.
- Test bucket boundaries, aggregate reconciliation, invalid query parameters, pagination, UI states and accessibility.

## Non-goals

- Changing Overview metrics, controls or behavior beyond extracting its time-window definition for shared use.
- Changing provider credit values, premium-request pricing, cost normalization, `run_cost_checkpoints` capture, or startup hydration.
- Inventing a work taxonomy beyond the existing durable cost stages: planning, implementation, review and merge-conflict solving.
- Making bucket boundaries configurable, adding a charting dependency, or introducing a separate analytics service or database.
- Changing unrelated task statistics, run launch, plan, review or merge behavior.

## Approach

### One window and one projection

Move the current window ids, labels and duration specifications into a shared analytics module. Overview keeps its current default of the last 7 days and its visible options in the same order; Insights consumes that same list. The API schema validates only those ids (while retaining existing `days=7|30` compatibility on the Overview endpoint), and the server rejects unknown range values rather than silently applying a different range.

Insights uses a single half-open interval, `[now - duration, now]`. A session belongs to the window by its provider observation time, falling back to the existing session update time only when no observation exists. Durable cost checkpoints remain the preferred attribution through the existing `durableUsage` projection. The server builds one normalized set of in-window session allocations, then derives:

- run totals and counts;
- model totals;
- stage totals;
- the model-by-stage matrix; and
- the fixed cost buckets.

Runs with no measured credit remain visible as unmeasured where a corresponding in-window session exists. Their measured credit is `null`, never zero, and they do not enter a cost bucket. A partly measured run contributes only its known credits and carries an unmeasured count. Missing or blank model attribution is rendered as `Unknown`; unsupported source-stage data is grouped as `Unknown` rather than mislabelled.

### Defined aggregates

A model or stage summary contains distinct runs, measured runs, measured credits, premium requests, and sessions. Average credits are calculated as measured credits divided by measured runs; the API returns `null` when the denominator is zero. Matrix cells use the same model/stage totals and remain supplementary to an accessible data table.

Per-run credits are the sum of the selected in-window session allocations for that run. Cost buckets are fixed and classified by that sum:

- `0-100`: `0 <= credits < 100`
- `100-300`: `100 <= credits < 300`
- `300-1000`: `300 <= credits < 1000`
- `1000+`: `credits >= 1000`

The classifier and documented boundary strings live in shared code so tests can prove exact boundary behavior and the UI cannot redefine it. Partly measured runs use their known lower-bound total but retain an unmeasured indicator. The four bucket totals reconcile to the summary's measured credits, while a separate unmeasured-run count explains runs excluded from buckets.

### Read and drill APIs

Add a runs-owned summary read at `GET /api/insights` and a paginated run read at `GET /api/insights/runs`. Both accept the same `range` and optional `repoId`. The run endpoint additionally accepts at most one model, one stage and one bucket at a time, and supports the factory's existing bounded cursor/limit pagination.

The summary response includes model rows, stage rows, matrix cells, cost buckets and unmeasured counts. A drilldown response includes stable run fields needed by the page and a `nextCursor`. Model-only, stage-only and model-plus-stage filters are all valid, which supports both navigation directions: selecting a model exposes its stage breakdown, and selecting a stage exposes its models. A bucket drill can also be combined with model/stage filters.

Aggregation stays inside the `runs` owner module and uses the durable run/checkpoint/store boundary; no UI caller calculates credits. The data piece will inspect `EXPLAIN QUERY PLAN` with a representative large fixture. It will add only narrowly needed forward-only indexes on `runs` or `run_sessions` if the existing run and checkpoint indexes do not bound the time and scope scans.

### Portal presentation

Replace the mixed legacy statistics dependency in `InsightsPage.svelte` with the two typed Insights reads. Keep existing repository coverage and page-shell conventions. Tables show the aggregate values and provide native buttons or links for drills; the model-by-stage matrix is accompanied by a table, and a selected cell opens the paginated run panel. Loading, retry, empty-window, no-model, no-stage and unmeasured messages use the existing page-state patterns.

The selected range, repository scope and active drill filter reset or reload all dependent reads together. Pagination appends only the current filtered run result and rejects a stale cursor. Keyboard focus remains on the initiating control or moves predictably into the drilldown; colors, when present, only distinguish data that is also named in text.

```mermaid
flowchart LR
  overview["Overview time windows"] --> shared["Shared window definitions"]
  shared --> api["Typed Insights query contracts"]
  api --> reads["Runs-owned Insights reads"]
  runs[("runs")] --> reads
  sessions[("run_sessions")] --> reads
  costs[("run_cost_checkpoints")] --> reads
  reads --> summary["GET /api/insights"]
  reads --> drill["GET /api/insights/runs (cursor)"]
  summary --> widgets["Models · stages · matrix · cost buckets"]
  widgets -->|"model, stage, bucket"| drill
  drill --> detail["Individual run links"]
```

## Risks and mitigations

- **A total can be attributed twice when a provider task is reused.** Reuse `durableUsage`, never sum raw session rows next to checkpoints; add reconciliation tests with reused sources and multiple stages.
- **Window semantics can drift from Overview.** Share the accepted ids and range specifications, keep a regression test for the Overview selector/query, and validate both endpoints against the same enum.
- **Cost averages could treat unknown data as zero.** Return nullable averages, count only measured runs in the denominator, and render an explicit unmeasured note.
- **A run can appear under several models or stages.** Treat run counts as distinct within each aggregate; document that dimensions do not sum by themselves, while bucket counts and credit totals do reconcile.
- **Large windows could trigger per-run queries or unbounded materialization.** Use a bounded runs-owned SQL/aggregation path, measure its query plan and cap pages at 100 rows.
- **A stale drill cursor could return unrelated rows.** Bind the signed cursor to range, repository and filter identity, reject mismatches as invalid input, and reset the result on filter changes.
- **Drilldowns could be inaccessible if represented only as charts.** Use semantic controls and tables, visible labels, predictable focus, and browser component tests for keyboard operation.
- **Frontend evidence could be lost or captured against different fixtures.** The UI piece owns before/after capture from the same seeded data and viewport, including one after-state drilldown, and attaches the evidence to PR #99.

## Pieces and dependency order

The shared contract comes first. The aggregation can then consume it, the routes can expose the aggregation, and the UI can present the typed results. Data ownership and API behavior are reviewed before UI behavior and visual evidence.

## Verification

Focused verification will include boundary unit tests at 0, 99.999, 100, 299.999, 300, 999.999 and 1000; aggregate and reused-task fixtures; invalid query/cursor route tests; pagination and filter intersection tests; Svelte component tests for loading, error, empty, unmeasured and keyboard drill states; and an Overview selector regression. Final verification for the implementation run will use `npm run check`, the targeted Vitest files, the complete `npm test`, `npm run coverage`, and `npm run build` on the pinned Node version.

## ADR

See [adr.md](adr.md).

```json
{
  "summary": "Add a dedicated runs-owned Insights projection built from durable cost checkpoints, using the exact Overview windows and one shared fixed-bucket classifier. Expose one validated aggregate endpoint plus a signed, paginated run-drill endpoint, then replace the current mixed statistics/model cards with accessible model, stage, matrix and cost-bucket views. Reuse the existing cost capture path, keep missing usage nullable, and prove that bucket credits reconcile with measured credits.",
  "pieces": [
    {
      "id": "define-insights-contract",
      "title": "Share analytics windows and define typed Insights contracts",
      "scope": "Extract the existing Overview time-window ids, labels and durations into shared code without changing Overview output; make the server, client and both Insights wire contracts consume that definition. Add TypeBox query/response schemas for aggregate and paginated drill data, plus fixed cost-bucket definitions and a pure classifier for 0<=x<100, 100<=x<300, 300<=x<1000 and x>=1000. Cover schema rejection and exact boundaries with unit tests; leave store aggregation, routes and UI to later pieces.",
      "acceptanceChecks": [
        "Overview still exposes and requests the same 13 windows with 7d as its default.",
        "Insights schemas reject unknown ranges, buckets, stages and malformed limits or cursors.",
        "Boundary tests cover 0, 99.999, 100, 299.999, 300, 999.999 and 1000 with no overlap or gap.",
        "The shared bucket labels and boundaries are used by both TypeScript and the typed wire contract."
      ],
      "dependsOn": []
    },
    {
      "id": "aggregate-insights",
      "title": "Build the server-side Insights aggregation projection",
      "scope": "Add a runs-owned read model over runs, run_sessions and durable cost checkpoints. From the same in-window session allocations, compute per-run totals, model and stage aggregates, the model-by-stage matrix, fixed credit buckets and explicit unmeasured counts; normalize missing model/stage attribution as Unknown and use nullable averages. Use the existing durableUsage precedence and source-reuse rules, bound work to the requester/scope/window, inspect EXPLAIN QUERY PLAN on a large fixture, and add only needed forward-only runs-owned indexes and migration tests. Do not expose routes or change the portal yet.",
      "acceptanceChecks": [
        "Model, stage and matrix values come from the existing durableUsage projection rather than raw duplicate provider samples.",
        "Measured bucket run counts and credit totals reconcile to the same run population and measured-credit total.",
        "Average credits use measured runs only and return null when no measured run exists.",
        "Missing cost remains nullable and visibly counted, while Unknown model/stage rows are stable and finite.",
        "A large representative fixture has a bounded query plan with no per-run query loop; any supporting migration is registered and tested."
      ],
      "dependsOn": [
        "define-insights-contract"
      ]
    },
    {
      "id": "serve-insights",
      "title": "Expose validated Insights summary and run drill endpoints",
      "scope": "Register GET /api/insights and GET /api/insights/runs in the existing Fastify route and PortalModules conventions. Validate range, repoId, model, stage, bucket, limit and cursor; return typed clear problems for invalid input and no capability changes. The run read supports model-only, stage-only, combined model/stage and bucket filters, uses a signed cursor bound to the complete filter identity, caps pages at 100, and returns stable run detail fields and links. Add route/read tests for authorization, invalid parameters, empty windows and pagination; leave presentation to the UI piece.",
      "acceptanceChecks": [
        "GET /api/insights returns the typed summary for the same range and repository scope used by Overview.",
        "GET /api/insights/runs intersects model, stage and bucket filters and never exceeds the requested page cap.",
        "A cursor cannot be reused after changing range or filters and tampered cursors return INVALID_REQUEST.",
        "Route tests cover empty, invalid, unauthorized and successive-page responses without exposing private owner data."
      ],
      "dependsOn": [
        "aggregate-insights"
      ]
    },
    {
      "id": "build-insights-ui",
      "title": "Build accessible model, stage, matrix and cost drilldowns",
      "scope": "Update InsightsPage and focused presentational helpers/components to use the typed summary and paginated drill reads instead of the unwindowed legacy statistics dependency. Show the shared window selector, model and stage tables, model-by-stage matrix or grouped breakdown, and all four fixed cost buckets. Native keyboard-operable controls drill from model to stage and stage to model, then load individual runs; show loading, retry, empty, Unknown and unmeasured states and keep a text table alternative for visual encodings. Preserve Overview behavior, existing shell/access states and no new dependencies. Capture before and after with the same seeded data, time window and viewport; the after evidence includes an open drilldown, and attach both images to replace the PR #99 Before and after placeholders.",
      "acceptanceChecks": [
        "Changing the shared selector reloads every Insights widget; the Overview selector and behavior remain unchanged.",
        "Model, stage, matrix and each cost bucket can reach matching paginated runs, including combined model/stage drills.",
        "Keyboard tests cover opening a drill and loading more, with focus and accessible names retained.",
        "Component tests cover initial loading, retryable error, empty window, Unknown attribution and unmeasured-cost notes without NaN.",
        "Chart or color encodings have named text/table alternatives and never communicate a state by color alone.",
        "PR #99 has real uploaded, captioned Before and After images from the same seeded fixture and viewport, with a drilldown visible in After.",
        "npm run check, the complete test and coverage suites, and npm run build pass on the pinned Node version."
      ],
      "dependsOn": [
        "serve-insights"
      ]
    }
  ]
}
```

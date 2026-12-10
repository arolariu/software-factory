# Insights analytics overhaul

**Status:** Approved in conversation on 9 December 2026.

## Intent

Turn Insights from a long stack of data tables into a personal control room for
understanding where Copilot usage went, what portion of it is measured, and
which runs explain a total. The page is for the one factory owner working on a
laptop with a few repositories and enough runs that model, stage, and cost
patterns matter.

The owner should be able to scan the headline measures in one look, use visual
breakdowns to orient themselves, and then drill into the concrete runs behind
any interesting segment without losing keyboard focus or page context.

## Goals

- Lead with total runs, measured runs, credits, sessions, and premium requests.
- Visualize model, stage, cost-bucket, and model-by-stage totals using semantic
  SVG and CSS rather than another chart dependency.
- Make chart segments and bars keyboard-operable drill controls with the same
  API filters as today's table rows.
- Keep an accessible table view beside or within each visualization.
- Preserve combined filters, pagination, stale-response handling, scope
  changes, loading, empty, signed-out, timeout, and retry behavior.
- Reflow the analytics workspace from a multi-column desktop composition to a
  single reading order without hiding core evidence.
- Keep the Production Proof identity: white ruled sheets, action indigo,
  lilac proof surfaces, violet selection, tabular figures, and amber only for
  questions owed to the owner.

## Non-goals

- Adding a historical time-series endpoint, new analytics dimensions, or
  server-side aggregation.
- Changing the Insights wire schema or persisted analytics data.
- Adding a charting package, dark theme, owner-defined dashboard, export flow,
  or budget enforcement.
- Replacing the existing run drill API or its snapshot and pagination rules.

## Anti-goals

The redesign fails if it shows unknown or unmeasured usage as zero, turns
records into floating card grids, makes a chart the only way to reach evidence,
relies on hover or pointer interaction, invents a trend unsupported by the
current snapshot, or changes the current drill and stale-data semantics.

## Constraints and current evidence

`InsightsPage.svelte` currently renders one summary paragraph and seven dense
tables. Its API already returns totals, model aggregates, stage aggregates,
the model-by-stage matrix, four fixed cost buckets, and paginated matching
runs. That is enough for contribution, share, coverage, distribution, and
matrix views, but not for a truthful activity-over-time chart.

The portal's direction contract is an Operate surface: compact, evidence-led,
keyboard-usable, and visually grown rather than replaced. The owner uses a
laptop at 1080 x 720 or larger, with zoom reflow still required.

## Approaches

| Approach | Trade-offs | Outcome |
| --- | --- | --- |
| Aggregate-first Svelte and SVG dashboard using the current API | Richer hierarchy and charts with no network, storage, or dependency change; cannot imply unsupported time-series trends | Chosen |
| Extend the API with daily series and add a chart library | Enables richer historical trends, but expands server/storage contracts and adds a dependency for a UI-only request | Separate future project |
| Restyle the existing tables only | Lowest risk, but does not provide the requested chart-led overhaul or first-glance hierarchy | Rejected |

## Design

The page composition is:

```text
[Insights] [last 7 days]                            [Refresh]

[ Runs ] [ Measured coverage ] [ Credits ] [ Sessions ] [ Requests ]

[ Model contribution bar chart ...........] [ Stage mix + coverage ]
[ Cost distribution .......................] [ Model x stage matrix  ]

[ Matching runs inspector: active filter chips, dimensions, pages ]

```

The headline strip uses one ruled surface, not five floating cards. Charts use
the same surface system and reserve violet for the active drill and indigo for
measured contribution. Neutral hatch or dashed treatment identifies
unmeasured evidence. No amber appears in ordinary analytics.

The primary contribution chart switches among **Models**, **Stages**, and
**Cost bands**. Selecting a mark drills into matching runs and updates the
inspector. A compact accessible table can be shown for exact values. Stage
mix uses a segmented or radial summary, while the cost view uses an
ordered distribution. The model-by-stage matrix uses a heatmap-like cell
scale with exact values and an accessible row-by-row interpretation.

The inspector keeps model, stage, and cost filters, exposes active filters as
plain chips, shows a contextual model-by-stage breakdown, and renders matching
runs in the existing ruled list. Selecting **Clear filters** still leaves the
focus in place and opens the unfiltered run set, as it does today.

## Implementation calls

- Keep all data fetching and request-version logic in `InsightsPage.svelte`
  unless extracting a chart is needed for clarity and tests.
- Build reusable chart primitives locally; do not add a chart dependency.
- Preserve every existing accessible name used to drill, filter, retry, and
  paginate while adding semantic chart labels and table alternatives.
- Add focused browser tests for chart drilling, accessible alternatives,
  combined filters, and responsive overflow.

## Verification

Run the Insights browser test file, the relevant type checks, and rendered
checks at 1080 x 720, 1440 x 900, and a narrow reflow width. Verify keyboard
drill paths, exact lower-bound values, stale and empty states, no horizontal
page overflow, and reduced-motion behavior.

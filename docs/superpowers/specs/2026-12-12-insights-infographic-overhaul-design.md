# Insights Infographic Overhaul

**Status:** Approved in conversation on 12 December 2026.

## Intent

Expand Insights from a static four-panel summary into an interactive telemetry
infographic backed by extended read-only SQLite aggregations, modular D3 math
(`d3-scale`, `d3-shape`, `d3-sankey`, `d3-array`) with declarative Svelte 5 SVG
charts, global cross-filtering, and a right-side slide-over runs inspector.

## Decisions

1. **Extended read-only API (`GET /api/insights`, `GET /api/insights/runs`):**
   - Preserve all existing fields (`totals`, `models`, `stages`, `modelStages`,
     `costBuckets`) and cursor/snapshot pagination invariants.
   - Add `timeline` (bucketed via `insightsTimeBuckets`), `priorTotals` (prior
     window totals + prior timeline credits), `distribution` (`medianCredits`,
     `p90Credits`, clickable `runPoints`), `topRuns` (stage-stacked top 10),
     `repoBreakdown`, `runtimes`, and `outcomes`.
   - Extend `/api/insights/runs` with optional `from`, `to`, `workMode`,
     `state`, and `excludeUnknown` filters bound into the HMAC cursor identity.
2. **Charting stack:** Exact-pinned modular D3 math packages (`d3-scale`,
   `d3-shape`, `d3-sankey`, `d3-array`) driving declarative Svelte 5 SVG markup
   so every bar, node, ribbon, and dot stays natively keyboard-operable and
   styled with Production Proof CSS tokens.
3. **Handling dominant `Unknown` spend:** Show all spend by default so totals
   stay honest; provide a prominent 1-click **Exclude Unknown** toggle with an
   explicit hidden-total callout strip so attributed models compare at full
   scale.
4. **5-band layout + slide-over drawer:**
   - Band 1: Hero telemetry strip (KPIs + prior deltas + D3 sparklines) +
     Attribution & Measured Coverage dual ribbon.
   - Band 2: Flagship Timeline (`By stage | By model | By runtime`, cumulative
     line, prior-period comparison, exact table toggle).
   - Band 3: Stage-to-Model D3 Sankey flow + Share vs. Session Efficiency paired
     bars (`Models | Stages | Cost bands` + exact table toggle).
   - Band 4: Cost-per-run distribution histogram + clickable run dots (with
     median/p90) + metric-switchable `Models by stage` heatmap (`Credits |
     Avg/run | Sessions | Runs`) with row totals.
   - Band 5: Top 10 stage-stacked highest-cost runs + clickable Repositories,
     Runtimes & Outcomes breakdown.
   - Interactivity: Global cross-filtering with sticky active-filter bar, linked
     hover highlighting across charts, and a non-blocking desktop slide-over
     runs drawer preserving scroll context.

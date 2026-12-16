---
version: 1
slug: "src-web-insights-insightspage-svelte"
primary_target: "src/web/insights/InsightsPage.svelte"
related_targets: ["src/web/insights/InsightsAnalytics.svelte","src/web/insights/InsightsSankey.svelte","src/web/insights/InsightsTimeline.svelte","src/web/insights/InsightsDistribution.svelte","src/web/insights/InsightsRunsDrawer.svelte"]
---

# Insights: Provider flow and Evidence grid

Mode: operate. The `/insights` report in the [portal](portal.md) links the
graphs to the selected runs in the evidence grid.

## Direction contract

**THESIS:** Trace a measured credit from a stage to a provider, a model and the matching runs. Do not replace attribution with disconnected charts.

**OWN-WORLD:** Compact labeled charts, consistent series colors, tabular figures, restrained hover and focus highlights and exact numeric alternatives.

**STORY:** Switch the Sankey between families and models. Hover or focus for share and amount. Select a ribbon, day or repository to inspect matching runs without leaving the report.

**FIRST VIEWPORT:** Keep a scoped summary over the Sankey and stacked time bars together, with family detail alongside. A second screen adds outcome, runtime and coverage donuts, stage mix, cost bands and ranked runs. The bottom Evidence grid stays with the reader: fold, resize, filter runtime and expand a row.

**FORM:** Follow the credits, structure 6, then Linked report, Provider flow, Analysis tray and Evidence grid (first final card), `seed:4a7c1334d3ddb93e`. Selected local sketch: `tray-ledger.html`.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Data and controls

Group GPT models under OpenAI, Claude under Anthropic and Gemini under
Google. Use provider families in place of the proposed heatmap and
treemap. Keep model-level access and distinguish unknown attribution,
unmeasured sessions and actual zero. Show hidden amounts when filtering.
Do not present whole-run spend as the selected contribution, or a page
of results as an aggregate. Preserve range, metric, exact tables,
cross-filtering, paging and stale-snapshot recovery.

The [paged read](../../src/server/runs/insights-reads.ts) returns selected,
range and whole-run usage. [Matching](../../src/server/runs/insights.ts)
requires the same allocation to satisfy all the usage filters. Provider
flows group credits only; inspect model detail for non-additive counts.
With Exclude Unknown on, use the report's attributed stage totals. A run
that used two known models in one stage still counts once in that stage.

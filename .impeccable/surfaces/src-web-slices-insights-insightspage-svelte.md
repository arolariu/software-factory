---
version: 1
slug: "src-web-slices-insights-insightspage-svelte"
primary_target: "src/web/slices/insights/InsightsPage.svelte"
related_targets: ["src/web/slices/insights/components/InsightsAnalytics.svelte","src/web/slices/insights/components/InsightsSankey.svelte","src/web/slices/insights/components/InsightsTimeline.svelte","src/web/slices/insights/components/InsightsDistribution.svelte","src/web/slices/insights/components/InsightsRunsDrawer.svelte","src/web/slices/insights/components/InsightsSummaryCards.svelte","src/web/slices/insights/components/RunComparison.svelte"]
---

# Insights: Provider flow and Evidence grid

Mode: operate. The `/insights` report in the [portal](portal.md) links the
graphs to the selected runs in the evidence grid.

## Direction contract

**THESIS:** Trace a measured credit from a stage to a provider, a model and the matching runs. Do not replace attribution with disconnected charts.

**OWN-WORLD:** Compact labeled charts, consistent series colors, tabular figures, restrained hover and focus highlights and exact numeric alternatives.

**STORY:** Switch the Sankey between providers and model detail. Hover or focus for share and amount. Select a ribbon or day to inspect matching runs without leaving the report. Select a repository to narrow the portal to it.

**FIRST VIEWPORT:** Keep a scoped summary over the Sankey and stacked time bars together. Below them, contribution and Models by stage panes give family and model detail. Cost bands, repositories, runtime, outcome and measurement donuts and ranked runs follow. The bottom Evidence grid stays with the reader: fold, resize, filter by runtime, model, stage or cost, expand a row or compare two runs.

## Data and controls

Group GPT, o-series and Codex models under OpenAI, Claude under Anthropic, Gemini
under Google, Grok under xAI, MAI and Phi under Microsoft and other names under Other.
Auto and empty names stay Unknown. Keep model-level access and distinguish unknown attribution,
unmeasured sessions and actual zero. Show hidden amounts when filtering.
Do not present whole-run spend as the selected contribution, or a page
of results as an aggregate. Preserve range, metric, exact tables,
cross-filtering, paging and stale-snapshot recovery.

The [paged read](../../src/server/slices/insights/reads.ts) returns selected,
range and whole-run usage. [Matching](../../src/server/slices/insights/attribution.ts)
requires the same allocation to satisfy all the usage filters. Provider
flows group credits only; inspect model detail for non-additive counts.
With Exclude Unknown on, use the report's attributed stage totals. A run
that used two known models in one stage still counts once in that stage.

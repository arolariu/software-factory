---
status: proposed
date: 2026-12-13
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Persist Insights view state in the page URL

Issue #138 makes the Insights page URL the source of truth for existing filters, the primary metric, Unknown exclusion, and inspected-run ordering. The portal uses its established Svelte 5 SPA History API navigation layer, preserves AppShell-owned scope and unrelated URL state, and does not add a server contract or a new sort feature.

## Context

- `InsightsPage.svelte` currently owns `range`, `metric`, `excludeUnknown`, a composed `InsightsFilter`, `drawerOpen`, `highlightRunId`, and a duplicated `drillScope`. Chart and drawer components emit patches, while the page merges/toggles them and builds API query strings.
- The current run filters are `model`, `stage`, `bucket`, `from`, `to`, `workMode`, and `state`. `excludeUnknown` is an additional server query switch. The inspected-run path locally promotes one run to the front of the drawer.
- There is no user-selectable sort control. Server projections already determine aggregate and run ordering; the only client-controlled ordering effect is the inspected-run promotion.
- Child components also hold presentation state such as contribution lens, chart/table mode, heatmap metric, timeline stacking and overlays, expanded pane, hover, and transient display data. The issue concerns filters and ordering, not every chart preference.
- `/api/insights` and `/api/insights/runs` already accept the current scope and run-filter dimensions. The latter uses the complete filter identity in its signed pagination cursor.
- ADR 0002 decides that the portal is a Svelte 5 static SPA and that URL-backed views use the browser History API. AppShell already resolves `repo`, exposes same-page navigation synchronization, and remounts only when its visit key changes.
- The repository's tests distinguish server/shared Vitest from Vitest browser mode, with portal components tested in Playwright-backed Chromium. The project requires clean TypeScript/Svelte checks, 95% coverage, and a successful build.

## Decision

1. The current URL MUST be the source of truth for Insights `range`, `metric`, `excludeUnknown`, `model`, `stage`, `bucket`, `from`, `to`, `workMode`, `state`, and inspected `run`. The page MUST NOT keep parallel local stores for those values.
2. One pure, typed module under `src/web/insights` MUST own parsing and serialization for those parameters. It MUST validate duplicate, malformed, and invalid values and MUST round-trip valid state.
3. `range` MUST use the shared analytics window ids and default to `7d`; `metric` MUST accept `credits`, `usd`, `sessions`, or `runs` and default to `credits`; `excludeUnknown` MUST default to false and use exact `1` for true.
4. `stage` MUST use shared Insights stage ids, `bucket` MUST use shared cost-bucket ids, `workMode` MUST use the existing wire values, and `state` MUST use the existing run-state wire values. `model` MUST retain the existing query length bound, and `run` MUST use the existing opaque run-id shape.
5. `from` and `to` MUST be serialized together. Missing, duplicate, malformed, or inverted pairs MUST fall back to no time filter. The page MUST derive a human-readable time label from summary bucket data or the timestamps; `timeLabel` MUST NOT become a second persisted source.
6. Every default, absent filter, and false boolean MUST be omitted. Canonical cleanup of invalid or redundant owned params MUST use replace history so malformed shared links become clean defaults without adding an entry.
7. Unknown query keys, AppShell-owned `repo`, and the URL hash MUST be preserved. Other parameters MUST remain unrelated unless the Insights codec explicitly owns them.
8. The codec MUST NOT add a `sort` parameter because there is no current sort option. The `run` parameter records the existing inspected-run promotion. A later sortable feature MUST extend this codec and use a documented stable key rather than a local store.
9. URL-backed state MUST update through the browser History API and the shell's existing location synchronization, without `window.location` assignment and without incrementing the visit/remount key.
10. Discrete control, filter, chip, chart, drawer, and inspected-run changes MUST push a history entry. Replace-style updates MUST be used for canonical cleanup and MAY be used by future high-frequency controls. There is no current text filter to debounce.
11. `InsightsPage` MUST reparse on `popstate`, reset paginated drill data, retain request-version guards, and ignore or abort responses belonging to a prior URL state.
12. Filter callbacks and clear/remove actions MUST become URL patches. `drillScope` and local `filter`/`highlightRunId` mirrors MUST be removed. Drawer visibility and selected-run ordering MUST derive from the URL state.
13. Presentation-only state MUST remain local and MUST survive same-page URL updates. A URL transition MUST NOT remount visual child components, so selected tabs and visual modes remain selected.
14. The implementation MUST NOT change `/api/insights`, `/api/insights/runs`, their response schemas, signed cursor identity, database reads, or any other page.
15. The implementation PR description MUST summarize the identified Insights state inventory, the parameter schema and ownership, the removal of bespoke drill state, and the evidence commands.

## Alternatives

- **Keep local state and copy it into the URL.** Rejected because two writable sources drift on initial load, shared links, Back/Forward, scope changes, and late responses. The URL would only be a mirror, not a source.
- **Use one opaque encoded `view` parameter.** Rejected because it is hard to read, inspect, edit, document, and combine with AppShell scope or future deep links. Stable named parameters satisfy the issue's simple-link requirement.
- **Add a client router or SvelteKit.** Rejected. ADR 0002 explicitly keeps the portal as a static Svelte SPA with a small hand-written route/history layer.
- **Persist all chart preferences.** Rejected. Lens, chart/table, overlay, stacking, heatmap, and expansion settings are presentation state rather than filters, and the issue asks for filters and ordering.
- **Add a new sort selector to satisfy the issue wording.** Rejected as a new feature outside scope. The analysis found no existing sort selector; only inspected-run promotion affects order and it is captured as `run`.
- **Change server query contracts to own the browser view.** Rejected because all current filter dimensions already exist at `/api/insights/runs`; the browser only needs a canonical URL-to-state boundary.
- **Parse and serialize only in `InsightsPage.svelte`.** Rejected because this would couple URL behavior to component events, complicate malformed/default coverage, and encourage duplicated serializers. A small pure codec is the chosen approach.

## Consequences

- **Good:** Reloaded, copied, Back, and Forward navigation reproduce the same filter, metric, Unknown exclusion, and inspected-run state.
- **Good:** A single typed codec makes defaults, malformed values, parameter ownership, and round-trip behavior reviewable and unit-testable.
- **Good:** Chart and drawer drill code becomes smaller because local merge/toggle/scope/highlight state no longer competes with the URL.
- **Good:** The existing backend, pagination cursor contract, and API schemas remain unchanged.
- **Cost:** Insights must explicitly synchronize `popstate`, URL writes, and pending reads, and browser tests must exercise the history behavior rather than only API query construction.
- **Cost:** New URL-facing identifiers must be added to the codec deliberately because only known owned keys are canonicalized.
- **Risk:** A model or run identifier that is validly encoded but absent from the current data may produce an empty view. This is intentional for shareable deep links and differs from malformed value fallback.
- **Risk:** A future high-frequency text filter must debounce before replace-style URL writes; that behavior is a required extension of the codec, not part of the current controls.

## Amendments

- 2026-12-13: Initial proposed decision for issue #138.

## References

- [ADR 0002: Frontend Svelte static app on the factory origin](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md)
- [Issue #98 Insights projection ADR](../issue-98/adr.md)
- [Insights infographic design](../../superpowers/specs/2026-12-12-insights-infographic-overhaul-design.md)
- `src/web/insights/InsightsPage.svelte`
- `src/web/insights/InsightsRunsDrawer.svelte`
- `src/server/runs/insights-reads.ts`
- `src/shared/api/schemas.ts`

---
version: 1
slug: "portal"
primary_target: "src/web/AppShell.svelte"
related_targets: ["src/web/shell/Rail.svelte","src/web/shell/TopBar.svelte","src/web/shell/PageHeader.svelte","src/web/shell/ShortcutSetting.svelte","src/web/shell/ShortcutsDialog.svelte"]
---

# Software Factory portal canvases

Mode: operate. One owner supervises work across repositories. These briefs
describe the Svelte portal. Local studies record the design choices; the
[route map](../../docs/architecture/diagrams/x1-portal-sitemap.md) identifies the actual entry points.

## Direction contract

**THESIS:** A personal control room that shows, in one look, what needs you, what is moving and what it cost. It refuses a dashboard of tiles and a chat-first agent surface.

**OWN-WORLD:** Production Proof, light only. Folded factory mark, pale rail, lilac command bar, white ruled sheets, indigo primary actions and violet selection. Amber for decisions only, neutral outlines for operations, blue for working, green for ready, slate for waiting, red for failed and a dashed outline for unknown. Segoe UI with tabular figures, compact 13px lists and 14px reading text.

**STORY:** See outstanding decisions across all repositories, even when scoped. Reach the exact record within two clicks, decide and return without losing context. Reading never launches work.

**FIRST VIEWPORT:** At 1080 × 720 keep the 208px rail and 44px bar with scope, search, freshness, Needs you, weekly credits and account. Compact search before wrapping. Keep primary actions in reach, the summary and first decision above the fold.

**FORM:** Shared shell from the Stage map study, `seed: none (pinned)` - "Only the runs and overall shell are OK."

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Selected work areas

The first study supplies only the shared shell and Runs. The other work
areas each have their own record layout:

- [Overview: More room for evidence](src-web-overview-overviewpage-svelte.md)
- [Runs: Stage map](src-web-runs-runspage-svelte.md)
- [Issues: Inline work order](src-web-work-issuespage-svelte.md)
- [Pull requests: Query bar](src-web-work-pullrequestspage-svelte.md)
- [Insights: Provider flow and Evidence grid](src-web-insights-insightspage-svelte.md)
- [Individual run: Evidence ledger](src-web-runs-rundetailpage-svelte.md)

## Selected factory areas

- [Information: Runtime switchyard](src-web-information-informationpage-svelte.md)
- [Jobs: Pinned output with Run ledger](src-web-jobs-jobspage-svelte.md)
- [Agents: Definition editor with Open files](src-web-settings-agentspage-svelte.md)
- [Plugins: Package workspace](src-web-settings-pluginspage-svelte.md)
- [Skills: Bundle explorer with Editor workbench](src-web-settings-skillspage-svelte.md)
- [MCP servers: Configuration map](src-web-settings-mcpserverspage-svelte.md)
- [Runners: Gateway desk](src-web-settings-runnerspage-svelte.md)
- [Settings: Compact controls](src-web-settings-management-svelte.md)

## Portal behavior

Retain the [design system](../../DESIGN.md), [navigation order and routes](../../src/web/shell/routes.ts),
repository history, narrow navigation, skip link, keyboard preferences,
focus restoration, build provenance and quota. Keep errors, partial reads,
stale data and empty results distinct. Catalog badges use the same reads
as their pages; a partial page is not a total.

When a link opens a run, [queue bookmarks](../../src/web/shell/context.ts)
keep the filters and originating control in owner-scoped memory. Back loads
fresh records before returning focus. Only the lookup key travels in history.
Use [pane dividers](../../src/web/shell/PaneDivider.svelte) for adjustable
workspaces. Keyboard arrows move the boundary; Home and End reach the limits;
Enter and a double-click reset it.

The rail footer opens the [keyboard shortcuts dialog](../../src/web/shell/ShortcutsDialog.svelte).
Combine the portal, list and go-to shortcuts with the existing
[shortcut mode](../../src/web/shell/ShortcutSetting.svelte) in that dialog:
On, Require Alt or Off. Keep the palette and list keys available, restore
focus on close and retain the browser preference. The selected Settings
study is the interaction reference for this shell-wide change.

Keep the existing sign-in, setup, connection workbench and not-found
flows. Apply the same record, spacing, keyboard and recovery conventions.
Use real data, not the sample navigation counts, metrics, synthetic code
or study switches. Verification includes long names, zoom, reduced motion,
keyboard interaction and resizing at 1440, 1080, 616 and 390 CSS pixels.

## Active Sessions attention

Show questions in amber, selection in violet, and incomplete reads with explicit text on a neutral sheet. See [Active Sessions](../../src/web/ActiveSessions.svelte) and its [browser tests](../../src/web/ActiveSessions.test.ts) for state semantics.

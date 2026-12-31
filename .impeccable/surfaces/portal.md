---
version: 1
slug: "portal"
primary_target: "src/web/shell/AppShell.svelte"
related_targets: ["src/web/shell/layout/Rail.svelte","src/web/shell/layout/TopBar.svelte","src/web/shell/layout/PageHeader.svelte","src/web/shell/feedback/ShortcutSetting.svelte","src/web/shell/feedback/ShortcutsDialog.svelte","src/web/shell/layout/ScopePicker.svelte","src/web/shell/layout/AccountMenu.svelte","src/web/shell/layout/PaneDivider.svelte","src/web/shell/feedback/CommandPalette.svelte","src/web/shell/layout/DesktopControls.svelte","src/web/shell/feedback/FindBar.svelte"]
---

# Software Factory portal

Mode: operate. One owner supervises work across repositories. These briefs
describe the Svelte portal. The
[route map](../../docs/architecture/diagrams/x1-portal-sitemap.md) identifies the actual entry points.

## Direction contract

**THESIS:** A personal control room that shows, in one look, what needs you, what is moving and what it cost. It refuses a dashboard of tiles and a chat-first agent surface.

**OWN-WORLD:** Production Proof, light except for the raw activity log, the brainstorm star field and tooltips. Folded factory mark, pale rail, lilac command bar, white ruled sheets, indigo primary actions and violet selection. Amber for decisions and the exceptions in the [product brief](../../PRODUCT.md), neutral outlines for operations, blue for working, green for ready, slate for waiting, red for failed and a dashed outline for unknown. Segoe UI with tabular figures, compact 13px lists and 14px reading text.

**STORY:** See outstanding decisions across all repositories, even when scoped. Reach the exact record within two clicks, decide and return without losing context. Reading never launches work.

**FIRST VIEWPORT:** At 1080 × 720 keep the 208px rail and 44px bar with scope, search, freshness, Needs you, weekly credits and account. In the desktop app the bar begins with Back, Forward and Reload. Compact search before wrapping. Keep primary actions in reach, the summary and first decision above the fold.

## Work areas

- [Overview: More room for evidence](src-web-slices-overview-overviewpage-svelte.md)
- [Runs: Stage map](src-web-slices-runs-runspage-svelte.md)
- [Issues: Inline work order](src-web-slices-issues-issuespage-svelte.md)
- [Brainstorming: Event horizon](src-web-slices-issues-issuespage-svelte.md#brainstorm-with-ai-event-horizon)
- [Pull requests: Query bar](src-web-slices-pull-requests-pullrequestspage-svelte.md)
- [Insights: Provider flow and Evidence grid](src-web-slices-insights-insightspage-svelte.md)
- [Individual run: Evidence ledger](src-web-slices-runs-rundetailpage-svelte.md)

## Factory areas

- [Information: Runtime switchyard](src-web-slices-information-informationpage-svelte.md)
- [Repositories: Setup sheet](src-web-slices-repositories-repositoriespage-svelte.md)
- [Jobs: Pinned output with Run ledger](src-web-slices-jobs-jobspage-svelte.md)
- [Agents: Definition editor with Open files](src-web-slices-agents-agentspage-svelte.md)
- [Plugins: Package workspace](src-web-slices-plugins-pluginspage-svelte.md)
- [Skills: Bundle explorer with Editor workbench](src-web-slices-skills-skillspage-svelte.md)
- [MCP servers: Configuration map](src-web-slices-mcp-servers-mcpserverspage-svelte.md)
- [Settings: Compact controls](src-web-slices-settings-settingspage-svelte.md)

## Portal behavior

Retain the [design system](../../DESIGN.md), [navigation order and routes](../../src/web/shell/routing/routes.ts),
repository history, narrow navigation, skip link, keyboard preferences,
focus restoration, build provenance and quota. Keep errors, partial reads,
stale data and empty results distinct. Catalog badges use the same reads
as their pages; a partial page is not a total.

When a link opens a run, [queue bookmarks](../../src/web/shell/context.ts)
keep the filters and originating control in owner-scoped memory. Back loads
fresh records before returning focus. Only the lookup key travels in history.
Use [pane dividers](../../src/web/shell/layout/PaneDivider.svelte) for adjustable
[workspaces](../design-full.md#evidence-and-file-workspaces).

The rail footer opens the [keyboard shortcuts dialog](../../src/web/shell/feedback/ShortcutsDialog.svelte).
Combine the portal, list and go-to shortcuts with the
[shortcut mode](../../src/web/shell/feedback/ShortcutSetting.svelte) in that dialog:
On, Require Alt or Off. Keep the palette and list keys available, restore
focus on close and retain the browser preference. The account menu repeats the mode
setting and adds list density.

In a browser, nothing shows that there is a desktop app. In the app, controls that only it has
sit where they're needed: page controls in the bar, **Show workspace** on a run and a **Desktop**
tab in Settings. Name the file manager as the system does. The app's own pages use the
portal's colors, and its icon is the folded factory mark. For the menu bar on macOS it is one
color, because the system tints it.

Keep the existing sign-in, setup and not-found flows. Apply the same record, spacing, keyboard and recovery conventions.
Use real data. Verification includes long names, zoom, reduced motion,
keyboard interaction and resizing at 1440, 1080, 616, 390 and 320 CSS pixels.

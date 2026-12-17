---
version: 1
slug: "src-web-slices-settings-settingspage-svelte"
primary_target: "src/web/slices/settings/SettingsPage.svelte"
related_targets: ["src/web/slices/loadouts/DefaultLoadouts.svelte","src/web/slices/runners/RelaySettings.svelte"]
---

# Software Factory Settings page

Mode: operate. [Settings](../../src/web/slices/settings/SettingsPage.svelte)
at `/settings` and `/setup`. See the [portal](portal.md) for shortcuts.

## Direction contract

**THESIS:** Separate account access, agent responsibilities and execution
boundaries. Keep each save action next to the settings it affects.

**OWN-WORLD:** Follow the [portal](portal.md). Use a neutral outline when
action is needed. Do not use amber for operational status. Keep identifiers,
branches, tool names and keycaps in monospace.

**STORY:** Inspect a connection, select one lifecycle phase and configure
its model (with [loadout previews](../../src/web/slices/loadouts/DefaultLoadouts.svelte)
for planner, implementer and reviewer pinned into BYOC runs when started). Check
the runtime prerequisites without losing those edits. Keep run defaults, role
loadouts, team policy (`off`, `factory_managed` only, or `all` enabling
GitHub-managed, factory-managed and BYOC) and runner settings separate.

**FIRST VIEWPORT:** Attach `Connections`, `Agentic Runs` and `Managed Runtimes`
to the sheet. Use a resizable phase index beside the active configuration,
and a compact horizontal runtime selector above aligned settings rows.
Reflow the controls without colliding labels or status badges.

## Surface specifics

- Connections keeps identity, GitHub App access, repository and artifact
  branch status, Copilot accounts, catalog, quota and recovery controls.
- Agentic Runs has Planner, Implementer, Reviewer and Merger sub-tabs, each
  with its own model. Do not offer `Match all to Planner`. Keep the work
  mode and role model save separate from the three
  [loadout previews](../../src/web/slices/loadouts/DefaultLoadouts.svelte). Merger
  is model-only. Tool counts are advisory. Saved loadouts are pinned into
  BYOC runs at start (GitHub-managed and factory-managed runs ignore them).
- Managed Runtimes has GitHub, Factory and BYOC sub-tabs. Keep permissions
  and cloud model restrictions visible. Keep host and local concurrency
  (1-8) distinct from the runner account limit (1-64). Show BYOC Setup
  inside BYOC, not as a fourth primary tab. Share the existing
  [Runners](src-web-slices-runners-runnerspage-svelte.md) settings and behavior.
  BYOC dispatch requires Team runs set to `all`, an online paired runner
  with an active Copilot grant, and a working container engine. Keep the
  three team policies and frontend evidence requirement available.
- The shell footer opens the shortcut dialog instead of Preferences. Preserve
  signed-out access, keyboard navigation, visible focus, unsaved fields,
  prior deep links, version conflicts and CSRF protection. Route old
  shortcut hashes to the dialog, not an empty panel.

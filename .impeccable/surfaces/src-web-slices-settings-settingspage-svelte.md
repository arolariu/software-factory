---
version: 1
slug: "src-web-slices-settings-settingspage-svelte"
primary_target: "src/web/slices/settings/SettingsPage.svelte"
related_targets: ["src/web/slices/settings/components/AgenticSettingsTab.svelte","src/web/slices/settings/components/RuntimesSettingsTab.svelte","src/web/slices/settings/components/ConnectionsSettingsTab.svelte","src/web/slices/settings/components/SetupClaimPanel.svelte","src/web/slices/repo-connectors/LocalGitConnect.svelte","src/web/slices/settings/components/DesktopSettingsTab.svelte"]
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
its model. Check runtime prerequisites without losing those edits. Keep
run defaults separate from Team runs policy and the owner libraries.

**FIRST VIEWPORT:** Attach `Connections`, `Agentic Runs` and `Managed Runtimes`
to the sheet. Use a resizable phase index beside the active configuration,
and a compact horizontal runtime selector above aligned settings rows.
Reflow the controls without colliding labels or status badges.

## Surface specifics

- Connections keeps identity, GitHub App access, Classic Git repositories,
  repository and artifact branch status, Copilot accounts, catalog, quota and
  recovery controls. **Use for all phases** in the catalog stages one model for
  every role until the owner saves.
- Agentic Runs has Planner, Implementer, Reviewer and Merger sub-tabs, each
  with its own model. Keep the work mode and model save together. Link to Agents, Skills, Plugins and MCP
  servers for editing and inspection, not for authorizing execution.
- Managed Runtimes has GitHub and Factory tabs. Keep permissions and
  cloud model restrictions visible. Preserve device labels, local
  concurrency (1-8), all three team policies and frontend evidence settings.
- Desktop is there only in the desktop app. It has five switches, for
  notifications, starting at sign-in and staying awake, then the app's version
  and its folders. A switch saves at once and goes back if that fails.
- The shell footer opens the shortcut dialog. Preserve
  signed-out access, keyboard navigation, visible focus, unsaved fields,
  prior deep links, version conflicts and CSRF protection. Route old
  shortcut hashes to the dialog, not an empty panel.

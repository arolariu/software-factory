---
version: 1
slug: "src-web-settings-management-svelte"
primary_target: "src/web/settings/Management.svelte"
related_targets: ["src/web/settings/DefaultLoadouts.svelte","src/web/shell/ShortcutSetting.svelte"]
---

# Software Factory Settings page

Mode: operate. [Settings](../../src/web/settings/Management.svelte) at `/settings`
and `/setup` covers identity, repository connections, Copilot access and quota,
model defaults, loadout previews, run policy, visual evidence and shortcuts.

## Direction contract

**THESIS:** Organize related settings into four tabs on a single ruled sheet.
Keep each status and save action next to the settings it describes.

**OWN-WORLD:** Follow the [portal](portal.md). Use a neutral outline when
action is needed. Do not use amber for operational status. Keep identifiers,
branches, tool names and keycaps in monospace.

**STORY:** Show four model selectors, but only the planner, implementer and
reviewer have [loadout previews](../../src/web/settings/DefaultLoadouts.svelte)
(pinned into BYOC runs when started). The tool count is advisory. Team runs has
three policies: `off`, `factory_managed` only, or `all` (enabling GitHub-managed,
factory-managed and BYOC when a paired runner is online with Copilot and a
working container engine).

**FIRST VIEWPORT:** Beneath the Settings header, attach `Connections`,
`Crew & Loadouts`, `Compute & Runs` and `Preferences` directly to the active
panel. Keep the tabs and their status badges visible above the panel content.

**FORM:** Flush Folder Blueprint Tabs + Ruled Ledger, owner-selected from Round 2 & Round 3 drafts inside Production Proof; `seed:1f1eb6ae02f32b3d`.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Surface specifics

- Keep all four stations strictly single-column inside one full-width ruled ledger (`max-inline-size: 70rem`), with compact instrument density.
- Tabpanels preserve unsaved state across tab switches and support full WAI-ARIA `tablist`/`tab`/`tabpanel` keyboard navigation (ArrowLeft, ArrowRight, Home, End) plus URL hash sync (`#connections`, `#crew`, `#compute`, `#preferences` / `#keyboard-shortcuts`).
- No fake controls or decorative chrome: every meter, badge, lane pill, and keycap reflects live portal state or real configuration.
- Respect all existing security, CSRF, optimistic-concurrency (`version`), and accessibility invariants (including amber reserved for attention/warnings, visible focus rings, and keyboard shortcuts available while signed out).

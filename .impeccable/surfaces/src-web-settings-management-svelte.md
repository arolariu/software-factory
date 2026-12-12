---
version: 1
slug: "src-web-settings-management-svelte"
primary_target: "src/web/settings/Management.svelte"
related_targets: ["src/web/settings/DefaultLoadouts.svelte","src/web/shell/ShortcutSetting.svelte"]
---

# Software Factory Settings page

Mode: operate. Covers `/settings` (and `/setup` alias), implemented in `src/web/settings/Management.svelte`, `src/web/settings/DefaultLoadouts.svelte`, and `src/web/shell/ShortcutSetting.svelte`. One person per instance configures identity, repository & artifact-branch connections, Copilot access & quota, agent crew models & BYOC default loadouts, team-run runtime lanes, visual evidence guardrails, and keyboard shortcuts.

## Direction contract

**THESIS:** A single-column flush-folder blueprint ledger that turns a 3,000px settings scroll into four live-status stations fused directly into a crisp white ruled sheet. It refuses multi-column card dashboards and loose stacked forms.

**OWN-WORLD:** Production Proof, light and flat: cool `#f7f8fd` canvas, `#eef0fb` inactive stepped folder tabs, `#ffffff` ruled ledger sheet with `#d4d7e8` dividers, `#413a9d` active tab top border and primary actions, `#e9e7fb` violet selection, green ready badges, blue mode badges, neutral action outlines for owner action needed, slate for waiting/pending metadata, and red for destructive actions and hard limits. Amber stays reserved strictly for work waiting on a human answer elsewhere in the portal (never used for operational settings badges). Segoe UI with tabular numerals; Consolas only for provenance, identifiers, branches, tool names, and keycaps.

**STORY:** The owner reads instance health across the four flush blueprint tabs at a glance, clicks straight to the station they need (Connections, Crew & Loadouts, Compute & Runs, or Preferences), uses inline visual instruments (wiring rails, quota bars, 4-role pipeline strip, 25-segment tool meter, 3-lane runtime switch, Before/After evidence preview, interactive keycap sandbox), and saves with immediate confirmation.

**FIRST VIEWPORT:** At 1080 × 720, the shared portal rail and top bar remain unchanged. Below the compact Settings header and instance badge sit the four flush-joined Blueprint Tabs (`Connections`, `Crew & Loadouts`, `Compute & Runs`, `Preferences`) directly attached to the single-column ruled ledger sheet—zero gap, no two-column split, with the active station's full interactive controls visible above the fold.

**FORM:** Flush Folder Blueprint Tabs + Ruled Ledger, owner-selected from Round 2 & Round 3 drafts inside Production Proof; `seed:1f1eb6ae02f32b3d`.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Surface specifics

- Keep all four stations strictly single-column inside one full-width ruled ledger (`max-inline-size: 70rem`), with compact instrument density.
- Tabpanels preserve unsaved state across tab switches and support full WAI-ARIA `tablist`/`tab`/`tabpanel` keyboard navigation (ArrowLeft, ArrowRight, Home, End) plus URL hash sync (`#connections`, `#crew`, `#compute`, `#preferences` / `#keyboard-shortcuts`).
- No fake controls or decorative chrome: every meter, badge, lane pill, and keycap reflects live portal state or real configuration.
- Respect all existing security, CSRF, optimistic-concurrency (`version`), and accessibility invariants (including amber reserved for attention/warnings, visible focus rings, and keyboard shortcuts available while signed out).

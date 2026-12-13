---
version: 1
slug: "src-web-settings-pluginspage-svelte"
primary_target: "src/web/settings/PluginsPage.svelte"
related_targets: ["src/web/settings/PluginIde.svelte", "src/web/settings/plugin-client.ts"]
---

# Plugins Portal (Package Blueprint + Embedded IDE)

Mode: operate. Covers the factory-wide Plugins tab (`src/web/settings/PluginsPage.svelte` + `PluginIde.svelte`), placed in the left rail's Factory group between Jobs and Skills (`/settings/plugins`). One owner creates, uploads (`.zip`), inspects, edits, versions, exports, configures inline MCP secrets for, archives, and deletes Copilot SDK plugin packages destined for future BYOC and factory-managed session injection.

## Direction contract

**THESIS:** A clickable 4-part Package Blueprint strip crowns an embedded file tree and live editor so package composition, missing MCP secrets, and `/loadout` runtime delivery stay visible while authoring. It refuses a card grid of packages, modal-first upload wizards, and separate edit pages.

**OWN-WORLD:** Production Proof, light only, inherited verbatim from `DESIGN.md` and `portal.css`. Lilac top bar (`#eef0fb`), pale proof rail (`#f0f1fa`) with Plugins in the Factory group, white flat ruled sheets (`#ffffff`, `#d4d7e8` dividers), violet selection (`#e9e7fb`), and action indigo (`#413a9d`). Question-only amber (`#fff0d7` / `#81410e`) strictly reserved for unset MCP secrets or pending owner actions; blue for delivered parts/runtime targets, green for ready, slate for archived, red outline for Delete with solid red strictly on `Delete permanently`. Segoe UI with tabular figures and Consolas strictly for plugin names, file paths, SHA-256 hashes, and code/Markdown content.

**STORY:** The owner sees which plugins are ready or need an MCP secret, opens a plugin to inspect its 4-part blueprint and edit files in-place into immutable SHA-256 versions, stores write-only MCP secrets inline in the vault, previews `/loadout` injection, or uploads/scaffolds a new package in two clicks.

**FIRST VIEWPORT:** At 1440 × 900 and 1080 × 720, the 208px rail (`Plugins` active under `Factory`), 44px lilac top bar, `Plugins` page header with `Hide list`, `Upload .zip…`, and `+ New plugin` at top right, then a two-sheet split: a collapsible 272px Plugin Register beside a unified right sheet topped by the plugin header, 4-part clickable Blueprint Strip + Runtime Injection target, and a categorized file tree paired with the tabbed live editor (`Edit` / `Preview` / `Diff` / `MCP` / `Loadout`).

**FORM:** Package Blueprint + Embedded IDE, the roll's assigned lead, dealt beside Fleet Table + Docked IDE Drawer and 3-Pane Package Studio; `seed:239e02c1fc78706b`. Code-led Operate build matching `.impeccable/mocks/plugins-prototype.html`. Signature interaction: clicking any segment in the 4-part Package Blueprint Strip filters the categorized file tree in place (or opens inline MCP secret management), while editing any file enables live diffing and immutable `Save as vN` versioning without leaving the workbench.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

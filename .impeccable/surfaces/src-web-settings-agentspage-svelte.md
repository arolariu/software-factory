---
version: 1
slug: "src-web-settings-agentspage-svelte"
primary_target: "src/web/settings/AgentsPage.svelte"
related_targets: ["src/web/settings/AgentDetail.svelte","src/web/settings/AgentEditor.svelte"]
---

# Agents catalog and editor

Mode: operate. Covers the Factory Agents catalog (`AgentsPage.svelte`), full inspector with git revision diff (`AgentDetail.svelte`), and dual-mode `.agent.md` editor (`AgentEditor.svelte`). One owner manages the four read-only factory-managed run-phase defaults (`planner`, `implementer`, `reviewer`, `merger`) and custom agent definitions stored on the `software-factory/agents` git branch.

## Direction contract

**THESIS:** A personal specification register that separates the four immutable run-phase defaults from owner-authored custom agents while keeping a selected agent's metadata, git provenance, and `.agent.md` prompt excerpt immediately readable beside the list. It refuses generic tile dashboards, hardcoded model strings on factory defaults, and modal-only editing.

**OWN-WORLD:** Production Proof, light only. Pale proof rail (`#f0f1fa`) with `Agents` beside `Skills`, white ruled record sheets (`#ffffff`) over `#f7f8fd` canvas, lilac-tinted headers (`#f4f4fa`), violet active row tint (`#e9e7fb`), phase chips in blue (`#e8eefa`/`#234a8c`), custom status in green (`#e3f1e7`/`#1d6738`), amber (`#fff0d7`/`#81410e`) strictly for upload collision decisions, and red (`#fce8ea`/`#bc2634`) for delete confirmation. Segoe UI for UI copy and Consolas for slugs, SHAs, and `.agent.md` source.

**STORY:** The owner opens `Agents`, sees all four factory-managed run-phase defaults (bound to factory-configured models in Settings) and any custom agents in one scan, previews any definition in the sticky brief without losing list context, duplicates a default or creates/generates/uploads a custom agent in a synced Structured ↔ Raw `.agent.md` editor, and inspects version diffs on the `software-factory/agents` branch.

**FIRST VIEWPORT:** At 1080 × 720 and 1440 × 900, the 208px Factory rail (with `Agents` above `Skills`), the 44px top bar, a `PageHeader` with `Upload .agent.md`, `Generate with AI`, and `New agent` at top right, and a two-column split: stacked `Factory-managed defaults` (4 rows) and `Custom agents` sheets on the left, paired with the sticky selected-agent brief on the right.

**FORM:** Stacked Sheets + Sticky Brief, candidate 3 (index 7) on the grounded surface list, dealt beside Dual-Pane Prompt Ledger and Run Pipeline + Custom Registry; `seed:f42366ef84ba9094`. Matches the approved layout and `.impeccable/mocks/decision/stacked-brief.html` with factory-configured model bindings.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

---
version: 1
slug: "src-web-settings-mcpserverspage-svelte"
primary_target: "src/web/settings/McpServersPage.svelte"
related_targets: ["src/web/settings/McpServerDetail.svelte","src/web/settings/McpServerEditor.svelte"]
---

# MCP Servers

Mode: operate. Covers the `/settings/mcp-servers` route (`src/web/settings/McpServersPage.svelte`) and its inline detail and editor views (`src/web/settings/McpServerDetail.svelte`, `src/web/settings/McpServerEditor.svelte`), exposed in the Factory group of the left rail alongside Information, Jobs, Skills, Runners, and Settings. One owner configures versioned MCP servers, locks write-only target-pinned secrets in the Vault, reviews and accepts live HTTP tool listings and schema diffs, imports Copilot CLI / VS Code JSON configurations, and inspects the read-only built-in `software-factory` core server.

## Direction contract

**THESIS:** A playful, high-craft technical infographic workbench where a compact live telemetry & zero-leak gateway cutaway ribbon crowns a simultaneous 3-pane inspector — keeping the server index, tool specimens & schema diffs, and vault secret cartridges + vertical version spine visible together with zero tab-switching. It refuses a sparse single-column link list and modal-hidden forms.

**OWN-WORLD:** Production Proof, light only, inherited verbatim from `DESIGN.md` and `portal.css`. Cool paper canvas (`#f7f8fd`), pale proof rail (`#f0f1fa`), lilac headers (`#eef0fb`), flat white ruled sheets (`#ffffff`, `#d4d7e8` hairline dividers), violet selection (`#e9e7fb`), action indigo (`#413a9d`), blue (`#2f5fa7`) for remote HTTP / listed tools, green (`#2f7d4a`) for verified / ready / confirmed vault seals, and red (`#bc2634`) for vault wall boundary, destructive confirmation, and missing-secret blockers. Question-only amber (`#fff0d7` / `#81410e`) is strictly reserved for owner decisions owed (pending tool-listing reviews, moved-target re-listings, and unconfirmed secrets). Segoe UI with tabular numerals for counts and ratios; Consolas strictly for server slugs, tool names, endpoints, `${SECRET}` placeholders, schemas, diffs, and version tags.

**STORY:** The owner immediately grasps how MCP tools safely reach BYOC runners without leaking Vault secrets, spots any pending tool review or missing secret at a glance, clicks any server in the left index to inspect its live gateway circuit, tool specimens, schema diffs, target-pinned secret cartridges, and immutable version spine simultaneously, or imports Copilot/VS Code JSON with automatic secret extraction.

**FIRST VIEWPORT:** At 1080 × 720 and 1440 × 900, the shared shell stays unchanged (`MCP servers` active in the Factory rail group). Beneath the compact `MCP servers` header (`Import JSON…` and `New server` actions), a full-width Compact Telemetry Ribbon displays three flat ruled infographic zones: Vault Seal readiness, an interactive-state inline SVG Zero-Leak Factory MCP Gateway Cutaway (showing the red dashed Vault Wall where secrets stop), and a segmented 25-unit Tool Mix & Capability Gauge. Directly below sits the 3-Pane Workbench: a 260px left Server Index (`Archived` toggle + ruled rows with transport badges, tool/secret facts, and decision flags), a spacious center pane for the selected server's tools, pending schema diffs, and inline listings (or a rich Fleet Field Guide before a server is selected), and a 305px right Vault & Version Spine showing secret cartridges with 1px bracketed setting references, endpoint envelope, and a vertical beaded version timeline.

**FORM:** Compact Telemetry Ribbon + 3-Pane Workbench (Variation C, evolved from Round 1's dealt lead Factory Tool-Anatomy Field Sheet fused with Gateway Pipeline & Patchbay; position 3 on the ordered candidate list); `seed:8fccb627a5e18a07`. Code-led Operate build matching `.impeccable/mocks/decision/r2-collapsible-telemetry-workbench.html`. Signature interaction: selecting any server in the left index updates the top Gateway Cutaway SVG circuit (switching live between Built-in Runner Native, Guarded HTTPS + Vault Wall + Hash Pin, and Local Sandboxed stdio states) while opening its simultaneous Tool/Diff center pane and Vault Cartridge + Vertical Version Spine right pane in place without losing fleet context.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Surface specifics

- Preserve 100% of existing API routes, CSRF writes, error explanations, secret write-only guarantees (values never remain in DOM or inputs), and `McpServersPage.test.ts` interaction semantics.
- Never issue unmocked extra network requests on mount; derive ribbon telemetry truthfully from `/api/settings/mcp-servers` and the selected `/api/settings/mcp-servers/:id`.
- Avoid all craft-floor bans: no kickers/eyebrows above headings, no one-sided accent bars on rounded boxes, no nested cards, and no decorative amber.
- All inline SVG schematic illustrations use consistent stroke weights, semantic text companions, and `prefers-reduced-motion` safety.

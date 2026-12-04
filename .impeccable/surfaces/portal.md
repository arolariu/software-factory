---
version: 1
slug: "portal"
primary_target: "src/web/AppShell.svelte"
related_targets: []
---

# Software Factory portal canvases

Mode: operate. Covers the Svelte portal. One person per instance, its owner and only requester, supervises their own runs. Keep today's workbench shell until step 2 brings the rail and top bar.

## Direction contract

**THESIS:** A personal control room that shows, in one look, what needs you, what is moving and what it cost. It refuses a dashboard of tiles and a chat-first agent surface.

**OWN-WORLD:** Production Proof, grown, and light only. A lilac top bar; a pale proof rail that holds the navigation; white ruled record sheets; violet selection and open row. Amber for decisions only and a neutral outline for actions; then blue for working, green for ready, slate for waiting, red for failed, and a dashed outline for unknown. Segoe UI with tabular figures; compact 13px lists and roomy 14px reading.

**STORY:** The person sees what needs them, opens that exact item in two clicks, decides, and comes back to a portal that updates in place.

**FIRST VIEWPORT:** At 1080 × 720, a 208px rail and a 44px top bar holding scope, search, freshness, the needs-you pill and weekly credits. The summary strip and Needs you sit above the fold, and primary actions sit at each page's top right.

**FORM:** Control room, the roll's assigned lead, dealt beside Floor register and Production line; `seed:fe8c15524e5a3bca`. The build matches `docs/superpowers/specs/2026-11-28-portal-control-room/overview.png`.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Active Sessions attention

Keep the header link as the only entry point and the current issue view as the default. At 1080 × 720, place freshness and Refresh in the heading, then the three attention counts, two filters, and the first session row. Show questions in amber, selection in violet, and incomplete reads with explicit text on a neutral sheet. See the [behavior design](../../docs/superpowers/specs/2026-11-26-active-sessions-attention-design.md) for data ownership and state semantics.

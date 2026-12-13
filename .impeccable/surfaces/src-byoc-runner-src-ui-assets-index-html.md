---
version: 1
slug: "src-byoc-runner-src-ui-assets-index-html"
primary_target: "src-byoc/runner/src/ui/assets/index.html"
related_targets: ["src-byoc/runner/src/ui/assets/app.css","src-byoc/runner/src/ui/assets/app.js"]
---

# BYOC Runner Embedded Configuration UI

Mode: operate. Covers the embedded loopback web UI (`factory-runner ui`) served by `src-byoc/runner/src/ui.rs` from `src-byoc/runner/src/ui/assets/{index.html, app.css, app.js}`. Serves both non-technical desktop owners and technical server operators over `127.0.0.1` with zero external network fetches and strict `style-src 'self'` CSP.

## Direction contract

**THESIS:** A Flush Folder Blueprint Ledger that turns a tall stacked form dump into four live-status configuration stations (`Connection`, `Host Readiness`, `Resources`, `Service & Paths`) fused directly onto one flat white ruled sheet—matching Software Factory's `/settings` workbench while refusing floating card grids and competing primary CTAs.

**OWN-WORLD:** Production Proof, light-only and flat: cool `#f7f8fd` canvas, `#eef0fb` lilac command bar and inactive stepped folder tabs, `#ffffff` ruled ledger sheet with `#d4d7e8` dividers, `#413a9d` active tab top border and primary actions, `#e9e7fb` violet expanded-row selection, `#2456a5` focus outlines (2px offset), green Ready, blue Working/Notes, slate Waiting, red Failed/Destructive, and amber reserved strictly for human-decision states (`needs_copilot`, `pending_claim`). Segoe UI with tabular numerals; Consolas only for provenance, paths, keys, tickets, check identifiers, and CLI commands.

**STORY:** The owner immediately reads connection, host readiness, resource capacity, and background-service health across the four flush tabs, clicks straight to any station, inspects plain-language or raw Doctor evidence in place, previews live CPU/RAM/Disk session capacity as they tune limits, validates pairing tickets safely before connecting, and saves or toggles the service without focus loss during 4s polling.

**FIRST VIEWPORT:** At 1080 × 720, the compact lilac topbar holds runner identity, version chip, live link and service status badges, and `Close UI`. Directly below sit the four flush-joined Blueprint Folder Tabs fused seamlessly to the ruled ledger sheet—zero gap, showing the active station's full interactive controls above the fold.

**FORM:** Flush Folder Blueprint Ledger (Variant 1 of 5, owner-selected from interactive Production Proof variants); `seed:4253260370da13d2`.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Surface specifics

- Strictly zero external fetches, zero inline `<style>` or `style="..."` attributes (strict `style-src 'self'` CSP), and zero inline event handlers (`script-src 'self'`). Use native `<progress>` for dynamic capacity meters.
- Preserve `<meta charset="utf-8">` verbatim in `index.html` for `ui.rs` session-token meta injection, and preserve `.auth-notice` styling in `app.css` for `UNAUTHENTICATED_HTML`.
- Keyed/diffed rendering on 4-second polling so keyboard focus and active edits are never disrupted.
- Full WAI-ARIA `tablist`/`tab`/`tabpanel` keyboard navigation (`ArrowLeft`, `ArrowRight`, `Home`, `End`) with URL hash sync (`#connection`, `#readiness`, `#resources`, `#service`).

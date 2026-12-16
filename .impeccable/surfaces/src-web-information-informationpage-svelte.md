---
version: 1
slug: "src-web-information-informationpage-svelte"
primary_target: "src/web/information/InformationPage.svelte"
related_targets: ["src/web/information/RuntimeSwitchyard.svelte","src/web/information/InformationReport.svelte","src/web/information/information-content.ts","src/web/information/runtime-information.ts"]
---

# Software Factory Information page

Mode: read. Covers the `/information` route. The owner already understands the
portal shell and wants a deeper explanation of what Software Factory is, how a run
moves and why each runtime differs.

## Direction contract

**THESIS:** Trace one issue through the runtime switchyard across all three live
execution runtimes — GitHub-managed, factory-managed and Bring-Your-Own-Compute
(BYOC) — to a draft PR.

**OWN-WORLD:** Production Proof, kept light and flat: cool paper, lilac framing,
white ruled report sheets, action-indigo route ink and focused proof records.
Segoe UI carries the reading hierarchy; provenance details use the existing mono
voice only where they are source identifiers.

**STORY:** Select a station to see who acts, where the code runs and what to
check, and compare the same stage across GitHub-managed, factory-managed and
Bring-Your-Own-Compute (BYOC) execution. The BYOC lane explains runner pairing,
hardened session containers, pinned loadouts, remote HTTPS MCP calls and
single-PR v1 BYOC runs (while keeping deferred multi-PR swarm and local stdio
MCP sandboxing distinct). Each BYOC record must make sense when opened directly.

**FIRST VIEWPORT:** At 1080 x 720 the owner decision and evidence chain lead
into the full map. Below it keep all three report headers and the selected
record in view, with the explanation and evidence beside the field values.
The full comparison follows, with field filters and exact descriptions.

**FORM:** Runtime switchyard, structure 7, first card, `seed:b391d3cd995055ac`.
Selected target: `info-route.html`. Keep route focus and finite trace
motion from the earlier field report (`seed:bcc9911ddc189d94`).

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Surface specifics

- Interaction is read-only: buttons reveal local explanatory records and never
  choose a runtime for a run, mutate product state or make a request.
- Exactly three openable report sections remain present: The factory, The
  runtimes and Production path.
- Keep all 15 stations keyboard accessible and all 17 records reachable.
  Every switchyard item opens the matching detailed record.
- Keep the comparison table and individual records aligned with the
  [runtime matrix](../../docs/architecture/runtime-capability-matrix.md).
  Use [one set of fields](../../src/web/information/runtime-information.ts)
  for both. All three runtimes — GitHub-managed, factory-managed and BYOC — are
  live for GitHub.com issue runs (with BYOC multi-PR swarm, session parking and
  local stdio MCP sandboxing still deferred).
- Motion is finite and reduced-motion safe; the text is present before animation.

---
version: 1
slug: "src-web-slices-information-informationpage-svelte"
primary_target: "src/web/slices/information/InformationPage.svelte"
related_targets: ["src/web/slices/information/RuntimeSwitchyard.svelte","src/web/slices/information/InformationReport.svelte","src/web/slices/information/information-content.ts","src/web/slices/information/runtime-information.ts"]
---

# Software Factory Information page

Mode: read. Covers the `/information` route. The owner already understands the
portal shell and wants a deeper explanation of what Software Factory is, how a run
moves and why each runtime differs.

## Direction contract

**THESIS:** Trace one GitHub.com issue to a draft PR through the two
execution paths: GitHub-managed and factory-managed.

**OWN-WORLD:** Production Proof, kept light and flat: cool paper, lilac framing,
white ruled report sheets, action-indigo route ink and focused proof records.
Segoe UI carries the reading hierarchy; provenance details use the existing mono
voice only where they are source identifiers.

**STORY:** Select a station to see who acts, where the code runs and what to
check. Compare the same stage across both runtimes. Each record must make
sense when opened directly.

**FIRST VIEWPORT:** At 1080 x 720 the owner decision and evidence chain lead
into the full map. Below it keep all three report headers and the selected
record in view, with the explanation and evidence beside the field values.
The full comparison follows, with field filters and exact descriptions. The header
searches records and switches to short descriptions, which hide field notes and evidence.

## Surface specifics

- Interaction is read-only: buttons reveal local explanatory records and never
  choose a runtime for a run, mutate product state or make a request.
- Exactly three openable report sections remain present: The factory, The
  runtimes and Production path.
- Keep all 11 stations keyboard accessible and all 13 records reachable.
  Every switchyard item opens the matching detailed record.
- Keep the comparison table and individual records aligned with the
  [runtime matrix](../../docs/architecture/runtime-capability-matrix.md).
  Use [one set of fields](../../src/web/slices/information/runtime-information.ts)
  for both. Only factory-managed runs are available for Classic Git.
- Motion is finite and reduced-motion safe; the text is present before animation.

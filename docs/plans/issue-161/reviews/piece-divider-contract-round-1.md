# Review: `divider-contract` round 1

## Summary

The reviewed commit satisfies the approved piece scope without touching the
protected plan or implementation outside the four target paths. The existing
`PaneDivider` remains the single resize primitive: callers that omit the new
controls retain the previous-sibling behavior, while `endPane` still reverses
pointer and keyboard direction.

The leading-pane contract is explicit through `controlledPane` and
`direction`. It supplies `aria-controls`, grows in the positive direction, and
continues to expose the existing separator role, orientation, label, value,
minimum and maximum attributes. Tests cover the new direction while retaining
the prior pane and end-drawer cases.

Drag movement now updates the controlled size without writing to storage on
every pointer event. Pointer-up, pointer-cancel, lost capture and window blur
finalize the active pointer once, preserve the bounded value, and release
capture when the browser still holds it. Competing pointer IDs remain ignored.
Keyboard resizing and reset continue to write immediately, and automatic
viewport clamps do not persist.

The preference extension is opt-in: strict static bounds reject missing,
non-numeric, non-finite, too-small and too-large values while still allowing a
valid saved value to be clamped to the current dynamic maximum. Existing pane
callers retain their prior clamp behavior. Corrupt and denied storage remains
safe through the existing guarded reads and writes.

No blocking defects were found. The piece is approved for the dependent rail
integration session.

## Verification

- Targeted UI suite: 2 files and 13 tests passed.
- TypeScript and Svelte checks: `npm run check` passed with no diagnostics.
- Broader server/shared suite: 230 files passed, with 3,844 tests passed and
  4 skipped.
- Reviewed the four-file commit delta and confirmed no protected plan changes.

```json
{
  "schemaVersion": 2,
  "pieceId": "divider-contract",
  "round": 1,
  "headSha": "db9928d2088bc3f8e4dd45b7627e19d9c7d9c2a0",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "PaneDivider defaults and endPane direction remain covered; existing bounds, pointer behavior, ARIA, arrows, Home/End and Enter reset tests pass."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "A controlledPane test verifies aria-controls, rightward pointer growth and positive Right/Left keyboard adjustments."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Tests finalize pointerup, pointercancel and lostpointercapture once, ignore later moves, and verify expected capture release behavior; blur also finalizes."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Strict restore tests cover missing, string, below-min and above-static-max values plus corrupt and denied storage; generic pane clamping remains unchanged."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Tests verify no sf.panes write during movement, one settled pointer write, and retained immediate keyboard/reset persistence."
    }
  ],
  "findings": []
}
```

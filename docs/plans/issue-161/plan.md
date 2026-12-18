# Resizable navigation rail plan

## Problem

The portal's docked navigation rail is hard-coded to 208 CSS pixels in
`src/web/shell/AppShell.svelte`, so a long navigation label is either truncated
more than necessary or the main workspace is smaller than the owner wants. The
existing compact mode and the narrow-window drawer add two interactions that a
new handle must not confuse:

- At 768 CSS pixels and above, the shell currently alternates between a 208px
  expanded rail and a 48px collapsed rail.
- Below 768 CSS pixels, the rail is a 208px modal drawer controlled by the
  top-bar Menu button and is not part of the workspace grid.

The shell already has a suitable reusable interaction primitive.
`src/web/shell/layout/PaneDivider.svelte` uses pointer capture, bounded pointer
and keyboard resizing, `role="separator"`, reset behavior, and the existing
guarded `sf.panes` presentation-preference store. Issue #161 should extend that
contract for a leading shell rail instead of introducing a second resize
implementation or coupling the work to individual page panes.

## Goals

- Add one accessible vertical resize handle at the trailing edge of the
  expanded desktop rail.
- Keep live pointer updates bounded and make the workspace consume the
  remaining grid width immediately.
- Define and enforce named minimum, default and maximum rail widths; the
  effective maximum is the smaller of the absolute cap and half the viewport.
- Restore only valid presentation preferences from local storage, use the
  default for corrupt or out-of-range values, and clamp without overwriting a
  larger preference when the current viewport is smaller.
- Preserve keyboard resizing, double-click reset, existing navigation and
  badges, the 48px collapsed mode, and the narrow-window drawer.
- Cover storage fallback, bounds, pointer cancellation, keyboard operation,
  reset, responsive behavior and narrow-label truncation with colocated browser
  tests.

## Non-goals

- Do not add rail collapsing, drawer behavior, or server-side persistence; the
  existing desktop collapse and mobile drawer remain separate controls.
- Do not resize or redesign panes inside Jobs or any other page.
- Do not change routes, active navigation state, badge meaning, navigation
  entries, or the shell's information architecture.
- Do not store document, input, repository, prompt, transcript or credential
  data in browser storage.

## Approach

### Repository constraints and prior decisions

This is shell chrome in the proposed vertical-slice architecture, so the work
stays in `src/web/shell/` and composes through `AppShell.svelte` as required by
[ADR 0032](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md).
The portal remains a static Svelte 5 application with hand-written CSS and
colocated Chromium component tests under
[ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md).
The existing `preferences.svelte.ts` policy already limits local storage to
non-sensitive display settings, and the accepted Svelte 5 QoL design already
standardized `sf.panes` and `PaneDivider` for this purpose.

### Interaction contract

The rail will use the existing `PaneDivider` rather than a rail-specific hook.
The divider will gain an explicit controlled-pane identifier and direction
without changing the default behavior of page panes: existing callers continue
to control the preceding pane, and existing end drawers continue to reverse
drag direction. The shell can therefore place the divider over the grid boundary
while associating it with `#rail` and allowing a rightward drag to increase the
rail width.

The implementation will define named constants for:

- 192px minimum;
- 208px default;
- 420px absolute maximum;
- `0.5` maximum viewport ratio; and
- the existing 8px keyboard step.

The effective maximum is `min(420px, 50vw)`. A stored finite value below the
minimum or above the absolute maximum is ignored in favor of 208px. A valid saved
value is then clamped to the effective maximum for the current viewport. That
viewport-only clamp is not written back, so enlarging the viewport later restores
the owner's saved preference.

During a drag, pointer movement updates only a bounded CSS custom property on the
shell and the current width state. It performs no layout measurement per move.
The divider commits the settled value to `sf.panes["rail.width"]`; keyboard
changes commit immediately, and reset removes the saved entry. Pointer-up,
pointer-cancel and lost-capture paths all end the drag and release capture.
The existing `touch-action: none`, `user-select: none`, pointer capture,
keyboard Home/End/arrows, ARIA values and focus affordance remain available.

At widths below 768px the desktop divider and resize preference are not applied
to the layout; the drawer retains its fixed 208px width. In desktop collapsed
mode the rail remains exactly 48px and the divider is unavailable until the rail
is expanded. Rail labels and badge text receive independent shrink/ellipsis
rules so the icon, text and badge cannot overlap.

### Visual and test boundary

No new dependency, backend table, route or slice is needed. Tests remain beside
the shell modules and run in the existing real-browser Vitest configuration.
The visual piece will capture matching Before/After evidence at the minimum,
default and maximum desktop widths in light and dark themes, plus a mobile
viewport proving that Menu, Escape and drawer sizing are unchanged.

```mermaid
flowchart LR
  A[Reusable divider and preference contract] --> B[Shell rail integration and truncation]
  B --> C[Owner-visible Before and After evidence]
```

## Risks

| Risk | Mitigation |
| --- | --- |
| Extending `PaneDivider` could change page-pane or end-drawer direction. | Keep existing defaults and cover the preceding pane, end pane, cancelled drag and rail-leading direction in component tests. |
| A transient viewport clamp could overwrite the owner's larger saved width. | Distinguish restored preference from rendered width; persist only explicit owner gestures and reset. |
| A very narrow rail could crowd brand text, labels or badges. | Use 192px as a tested floor and independent min-width, overflow and ellipsis rules for rail text and badges. |
| The new shell column could compete with the 48px collapsed rail or mobile overlay. | Hide the handle and ignore the custom width whenever collapsed or below 768px, while retaining the current fixed dimensions. |
| Storage denial or malformed JSON could make shell startup fail. | Reuse the guarded preference reader; test denied and corrupt storage and continue with the in-memory default. |
| Pointer events could continue updating after cancellation or capture loss. | Centralize drag finalization, update the last bounded value, explicitly release capture, and test pointer-up, pointer-cancel and lost capture. |

## Pieces

1. **Extend the reusable divider and rail preference semantics.** Make
   `PaneDivider` support an explicitly controlled leading pane without
   regressing existing page dividers. Keep bounded pointer capture, keyboard
   operation and double-click reset, settle persistence at the end of a drag,
   and allow strict fallback for an out-of-range restored value. Cover storage
   failure and malformed, missing and out-of-range values.

2. **Wire and verify the resizable desktop rail.** Add named rail constants,
   bind the shell grid to an effective width custom property, overlay the
   existing divider at the rail boundary, and truncate rail text and badges
   safely. Preserve collapse at 48px and the mobile drawer at 208px, extend
   Rail/AppShell component tests, and provide real matching Before/After images
   under the pull request's `## Before and after` section for light/dark and
   min/default/max states.

```json
{
  "schemaVersion": 2,
  "issueNumber": 161,
  "summary": "Make the docked Software Factory navigation rail resizable by reusing and narrowly extending the existing PaneDivider and guarded display preferences. Preserve the 48px collapsed rail, the 208px mobile drawer, navigation behavior, named routes and badges while adding bounded pointer and keyboard control, settled local persistence, strict fallback, graceful text truncation and visual evidence.",
  "goal": "Let the owner resize the expanded desktop navigation rail between safe bounds, persist the choice locally, operate the handle accessibly, and leave collapsed and mobile behavior unchanged.",
  "nonGoals": [
    "Do not add server or SQLite persistence, new navigation entries, or a new collapse/drawer mode.",
    "Do not resize Jobs panels or redesign existing page content.",
    "Do not store document, input, repository, prompt, transcript or credential data in browser storage.",
    "Do not change routing, active state, badge semantics, or any external API."
  ],
  "constraints": [
    "Keep the implementation in the web shell and follow Svelte 5, ADR 0002 and ADR 0032.",
    "Reuse PaneDivider and the guarded sf.panes preference object; add no dependencies.",
    "Keep the rail at 48px when collapsed and 208px in the modal drawer below 768px.",
    "Use a 192px minimum, 208px default and effective maximum of min(420px, 50vw).",
    "Keep server/shared and UI coverage at or above the existing 95% gates."
  ],
  "risks": [
    {
      "risk": "A divider change could reverse existing page panes or end drawers.",
      "mitigation": "Preserve existing defaults and add focused component coverage for previous-pane, end-pane and controlled-rail directions."
    },
    {
      "risk": "A viewport clamp could overwrite the owner's larger saved preference.",
      "mitigation": "Keep the saved width separate from the effective width and persist only explicit keyboard or settled pointer gestures."
    },
    {
      "risk": "Narrow rail content could overlap icons, labels, badges or collapse controls.",
      "mitigation": "Test a 192px floor and add independent min-width and ellipsis rules before/after visual checks."
    },
    {
      "risk": "The rail handle could interfere with collapse or mobile drawer behavior.",
      "mitigation": "Do not apply or expose resizing while collapsed or below 768px and retain existing Menu, Escape and focus behavior tests."
    },
    {
      "risk": "Pointer cancellation or denied storage could leave stale drag state or break startup.",
      "mitigation": "Centralize finalization for all end events and retain guarded storage reads and writes with in-memory fallback."
    }
  ],
  "pieces": [
    {
      "id": "divider-contract",
      "title": "Extend the reusable divider and preference contract",
      "scope": "Adapt src/web/shell/layout/PaneDivider.svelte for an explicitly controlled leading pane while preserving all existing previous-pane and end-pane behavior. Settle pointer writes on end, handle pointer-up/cancel/lost capture safely, and extend preferences so the rail can use strict fallback for invalid or static-out-of-range saved values without changing existing pane clamping.",
      "targetPaths": [
        "src/web/shell/layout/PaneDivider.svelte",
        "src/web/shell/layout/PaneDivider.test.ts",
        "src/web/shell/ui/preferences.svelte.ts",
        "src/web/shell/ui/preferences.test.ts"
      ],
      "acceptanceChecks": [
        "Existing pane dividers keep their direction, bounds, arrow/Home/End keys and reset behavior",
        "A leading controlled pane grows when dragged right and exposes correct ARIA values",
        "Pointer-up, pointer-cancel and lost capture finish dragging and release capture",
        "Missing, corrupt, denied and static-out-of-range rail preferences resolve to a valid in-memory width without errors",
        "Drag persistence occurs after a settled gesture while keyboard changes and reset persist immediately"
      ],
      "verification": [
        "npm exec -- vitest run --config vitest.ui.config.ts src/web/shell/layout/PaneDivider.test.ts src/web/shell/ui/preferences.test.ts",
        "npm run check"
      ],
      "dependsOn": [],
      "visualEvidenceRequired": false
    },
    {
      "id": "rail-integration",
      "title": "Wire and verify the resizable desktop rail",
      "scope": "Define named rail bounds in shell constants, make AppShell own the restored and effective rail width through a CSS custom property, place the reusable divider on the expanded desktop rail edge, and add graceful ellipsis to rail labels and badges. Keep the 48px collapsed rail and 208px sub-768px drawer unchanged, then extend component tests and capture real matching before/after evidence in light and dark themes at min, default and max widths plus mobile behavior.",
      "targetPaths": [
        "src/web/shell/constants.ts",
        "src/web/shell/AppShell.svelte",
        "src/web/shell/AppShell.test.ts",
        "src/web/shell/layout/Rail.svelte",
        "src/web/shell/layout/Rail.test.ts"
      ],
      "acceptanceChecks": [
        "Desktop pointer and keyboard resizing stay within 192px and min(420px, 50vw), and the main workspace reflows",
        "Reload restores a valid saved width; invalid values fall back and a viewport-only clamp is not persisted",
        "Double-click or reset restores 208px, and the focused separator exposes orientation, label, controls and current/min/max values",
        "Nav labels and badges truncate independently with no clipping or overlap at minimum, default and maximum widths",
        "Collapsed mode remains 48px and mobile Menu, Escape, focus return and the 208px drawer remain unchanged",
        "The PR includes a ## Before and after section with matching real screenshots for light/dark min/default/max rail states and mobile layout"
      ],
      "verification": [
        "npm exec -- vitest run --config vitest.ui.config.ts src/web/shell/layout/Rail.test.ts src/web/shell/AppShell.test.ts src/web/shell/layout/PaneDivider.test.ts",
        "npm run check",
        "npm run build",
        "npm run coverage"
      ],
      "dependsOn": [
        "divider-contract"
      ],
      "visualEvidenceRequired": true
    }
  ]
}
```

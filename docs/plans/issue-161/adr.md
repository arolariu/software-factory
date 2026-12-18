# Issue 161: resize the desktop navigation rail through the shared shell divider

## Context

Issue #161 asks for a persisted, bounded and accessible resize interaction on the
left navigation rail. The rail belongs to global portal chrome and currently has
three established states:

- a 208px docked desktop grid column;
- a 48px collapsed desktop grid column; and
- a 208px modal drawer below 768px.

The portal is a Svelte 5 static application under the accepted
[ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md), and
global chrome must live in `src/web/shell/` under the proposed
[ADR 0032](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md).
There is already a zero-dependency `PaneDivider.svelte` with pointer capture,
keyboard support, ARIA splitter semantics, reset behavior and integration with
guarded `sf.panes` display preferences. Several Jobs, customization and run views
already depend on that component, so duplicating its behavior for the rail would
create divergent accessibility and cancellation rules.

Only a presentation setting is in scope. The architecture overview identifies
`preferences.svelte.ts` as the home for display preferences and deliberately
excludes drafts, repository data, selected files and other private content from
browser storage.

## Decision

Use the existing `PaneDivider` as the rail's only resize control and extend it
with the smallest necessary escape hatches for a controlled leading pane.
Existing page dividers retain their previous-sibling direction and existing end
drawers retain reverse direction by default. The shell supplies an explicit
controlled element and positive direction for `#rail`.

Define the rail geometry in `src/web/shell/constants.ts`:

- minimum width: 192px;
- default width: 208px;
- absolute maximum: 420px;
- effective maximum: `min(420px, 50vw)`; and
- keyboard step: reuse the existing 8px shell divider step.

`AppShell.svelte` owns the rail width and exposes the effective value through a
CSS custom property used by the desktop grid. Pointer movement changes bounded
state without measuring layout on each event. Keyboard actions and a settled
pointer gesture persist `rail.width` in `sf.panes`; double-click reset removes
that preference and returns to 208px. Existing viewport clamps are rendering-only
and do not overwrite the saved preference.

A rail-specific strict restore policy uses 208px when the saved value is missing,
non-finite, non-numeric, below 192px or above 420px. Valid values are then
clamped to the current effective maximum. This is deliberately different from
the existing page-pane behavior, which may clamp a saved value to a pane's
current dynamic limit.

The divider is available only for the expanded docked rail at 768px and above.
Collapsed mode continues to force 48px and hides the divider. Below 768px the
drawer remains fixed at 208px and uses the existing Menu, Escape, backdrop and
focus-return behavior without a resize control.

The divider finalizes pointer capture on pointer-up, pointer-cancel and lost
capture. It retains `touch-action: none`, `user-select: none`, `col-resize`,
`role="separator"`, `aria-orientation="vertical"`, a label, current/min/max ARIA
values and keyboard Left/Right/Home/End operation. Rail text and badges get
independent overflow rules so the icon, destination and optional count remain
separate at the minimum width. Existing action and selection tokens provide the
hover, active and focus treatment in both themes, and no animation is required.

This is a plan-local decision for issue #161. It does not rewrite or amend the
Decision sections of the numbered architecture records.

## Alternatives

### Create a new `useResizableWidth` hook

A dedicated Svelte rune could encapsulate rail width and storage, but the
resulting pointer events, capture cleanup, ARIA state and reset behavior would
repeat `PaneDivider`. A hook would also require another component or event layer
to render the handle. Rejected in favor of reusing and proving the interaction
that Jobs and other resizable pages already use.

### Implement resize behavior only in `Rail.svelte`

Keeping state and pointer code inside the rail would be locally convenient and
could avoid changing the shared divider. It would duplicate inaccessible edge
cases across the portal and make future jobs-page behavior diverge. Rejected.

### Clamp all invalid persisted pane values

The existing generic preference helper clamps out-of-range page pane values.
Changing it globally to fall back would alter current Jobs and customization
preferences. The rail gets an explicit strict-restore option while existing
callers retain their established clamping behavior.

### Persist a new standalone `sf.rail.width` key

A separate key is simple, but the existing `sf.panes` object is already the
namespaced store for bounded pixel dimensions. Using `sf.panes["rail.width"]`
keeps presentation storage centralized and permits the same reset operation.

## Consequences

- The owner can use pointer, touch, pen or keyboard input to resize the expanded
  desktop rail between a readable 192px floor and a viewport-safe maximum.
- Reloads restore a valid rail preference; denied, corrupt or out-of-range values
  degrade to the default without affecting shell startup.
- The workspace continues to own the remaining width, and transient viewport
  clamps do not erase a larger preference.
- Existing Jobs, customization and run-detail panes inherit only narrowly
  generalized divider behavior, with tests guarding their current direction and
  reset semantics.
- The 48px collapsed mode and 208px mobile drawer remain intentionally separate
  from persisted expanded width.
- Rail labels and count badges require explicit overflow rules and matching
  light/dark screenshots at the bounds before the UI piece is complete.

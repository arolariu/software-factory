---
name: Software Factory
description: "Production Proof: a workbench for reading work records and acting on them."
colors:
  action-indigo: "#413a9d"
  action-hover: "#352e82"
  on-action: "#ffffff"
  violet-selection: "#e9e7fb"
  proof-rail: "#f0f1fa"
  rail-ink: "#242949"
  rail-muted: "#535b76"
  rail-selection: "#e9e7fb"
  rail-rule: "#d4d7e8"
  lilac-header: "#eef0fb"
  link-blue: "#2456a5"
  question-amber: "#fff0d7"
  question-ink: "#81410e"
  destructive-red: "#bc2634"
  destructive-tint: "#fce8ea"
  canvas: "#f7f8fd"
  record-surface: "#ffffff"
  quiet-surface: "#f4f4fa"
  ink: "#242949"
  muted-ink: "#535b76"
  divider: "#d4d7e8"
  control-stroke: "#8387a8"
typography:
  headline:
    fontSize: "20px"
    fontWeight: 680
    lineHeight: 1.25
    letterSpacing: "-0.02em"
  title:
    fontSize: "14px"
    fontWeight: 700
    lineHeight: 1.4
  row-title:
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: "Segoe UI, Aptos, Calibri, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.4
  label:
    fontSize: "12px"
    lineHeight: 1.4
  question-label:
    fontSize: "12px"
    fontWeight: 650
    lineHeight: 1.4
  provenance:
    fontFamily: "Consolas, Courier New, Courier, monospace"
    fontSize: "12px"
    lineHeight: 1.4
rounded:
  flag: "4px"
  control: "4px"
  surface: "4px"
  pill: "99px"
spacing:
  tight: "4px"
  control: "6px"
  group: "8px"
  row: "8px"
  inset: "12px"
  work-area: "16px"
components:
  button-primary:
    backgroundColor: "{colors.action-indigo}"
    textColor: "{colors.on-action}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: ".3rem .7rem"
  button-primary-hover:
    backgroundColor: "{colors.action-hover}"
  button-secondary:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: ".3rem .7rem"
  button-secondary-hover:
    backgroundColor: "{colors.quiet-surface}"
  button-danger:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.destructive-red}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: ".3rem .7rem"
  button-danger-tinted:
    backgroundColor: "{colors.destructive-tint}"
    textColor: "{colors.destructive-red}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: ".3rem .7rem"
  button-destructive:
    backgroundColor: "{colors.destructive-red}"
    textColor: "{colors.on-action}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: ".3rem .7rem"
  field:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.surface}"
    padding: ".45rem .65rem"
  rail-link:
    backgroundColor: "{colors.proof-rail}"
    textColor: "{colors.rail-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "0 8px"
  rail-link-current:
    backgroundColor: "{colors.rail-selection}"
  metadata-chip:
    backgroundColor: "{colors.quiet-surface}"
    textColor: "{colors.muted-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.surface}"
    padding: "0 .42rem"
  question-flag:
    backgroundColor: "{colors.question-amber}"
    textColor: "{colors.question-ink}"
    typography: "{typography.question-label}"
    rounded: "{rounded.flag}"
    padding: "0 8px"
  attention-strip:
    backgroundColor: "{colors.quiet-surface}"
    rounded: "{rounded.surface}"
    padding: ".65rem 12px"
  session-filter-selected:
    backgroundColor: "{colors.violet-selection}"
    textColor: "{colors.action-hover}"
    rounded: "{rounded.control}"
  freshness-notice:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.surface}"
    padding: "1.5rem"
  record-list:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.surface}"
  proof-row-selected:
    backgroundColor: "{colors.violet-selection}"
    padding: "6px 8px"
  dialog:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.surface}"
    padding: "{spacing.inset}"
---

# Design System: Software Factory

<!-- impeccable:design-map -->
Name: Software Factory
Colors: primary: action-indigo #413a9d; secondary: proof-rail #f0f1fa; tertiary: question-amber #fff0d7; neutral: canvas #f7f8fd; primary: action-hover #352e82; primary: on-action #ffffff (+16 more in the sidecar)
Fonts: Segoe UI (body); Consolas (provenance)
Spacing: tight 4px, control 6px, group 8px, row 8px, inset 12px, work-area 16px
Radius: flag 4px, control 4px, surface 4px, pill 99px
North Star: "Production Proof"
Rules:
- The Question-Only Amber Rule. Reserve amber for work waiting on a human answer; do not use it for ordinary progress, selection, or emphasis.
- The Visible Consequence Rule. Keep destructive actions red and labeled; reserve the solid red fill for confirmation.
- The Figures Stay Aligned Rule. Use tabular numerals for comparable values; reserve the mono treatment for provenance and source identifiers, not ordinary prose.
- The Flat Records Rule. Use fill and dividers to separate work records; save ambient shadow for a surface that overlays the workbench.
Don't:
- Don't use amber for selection, success, routine progress, or decoration.
- Don't make ordinary record rows look like floating cards; use the shared sheet and its dividers.
- Don't make opening a record look or behave like starting a run.
Do:
- Do keep one ruled list and open supporting evidence inside its row without reordering the queue.
- Do pair the question flag with words that say a reply is needed, and keep destructive controls explicitly labeled.
- Do keep read, launch, and destructive controls visually distinct and preserve visible keyboard focus.
Full: .impeccable/design-full.md

Use the [design guide](.impeccable/design-full.md) for layout and interaction,
the [portal index](.impeccable/surfaces/portal.md) for individual pages and
the [runner brief](.impeccable/surfaces/src-byoc-runner-src-ui-assets-index-html.md)
for its separate loopback UI. [Shared CSS](src/web/portal.css) and the
[Svelte components](src/web/) define the rendered portal; the
[component samples](.impeccable/design.json) illustrate the design.

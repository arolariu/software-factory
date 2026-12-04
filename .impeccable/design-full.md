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
    fontSize: "24px"
    fontWeight: 680
    lineHeight: 1.2
    letterSpacing: "-0.025em"
  title:
    fontSize: "16px"
    fontWeight: 700
    lineHeight: 1.4
  row-title:
    fontSize: "13px"
    fontWeight: 700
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
    fontSize: "11px"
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
    padding: "3px 8px"
  button-primary-hover:
    backgroundColor: "{colors.action-hover}"
  button-secondary:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "3px 8px"
  button-secondary-hover:
    backgroundColor: "{colors.quiet-surface}"
  button-danger:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.destructive-red}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "3px 8px"
  button-danger-tinted:
    backgroundColor: "{colors.destructive-tint}"
    textColor: "{colors.destructive-red}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "3px 8px"
  button-destructive:
    backgroundColor: "{colors.destructive-red}"
    textColor: "{colors.on-action}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "3px 8px"
  field:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.surface}"
    padding: "4px 6px"
  rail-link:
    backgroundColor: "{colors.proof-rail}"
    textColor: "{colors.rail-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "3px 6px"
  rail-link-current:
    backgroundColor: "{colors.rail-selection}"
  metadata-chip:
    backgroundColor: "{colors.quiet-surface}"
    textColor: "{colors.muted-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.surface}"
    padding: "0 4px"
  question-flag:
    backgroundColor: "{colors.question-amber}"
    textColor: "{colors.question-ink}"
    typography: "{typography.question-label}"
    rounded: "{rounded.flag}"
    padding: "1px 5px"
  attention-strip:
    backgroundColor: "{colors.quiet-surface}"
    rounded: "{rounded.surface}"
    padding: "6px 8px"
  session-filter-selected:
    backgroundColor: "{colors.violet-selection}"
    textColor: "{colors.action-indigo}"
    rounded: "{rounded.control}"
  freshness-notice:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.surface}"
    padding: "6px 8px"
  record-list:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.surface}"
  proof-row-selected:
    backgroundColor: "{colors.violet-selection}"
    padding: "3px 8px"
  dialog:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.surface}"
    padding: "{spacing.inset}"
---

# Design System: Software Factory

## Overview

**Creative North Star: "Production Proof"**

Production Proof is a compact, light-only workbench: a pale proof rail, a lilac header, and clean white record sheets. The shell stays small so more records and their metadata fit on screen.

The signature is a violet row that opens its source record in place. Issue triage and session supervision share the same legible row structure, while the controls for reading, starting, and removing work remain distinct. This system records the final standalone HTML preview and its sample states, not a Svelte application or production code.

**Key Characteristics:**

- Pale proof rail, lilac header, and flat, ruled record surfaces.
- Violet selection and an inline evidence sheet that keeps the queue in place.
- Amber only when a human answer is needed; red for destructive actions.
- One light palette at every width, independent of OS theme.

## Colors

Cool paper tones keep the work area quiet; saturated color communicates action, selection, or consequence. Use this light palette only.

### Primary

- **Action Indigo** fills primary actions and identifies current selections. Use its deeper hover for filled buttons.
- **Violet Selection** is the soft fill for a selected repository, the expanded issue row, and the current session-count link. The active workspace view uses a violet underline instead of a filled tab.

### Secondary

- **Proof Rail** uses a pale violet tint, with dark text and a stronger selection fill.
- **Lilac Header** groups identity, repositories, and counts. **Link Blue** is reserved for source links, the Azure DevOps mark, and the keyboard focus outline.

### Tertiary

- **Question Amber** is a compact flag for an unanswered question, paired with readable text naming what is needed. A running session uses ordinary muted status text.
- **Destructive Red** marks removal, closing, and archiving: red text on a neutral control, a tinted red outline and fill for the inline close action, and a solid red confirmation button.

### Neutral

- **Cool Canvas** surrounds the records. **Record Surface** is white. **Quiet Surface** backs metadata chips, neutral hovers, and disabled dialog fields.
- **Ink** carries titles and content; **Muted Ink** carries supporting text. Use **Divider** for sheet edges and row rules, and the stronger **Control Stroke** where an actionable field or button must be visible.

### Named Rules

**The Question-Only Amber Rule.** Reserve amber for work waiting on a human answer; do not use it for ordinary progress, selection, or emphasis.

**The Visible Consequence Rule.** Keep destructive actions red and labeled; reserve the solid red fill for confirmation.

## Typography

**Body Font:** Segoe UI, with Aptos, Calibri, platform, and sans-serif fallbacks. The preview uses the same UI stack through the hierarchy rather than introducing a paired display face.

**Label/Mono Font:** Use the UI stack for metadata and question labels. Use Consolas with Courier New, Courier, and monospace fallbacks for build provenance and session codes.

**Character:** A compact UI hierarchy makes the page title easy to find without competing with dense records. Tabular numerals keep usage, counts, and dates easy to compare.

### Hierarchy

- **Headline:** Page title (24px, 680, 1.2 line height, −0.025em tracking).
- **Title:** Dialog or detail heading (16px, 700); settings and group headings use 14px.
- **Body:** Work descriptions, controls, and navigation (13px, 400, 1.4 line height). The preview's longer supporting note is capped at 72ch.
- **Label:** Chips, field terms, and repository metadata (12px); blocking questions use 12px semibold. Keep sentence case.
- **Provenance:** Compact mono (11px, 1.4 line height), reduced to 10px in the narrow proof rail.

### Named Rules

**The Figures Stay Aligned Rule.** Use tabular numerals for comparable values; reserve the mono treatment for provenance and source identifiers, not ordinary prose.

## Layout

The primary viewport is a laptop at 1080 × 720 CSS pixels or larger. A full-width header sits above a 164px proof rail and a flexible workspace. The header puts identity and repository choices on the left and stacks the active-session link above usage on the right. Use 12px vertical and 16px horizontal workspace padding. Keep settings to a 52rem reading width.

Use one bordered record surface with divided rows, not a grid of independent cards. Rows use 3px vertical and 8px horizontal insets. At the supported laptop width, align issue title, author, creation date, assignee, and actions under shared column headings. Keep badges and their accessible labels, let long values wrap, and keep actions at the right. Session rows add a repository column. Inline evidence spans the row with 8px padding. In Statistics, place weekly history beside the per-repository breakdown under the summary strip.

Below the supported viewport, preserve the existing wrapping behavior for smaller windows and zoom. Let metadata flow below the issue title and stack the statistics panels when columns no longer fit. Mobile is not a design or release target.

## Elevation & Depth

Use tonal layers and one-pixel rules for the everyday workspace. Lists, in-row evidence, and settings sheets sit flat. The identity popover and native dialogs use `0 14px 32px rgba(32, 37, 66, .22)`; only the dialog dims the underlying shell with `rgba(24, 28, 51, .46)`.

### Named Rules

**The Flat Records Rule.** Use fill and dividers to separate work records; save ambient shadow for a surface that overlays the workbench.

## Shapes

Use 4px corners for controls, sheets, fields, and flags. Reserve the full capsule (99px) for the identity control. Workspace tabs meet their rule with square corners.

## Components

### Buttons

- **Primary:** Filled Action Indigo for starting, sending, or saving. Use 4px corners, 3px × 8px padding, and the action hover fill. Keep buttons at least 28px tall on desktop.
- **Secondary:** Sheet fill with the stronger control stroke. Quiet Surface on hover. Keep the labeled, outlined look for view, sync, and dismiss actions; give icon-only controls an accessible name and use an inline SVG.
- **Destructive:** Archive or remove can use red text on the neutral button. The inline close action uses red text and border on the destructive tint and underlines on hover. Confirmation uses a solid red fill and darkens on hover.
- **Keyboard focus:** Use a Link Blue outline (2px with a 2px offset); hover and selection are not substitutes for it.

### Chips

Muted metadata chips use a quiet fill, subtle border, 0px × 4px inset, and 12px text; they wrap as a group. The question flag uses 1px × 5px inset, 12px semibold, and no border.

### Cards / Containers

Lists and settings groups use the record sheet fill and a one-pixel divider frame with 4px corners. The configure dialog uses 12px insets and 6px form gaps. It stays within the viewport (480px max width, 24px total viewport gutter) and scrolls internally if needed; dismiss and commit actions are right-aligned.

### Inputs / Fields

Use the record surface with the stronger one-pixel outline, 4px corners, and 4px × 6px inset for form fields. The focus treatment matches buttons. Keep labels visible above dialog fields and helper text muted; disabled dialog controls retain their outline and use Quiet Surface and Muted Ink.

### Navigation

Repository buttons are quiet until selected, when they gain a soft violet fill and stronger text; keep provider marks next to repo labels. Workspace views use a two-pixel underline for the active tab rather than a filled pill. The proof rail uses a filled, outlined current link; its hover uses the fill alone. Keep the current cross-repo session link recognizable in the header rather than duplicating it in the rail.

### Inline Proof Row

The record title and chevron toggle the issue evidence without invoking a task. Opening tints the row violet, turns the chevron 90 degrees, and exposes an inset sheet with the source record. Task actions remain separate from the toggle. Opening session detail uses the same inset sheet without tinting the entire session row. When motion is allowed, only the chevron rotation eases (160ms, ease-out); under reduced motion it changes immediately. No entrance motion.

### Session Attention and Freshness

- **Attention strip:** One quiet, ruled group of count buttons. Show **Needs your answer**, **Reconnect required**, and **Needs recovery** in that order. Amber flags only a nonzero pending question count; violet marks the selected filter. Keep reconnect and recovery neutral and explicit in text.
- **Filters and groups:** Put repository and status selects above the record list with a visible match count. **Needs attention** precedes **Other sessions**. Retain the repository and provider column and the inline task accordion.
- **Freshness:** Put the last successful read beside **Refresh**. During an initial read, withhold the count. Show a neutral, bordered notice when data is stale or unavailable. Use **Retry** after an initial failure; never substitute an empty list or zero count for a failed read. Fresh reads with no matches and fresh reads with no sessions use distinct text.

## Do's and Don'ts

### Do:

- **Do** keep one ruled list and open supporting evidence inside its row without reordering the queue.
- **Do** pair the question flag with words that say a reply is needed, and keep destructive controls explicitly labeled.
- **Do** keep read, launch, and destructive controls visually distinct and preserve visible keyboard focus.

### Don't:

- **Don't** use amber for selection, success, routine progress, or decoration.
- **Don't** make ordinary record rows look like floating cards; use the shared sheet and its dividers.
- **Don't** make opening a record look or behave like starting a task.

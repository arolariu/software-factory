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
    typography: "{typography.row-title}"
    rounded: "{rounded.control}"
    padding: ".3rem .7rem"
  button-primary-hover:
    backgroundColor: "{colors.action-hover}"
  button-secondary:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.ink}"
    typography: "{typography.row-title}"
    rounded: "{rounded.control}"
    padding: ".3rem .7rem"
  button-secondary-hover:
    backgroundColor: "{colors.quiet-surface}"
  button-danger:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.destructive-red}"
    typography: "{typography.row-title}"
    rounded: "{rounded.control}"
    padding: ".3rem .7rem"
  button-danger-tinted:
    backgroundColor: "{colors.destructive-tint}"
    textColor: "{colors.destructive-red}"
    typography: "{typography.row-title}"
    rounded: "{rounded.control}"
    padding: ".3rem .7rem"
  button-destructive:
    backgroundColor: "{colors.destructive-red}"
    textColor: "{colors.on-action}"
    typography: "{typography.row-title}"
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
  filter-selected:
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
    padding: "4px 8px"
  dialog:
    backgroundColor: "{colors.record-surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.surface}"
    padding: "12px 16px"
---

# Design System: Software Factory

## Overview

**Creative North Star: "Production Proof"**

Production Proof is a compact, light workbench: a pale proof rail, a lilac header, and clean white record sheets. The shell stays small so more records and their metadata fit on screen.

An issue opens in place without starting a run. Keep the queue visible and distinguish reading, starting work and confirming a destructive action. Use the [shared CSS](../src/web/portal.css) and [portal components](../src/web/) for current behavior.

See the [portal surface index](surfaces/portal.md) for interaction
requirements. Review each changed surface, update its brief and record the
provenance of any shipped raster assets.

**Key Characteristics:**

- Pale proof rail, lilac header, and flat, ruled record surfaces.
- Violet selection and an inline evidence sheet that keeps the queue in place.
- Amber only when a human answer is needed; red for destructive actions.
- One light palette at every width, independent of OS theme. Only the raw activity log, the brainstorm star field and tooltips are dark.

## Colors

Cool paper tones keep the work area quiet; saturated color communicates action, selection, or consequence. Use this light palette, except for the raw activity log, the brainstorm star field and tooltips.

### Primary

- **Action Indigo** fills primary actions and identifies current selections. Use its deeper hover for filled buttons.
- **Violet Selection** marks the current rail destination, selected filters and expanded issue row.

### Secondary

- **Proof Rail** uses a pale violet tint, with dark text and a stronger selection fill.
- **Lilac Header** groups scope, search, freshness, usage and account controls. **Link Blue** marks links and keyboard focus.

### Tertiary

- **Question Amber** marks a decision the owner owes. A required action such as reconnecting uses a neutral outline. The [product brief](../PRODUCT.md) lists the exceptions, such as Insights outcomes. Both can appear in **Needs you**.
- **Destructive Red** distinguishes a destructive action from reading the record. Name the consequence in the confirmation.
- Use [status families](../src/web/shell/ui/status-families.ts) and the [product brief](../PRODUCT.md) for state labels and colors. Always include words. Unknown states use a dashed outline, not the blue working state.

### Neutral

- **Cool Canvas** surrounds the records. **Record Surface** is white. **Quiet Surface** backs metadata chips, neutral hovers and disabled buttons.
- **Ink** carries titles and content; **Muted Ink** carries supporting text. Use **Divider** for sheet edges and row rules, and the stronger **Control Stroke** where an actionable field or button must be visible.

### Named Rules

**The Question-Only Amber Rule.** Reserve amber for work waiting on a human answer; do not use it for ordinary progress, selection, or emphasis.

**The Visible Consequence Rule.** Keep destructive actions red and labeled; reserve the solid red fill for confirmation.

## Typography

**Body Font:** Segoe UI, with Aptos, Calibri, platform, and sans-serif fallbacks.

**Label/Mono Font:** Use the UI stack for metadata and question labels. Use Consolas with Courier New, Courier, and monospace fallbacks for build provenance, commits, branches and paths.

**Character:** A compact UI hierarchy makes the page title easy to find without competing with dense records. Tabular numerals keep usage, counts, and dates easy to compare.

### Hierarchy

- **Headline:** [Page title](../src/web/shell/layout/PageHeader.svelte) (`--text-title`, 20px); use `--text-figure` (22px) for prominent figures.
- **Decision:** [Overview](../src/web/slices/overview/OverviewPage.svelte) uses `--text-decision` (18px, line height 1.3) for the selected issue title. Keep the supporting plan at reading size.
- **Title:** Section and group headings (`--text-section`, 14px).
- **Body:** Controls, lists and navigation (`--text-body`, 13px). `.roomy` uses 14px and limits ordinary paragraphs and list items to 72ch.
- **Label:** Chips, field terms and metadata (`--text-label`, 12px). Keep sentence case.
- **Provenance:** Use the label size with `--mono` for build identifiers and paths.

### Named Rules

**The Figures Stay Aligned Rule.** Use tabular numerals for comparable values; reserve the mono treatment for provenance and source identifiers, not ordinary prose.

## Layout

The [shell](../src/web/shell/AppShell.svelte) pairs a 208px rail, which can collapse to 48px from 768px up, with a flexible workspace. Its [top bar](../src/web/shell/layout/TopBar.svelte) starts at 44px. In the desktop app it begins with [Back, Forward and Reload](../src/web/shell/layout/DesktopControls.svelte), three quiet icon buttons. A browser has its own, so they're absent there. Compact search before wrapping the controls. Below 768px the menu opens the rail over the workspace. When the time no longer fits, show a complete freshness label such as **Synced**. At 640px and below, hide "this week" in the credits label but keep it in the accessible name.

In [Overview](surfaces/src-web-slices-overview-overviewpage-svelte.md), put the next decision and its evidence beside the remaining requests and work in progress. Place current stage counts and the four reporting panels below. The [Runs stage map](surfaces/src-web-slices-runs-runspage-svelte.md) shows position, not a promise that earlier checks passed.

Keep each queue on one ruled sheet. [Issues](../src/web/slices/issues/IssuesPage.svelte) aligns the issue number, title, run or PR, assignees and opening date. Show the repository column across repositories. Under the [pull request query bar](surfaces/src-web-slices-pull-requests-pullrequestspage-svelte.md), target at least 18 complete **single-line** rows at 1080 × 720 and 24 at 1440 × 900. Longer titles and [calendar dates](../src/web/shell/ui/when.ts) can wrap and reduce the visible count. Keep the action accessible without scrolling sideways.

[Settings](surfaces/src-web-slices-settings-settingspage-svelte.md) has three sections: Connections, Agentic Runs and Managed Runtimes. The desktop app adds a fourth, Desktop, for what only the app can do. With at least 680px inside Settings, the resizable phase index sits **beside** the model form. With less room it sits above the form. Separate GitHub and Factory within Managed Runtimes.

## Elevation & Depth

Use tonal layers and one-pixel rules for lists, inline evidence and settings sheets. Use the [account menu](../src/web/shell/layout/AccountMenu.svelte) and [command palette](../src/web/shell/feedback/CommandPalette.svelte) as references for popovers and modal overlays. Float the loading message and the desktop app's [find bar](../src/web/shell/feedback/FindBar.svelte) over the current page, below the top bar. Never insert a panel that moves it.

### Named Rules

**The Flat Records Rule.** Use fill and dividers to separate work records; save ambient shadow for a surface that overlays the workbench.

## Shapes

Use `--radius` (4px) for controls, sheets, fields and flags. Keep the account avatar round.

## Components

### Buttons

- **Primary:** Use `.primary` for starting, sending or saving. Standard controls have a 28px minimum height, compact list buttons 24px and roomy controls 32px.
- **Secondary:** Use outlined controls for view, sync and cancel actions. Give icon-only controls an accessible name.
- **Quiet:** Use `.quiet-action` for low-emphasis actions inside a row, notice or panel, such as Dismiss or Clear filters.
- **Destructive:** Use `.danger-action` and ask for confirmation before destructive work. See **Stop run** in [run detail](../src/web/slices/runs/components/RunHeader.svelte).
- **Keyboard focus:** Use a Link Blue outline (2px with a 2px offset); hover and selection are not substitutes for it.

### Chips

Use `.chip` for neutral metadata and [StatusChip](../src/web/shell/ui/StatusChip.svelte) for states. Let groups wrap.

### Cards / Containers

Use `.sheet` for a white record surface with a divider frame. Keep modal controls inside the viewport and return focus to the invoking control on dismissal.

### Inputs / Fields

Use the shared field styles and visible labels. Associate instructions and warnings with the relevant controls. For example, the issue composer explains repository visibility before a screenshot upload.

### Navigation

The [rail](../src/web/shell/layout/Rail.svelte) places the folded factory mark above repository work and factory administration. Use [routes](../src/web/shell/routing/routes.ts) for labels, destinations and scope. The active link uses `aria-current="page"`, violet fill and heavier indigo text and icon. Keep keyboard focus distinct. The footer opens the [shortcut reference and mode](../src/web/shell/feedback/ShortcutsDialog.svelte), including before sign-in.

### Inline Proof Row

Issue and pull request titles toggle `aria-expanded` and reveal evidence below the selected row. Editing, configuring and starting a run are separate controls. Escape closes the disclosure. Back from a run restores the originating queue and focus when the record is still available. Respect reduced motion; never depend on animation to reveal state.

### Evidence and file workspaces

The [run ledger](surfaces/src-web-slices-runs-rundetailpage-svelte.md) keeps the decision above Overview, Pieces, Plan, Files, Sessions, Activity and Cost. Only Overview reserves space for Measured usage, Files in PR and Progress. Files opens a read-only tree at the reviewed revision. Activity has a collapsible filter rail. Use full paths to distinguish same-named files in [editable bundles](surfaces/src-web-slices-skills-skillspage-svelte.md). Identify the draft or saved version before presenting a check or save.

Use the [pane divider](../src/web/shell/layout/PaneDivider.svelte) between a register and an editor or above pinned [Jobs output](surfaces/src-web-slices-jobs-jobspage-svelte.md) and the [Insights evidence grid](surfaces/src-web-slices-insights-insightspage-svelte.md). Drag or use the corresponding arrows in 8px steps. Home and End reach the limits; Enter or a double-click resets the divider. Stack narrow panes and keep the controls that restore hidden content reachable. Scroll wide code, tables and charts locally by keyboard.

### Freshness

- The top bar shows **Synced** with the time of the last good read, **Stale since** with the time a later read failed, or **Unavailable**. Library pages, Jobs, Brainstorming, Information and Settings show none of these. During an initial read, withhold the count.
- On Overview, Runs, Issues, Pull requests and Insights, a failed first read shows a neutral, bordered panel with **Retry**. A later failure keeps the data; Overview, Runs and Insights also show a notice with **Retry**.
- Jobs, MCP servers, Brainstorming and Settings show a red alert with a retry button instead. Agents, Plugins and Skills show an alert without one. Brainstorming also clears its list.
- Never substitute an empty list or zero count for a failed read. Fresh reads with no matches and fresh reads with no records use distinct text.

## Do's and Don'ts

### Do:

- **Do** keep one ruled list and open supporting evidence inside its row without reordering the queue.
- **Do** pair the question flag with words that say a reply is needed, and keep destructive controls explicitly labeled.
- **Do** keep read, launch, and destructive controls visually distinct and preserve visible keyboard focus.

### Don't:

- **Don't** use amber for selection, success, routine progress, or decoration.
- **Don't** make ordinary record rows look like floating cards; use the shared sheet and its dividers.
- **Don't** make opening a record look or behave like starting a run.

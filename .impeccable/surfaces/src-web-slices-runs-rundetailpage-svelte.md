---
version: 1
slug: "src-web-slices-runs-rundetailpage-svelte"
primary_target: "src/web/slices/runs/RunDetailPage.svelte"
related_targets: ["src/web/slices/runs/components/RunOverview.svelte","src/web/slices/runs/components/RunFiles.svelte","src/web/slices/runs/components/RunActivityTab.svelte","src/web/slices/runs/model.ts","src/web/slices/runs/components/RunHeader.svelte","src/web/slices/runs/components/RunPendingStack.svelte","src/web/slices/runs/components/RunMergeDialog.svelte","src/web/slices/runs/components/RunOverviewCards.svelte"]
---

# Individual run: Evidence ledger

Mode: operate. Seven views share a run at `/runs/:runId` in the [portal](portal.md).

## Direction contract

**THESIS:** Keep the developer in control of a specific change. Show the decision and the evidence behind it without repeating a permanent sidebar on every tab.

**OWN-WORLD:** Reuse the Runs stage vocabulary, compact ruled rows, labeled outcomes and clear distinction between inspecting, confirming and stopping.

**STORY:** Open Overview, inspect a piece, follow a changed path or filter the activity stream. Return without losing the selected filters. Merge only after reviewing the exact PR head and method.

**FIRST VIEWPORT:** Keep issue, repository, runtime, PR, head and stages above the current decision. Overview puts scope, delivery, checks and latest activity on the left. Stack Measured usage, Files in PR and Progress on the right. Give other tabs the width back.

## Interaction boundaries

- Tabs: Overview, Pieces, Plan, Files, Sessions, Activity and Cost. Keep
  revision comparison, session and piece inspection, review results and
  usage breakdowns. Honor deep links to the exact decision or session.
- In the desktop app, a factory-managed run has **Show workspace** in the
  header, named after the system's file manager. If there is no folder to show,
  it is disabled and says why.
- Files is read-only. The selected path opens from the Overview summary.
  Offer tree/list, path filter, source/diff, line numbers, wrapping,
  previous/next, viewed marks and find in file.
  The [file read](../../src/server/slices/runs/pull-file.ts) resolves a listed
  file ID at the reviewed head. Keep provider patch and source separate,
  with a 256 KiB limit each, and show 500 lines at a time. Distinguish
  empty, binary, removed, oversized, partial and unavailable evidence.
  A changed revision clears the shared preview and merge confirmation.
  Only successful checks count as passed. Show skips and neutral results
  separately, and never present a settled piece as in progress.
- Activity uses a collapsible filter rail with level counts, multi-select
  event types, session and piece selectors, reset, search, Freeze view,
  Timeline / Raw log and jump to latest. Keep filters when collapsed and preserve stream recovery.

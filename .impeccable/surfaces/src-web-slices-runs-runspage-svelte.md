---
version: 1
slug: "src-web-slices-runs-runspage-svelte"
primary_target: "src/web/slices/runs/RunsPage.svelte"
related_targets: ["src/web/slices/runs/components/PiecesBar.svelte"]
---

# Runs: Stage map

Mode: operate. The `/runs` map in the [portal](portal.md) is a projection
of current work, not a separate run state machine.

## Direction contract

**THESIS:** Compare parallel runs on a shared production path, with each next action visible beside its run rather than beyond a wide table.

**OWN-WORLD:** White ruled records. Indigo for the reached path, a ring for the current stage, an amber diamond for a decision, a neutral hold marker and words for every state.

**STORY:** Filter the queue, compare progress and measured usage, then follow the owner action or open a run. Keep mirrored work read-only and bulk stop explicitly confirmed.

**FIRST VIEWPORT:** Stage filters, then search, attention filters and sort precede aligned rows: repository and issue, Plan, Approve, Build, Review, Resolve conflicts, Merge, state, credits and action. Wrap secondary facts at laptop width without losing checks, pieces, PR or age.

## Interpretation

Use the [run projection](../../src/server/slices/runs/control-room.ts), not
per-row network requests. A position is not proof of past check results.
Do not guess a stage for a hold. Keep additional pending actions,
repository exceptions and recently finished outcomes available. Failed,
stopped and rejected do not imply merged. Missing cost is not zero.

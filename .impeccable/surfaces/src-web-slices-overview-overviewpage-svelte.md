---
version: 1
slug: "src-web-slices-overview-overviewpage-svelte"
primary_target: "src/web/slices/overview/OverviewPage.svelte"
related_targets: ["src/web/slices/overview/CreditsChart.svelte","src/web/slices/overview/OnboardingChecklist.svelte"]
---

# Overview: More room for evidence

Mode: operate. The [portal](portal.md) opens `/overview` and `/` on the
next decision, not a copy of the full queue.

## Direction contract

**THESIS:** Lead with a decision the owner can inspect, not another copy of Runs. Keep the reason and next action visible together.

**OWN-WORLD:** Production Proof. Ruled work areas, readable plan text, compact right-hand records and indigo actions. Reserve amber for actual decisions.

**STORY:** Read the selected request with its repository, issue, age and evidence. Go to the exact revision or PR. Other requests remain accessible. Keep cross-repository attention visible.

**FIRST VIEWPORT:** Put the range, scoped summary and actions above a tall Next decision pane on the left. Stack Also needs you and In progress on the right. Below both, in order: Stage totals, Pull request outcomes, Weekly usage (or credits for the selected range) and Model mix, then Where agents struggled across the full width. Reflow the strip rather than shrinking labels.

## Evidence boundaries

Keep the date selector, onboarding, stage filters, reporting gaps, model
attribution and friction links. Do not hardcode sample metrics, count a
request as a unique run, or infer a prior-period change without matching
data. Stage totals count scoped runs in flight now, including Held,
not cumulative milestones. A pending plan is not completed work. Approval and merge stay
on their explicit review paths. The closed-PR ring divides only known closures into
merged and unmerged; openings are a separate count. Model share uses
measured credits, not session counts.

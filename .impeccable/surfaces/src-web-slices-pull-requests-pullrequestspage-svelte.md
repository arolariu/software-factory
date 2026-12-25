---
version: 1
slug: "src-web-slices-pull-requests-pullrequestspage-svelte"
primary_target: "src/web/slices/pull-requests/PullRequestsPage.svelte"
related_targets: []
---

# Pull requests: Query bar

Mode: operate. The `/pull-requests` query bar in the [portal](portal.md)
filters repository snapshots and enriches them with the associated run.

## Direction contract

**THESIS:** Compare many changes in a narrow workspace. Keep the compact Cross-filter table but remove the permanent filter matrix.

**OWN-WORLD:** Aligned figures and short identifiers, blue working states, amber decisions and violet disclosure on one flat record sheet.

**STORY:** Combine repository, origin, GitHub state, run and check conditions. Clear one condition or all. Expand the selected record to inspect its branch and run evidence. Open the linked run or review the PR on GitHub as distinct operations.

**FIRST VIEWPORT:** Keep the query bar beside the title, count and Sync. Rows combine PR, title, repository, origin, GitHub state, run with its next pending action, pieces, recorded checks, credits and run age. Target 30px for [single-line rows](../design-full.md#layout). Allow full dates to wrap without lateral scrolling.

## Keep

Retain text search, active and closed views, draft and origin filters,
branch names, author, inline details and linked session. Allow long titles
to wrap. Preserve keyboard focus and the distinction between a failed
lookup and no linked run. Use the latest matching run for this connection.
Recorded piece checks are not live PR checks. PR readiness is not merge
authorization. Run age is the age of the recorded update, not the PR's creation date.

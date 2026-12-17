# S15 · Scheduled job claims

How do two installations avoid executing the same scheduled slot twice?

```mermaid
sequenceDiagram
  participant A as Installation A
  participant B as Installation B
  participant Branch as Artifact branch
  participant SDK as Local Copilot session
  actor Owner
  par Same scheduled slot
    A->>Branch: Claim run key at expected head
  and
    B->>Branch: Claim same key at expected head
  end
  Branch-->>A: Claim committed
  Branch-->>B: Head changed
  B->>Branch: Refresh and verify existing claim
  B->>B: Skip claimed occurrence
  A->>SDK: Run versioned instructions
  SDK-->>A: Proposed issue drafts
  A->>Branch: Record execution and drafts
  opt Owner chooses to publish
    Owner->>A: Publish a staged issue
    A->>A: Reserve publication and create issue on GitHub
    A->>Branch: Record published issue reference
  end
```

This example uses a factory-managed job with `draft_issues` output. A `report_only`
job saves a report instead. A GitHub-managed `draft_pr` job [opens a tracking issue
and assigns Copilot](../../../src/server/slices/jobs/runtimes/github-managed.ts) without a separate
publication step. The [scheduler](../../../src/server/slices/jobs/scheduler/scheduler.ts)
does not fall back from an unavailable runtime.

Scheduled keys identify a UTC minute (`sched-YYYYMMDDTHHMMZ`). The scheduler
selects the latest due slot in its [ten-minute catch-up window](../../../src/server/slices/jobs/constants.ts).
The initial execution lease is 45 minutes. **Run now** uses a separate manual
key with a timestamp and random suffix; it does not consume a scheduled slot.

[ADR 0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md) ·
[Slot claims](../../../src/server/slices/jobs/scheduler/slot-claims.ts) ·
[Artifact branch](../data-model.md#artifact-branch)

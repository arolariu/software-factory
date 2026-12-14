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

This example uses a factory-managed job with `draft_issues` output. Reports and
GitHub-managed draft PRs have different outputs. The [scheduler](../../../src/server/jobs/scheduler.ts)
does not fall back from an unavailable runtime. See [ADR 0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md)
and the [jobs design](../../superpowers/specs/2026-12-10-scheduled-jobs-artifact-branch-design.md).

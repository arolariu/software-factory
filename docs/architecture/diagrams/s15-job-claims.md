# S15 · Scheduled job claims

How do two installations avoid executing the same scheduled slot twice?

```mermaid
sequenceDiagram
  participant A as Installation A
  participant B as Installation B
  participant Branch as Artifact branch
  participant SDK as Local Copilot session
  actor Owner
  Note over A,B: Croner calculates UTC occurrences, not permission to run
  par Same scheduled slot
    A->>A: Select latest eligible minute since creation within ten minutes
    A->>Branch: Claim run key at expected head
  and
    B->>B: Select latest eligible minute using the same calendar
    B->>Branch: Claim same key at expected head
  end
  Branch-->>A: Claim committed
  Branch-->>B: Head changed
  B->>Branch: Refresh and verify existing claim
  B->>B: Skip claimed occurrence
  A->>SDK: Run versioned instructions
  SDK-->>A: Proposed issue drafts
  A->>Branch: Record execution and drafts
  opt Owner confirms discard of a pending draft
    Owner->>A: Review repository, job, execution and draft title
    A->>A: Recheck pinned execution and draft before dispatch
    A->>Branch: Resolve only the confirmed draft
  end
  opt Owner chooses to publish
    Owner->>A: Publish a staged issue
    A->>A: Reserve publication and create issue on GitHub
    A->>Branch: Record published issue reference
  end
```

This example uses a factory-managed job with `draft_issues` output. A `report_only`
job saves a report instead. A GitHub-managed `draft_pr` job [opens a tracking issue
and assigns Copilot](../../../src/server/slices/jobs/runtimes/github-managed.ts) without a separate
publication step. If the head changed without a claim, a scheduled retry is
allowed only for the same job definition. An edit leaves the next tick to
compute a fresh slot. The [scheduler](../../../src/server/slices/jobs/scheduler/scheduler.ts)
does not fall back from an unavailable runtime. Unexpected calendar errors skip
the claim and emit `SCHEDULED_JOB_SLOT_SKIPPED` with sanitized error type and
stack locations. See [ADR 0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md)
and the [jobs design](../../superpowers/specs/2026-12-10-scheduled-jobs-artifact-branch-design.md).

## Manual runs

**Run now** requests a separate manual execution, not a scheduled slot. The
[portal](../../../src/web/slices/jobs/job-confirmations.ts) never sends editor
contents or pins a version in the trigger. An unseen change can still reach the
[scheduler](../../../src/server/slices/jobs/scheduler/scheduler.ts).

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Factory
  Owner->>Portal: Run now
  opt Edits, a change note or an older version in view
    Portal-->>Owner: Review last observed saved inputs and output effects
    Owner->>Portal: Keep editing or Run saved job
  end
  opt Owner proceeds and job is still current
    Portal->>Factory: Fetch CSRF
    Factory-->>Portal: Reply
    alt Selection, access, revision or readiness changed
      Portal-->>Owner: Sync and review again
    else Still current
      Portal->>Factory: Request one run by connection, job and request ID
      Factory->>Factory: Sync and check the saved job before claiming
      alt Response received
        Factory-->>Portal: Execution or refusal
      else Outcome unknown
        Portal->>Portal: Keep the original request ID for this job and connection across navigation
        Portal-->>Owner: Sync and check Last job runs, no automatic retry
        Owner->>Portal: Sync
        Portal->>Factory: Refresh jobs
        Factory-->>Portal: Jobs and per-repository sync status
        alt Still in flight or sync failed
          Portal->>Portal: Keep the hold
        else A late acknowledgement supplied an execution key
          Portal->>Portal: Release only when that execution appears in the verified history
        else Response lost and saved job verified
          Owner->>Portal: Explicitly retry the original request
          Portal->>Factory: Recheck access and saved inputs, then send the same request ID
          Factory-->>Portal: Return the original execution or process the unclaimed request
        end
      end
    end
  end
```

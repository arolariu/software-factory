# S15 · Scheduled job claims

How do two installations avoid executing the same scheduled slot twice?

```mermaid
sequenceDiagram
  participant A as Installation A
  participant B as Installation B
  participant Branch as Artifact branch
  participant SDK as Local Copilot session
  actor Owner
  Owner->>A: Fill New job from a recipe
  A-->>Owner: Preview the repository, schedule, runtime, model and output
  opt Refresh invalidates the reviewed target
    A-->>Owner: Keep the draft and block creation
    Owner->>A: Select a ready repository
  end
  Owner->>A: Create job
  A->>A: Lock the form and recheck the selected target after CSRF
  break Draft retired or target changed before dispatch
    A-->>Owner: No job sent
  end
  break Artifact branch still has an ownership hold
    A-->>Owner: Block creation until Sync verifies the repaired run
  end
  A->>Branch: Save the active definition and first instruction version
  opt Creation response lost or verification failed
    A-->>Owner: Keep the original request and block a second creation
    Owner->>A: Sync
    alt Original request still in this tab
      A->>A: Match the job name and request ID
    else Tab reloaded
      A->>A: Find the owner's uncertain job write in the local ledger
    end
    A->>Branch: Verify the head and read jobs
    alt Another definition occupies the slug and our write is unsettled
      A-->>Owner: Keep the blocked write warning visible while inspecting the job
    else Job found
      A-->>Owner: View saved job
    else No matching job
      A->>A: Check the original write and any candidate commit
      A->>Branch: Verify push permission, head and absence of the entire job directory
      alt Original inputs retained and absence verified
        A-->>Owner: Offer to retry the original request
        Owner->>A: Retry with the original request ID and checked head
        A->>Branch: Commit only at that head
        opt Projection changed or Git rejects the expected head
          A-->>Owner: Sync again before retrying
        end
      else Cannot rule out a write
        A-->>Owner: Keep the request pending and offer Sync
      else Absence verified but original request lost or closed
        A-->>Owner: Unblock other jobs without submitting a schedule
      end
    end
  end
  Note over A,B: Both use the same Croner calendar and select the latest due UTC minute
  par Same scheduled slot
    A->>Branch: Claim run key at expected head
  and
    B->>Branch: Claim same key at expected head
  end
  Branch-->>A: Claim committed
  Branch-->>B: Head changed
  B->>Branch: Refresh and verify existing claim
  alt Another installation claimed the slot
    B->>B: Skip claimed occurrence
  else Definition changed
    B->>B: Select a due slot from the new definition on the next tick
  else Unrelated change
    B->>B: Recheck availability before retrying the same claim
  end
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
    A->>A: Reserve publication in the local ledger
    A->>Branch: Claim the draft for ten minutes
    A->>A: Create the issue on GitHub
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
[Artifact branch](../data-model.md#artifact-branch) ·
[Archived scheduled jobs design](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-10-scheduled-jobs-artifact-branch-design.md).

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

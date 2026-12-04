# S5 · GitHub-managed run

**Question it answers:** how does a GitHub-managed run go from the owner's start through the plan commit and the owner's decision to implementation, Copilot code review and fix passes, and `ready_for_review` (a run state proposed in ADR 0018)?

```mermaid
sequenceDiagram
  autonumber
  actor Owner as Owner
  participant Portal as Portal
  participant Factory as Factory (run engine and GitHub-managed adapter)
  participant GitHub as GitHub API (REST, GraphQL, agent tasks)
  participant Agent as Copilot cloud agent
  participant Review as Copilot code review

  Owner->>Portal: Start run on issue 42, GitHub-managed
  Portal->>Factory: start (run id, request id)
  Factory->>GitHub: probe: suggestedActors, permissions, fork, owner account
  Note over Factory,GitHub: Every write below is reserved in the effect ledger first and confirmed by GitHub's reference
  Factory->>GitHub: assign issue 42 to Copilot: base_branch, custom_instructions (plan only), model
  GitHub->>Agent: start an agent task
  Agent->>GitHub: commit the plan files, open a draft PR (Fixes issue 42), stop
  loop Poll every 30 s while a task is active, else 60 s, one poll in flight
    Factory->>GitHub: read the task, the PR, checks and workflow runs
  end
  Factory->>Factory: link the PR by evidence, record plan revision 1 at the head SHA
  Factory-->>Portal: plan.ready, Needs you plan_approval
  alt Owner approves revision n at its SHA
    Owner->>Portal: Approve
    Factory->>GitHub: @copilot implement comment, with its marker
    GitHub->>Agent: continue on the same PR
    Agent->>GitHub: implementation commits, task ends
  else Owner requests changes, up to 3 revisions
    Owner->>Portal: Request changes, with a note
    Factory->>GitHub: @copilot revise comment, note neutralized
    Agent->>GitHub: new plan commit, back to plan approval
  else Owner rejects
    Owner->>Portal: Reject
    Factory->>GitHub: closing comment, close the draft PR, unassign Copilot
    Factory-->>Portal: run rejected
  end
  Note over Owner,Review: A change request returns to plan approval, and a rejection ends the run. The rest follows an approval.
  opt Copilot asks a question (task waiting_for_user)
    Factory-->>Portal: Needs you question, with the task's link
    Owner->>Portal: Answer
    Factory->>GitHub: @copilot answer comment, neutralized
  end
  opt A workflow run is held on the PR head
    Factory->>GitHub: list the PR's files, re-read the head
    alt No change under .github/workflows or to copilot-setup-steps
      Factory->>GitHub: approve the workflow run as the owner
    else Workflow files changed
      Factory-->>Portal: Needs you workflow_approval
      Owner->>GitHub: approve on GitHub, or leave it held
    end
  end
  loop Review round r, up to 2
    Factory->>GitHub: request Copilot code review of the head SHA
    alt 2xx, or 409 because a review is pending
      GitHub->>Review: review the head
      Review->>GitHub: review comments on the head SHA
    else 429 or 503
      Factory->>GitHub: retry with backoff, honouring retry-after
    else 422, not eligible or no quota
      Factory-->>Portal: ready_for_review, marked not reviewed
    else 403 ACTOR_FLAGGED
      Factory-->>Portal: needs_attention
    end
    opt The review has findings
      Factory->>GitHub: @copilot fix pass with the comment count, review topics and failed checks
      GitHub->>Agent: continue on the same PR
      Agent->>GitHub: fix commits, task ends
    end
  end
  Factory->>GitHub: read live mergeability for the run PR
  alt No conflicts
    Factory-->>Portal: conflict_resolution.settled, skipped
  else Mergeable false or dirty
    loop Up to 3 attempts within 30 minutes
      Factory->>GitHub: @copilot resolve conflicts against the pinned default-branch head
      Agent->>GitHub: no-force integration commit, task ends
      Factory->>GitHub: re-read head, base ancestry, changed files, markers, mergeability and checks
      alt Revalidated and checks pass
        Factory-->>Portal: conflict_resolution.settled, resolved
      else Retryable refusal, ancestry, marker, or check failure with attempts remaining
        Factory-->>Portal: resolver.retry, next bounded attempt
      else Timeout, incomplete evidence, terminal approval/capability failure, or attempts exhausted
        Factory-->>Portal: needs_attention with a safe action
      end
    end
  end
  Factory-->>Portal: ready_for_review only after skipped or resolved
  Note over Owner,Review: Conflict resolution prepares the PR; merging remains an explicit owner action in Software Factory or on GitHub (ADR 0026).
```

## Legend

| Look | Meaning |
|---|---|
| Solid arrow | A call, a write or an action |
| Dotted arrow | The factory telling the portal: an event written to the event log, then a live update |

Every step is planned, so no arrow is styled as planned: nothing in this flow is on `main`, and PR #22 built parts of an older design.

## Notes

- Needs you kinds and effect kinds are proposed in ADR 0018; event kinds such as `plan.ready` in ADR 0020 (proposed). "Issue 42" stands for any issue.
- The run is created `queued` and passes straight through to `planning` once the assignment is confirmed. Polling runs for the whole run; the loop is drawn once. Each write is an effect: `assign_copilot`, `post_comment`, `request_copilot_review`, `approve_workflow_run`, `close_pull_request`, `unassign_copilot`.
- A question can come in any pass. Steer works like an answer: an `@copilot` comment, offered in `planning` and `working`.
- A held workflow run can follow any push by Copilot, plan commits included. A deployment review is never approved.
- `422` and `403 ACTOR_FLAGGED` leave the review loop. A review without findings skips the fix pass. The last round's fix pass isn't reviewed again.
- Stop isn't drawn: the factory stops its own actions at once, then cancels the agent task if an API allows it ([M2](m2-github-agent-task-states.md) shows the states).
- Open: whether Copilot honours plan-only instructions (Spike 1), whether a task can be cancelled (Spike 3), and how a question's text is read (Spike 4), in the spec's spikes.

## Sources

[ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [GitHub-managed runtime spec](../../superpowers/specs/2026-11-29-github-managed-runtime-design.md) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [L1 · Issue to PR, GitHub-managed](l1-issue-to-pr-github-managed.md) · [M2 · GitHub agent-task states](m2-github-agent-task-states.md)

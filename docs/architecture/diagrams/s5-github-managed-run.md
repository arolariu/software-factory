# S5 · GitHub-managed run

**Question it answers:** how does a GitHub-managed run go from the owner's start through the plan commit and the owner's decision to implementation, the mention review, native Copilot code review fallback and fix passes, and `ready_for_review` (a run state proposed in ADR 0018)?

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
  loop Review each new head until ready
    Factory->>GitHub: @copilot mention review of the head
    GitHub->>Agent: review and write a verdict file
    Agent->>GitHub: explicit verdict on the current head
    alt Mention verdict is changes_requested
      alt A fix round remains, at most 2
        Factory->>GitHub: @copilot fix pass with findings, review topics and failed checks
        GitHub->>Agent: continue on the same PR
        Agent->>GitHub: fix commits and the new head returns to mention review
      else No fix round remains
        Factory->>GitHub: read checks and retain open findings
      end
    else Mention verdict explicitly approves with no findings
      Factory->>GitHub: request Copilot code review once for this head SHA
      alt 201, or 409 because a review is pending
        GitHub->>Review: review the head
        Review->>GitHub: completed review on the head SHA
        Factory->>GitHub: read all pages of review body, inline threads and reviewer PR comments
        Factory->>Factory: validate and filter evidence for the PR, reviewer and head
        alt No actionable feedback
          Factory-->>Portal: remediation skipped
          Factory->>GitHub: read checks
          alt Checks fail and a fix round remains
            Factory->>GitHub: @copilot fix pass with failed checks and review topics
            GitHub->>Agent: continue on the same PR
            Agent->>GitHub: fix commits and the new head returns to mention review
          else Checks pass, wait out, or the fix budget is exhausted
            Factory-->>Portal: checks permit existing readiness or retain open failures
          end
        else Native review has findings and a fix round remains
          Factory->>GitHub: ledger-backed @copilot fix pass with fenced findings on the same PR
          GitHub->>Agent: address findings, commit and push to the same branch, no separate PR
          Factory->>GitHub: observe remediation task, model and usage
          alt Task succeeds with a new head
            Agent->>GitHub: fix commits and the new head returns to mention review
            Factory-->>Portal: remediation succeeded
          else Task fails or times out
            Factory-->>Portal: remediation failed, retry review
          end
        else Native review has findings and no fix round remains
          Factory->>GitHub: read checks and retain open findings
        end
      else 429 or 503
        Factory->>GitHub: retry with provider backoff, capped by the 30-minute deadline
      else 403, 422, unavailable, malformed, ordinary error or timeout
        alt No actionable findings established
          Factory-->>Portal: warning, API review skipped and existing checks/readiness continue
          Factory->>GitHub: read checks
          alt Checks fail and a fix round remains
            Factory->>GitHub: @copilot fix pass with failed checks and review topics
            GitHub->>Agent: continue on the same PR
            Agent->>GitHub: fix commits and the new head returns to mention review
          else Checks pass, wait out, or the fix budget is exhausted
            Factory-->>Portal: checks permit existing readiness or retain open failures
          end
        else Established actionable feedback cannot be reread
          Factory-->>Portal: piece blocked, retry review
        end
      end
    end
  end
  Factory-->>Portal: checks leave no actionable fix, or the fix-round limit is exhausted
  Factory->>GitHub: read live mergeability for the run PR
  alt No conflicts
    Factory-->>Portal: conflict_resolution.settled, skipped
    Factory-->>Portal: ready_for_review
  else Mergeable false or dirty
    loop Up to 3 attempts within 30 minutes
      Note over Factory: Record pinned merger on resolver (fallback: implementer); GitHub selects the mention model
      Factory->>GitHub: @copilot resolve conflicts against the pinned default-branch head
      Agent->>GitHub: no-force integration commit, task ends
      Factory->>GitHub: re-read head, base ancestry, changed files, markers, mergeability and checks
      alt Revalidated and checks pass
        Factory-->>Portal: conflict_resolution.settled, resolved
        Factory-->>Portal: ready_for_review
      else Retryable refusal, ancestry, marker, or check failure with attempts remaining
        Factory-->>Portal: resolver.retry, next bounded attempt
      else Timeout, incomplete evidence, terminal approval/capability failure, or attempts exhausted
        Factory-->>Portal: needs_attention with a safe action
      end
    end
  end
  opt Failed conflict stage, owner chooses re-launch
    Owner->>Portal: Re-launch with optional instructions
    Portal->>Factory: retry_conflicts with request id
    Factory->>Factory: record owner attempt and pinned merger
    Factory->>GitHub: read live PR and base
    Factory->>Factory: reserve fresh resolver effect
    Factory->>GitHub: distinct resolver request with fenced guidance
    GitHub->>Agent: start fresh resolver session on the published head
    Agent->>GitHub: preserve published commits; resolve and validate
    alt Revalidated
      Factory-->>Portal: ready_for_review
    else Another failure
      Factory-->>Portal: needs_attention, offer another owner decision
    end
    opt Owner requests an additional pass at ready_for_review
      opt Owner enhances instructions
        Owner->>Portal: Enhance with AI
        Portal->>Factory: Request transient no-tools rewrite
        Factory-->>Portal: Validated editable rewrite or safe error
      end
      Owner->>Portal: Run additional pass
      Portal->>Factory: Request id, instructions and expected PR head
      Factory->>Factory: Admit one pass and record receipt and history
      Note over Factory: ready_for_review remains; active pass blocks merge and another pass
      Factory->>GitHub: Ledger-backed marked @copilot comment with fenced instructions
      GitHub->>Agent: Continue on the same PR
      Factory->>GitHub: Observe task and PR head; reconcile uncertain comment
      alt Head changed, including after failure
        Factory->>Factory: Invalidate old merge evidence and revalidate conflicts and checks
        Factory-->>Portal: Safe outcome and validation status
      else Head unchanged
        Factory-->>Portal: Safe completed or failed outcome at merge stage
      end
    end
  end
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
- The run is created `queued` and passes straight through to `planning` once the assignment is confirmed. Polling runs for the whole run; the loop is drawn once. Each write is an effect: `assign_copilot`, `post_comment`, `request_copilot_review`, `approve_workflow_run`, `mark_ready`, `merge_pull`, `close_pull_request`, `unassign_copilot`.
- A question can come in any pass. Steer works like an answer: an `@copilot` comment, offered in `planning` and `working`.
- A held workflow run can follow any push by Copilot, plan commits included. A deployment review is never approved.
- The native fallback and remediation are part of review, not new run phases. The native request is bound to the PR and head; the fix effect and session also bind the round and review reference. Retries and restarts reconcile uncertain effects rather than launch a duplicate. Evidence excludes dismissed, resolved or detectably outdated feedback where GitHub exposes that state. Findings from either review source share the 2-fix-round limit; every successful fix starts mention review again.
- Before actionable findings are established, the optional native review read waits at most 30 minutes, then skips with a safe warning. If established actionable feedback cannot be reread or the reread reaches that deadline, the piece blocks for review retry instead. The last head check before posting is not atomic with the GitHub comment write, so a concurrent push remains a known race.
- When review is complete, the pull request passes through the optional conflict-resolution stage and the run becomes `ready_for_review` with the pull request still draft. Merge remains explicit and owner-controlled: the owner's merge action runs `mark_ready` first while the pull request is draft (ADR 0026).
- The guided re-launch sequence is the [issue #76 decision](../../plans/issue-76/adr.md)'s intended contract. PR #81 has open review findings for clean-head validation, Stop liveness and portal recovery; it is not yet fully verified.
- The [issue #96 decision](../../plans/issue-96/adr.md) adds an owner-requested additional pass outside review rounds. Prompt enhancement is transient; pass history retains the bounded prompt with the run, not in events, logs or factory transcripts. A changed head returns through the existing validation path before the explicit merge.
- Stop isn't drawn: the factory prevents new effects and tracks the task to a terminal state or detaches without replacement work or a cancellation claim ([M2](m2-github-agent-task-states.md) shows the states). Missing usage remains unmeasured. The current implementation can delay stop on a rate-limited uncertain effect and lose usage observed while a task is still running.
- Open: whether Copilot honours plan-only instructions (Spike 1), whether a task can be cancelled (Spike 3), and how a question's text is read (Spike 4), in the spec's spikes.

## Sources

[ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [GitHub-managed runtime spec](../../superpowers/specs/2026-11-29-github-managed-runtime-design.md) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [L1 · Issue to PR, GitHub-managed](l1-issue-to-pr-github-managed.md) · [M2 · GitHub agent-task states](m2-github-agent-task-states.md)

# S10 · Needs you

**Question it answers:** how do plan approvals, questions, steering, workflow approvals and grant renewals reach the owner and get back to the agent on each runtime, with every item written before the portal hears of it (Needs you kinds proposed in ADR 0018)?

```mermaid
sequenceDiagram
  autonumber
  actor Owner as Owner
  participant Portal as Portal
  participant Engine as Run engine
  participant Adapter as Runtime adapter
  participant Upstream as Platform or runner

  Note over Engine: An item opens and closes in the transaction that appends its run event. The portal hears of it only after the commit.
  alt Plan approval
    alt GitHub-managed
      Adapter->>Upstream: poll the agent task and the draft PR
      Upstream-->>Adapter: task idle, plan commit at the head SHA
    else BYOC
      Upstream->>Adapter: submit_plan over the runner link
    end
    Adapter->>Engine: append plan.ready, transition to awaiting_approval
    Engine->>Engine: commit the event and open plan_approval
    Engine-->>Portal: plan.ready and needs_you.changed, after the commit
    Owner->>Portal: Approve, Request changes with a note, or Reject
    Portal->>Engine: decidePlan with a request id and the revision
    Engine->>Engine: store the request, append plan.decided, resolve the item
    Engine->>Adapter: decidePlan
    Adapter->>Upstream: GitHub-managed: implement comment through the ledger. BYOC: filing, then implementer leases
  else Question
    alt GitHub-managed
      Upstream-->>Adapter: task waiting_for_user, seen by the poll
      Adapter->>Engine: append question.asked with the task link
    else Factory-managed
      Upstream->>Adapter: the SDK session asks for input
      Adapter->>Engine: store the question as a run message, append question.asked
    else BYOC
      Upstream->>Adapter: ask_owner, sent as question.ask over the runner link
      Adapter->>Engine: store the question as a run message, append question.asked
    end
    Engine->>Engine: commit the event and open question
    Engine-->>Portal: question.asked, after the commit
    Owner->>Portal: Answer, or open the task on GitHub
    Portal->>Engine: answer with a request id
    Engine->>Engine: store the answer, append question.answered, resolve the item
    Engine->>Adapter: answer
    Adapter->>Upstream: GitHub-managed: @copilot comment. Factory-managed: into the session. BYOC: question.answer
  else Steer
    Owner->>Portal: Steer, with a target when several sessions are live
    Portal->>Engine: steer with a request id
    Engine->>Engine: store the request and the message
    Engine->>Adapter: steer
    Adapter->>Upstream: GitHub-managed: @copilot comment. Factory-managed: into the session. BYOC: session.send
    Adapter->>Engine: append steer.sent once delivered
    Engine-->>Portal: steer.sent, after the commit
  else Workflow approval, GitHub-managed
    Upstream-->>Adapter: a workflow run held on the PR head
    Adapter->>Upstream: list the PR files, re-read the head
    alt No workflow or setup-steps change
      Adapter->>Upstream: approve_workflow_run through the ledger, as the owner
      Adapter->>Engine: append workflow.approved
    else The PR changes workflows
      Adapter->>Engine: append workflow.approval_needed
      Engine->>Engine: commit the event and open workflow_approval
      Engine-->>Portal: workflow.approval_needed, after the commit
      Owner->>Upstream: approve on GitHub, or leave it held
      Upstream-->>Adapter: the next poll finds it no longer held
      Adapter->>Engine: append workflow.approved, which resolves the item
    end
  else Grant renewal
    Upstream-->>Adapter: 401, and the refresh fails for good (ADR 0022)
    Adapter->>Engine: report the grant as lost
    Engine->>Engine: transition to needs_auth, open the run's grant_renewal naming the grant, commit
    Note over Portal,Engine: Identity opens one factory-scoped grant_renewal for the grant, listing its waiting runs. The portal shows that one entry, with the runs under it.
    Engine-->>Portal: run.state_changed, after the commit
    Owner->>Portal: Sign in to GitHub again, Approve Copilot again for the runner, or Sign in to Microsoft again
    Note over Portal,Engine: Identity stores the renewed grant, resolves its item and wakes the runs that wait on it
    Engine->>Adapter: advance
    Adapter->>Upstream: a read with the renewed grant
    Upstream-->>Adapter: 200
    Engine->>Engine: back to resume_state, resolve the item, commit
    Engine-->>Portal: run.state_changed, after the commit
  end
```

## Legend

| Look | Meaning |
|---|---|
| Solid arrow | A call, a write, or the owner's action |
| Dotted arrow | An answer or a signal from upstream, or the engine telling the portal after the commit (the event log, then the live stream) |
| Run engine to itself | One transaction: the run event, the state, and the Needs you item |

Every step is planned: nothing in this flow is on `main`, and PR #22 built parts of an older design.

## Notes

- **The rule.** Run-scoped items are a projection of run events: an item opens and closes in the same transaction as its event, so the portal never shows an item that a reload wouldn't. Every item names its one action. Steer opens no item; it is drawn because it travels the same path.
- **Not drawn.** `merge_needed` (BYOC: one item per pull request the run waits for, resolved when it merges); `recovery` and `attention`, which follow `needs_recovery` and `needs_attention` ([S11](s11-stop-and-recovery.md), [M1](m1-run-states.md)); and the factory-scoped items `tool_changes` and `plugin_update`, which their modules open with a `needs_you.changed` notice.
- **Grants.** `identity` opens one factory-scoped `grant_renewal` per grant that needs renewal (owner, BYOC or organization), naming it and listing its waiting runs; it resolves when the grant is renewed and closes when the grant is revoked or its runner unpaired. Each waiting run's own `grant_renewal` is its blocker, resolved by evidence after the renewal. For a BYOC grant, `byoc` also marks the runner `needs_copilot` ([M4](m4-runner-and-lease-states.md)).
- **Per runtime.** GitHub-managed questions are a link to the task until ADR 0012's spike finds a way to read their text. A factory-managed question holds the session for 30 minutes, then the run needs attention (ADR 0013). A BYOC session waiting 10 minutes parks, and the answer resumes it when there is room (ADR 0019).
- **Answers and steers** are run messages, stored before the adapter is called; events carry their ids only. Every comment the factory posts is neutralized and carries its marker (ADR 0023, ADR 0015).
- The pill and its counts, and the open and close rule for every kind, are in the [run engine spec](../../superpowers/specs/2026-11-29-run-engine-design.md#needs-you). Event names belong to ADR 0020.

## Sources

[ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [Run engine spec](../../superpowers/specs/2026-11-29-run-engine-design.md) · [Runtime contract spec](../../superpowers/specs/2026-11-29-runtime-contract-design.md#needs-you) · [ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [ADR 0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) · [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [S5 · GitHub-managed run](s5-github-managed-run.md) · [S6 · Factory-managed run](s6-factory-managed-run.md) · [S8 · BYOC run](s8-byoc-run.md)

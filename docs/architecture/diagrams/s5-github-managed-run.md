# S5 · GitHub-managed run

How does the cloud agent plan, implement and review on one draft pull request?

```mermaid
sequenceDiagram
  actor Owner
  participant Factory
  participant GitHub
  participant Agent as Copilot cloud agent
  Owner->>Factory: Start GitHub-managed run
  Factory->>Factory: Bind planning facts to generated Markdown and check assignment size
  Factory->>GitHub: Verify access and read the default branch SHA
  Factory->>Factory: Record the planning base before assignment
  Factory->>GitHub: Assign Copilot to the issue
  GitHub->>Agent: Plan only
  Agent->>GitHub: Open draft PR with plan and ADR
  Factory->>GitHub: Compare from assignment base and validate both documents at a stable PR head
  Note over Factory,Owner: Hold an incomplete diff or unexpected path before approval
  Factory-->>Owner: Present revision
  opt Changes requested
    Owner->>Factory: Request changes with feedback
    Factory->>GitHub: Mention Copilot on the same PR
    Factory->>GitHub: Compare plan text at both commits and check paths from the original base
    Factory-->>Owner: Present next valid revision
  end
  Owner->>Factory: Approve current revision
  Factory->>GitHub: Revalidate the head, both documents and the complete planning diff
  loop Approved pieces
    Factory->>GitHub: Send fenced, size-checked pass Markdown via marked mentions
    GitHub->>Agent: Continue on the same branch
    Agent->>GitHub: Push changes, then the assigned file in a separate review pass
    Factory->>GitHub: Verify each diff from its turn start and the verdict against the reviewed code
    Factory->>GitHub: Verify failed criterion links and the review document at the current head
    opt Clean mention verdict
      Factory->>GitHub: Request native Copilot review for this head
      Factory->>Factory: Bind the native reference, count (including zero) and any feedback digest separately from the verdict
      Note over Factory,Owner: Missing, changed or oversized feedback after completion requires Retry review
      Note over Factory,GitHub: Refresh reads the saved review and checks without approving workflows or requesting work
    end
    Factory->>GitHub: Observe complete checks and verify the head again
    opt No further automatic fix or only proven unrelated failures
      Factory->>Factory: Keep the review posted and bind a pending piece decision
      Note over Factory,Owner: A piece command rechecks the disclosed evidence and head before recording a choice
      Note over Factory,Owner: Changed native feedback withdraws the choice and requires a fresh review
      opt Owner requests another fix
        Factory->>GitHub: Revalidate the head, checks and feedback before delivery
        Factory->>Factory: Claim the decision with the mention row
        Factory->>GitHub: Mention once under a decision-specific marker
      end
    end
    opt Actionable findings or failed checks within budget
      Factory->>GitHub: Send review path and fenced feedback excluding unrelated checks, then re-review
    end
    opt Completed fix on verified unchanged head with empty diff
      Factory->>GitHub: Request a new review document and checks
      alt Verified empty diff or only the assigned review file changed
        Factory->>Factory: Keep the native link through corrections and no-output retries, not the discarded verdict
        Factory->>GitHub: Reuse completed native feedback at its original head
      else Verified nonempty implementation diff
        Factory->>Factory: Clear the link even if no document appeared and keep automatic spending closed
      else Incomplete comparison or missing link
        Factory-->>Owner: Hold for recovery without spending another fix
      end
      Note over Factory,Owner: Any remaining blockers need a fresh decision
    end
  end
  Factory->>GitHub: Verify the final PR target and reviewed head before checking conflicts
  Factory->>GitHub: Check conflicts, checks and required evidence
  opt Checks fail or markers remain after resolution and a retry is available
    Factory->>GitHub: Refresh evidence on an integrated head when a skipped or resolved stage reopens
    Factory->>GitHub: Bind approved intent, failure, head and base to the repair request
    GitHub->>Agent: Verify ancestry before editing
    break Incompatible intentions or uncertain diagnosis
      Agent->>GitHub: Explain consequences and ask the owner on the PR
    end
    Agent->>GitHub: On an integrated base, repair only markers or a proven merge regression
    Factory->>GitHub: Recheck ancestry, protected paths on both branches, checks and markers
  end
  Factory-->>Owner: Ready for review or action required
```

The diagram follows approval. Rejection ends the run. The planner selection goes
with the assignment; a mention cannot enforce a model choice. Task completion alone
is not a verdict. A merge requires an owner action, either on GitHub or in the portal.

[Implementation](../../../src/server/slices/runs/runtimes/github-managed/) · [M2](m2-github-agent-task-states.md) ·
[ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) ·
[ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md)

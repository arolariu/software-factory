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
  Factory->>GitHub: Verify access and assign Copilot to the issue
  GitHub->>Agent: Plan only
  Agent->>GitHub: Open draft PR with plan and ADR
  Factory->>GitHub: Observe task, discover PR and validate plan at head
  Factory-->>Owner: Present revision
  opt Changes requested
    Owner->>Factory: Request changes with feedback
    Factory->>GitHub: Mention Copilot on the same PR
    Factory-->>Owner: Present next valid revision
  end
  Owner->>Factory: Approve current revision
  loop Approved pieces
    Factory->>GitHub: Send fenced, size-checked pass Markdown via marked mentions
    GitHub->>Agent: Continue on the same branch
    Agent->>GitHub: Push changes and review document
    Factory->>GitHub: Verify verdict, reviewed head, failed criterion links and checks
    opt Clean mention verdict
      Factory->>GitHub: Request native Copilot review for this head
    end
    opt Actionable findings within budget
      Factory->>GitHub: Send review path and fenced feedback for a fix, then re-review
    end
  end
  Factory->>GitHub: Check conflicts, checks and required evidence
  opt Checks fail or markers remain after resolution and a retry is available
    Factory->>GitHub: Request repair at the current head and base
    GitHub->>Agent: Verify ancestry before editing
    Agent->>GitHub: If the base is already integrated, push only a verified repair commit
    Factory->>GitHub: Recheck ancestry, checks and markers
  end
  Factory-->>Owner: Ready for review or action required
```

The diagram follows approval. Rejection ends the run. The planner selection goes
with the assignment; a mention cannot enforce a model choice. Task completion alone
is not a verdict. A merge requires an owner action, either on GitHub or in the portal.

[Implementation](../../../src/server/slices/runs/runtimes/github-managed/) · [M2](m2-github-agent-task-states.md) ·
[ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) ·
[ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md)

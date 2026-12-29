# S5 · GitHub-managed run

How does the cloud agent plan, implement and review on one draft pull request?

```mermaid
sequenceDiagram
  actor Owner
  participant Factory
  participant GitHub
  participant Agent as Copilot cloud agent
  Owner->>Factory: Start GitHub-managed run
  break Same request pending or already accepted
    Factory-->>Owner: Share the pending result or return the receipt without a second admission
  end
  Factory->>GitHub: Recheck assignment, issue and repository access
  Factory->>Factory: Recheck the connection, grant and Team runs policy
  break Prerequisite failed
    Factory-->>Owner: Explain why and require a fresh choice
  end
  Factory->>Factory: Commit run and receipt, refresh local GitHub copy
  Factory->>GitHub: Verify repository, admitted default and open issue
  opt No usable local copy
    Factory->>GitHub: Verify live branch tip
  end
  Factory->>Factory: Recheck ownership and access, record planning source
  Factory->>GitHub: Assign Copilot by branch through effect ledger
  GitHub->>Agent: Plan only
  Agent->>GitHub: Open draft PR with plan and ADR
  Factory->>GitHub: Observe task, discover PR and validate plan at head
  Factory->>Factory: Record PR base tip separately as it changes
  Factory-->>Owner: Present revision
  opt Changes requested
    Owner->>Factory: Request changes with feedback
    Factory->>GitHub: Mention Copilot on the same PR
    Factory-->>Owner: Present next valid revision
  end
  Owner->>Factory: Approve current revision
  loop Approved pieces
    Factory->>GitHub: Request implementation and review via mentions
    GitHub->>Agent: Continue on the same branch
    Agent->>GitHub: Push changes and review document
    Factory->>GitHub: Verify verdict, head and checks
    opt Clean mention verdict
      Factory->>GitHub: Request native Copilot review for this head
    end
    opt Actionable findings within budget
      Factory->>GitHub: Request fixes and re-review
    end
  end
  Factory->>GitHub: Check conflicts, checks and required evidence
  Factory-->>Owner: Ready for review or action required
```

The [planning source](../run-engine.md#planning-source) can be stale after a
transient failure. Neither it nor the PR base tip establishes the cloud agent's
starting commit. The diagram follows approval. Rejection ends the run. The planner selection goes
with the assignment; a mention cannot enforce a model choice. Task completion alone
is not a verdict. A merge requires an owner action, either on GitHub or in the portal.

[Implementation](../../../src/server/slices/runs/runtimes/github-managed/) · [M2](m2-github-agent-task-states.md) ·
[ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) ·
[ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md) ·
[ADR 0044](../../adr/0044-github-repository-cache.md)

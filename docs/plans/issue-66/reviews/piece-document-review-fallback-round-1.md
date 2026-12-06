# Review: Document the fallback behavior and failure policy

The documentation substantially reconciles the mention-first sequence, native fallback, fix budget, mark-ready refusal and owner merge. Three inconsistencies remain: observation-time rate limits can exceed the documented deadline, L1 omits the mention reviewer that produces the verdict, and the glossary's reviewer definition conflicts with the required verdict-file commit.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 313,
      "summary": "Observation-time RATE_LIMITED errors are not capped by the persisted fallback deadline, so the documented 30-minute timeout can be bypassed even though POST deferrals are bounded.",
      "suggestion": "Handle backoff from observeCopilotReview in the same bounded scheduler used for request deferrals, schedule no later than the deadline, and mark the fallback TIMEOUT once that deadline is reached."
    },
    {
      "severity": "medium",
      "path": "docs/architecture/diagrams/l1-issue-to-pr-github-managed.md",
      "line": 50,
      "summary": "The L1 actor flow branches on review verdicts directly from the factory request node and never shows Copilot performing the mention review or committing the verdict file.",
      "suggestion": "Add a Copilot/cloud-agent mention-review node that writes the verdict file, then branch from that node to the native API fallback or fix/check paths."
    },
    {
      "severity": "medium",
      "path": "GLOSSARY.md",
      "line": 47,
      "summary": "The Reviewer definition says reviewers push nothing, but the GitHub-managed mention reviewer must commit the designated review verdict file and the implementation enforces that change.",
      "suggestion": "Define reviewers as not changing product code, with the GitHub-managed exception explicitly allowed to commit only its designated verdict file."
    }
  ]
}
```

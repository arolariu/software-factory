# Review: Document the fallback behavior and failure policy

The round-1 and round-2 implementation issues are fixed, and the touched GitHub-managed ADR, spec, glossary, capability matrix and diagrams match the implemented review flow. One shared run-engine document still names the old `request_copilot_review` effect subject format, which disagrees with the implemented pull/head-correlated subject.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "docs/superpowers/specs/2026-11-29-run-engine-design.md",
      "line": 141,
      "summary": "The shared effect-ledger table still defines request_copilot_review subjects as round:<r>:<head-sha>, while the implementation and GitHub-managed spec use copilot-review:<pull-number>:<head-sha>.",
      "suggestion": "Update the run-engine effect table to copilot-review:<pull-number>:<head-sha> so reconciliation documentation matches the implemented pull and head correlation."
    }
  ]
}
```

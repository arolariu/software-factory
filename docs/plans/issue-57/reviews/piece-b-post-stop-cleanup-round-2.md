# Piece `b-post-stop-cleanup` review — round 2

The previous recovery fixes improve the safety boundary, but session tracking and effect recovery still leave actionable gaps.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/github-managed/pull.ts",
      "line": 24,
      "summary": "Closing or losing a pull request retires active sessions without verifying that they ended.",
      "suggestion": "Preserve or independently verify those sessions before authorizing post-stop cleanup. A closed or missing PR moves the run to PULL_CLOSED and retires its session rows even if Copilot is still running; a subsequent Abandon stop sees no active sessions and can delete the branch while that session is still working."
    },
    {
      "severity": "high",
      "path": "src/server/persistence/run-effects.ts",
      "line": 41,
      "summary": "A later refused retry can hide an earlier uncertain merge attempt from the cleanup guard.",
      "suggestion": "Preserve unresolved attempt history independently of the most recent problem code. An uncertain merge may be released after a negative read, retried and definitively refused; the failed row then has a refusal code and is excluded here even though the original timed-out request may still complete. Stop cleanup can consequently close the PR or delete its branch during that merge."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/engine.ts",
      "line": 244,
      "summary": "A GitHub-managed request without a recorded task ID is never discovered during stop.",
      "suggestion": "Discover the pending request's task using the existing GitHub-managed session tracking before deciding its termination is unverified. Mention requests initially create active rows with a null sessionId; stopping before discovery immediately fails cleanup even when the new task can be observed and eventually ends."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/stop-cleanup.ts",
      "line": 117,
      "summary": "A recovered confirmed close can report success after the pull request has been reopened.",
      "suggestion": "Recheck the live requested end state before reporting success for an already-confirmed effect. If a close was confirmed before a crash and the PR was reopened before recovery, this shortcut returns true and Close only reports success while the PR remains open; report the changed state safely rather than blindly repeating a write."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/stop-cleanup.ts",
      "line": 209,
      "summary": "A transient stop-time branch lookup failure permanently prevents an otherwise recoverable Abandon.",
      "suggestion": "When the branch snapshot is missing, recover and persist a verified head branch from the live PR before closing it. The stop command tolerates a failed lookup by recording null, but cleanup later rejects that null even when the PR and its same-repository head are readable, leaving the branch behind after closing the PR."
    }
  ]
}
```

# Review: piece `draft-resilience`, round 1

The implementation preserves the no-tools session and fenced prompt, validates complete results before returning, retains the correction turn, caps transient retry, and covers the requested retry and non-retry categories with focused tests. The ordinary started-runtime timeout path disconnects the session and force-stops the client.

There is one cleanup gap when runtime construction itself resolves after the absolute deadline. The creation promise is raced directly, but `client` is assigned only after the race wins. If the deadline fires first and the factory resolves later, `finally` has no client to force-stop and has already removed the temporary directory. A late-created Copilot runtime can therefore remain alive after a stalled start.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/identity/copilot-runtime.ts",
      "line": 40,
      "summary": "A runtime factory that resolves after the absolute creation timeout is never force-stopped because the client variable remains undefined.",
      "suggestion": "Retain the creation promise and clean up any client that resolves after the deadline, without starting it or invoking the read callback; add a delayed-factory regression test."
    }
  ]
}
```

# Review: integrate-doc-prompt, round 1

The existing draft path preserves its label filtering and response handling, but the documentation integration has not yet been implemented. The linked-ancestor cache fix does not connect the cache to drafting.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/identity/portal.ts",
      "line": 299,
      "summary": "Drafting never retrieves or selects repository documentation, so even relevant available docs cannot ground a draft.",
      "suggestion": "Provide a secure bounded working-copy source, retrieve and select documentation before drafting, fall back on retrieval failure or deadline, and record only the permitted retrieval metadata. Cover cold, warm, failed and slow retrieval in portal tests."
    },
    {
      "severity": "high",
      "path": "src/server/identity/work-item-draft.ts",
      "line": 70,
      "summary": "The prompt has no repository-documents fence and DraftContext has no field for selected excerpts.",
      "suggestion": "Pass selected bounded excerpts and their paths in DraftContext and add one labelled untrusted reference-data fence, with tests for hostile fence-closing text and unchanged output and label rules."
    },
    {
      "severity": "medium",
      "path": "src/server/http/routes.ts",
      "line": 270,
      "summary": "Request cancellation is not passed to the draft operation, so it cannot cancel retrieval or prevent a later correction turn.",
      "suggestion": "Propagate a request abort signal through retrieval and the drafter, ensure cancellation triggers runtime cleanup and prevents correction, and add focused cancellation and latency tests without increasing existing deadlines."
    }
  ]
}
```

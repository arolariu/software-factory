# Review: `dispatch-pass` round 1

The dispatch and changed-head paths reuse the effect ledger and conflict
validation, but the posted instructions do not preserve the owner's exact
text.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/instructions.ts",
      "line": 138,
      "summary": "Neutralizing the instructions changes their content before Copilot receives them: for example, @scope/package gains a zero-width character and HTML comment syntax is replaced.",
      "suggestion": "Preserve the exact instructions through a reversible, inert representation in the owner-instructions fence, while preventing live mentions and forged markers. Test round-tripping scoped package names, character references, HTML comments and fence-closing text."
    }
  ]
}
```

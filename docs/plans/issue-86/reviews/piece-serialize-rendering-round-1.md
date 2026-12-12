# Review: `serialize-rendering`, round 1

The render queue, rejection recovery, stale guards, unique ids, escaped
diagnostics and console logging stay within scope and are covered by focused
browser tests. One diagnostic-location defect remains.

Mermaid 11.17.2 can report both zero-based `hash.line` and one-based
`hash.loc.first_line`. The formatter currently prefers `hash.line`, so a real
parse failure on source line 2 can be shown as `Line 1: Parse error on line 2`,
while a failure on the first line can be shown as `Line 0`. The mocked test
uses a one-based `hash.line` and therefore misses the real parser shape.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/format/MermaidDiagram.svelte",
      "line": 72,
      "summary": "The diagnostic formatter prefers Mermaid's zero-based hash.line over the one-based loc.first_line, producing incorrect or contradictory line numbers.",
      "suggestion": "Prefer hash.loc.first_line/loc.first_line, or convert hash.line from zero-based to one-based, and add a test using Mermaid's real error shape. Do not prepend a location when the message already identifies the correct line."
    }
  ]
}
```

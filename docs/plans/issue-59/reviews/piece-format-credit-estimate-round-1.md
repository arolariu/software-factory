# Review: `format-credit-estimate`

The piece is scoped correctly and adds the single documented rate constant plus focused tests without changing credit fetching or the existing compact display. One edge case violates the required distinction between zero credits and a positive sub-cent amount: floating-point multiplication can underflow an extremely small positive credit value to zero, causing the formatter to return `$0.00`.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/format/units.ts",
      "line": 28,
      "summary": "A positive credit input can underflow during conversion and be displayed as $0.00, even though every positive cost below one cent must display as < $0.01.",
      "suggestion": "Use the original measured-credit value to distinguish positive input from zero before returning the currency string, and add a Number.MIN_VALUE boundary test."
    }
  ]
}
```

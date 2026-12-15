The scoped codec is typed and pure, covers the established Insights parameters, omits defaults, preserves unrelated URL state, and explicitly excludes a fabricated sort or transient UI state. The focused test suite passes in the Node fallback (10 tests), and `npm run check` passes. The prescribed browser Vitest invocation could not start because the environment lacks the configured Playwright Chromium executable.

One blocking timestamp edge remains: `Date.parse` truncates RFC 3339 fractions beyond milliseconds, so `timePair` can treat an actually inverted pair as equal and retain it during serialization. This violates canonical cleanup for malformed owned values. All other acceptance checks are satisfied by the implementation and tests.

```json
{
  "schemaVersion": 2,
  "pieceId": "define-url-state",
  "round": 1,
  "headSha": "1cbb5b72c1e7d01253c5438e186ca263af3eb549",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "InsightsUrlState and the owned-key list cover range, metric, Unknown exclusion, all filters, and inspected run."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "Sub-millisecond inverted from/to pairs compare equal via Date.parse and survive parsing/serialization instead of falling back."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Tests round-trip all dimensions together, including model text and millisecond-bearing paired ISO timestamps."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Parsing ignores unknown keys, while serialization clones the URL and only deletes the explicit owned-key set."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Owned keys exclude sort, cursor, chart, and lens, and code/test comments identify run as the only ordering state."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/web/insights/insights-url.ts",
      "line": 118,
      "summary": "Timestamp ordering loses RFC 3339 precision: JavaScript Date.parse truncates fractions beyond milliseconds, so an inverted pair such as .0009Z to .0001Z is accepted as equal and serialized unchanged.",
      "suggestion": "Compare validated timestamps at their full accepted precision (or canonicalize them first to a precision-preserving representation) and reject from > to; add a regression test for inverted sub-millisecond fractions."
    }
  ]
}
```

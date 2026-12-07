# Review: `rank-doc-context` round 1

The selector provides deterministic normalized token matching, weights path and title hits above individual body hits, applies ADR and depth tie-breakers before the normalized path, and enforces selected-file and aggregate excerpt limits. Irrelevant inputs return no results, and the tests cover ranking, ties, budget bounds, and deterministic selection.

## Finding

### Medium: Truncation can split an overlong line

When an excerpt has no newline before the per-file cutoff, `truncateExcerpt` uses `prefixLimit` directly and truncates in the middle of that line (and potentially a word). The existing test covers a newline before the cutoff but not a single line longer than the limit, so this case does not meet the line-aware truncation expectation.

When no newline fits, truncate at a deterministic word boundary or omit the overlong line, and add a single-line over-limit test that verifies the result does not split it unexpectedly.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/repositories/documentation-selection.ts",
      "line": 58,
      "summary": "An excerpt with an overlong first line is cut at an arbitrary character when no newline occurs before the limit.",
      "suggestion": "Use a deterministic word boundary or omit an overlong line when no newline fits, and add a single-line truncation test."
    }
  ]
}
```

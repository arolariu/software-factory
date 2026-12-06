# Review: `repo-doc-cache` round 2

The round-one title extraction and active-read cancellation findings are addressed. The cache now recognizes Markdown, RST, and AsciiDoc headings, and its controlled cancellation test exercises multiple active reads, waits for their cleanup, and rebuilds through the same cache. The remaining implementation continues to stay within the approved indexing scope.

## Finding

### Medium: Cancellation can wait indefinitely for handle cleanup

The active-read path now awaits `handle.close()` in `boundedClose` without racing that close against the request cancellation or retrieval deadline. The new test deliberately blocks both close calls and asserts that the index remains pending until they are manually released. That behavior lets cleanup from a stalled filesystem hold the drafting request beyond the bounded retrieval deadline, rather than returning the required unavailable/fallback result promptly.

After cancellation or deadline expiry, start close cleanup but do not let its completion hold the response indefinitely. Preserve synchronous cleanup on ordinary reads, and add an assertion that the active-read test resolves as unavailable within the configured bound even if close remains pending.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/repositories/documentation-cache.ts",
      "line": 169,
      "summary": "A cancelled or timed-out read waits indefinitely for file handle close before returning the unavailable fallback.",
      "suggestion": "On cancellation or deadline expiry, initiate handle cleanup asynchronously and allow index() to resolve within its bound; await close normally only while the operation is still live. Add a prompt-resolution test with a blocked close."
    }
  ]
}
```

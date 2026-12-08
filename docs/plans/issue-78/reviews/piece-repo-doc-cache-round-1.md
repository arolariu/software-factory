# Review: `repo-doc-cache`

The cache stays within the planned module boundary and does not add ranking or prompt integration. Discovery is restricted to `docs/`, `adrs/`, and `docs/adr/`; it applies file, byte, depth, directory-entry, concurrency, and deadline bounds; and it returns an unavailable/empty result for discovery and I/O failures. The in-memory cache includes repository identity and revision plus file metadata fingerprints, and explicit invalidation is protected against older in-flight work repopulating it.

## Findings

### Medium: Supported document formats do not all produce their title

`titleOf` recognizes only Markdown ATX headings. The module explicitly accepts `.rst` and `.adoc`, but a normal RST setext title or AsciiDoc `= Title` heading produces `title: null`. The title is part of this piece's index contract and is needed by the later relevance selector, so accepting those formats without extracting their headings leaves the cache incomplete for them.

Extend the bounded heading parser to cover the document-title syntax of every supported format. Add assertions for the existing RST fixture and at least one AsciiDoc fixture.

### Medium: Cancellation during an active file read is not deterministically covered

The cancellation test aborts before indexing starts, while the deadline test relies on a 1 ms timeout at an uncontrolled point. Neither test proves that cancellation after a file handle has begun reading produces `cache: "unavailable"` without caching partial content or leaking an open handle. The plan specifically calls for fallback and cancellation coverage, including reads in its verification strategy.

Add a controlled read path or injectable filesystem operation that can block after read start. Abort there, assert an empty unavailable result, and verify cleanup and that a later uncancelled request rebuilds the index.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/repositories/documentation-cache.ts",
      "line": 96,
      "summary": "RST and AsciiDoc headings are not captured even though those file formats are supported by the index.",
      "suggestion": "Parse bounded RST setext and AsciiDoc document-title syntax as well as Markdown headings, and assert the resulting titles in unit tests."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/documentation-cache.test.ts",
      "line": 179,
      "summary": "Cancellation is tested before work starts and by timing, not deterministically while a file read is active.",
      "suggestion": "Inject or control a blocked read, abort after it begins, assert unavailable/empty output, verify handle cleanup, and confirm the next request rebuilds."
    }
  ]
}
```

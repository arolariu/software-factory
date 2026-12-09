# Review: `composer-attachments`, round 1

The composer covers the three intake methods and receipt-aware preview, but
uncertain uploads cannot be recovered and a scope change can silently discard
a successful upload from the description.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 166,
      "summary": "Every upload error discards the placeholder and request identity, including an uncertain provider write. Retrying creates a new request ID instead of reconciling the old effect; uncertain effects also continue to occupy the server's batch limit, with no way in the composer to recheck or abandon them.",
      "suggestion": "Retain the request identity and any returned effect ID for uncertain outcomes, expose the existing recheck/cancel flow and reuse the original request when retrying after proved absence. Cover a lost response and repeated failures reaching the batch limit."
    },
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 164,
      "summary": "If the global repository scope changes while an upload is in flight, selectedCreateConn can be null during reload or point to another repository. A successful response then silently removes its placeholder rather than inserting the image, so returning to the original repository loses the screenshot reference despite the reported success.",
      "suggestion": "Keep the completed receipt and placeholder bound to their original composer connection across scope changes, or prevent scope changes until the upload settles. Add a browser test that changes scope while the response is pending and verifies the image remains recoverable."
    }
  ]
}
```

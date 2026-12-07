# Review: dangling findings visibility

The earlier fixes restore posted-pass evidence and improve legacy and no-op
labels. Three cases still hide or misclassify review evidence. Screenshots
were waived in the requester's implementation guidance.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/runs/RunView.svelte",
      "line": 235,
      "summary": "A partial pass list can hide the latest verdict's findings in the compact view.",
      "suggestion": "Preserve the latest piece.review evidence when the pass list cannot be matched to that verdict. A valid mixed payload can contain an older reviewPasses entry and a newer piece.review; this fallback chooses the older pass instead and omits the latest findings."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/reads.ts",
      "line": 79,
      "summary": "Verdicts retained on reviewing or failed rounds lose their pass and finding statuses.",
      "suggestion": "Expose the status-bearing evidence for retained verdicts in these states, distinguishing their state where needed. The factory-managed flow stores a verdict while reviewing and can mark the round failed if posting or follow-up fails; reviewView strips status and reviewPasses currently excludes that round."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/run-detail-model.ts",
      "line": 8,
      "summary": "An unconcluded final review is counted as dangling while checks are still pending.",
      "suggestion": "Distinguish posted from concluded passes and count only concluded eligible findings. The server projects posted verdicts with passLimitReached before checks finish, so both views can announce dangling findings while ordinary review is still in progress and may yet discard the verdict."
    }
  ]
}
```

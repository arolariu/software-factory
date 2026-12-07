# Review: Add typed GitHub API review access and durable round state

The piece now meets every acceptance check. The indeterminate review request path propagates into effect-ledger reconciliation, and the observation adapter explicitly validates and classifies pending, terminal and dismissed GitHub review states. The typed endpoint remains behind `GitHubPort`, uses the required API version without a review-effort override, filters reviews and comments to the captured head, and persists only normalized state and safe counts/reasons.

The forward-only migration, run-store round trip, deterministic head-SHA effect subject, fake-port behavior and focused regression coverage remain within this piece's scope. The tests cover the request status mappings, malformed responses, uncertainty recovery, review-state handling and clean/finding observation needed for the dependent orchestration piece.

```json
{
  "verdict": "approve",
  "findings": []
}
```

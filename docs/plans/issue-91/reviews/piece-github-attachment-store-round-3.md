# Review: `github-attachment-store`, round 3

The previous image-write recovery findings are addressed. Branch creation and
serialization still have recovery gaps. Preview and publication are later pieces.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/repositories/attachment-github.ts",
      "line": 309,
      "summary": "A branch-creation 422 followed by an absent ref becomes a generic failed effect that can never be rechecked or retried, even after the underlying ref conflict is removed.",
      "suggestion": "Preserve the definitive branch-creation rejection and let an owner recheck the branch and path before a bounded retry. Cover a 422 with an absent ref followed by recovery, without treating an unknown branch write as rejected."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/attachment-effects.ts",
      "line": 165,
      "summary": "An uncertain third branch-creation attempt remains stuck even when recheck observes the branch and proves the image write has not started.",
      "suggestion": "Allow the image phase of the already-counted attempt to resume after branch creation is reconciled, without issuing a fourth branch or image attempt. Test two rejected branch writes followed by a successful third branch creation whose response is lost, including restart."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/attachment-github.ts",
      "line": 39,
      "summary": "The repository lock is released after a timed-out image PUT even though GitHub may still complete it, allowing another attachment PUT to overlap the unresolved write on the same branch.",
      "suggestion": "Prevent subsequent branch mutations while an earlier provider write may still be in flight, including after restart, until safe reconciliation or another definitive outcome. Add a test with a delayed first provider write and a second upload."
    }
  ]
}
```

# Review: Normalize and classify issue close reasons

The implementation stays within the approved piece. It adds one optional,
nullable close-reason field to `IssueRow` without changing the binary issue
state, and the classifier assigns open issues to Open, closed `not_planned`
issues to Archived, and every other closed issue to Closed.

GitHub list and detail normalization share the existing `issueRow` mapper and
preserve `completed`, `not_planned`, `reopened`, null and absent values. Azure
DevOps uses the existing state-category lookup to normalize `Completed` and
`Removed`, while active categories remain without a close reason. The focused
schema, classifier and adapter tests cover the required branches, including
legacy missing reasons and invalid provider values.

No route, snapshot indexing, UI, migration or planning-document change is
included. The implementation is ready for the dependent snapshot-indexing
piece.

```json
{
  "verdict": "approve",
  "findings": []
}
```

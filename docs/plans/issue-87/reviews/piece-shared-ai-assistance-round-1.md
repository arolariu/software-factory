# Review: shared-ai-assistance, round 1

The shared component supports whole-draft and field-level actions, and the
browser tests exercise progress, retry, cancellation, and undo. The create
integration still needs constrained choices and lossless label handling.
The owner waived screenshot attachments in the implementation retry; the
pull request description does not contain before/after images.

```json
{
  "schemaVersion": 2,
  "pieceId": "shared-ai-assistance",
  "round": 1,
  "headSha": "28c050c6c5a8ea465441447dd5fb3dc89fe5a097",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "IssuesPage consumes the reusable AiAssistance component. The edit dialog is the subsequent piece."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "A valid field-generated set of 11–20 labels is sent unchanged to the whole-draft endpoint, whose schema accepts at most 10 labels."
    },
    {
      "index": 3,
      "status": "fail",
      "evidence": "The field controls implement loading, retry, cancellation and undo, but comma-containing label names are split into different labels after generation."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "The create composer uses a free-form labels input and does not pass allowed choices to AiAssistance; valid generated labels containing commas are split into unvalidated names."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "AiAssistance.test.ts and WorkPages.test.ts cover result application, loading, failure, retry, cancellation and undo."
    },
    {
      "index": 6,
      "status": "pass",
      "evidence": "The owner explicitly waived screenshots and PR updates in the implementation retry; no images are present in the PR description."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "src/web/work/IssuesPage.svelte",
      "line": 579,
      "summary": "The labels field remains a free-form input rather than using server-declared choices, and the field assistance receives no options.",
      "suggestion": "Supply authoritative bounded label choices to a reusable constrained control and to the assistance component, preserving the existing draft when choices cannot be loaded."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/web/work/IssuesPage.svelte",
      "line": 301,
      "summary": "A valid generated label containing a comma is converted to text and later split into multiple different labels when drafting or publishing.",
      "suggestion": "Keep selected labels as structured exact option values throughout generation, undo and submission, and add a regression with a comma-containing label."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/web/work/IssuesPage.svelte",
      "line": 290,
      "summary": "Field generation accepts up to 20 labels, but whole-draft requests allow at most 10, so enhancing a valid generated set of 11–20 labels fails validation.",
      "suggestion": "Reconcile the label bounds without silently discarding the owner's selection, and test enhancement after a field result near the limit."
    }
  ]
}
```

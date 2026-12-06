# Review: add the Open PR run action

The run detail header adds an **Open PR** control only when `detail.pull`
exists. It uses the server-provided URL, matches the existing control styling
and icon, opens a new tab with `noopener noreferrer`, and leaves **Open issue**
unchanged. Focused coverage verifies the present and absent states.

The implementation derives the link directly from refreshed detail data, but
the test remounts the component for the no-PR case. It therefore does not
exercise a PR URL changing on the same mounted run view, which is one of the
piece's acceptance checks.

## Verdict

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "low",
      "path": "src/web/runs/RunDetailPage.test.ts",
      "line": 122,
      "summary": "The focused test remounts the page for the null-PR state and never refreshes the same mounted view with a changed pull URL.",
      "suggestion": "Keep one mounted instance, trigger the existing reload path, return a different detail.pull.url, assert the Open PR href updates in place, then optionally refresh to pull=null and assert the action disappears."
    }
  ]
}
```

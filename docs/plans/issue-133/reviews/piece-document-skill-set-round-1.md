# Review: document skill set, round 1

Reviewed commit `a77e89ab849e18324b3360061242379beefde733`, isolating the
documentation piece from the two previously reviewed pieces. The release
skill lists, BYOC-only boundary, owner-controlled merge and UI fixtures are
otherwise consistent with the piece's scope.

The documentation presents a BYOC resolver loadout as an existing path, but
the current run schema supports only GitHub-managed and factory-managed runs
(`src/server/runs/types.ts:9`), and the approved ADR explicitly calls a BYOC
resolver materializer future work. This needs qualification rather than a new
runtime or orchestration change.

The updated editable diagram has not been reflected in its published PNG;
the architecture README explicitly asks for rendered images to be updated.
That image is outside this piece's target paths, so this is a non-blocking
follow-up for the diagram maintainers.

The implementation session reported 65 focused UI tests, 3,194 server tests,
the build and type checks passing. Coverage passed on the server but the UI
run failed on an unrelated Information page button-count assertion. This
review inspected the changes and did not rerun those checks.

```json
{
  "schemaVersion": 2,
  "pieceId": "document-skill-set",
  "round": 1,
  "headSha": "a77e89ab849e18324b3360061242379beefde733",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "The README, store architecture and design enumerate all four skills and say factory skills reach BYOC sessions only."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "The new documentation implies an existing BYOC resolver uses the implementer loadout, although BYOC runs and their resolver materializer are not implemented."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Skills and loadout fixtures show all four built-ins; merger is selectable and not selected by default, with no UI implementation changes."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "The piece commit touches only its seven target documentation, diagram-source and fixture files, without changing historical plans, runtime prompts or merge code."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "README.md",
      "line": 68,
      "summary": "The documentation presents a BYOC resolver loadout as an existing integration that the run engine does not provide.",
      "suggestion": "Describe merger as selectable in the implementer loadout and suitable for a future BYOC resolver, without implying the resolver currently receives that loadout. Apply the same qualification to the architecture README and both design documents. Keep the existing roles and owner merge boundary unchanged."
    }
  ]
}
```

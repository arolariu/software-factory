# Integration regression piece review, round 1

The mocked browser and route flows cover generation, editing, explicit Save, and the no-persistence boundary. The skill authoring design documents that boundary, and `npm run check` passes. The previous verification also passed the build, skill component tests, and browser flow, but reported six unrelated UI test failures.

On Node 24.22.3, `npm run coverage` passes all 2,055 server tests but fails at 94.32% server branch coverage, before running UI coverage. The shared editor also exposes generation for existing skills, outside this piece's scope.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/settings/SkillEditor.svelte",
      "line": 124,
      "summary": "Generate with AI also appears when editing an existing skill.",
      "suggestion": "Restrict generation to the create editor and add a regression asserting that existing-skill editing does not expose it."
    },
    {
      "severity": "medium",
      "path": "vitest.config.ts",
      "line": 13,
      "summary": "The required 95% coverage check fails: server branch coverage is 94.32%, so UI coverage is not reached.",
      "suggestion": "Restore passing coverage without lowering the threshold, then run both server and browser coverage and resolve or coordinate the reported UI test failures."
    }
  ]
}
```

# Review: consolidate the existing role skills

The implementation stays within the two paths assigned to this piece and
preserves the existing planner, implementer and reviewer responsibilities.
The shared renderer owns the repeated section layout, untrusted-input rule,
stop behavior and tool descriptions, while every emitted `SKILL.md` remains a
complete, independently parseable skill with role-specific steps and output.

The planner still submits a scoped, acyclic plan; the implementer still stays
inside one piece, reports progress and re-runs checks; and the reviewer still
submits a head-bound verdict without editing. Each skill now identifies its
input, output, completion condition and missing-context, ambiguity or tool
failure path.

The focused regression test validates descriptions, sections, exact tool
names, role-specific format fields, read-only rules and the untrusted-data
constraint. It also compares the rendered bodies against the audited
pre-change 6,089-byte baseline; the rendered total is 4,529 bytes. The focused
Vitest suite passes all 16 tests, and `npm run check` completes with zero
TypeScript or Svelte diagnostics. No blocking defects were found.

```json
{
  "schemaVersion": 2,
  "pieceId": "consolidate-role-skills",
  "round": 1,
  "headSha": "e43b472a57516674096722dc6e6b1f075e009400",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "All three skills render valid, self-contained SKILL.md bodies and tests verify each skill's exact factory tool names and preserved format."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "roleSkill, stopWhen and shared tool definitions contain the common layout, trust, tool and stop guidance once while preserving independent output."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Every role has explicit Input and Output entries, a completion condition, and missing-context, ambiguity or tool-failure handling."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "The test compares rendered bodies to the 6,089-byte baseline; the new bodies total 4,529 bytes and all safety and format assertions pass."
    }
  ],
  "findings": []
}
```

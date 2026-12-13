# Review: expose-run-runtime (round 1)

Approved. The piece adds a shared three-value runtime contract and null-safe normalizer, aliases the existing jobs runtime tuple to that definition, and projects a nullable `runtime` from the existing `workMode` in both overview and paginated run responses. The original `workMode` remains present, while launch/default schemas and persisted run types remain on their existing two-value contract.

The focused tests cover every canonical runtime, null, missing and unknown values, both response shapes, schema compatibility, and continued rejection of `byoc` by `startRun`. Verification passed with 68 focused tests and a clean `npm run check`.

```json
{
  "schemaVersion": 2,
  "pieceId": "expose-run-runtime",
  "round": 1,
  "headSha": "58100efeb5d57f002cbe933e2cd41f2adc596ff1",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Both control-room and paged row builders emit nullable runtime via normalizeRuntime(run.workMode), while preserving workMode."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The shared normalizer maps github_managed, factory_managed, and byoc distinctly, and returns null for missing or unknown input."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Existing workMode remains in both DTOs; launch/default and persistence contracts stay two-valued, and startRun rejects byoc."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Shared, schema, control-room, and paged-read tests cover all runtimes, null/unknown/missing inputs, both DTOs, and no migration."
    }
  ],
  "findings": []
}
```

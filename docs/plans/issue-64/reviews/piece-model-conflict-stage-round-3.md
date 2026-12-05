# Review: model the optional conflict stage, round 3

The round-two fix handles malformed historical pull heads without aborting the
upgrade. Valid GitHub-managed merge-ready runs receive a fresh conflict-stage
record and move immediately into `resolving_conflicts`; NULL, empty, and
overlong heads instead move to `needs_attention` with a safe reason and no
stage row. Factory-managed rows remain unchanged.

The previous upgrade-bypass and stale-head findings are also covered by
regression tests. Clean pull requests still skip to `ready_for_review` without
changing the head, while conflicted, indeterminate, unsupported, and timed-out
cases cannot be treated as successful stage completion.

## Acceptance checks

- Clean and checks-only states skip the stage and reach `ready_for_review`
  without changing the PR head: met.
- Dirty or `mergeable=false` remains distinct from blocked, failing checks, and
  unknown mergeability: met.
- Unknown mergeability and a missing resolver capability cannot become success:
  met.
- The migration preserves existing effects and runs, safely handles malformed
  historical pull evidence, and tests valid and invalid upgrade paths: met.

No significant issues were found within this piece's scope.

```json
{
  "verdict": "approve",
  "findings": []
}
```

# Piece `resolve-pr-run` review — round 2

The resolver matches only within the pull request's connection, prefers a
normalized URL match, falls back to the repository-scoped pull number, and
selects the newest run with deterministic update-time and id tie breakers.
Focused tests cover active and completed runs, no match, URL and number cases,
connection isolation, multiple matches, and ties.

The Pull Requests loader starts the ten-year overview without blocking snapshot
rendering. The fix single-flights a stalled overview request across four-second
polls, preserves stale-response guards, and degrades failure to an empty run
list. The existing table and checks API remain unchanged for the next piece.

```json
{
  "verdict": "approve",
  "findings": []
}
```

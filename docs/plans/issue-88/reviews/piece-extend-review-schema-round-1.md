# Review: extend compatible review artifacts and round status

The implementation matches the approved piece. The existing verdict parser
now accepts bounded piece, pass, limit and per-finding metadata while
normalizing omitted finding status to `unknown`, including when an older
verdict is restored from persistence. Factory-owned round identity is
validated before a review is stored, and review prompt instructions describe
the extended format.

The forward-only run migration stores only bounded dangling-fix state,
outcome and problem-code metadata. The run store round-trips the new fields,
and focused tests cover new and legacy verdicts, malformed values, prompt
content, migration upgrade behavior, stored legacy normalization and
authoritative round identity. The ordinary two-round policy and portal remain
unchanged. Focused verification passed with 184 tests, clean type/Svelte
checks, no secret findings and no CodeQL alerts.

```json
{
  "verdict": "approve",
  "findings": []
}
```

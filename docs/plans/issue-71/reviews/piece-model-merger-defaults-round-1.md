# Review: Persist and resolve the merger model default

The piece stays within its backend-only scope. The API and run types carry
`mergerModel`/`merger`, the timestamped migration adds nullable columns, and
historical rows fall back to the pinned implementer. Saved, unavailable and
unset merger values use the established enabled-model resolution path, while
valid per-run overrides are validated and pinned without changing the other
roles.

Legacy settings payloads without `mergerModel` remain accepted and preserve an
existing saved merger. The focused schema, HTTP, migration, store, capability
and module tests cover configured, null, unavailable, historical and override
cases. No UI or conflict-resolution orchestration was changed.

```json
{
  "verdict": "approve",
  "findings": []
}
```

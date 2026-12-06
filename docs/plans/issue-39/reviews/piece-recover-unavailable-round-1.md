# Review: `recover-unavailable`

Unavailable snapshots now schedule the existing durable Sync queue after returning, with a per-connection cooldown and without requesting a manual-style follow-up. The tests verify non-blocking return, one queued operation, queued/running deduplication, failure cooldown, queue-error isolation, disabled policy, successful recovery, and exclusion of not-synced and access-denied states. Automatic trigger and terminal failure logs contain only identifiers and stable reason data. Manual Sync still uses the same queue with its existing follow-up semantics.

```json
{
  "verdict": "approve",
  "findings": []
}
```

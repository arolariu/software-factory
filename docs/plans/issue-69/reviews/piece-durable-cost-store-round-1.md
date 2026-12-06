# Review: durable-cost-store

The piece remains within the approved storage scope. It adds one timestamped `runs`-owned migration, a deterministic checkpoint key, monotonic `observation_marker` updates, normalized usage and source-coverage fields, and run-store reads. It does not capture live provider data, hydrate on startup, or change portal projections.

The tests cover the acceptance checks directly: duplicate upserts do not change the row, stale observations are rejected, null measurements remain unknown, a session from another run is rejected, and a newly constructed store reads checkpoints from the same SQLite database after reopening it. Migration registration, schema readiness and the container allowlist are updated consistently.

```json
{
  "verdict": "approve",
  "findings": []
}
```

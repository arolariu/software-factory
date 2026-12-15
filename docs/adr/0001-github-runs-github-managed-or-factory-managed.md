---
status: superseded
date: 2026-11-29
supersedes: []
superseded_by: ["0010"]
amends: []
amended_by: []
---

# The original two-mode GitHub run design is superseded

[ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) replaced
the assumption that the SDK could create cloud planner and reviewer sessions.
GitHub-managed runs use GitHub APIs; factory-managed runs use local SDK sessions.
See the [runtime matrix](../architecture/runtime-capability-matrix.md).

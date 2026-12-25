---
status: accepted
date: 2026-12-21
supersedes: ["0010"]
superseded_by: []
amends: ["0005 point 4", "0005 point 5", "0011 points 1, 6 and 7"]
amended_by: []
---

# Runs use GitHub-managed or factory-managed execution

The owner chooses between GitHub's cloud agent and local sessions on the
factory host. Both use one run contract. A run never switches runtimes.

## Context

The owner ended the unused experiment in paired execution. It added a
second product to distribute and a trust boundary to maintain. Owner
libraries still support authoring, versioning and inspection independently
of execution. Managing a definition is not permission to run it.

## Decision

1. The factory MUST support exactly `github_managed` and `factory_managed`
   through the existing `workMode` field. GitHub.com issues MAY use either.
   Classic Git issues MUST use factory-managed execution. GitHub-managed
   execution MUST NOT be offered on other platforms.
2. Each runtime MUST expose capabilities and current availability to one
   engine. Outside the adapters, operations MUST follow capabilities and
   actual preconditions. The portal MUST explain unavailable operations.
   For a new run it SHOULD prefer an available saved default, then
   GitHub-managed, then factory-managed. The server MUST check the owner's
   selection at start and MUST NOT silently substitute another runtime.
3. Both adapters MUST support planning, owner decisions, implementation,
   review and reconciliation. The engine MUST keep state and lifecycle
   activity atomic, notify after commit, deduplicate requests and reconcile
   uncertain effects. Merge MUST require explicit owner confirmation
   ([ADR 0026](0026-owner-initiated-in-portal-pull-request-merge.md)).
4. GitHub-managed runs MUST use GitHub APIs. Factory-managed runs MUST use
   local SDK sessions with the bundled package for the current phase. Host
   execution is not a sandbox. The factory MUST NOT inject owner-created
   agents, skills, plugins or MCP tools into either runtime. Drafting and
   brainstorming MUST remain tool-free.
5. The single-owner, precondition and consent rules of
   [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) still
   apply. Its examples about pairing compute no longer apply. The factory
   MUST NOT ship an inactive execution option or retain a switch to restore it.

## Considered options

- **Remove the execution path and keep the libraries.** Chosen. This
  reduces the operational surface without discarding owner content.
- **Hide an unavailable option.** The service, deployment and credential
  obligations would remain.
- **Send existing selections to local sessions.** This changes which code
  and tools can reach the host without a new authorization decision.

## Consequences

- Desktop and container builds ship the same two-runtime contract.
- Merged SQL and published manifests remain upgrade inputs. Recognizing a
  historical format MUST NOT authorize any additional runtime.
- A later factory-managed customization design must explicitly amend rule 4
  and describe tool authority, version selection and the host trust boundary.

## Amendments

- 2026-12-22, owner decision: the factory upgrades old artifact branches by itself. It still
  recognizes a v1 manifest and the exact v53 and v54 run schemas, and validates every run
  record against the current schema.
  - After GitHub confirms the head, an outdated branch gets one queued record: the newest
    owned run, or else the newest work item. That ordinary metadata write replaces the
    manifest and schemas.
  - Only a branch that is ready, fully hydrated and free of an ownership hold qualifies. A
    drifted or held branch, or one without a known record, is left alone.
  - An installation on an older version reports drift after the upgrade and stops writing, so
    [upgrade installations that share a branch together](../operations.md#upgrade-or-roll-back).

## References

- [Two-runtime design](https://github.com/arolariu/software-factory/blob/a87f8565f26feeb97c33f5b6bf5a3583f12ef514/docs/superpowers/specs/2026-12-21-two-runtime-execution-design.md)
- [Runtime comparison](../architecture/runtime-capability-matrix.md)
- [Storage and upgrades](../architecture/data-model.md#migrations)

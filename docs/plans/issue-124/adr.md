---
status: proposed
date: 2026-12-12
supersedes: []
superseded_by: []
amends: ["issue-91-artifact-branch"]
amended_by: []
---

# Publish branch-metadata schemas beside their metadata

Issue #124 makes the artifact branch's work-item and run metadata contracts
discoverable instead of leaving consumers to reproduce the factory's TypeBox
definitions.

## Context

Software Factory already publishes strict, versioned records under
`work-items/` and `runs/` on each owner-scoped artifact branch. The definitions
of those records are the exported TypeBox schemas in
`src/shared/branch-metadata.ts`; there are no standalone JSON Schema or YAML
schema source files to copy. The schemas are already serializable TypeBox JSON
Schema documents, and the same module is used to validate serialized output and
hydrate remote metadata.

Metadata publication uses coalesced, compare-and-swap
`createCommitOnBranch` writes through `metadata-sync.ts` and
`artifact-github.ts`. Branch inspection and hydration trust only strict local
validation and owner-verified fast-forward commits. The issue #91 artifact
branch decision deliberately avoids unrelated external writes and requires
unknown or malformed branch content to fail closed.

The result must preserve metadata bytes and meaning. A `$schema` field inside
each metadata file would change the schema and every published payload. A new
publisher would also let schema state diverge from metadata. The publication
contract therefore has to use the existing metadata batch and a deterministic
path relationship.

## Decision

1. `src/shared/branch-metadata.ts` remains the authoritative definition for
   work-item and run metadata. It will expose a deterministic catalog of
   published JSON Schema documents derived directly from `WorkItemBranchMetadata`
   and `RunBranchSnapshot`, plus their byte limits and source identity. This
   avoids a second hand-maintained schema that could drift.
2. The factory will publish the schema documents at the fixed sibling paths
   `work-items/schema.json` and `runs/schema.json`. Their location is inferred
   by taking the directory of a metadata file and reading `schema.json`; no
   payload field or metadata version changes are required.
3. Every metadata publication will reconcile the complete managed schema
   catalog in the same atomic GitHub commit as the metadata files. A registered
   catalog entry that cannot be materialized or validated is a hard publish
   error. Desired schemas are compared by content, and managed schema paths
   no longer present in the catalog are included as deletions. Unchanged
   publication inputs must not create a content-only follow-up commit.
4. `artifact-github.ts` remains the single branch-write implementation. Its
   metadata batch contract will carry bounded additions and managed deletions
   through the existing GraphQL mutation and must preserve compare-and-swap,
   fast-forward, drift and branch-state behavior.
5. Schema JSON must be parsed and checked against the local catalog before it
   is used. Hydration will load the sibling schema for a changed metadata file
   and validate through that published schema when it matches the expected
   local schema identity. Remote schema absence is tolerated only for older
   branches that predate this decision; malformed or mismatched schemas are
   rejected as untrusted. Local validation remains the final safety boundary.
6. The schema catalog, path convention, compatibility rule and failure
   behavior will be documented with the artifact branch layout and trust
   boundary. Existing consumers that ignore schema files continue to read the
   current metadata unchanged.

## Alternatives

### Add a `$schema` reference to every metadata payload

This makes discovery explicit at the cost of changing the strict metadata
contracts and all existing payload bytes. It also forces a metadata-file
versioning decision unrelated to the schema files themselves. Rejected; a
stable sibling convention is sufficient and remains backwards-compatible.

### Check in hand-written JSON Schema files beside the TypeBox definitions

Checked-in files would match the issue's file-oriented wording, but would
create a second source of truth. A schema edit could update only one
representation and preserve a passing build. Rejected in favor of direct
serialization of the TypeBox definitions with equivalence tests.

### Publish schemas through a separate outbox or commit

A separate flow could update schemas even when metadata is idle, but it could
also leave a committed metadata revision paired with an older schema. It would
add another publisher and recovery state. Rejected; the issue requires
same-operation synchronization.

### Trust the remote schema as the sole validator

Using a remote schema as the authority would allow an external or compromised
branch commit to weaken validation. Rejected; published schemas are checked
against the local catalog and ADR 0023's trust boundary remains in force.

## Consequences

- **Good:** Consumers can locate and inspect the exact schema contract beside
  each metadata record without guessing field meanings or shapes.
- **Good:** Schema serialization comes from the existing TypeBox source, so
  schema and runtime validation cannot silently become different products.
- **Good:** Schema additions, replacements and managed deletions share the
  metadata batch's CAS, fast-forward and idempotency guarantees.
- **Good:** Existing metadata JSON and old readers remain unchanged; old
  branches continue to use the local validator until their next publication.
- **Cost:** Metadata batch size and byte limits must include both payloads and
  schemas, and schema files need explicit reconciliation and drift checks.
- **Risk:** A remote schema file is untrusted input. The implementation must
  compare it with the local catalog before dynamic validation and retain the
  local TypeBox check.
- **Follow-up:** The artifact branch overview, storage design, and diagram must
  show the two sibling schema files and explain the compatibility fallback.

## References

- Issue #124: Publish metadata schema files alongside metadata on the software-factory git branch.
- [Issue #91 artifact branch decision](../issue-91/adr.md).
- [Artifact branch storage design](../../superpowers/specs/2026-12-09-artifact-branch-storage-design.md).
- [Branch metadata sync design](../../superpowers/specs/2026-12-10-branch-metadata-sync-design.md).
- [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md).
- [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md).
- [ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md).
- [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md).

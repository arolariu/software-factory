# Publish metadata schemas on the artifact branch

## Problem

The owner-scoped artifact branch publishes strict JSON records as
`work-items/<key>.json` and `runs/<run-id>.json`, but it does not expose the
schemas that define and describe those records. The authoritative contracts
currently exist as TypeBox schemas in `src/shared/branch-metadata.ts`, not as
standalone JSON Schema or YAML files.

Consumers therefore have to guess the shape or depend on factory internals.
The existing `metadata-sync.ts` and `artifact-github.ts` path already provides
one serialized, compare-and-swap publication point for both record kinds, so
schema publication must extend that path rather than create a parallel
mechanism. Existing readers already validate with the TypeBox schemas and must
continue to hydrate older branches that do not yet contain schema files.

## Goals

- Materialize canonical JSON Schema documents directly from the existing
  TypeBox metadata schemas without changing record bytes or semantics.
- Publish `work-items/schema.json` and `runs/schema.json` atomically with their
  metadata, with deterministic content and a documented sibling-path
  convention.
- Reconcile updates and intentional source-catalog removals on the next
  metadata publish, while failing clearly for a registered but invalid schema.
- Keep repeated publication and unchanged schemas idempotent.
- Use a published sibling schema for remote hydration validation after checking
  it against the trusted local catalog; retain backward-compatible local
  validation for pre-schema branches.
- Add focused tests and update the artifact-branch architecture documentation.

## Non-goals

- Changing the work-item or run metadata payload, schema version, meaning,
  limits or existing consumer behavior.
- Adding a second hand-maintained JSON Schema or YAML source of truth.
- Changing unrelated attachment, worker or job publication flows.
- Adding a new service, database table, feature flag or runtime.

## Approach

The first piece establishes one schema artifact catalog in shared code. The
TypeBox objects remain authoritative: the catalog serializes their JSON Schema
documents deterministically, assigns the stable sibling paths, validates the
serialized bytes, and exposes the expected schema identity to publishers and
readers. This is a semantic materialization rather than a separately edited
schema.

The publication piece extends the existing metadata batch to accept managed
schema deletions in addition to additions. Before a commit, `metadata-sync`
will obtain the desired schema inventory, validate it, compare it with the
current managed schema files, and include only changed additions and obsolete
deletions with the metadata files. The existing size and file-count limits will
cover the whole operation. A missing or invalid required catalog entry stops
the publish before `createCommitOnBranch`; the normal CAS and outbox retry
behavior remains responsible for provider uncertainty.

Hydration will recognize the reserved `schema.json` files without treating
them as work-item or run records. It will read the sibling schema for a changed
metadata record, parse it, prove that it matches the local catalog identity,
and then validate the metadata through it. A missing schema on an older branch
falls back to the existing local TypeBox parser for compatibility. A malformed
or mismatched published schema is untrusted input and invalidates that
metadata batch rather than weakening validation.

Documentation will name the two reserved paths, explain that a metadata file's
schema is `schema.json` in its own directory, describe source/catalog removal
and compatibility behavior, and update the artifact-branch sequence or tree
diagram. The issue's existing publishing, validation, and trust-boundary
decisions are amended rather than replaced.

```mermaid
flowchart LR
  source["TypeBox metadata contracts"] --> catalog["Canonical schema catalog"]
  catalog --> reconcile["Existing metadata outbox reconciles additions and deletions"]
  data[("work item or run state")] --> reconcile
  reconcile --> batch["One bounded CAS metadata commit"]
  batch --> branch["work-items/schema.json<br/>work-items/<key>.json<br/>runs/schema.json<br/>runs/<id>.json"]
  branch --> hydrate["Trusted-catalog check and sibling-schema validation"]
  hydrate --> local[("Existing metadata stores")]
```

## Risks

### Schema drift or divergence

Generating the published documents directly from the TypeBox objects and
testing semantic equivalence prevents a second hand-maintained representation.

### Spurious schema commits

Reconciliation compares exact canonical bytes and excludes unchanged schema
files from the mutation, so retrying an unchanged outbox state creates no
schema-only diff.

### Untrusted remote schemas

Remote schema input is parsed with strict size caps and must match the local
catalog before use. The local TypeBox validator remains the final boundary, and
invalid remote content follows the existing invalid-blob/drift policy.

### Older branches without schemas

Readers retain the current local parser as a compatibility fallback. The next
successful metadata publication materializes the schemas; no startup or sync
failure is introduced merely because an older branch predates them.

### Batch limits and partial outcomes

Schema bytes, additions and deletions count toward the same bounded transaction
before any provider write. If the complete operation cannot fit, it fails
clearly and the existing outbox remains pending for retry rather than
publishing metadata without its schema.

### Intentional removal versus missing required input

The catalog is the explicit desired set. A removed catalog entry becomes a
managed deletion, while a still-registered entry that cannot be materialized
or validated fails publication.

## Pieces

1. **Define schema artifacts and stable paths.** Expose deterministic JSON
   Schema bytes, path mapping and catalog validation from the shared metadata
   contract.
2. **Reconcile schemas in metadata publication.** Extend the existing batch
   publisher to atomically add, update and delete managed sibling schemas and
   prove failure and idempotency behavior.
3. **Consume published schemas on hydration.** Validate remote schema identity,
   use it for metadata parsing and preserve the pre-schema fallback.
4. **Document and verify the contract.** Update artifact-branch docs and
   diagrams, then run the focused, type and full verification commands.

## ADR

See [adr.md](adr.md).

```json
{
  "schemaVersion": 2,
  "issueNumber": 124,
  "summary": "Derive publishable JSON Schema documents from the existing TypeBox branch-metadata contracts, reconcile them atomically beside metadata in the existing outbox/CAS publisher, and use trusted sibling schemas during hydration while preserving compatibility for older branches.",
  "goal": "Make work-item and run schemas discoverable, synchronized and usable on every subsequent artifact metadata publication without changing metadata semantics.",
  "nonGoals": [
    "Do not change work-item or run metadata payloads, semantics, size caps or schema versions.",
    "Do not add a second hand-maintained schema source, service, database table or feature flag.",
    "Do not change attachment, worker or job publication behavior."
  ],
  "constraints": [
    "Reuse the metadata outbox and compare-and-swap GraphQL publication path.",
    "Publish schemas and metadata in one bounded commit and preserve existing drift and effect behavior.",
    "Keep existing metadata bytes and consumers unchanged, including compatibility with branches lacking schemas.",
    "Keep TypeBox as authoritative and treat remote schema documents as untrusted."
  ],
  "risks": [
    {
      "risk": "A separately maintained representation drifts from the TypeBox contract.",
      "mitigation": "Serialize the existing schema objects deterministically and test semantic equivalence in shared-code tests."
    },
    {
      "risk": "A retry creates a schema-only commit when content is unchanged.",
      "mitigation": "Compare canonical schema bytes with the managed remote files and omit unchanged additions."
    },
    {
      "risk": "A remote schema weakens hydration validation.",
      "mitigation": "Require the remote schema to match the trusted catalog identity and retain local TypeBox validation."
    },
    {
      "risk": "Schema additions and deletions exceed metadata batch bounds or publish partially.",
      "mitigation": "Count all file changes before dispatch, fail clearly on overflow, and use one existing atomic CAS mutation."
    }
  ],
  "pieces": [
    {
      "id": "define-schema-artifacts",
      "title": "Define canonical metadata schema artifacts",
      "scope": "In shared code, derive deterministic JSON Schema bytes from WorkItemBranchMetadata and RunBranchSnapshot, define work-items/schema.json and runs/schema.json as reserved sibling paths, expose a desired catalog, and validate parsing, semantic equivalence, byte determinism and size limits. Keep metadata payload schemas unchanged.",
      "targetPaths": [
        "src/shared/branch-metadata.ts",
        "src/shared/branch-metadata.test.ts",
        "src/shared/artifacts.ts",
        "src/shared/artifacts.test.ts"
      ],
      "acceptanceChecks": [
        "Each branch metadata kind maps to exactly one stable sibling schema path.",
        "Published schema bytes are valid deterministic JSON and semantically match the TypeBox source.",
        "Reserved schema paths are accepted only as schema artifacts, not as metadata records.",
        "Malformed or oversized catalog entries are rejected with a clear error."
      ],
      "verification": [
        "npx vitest run src/shared/branch-metadata.test.ts src/shared/artifacts.test.ts",
        "npm run check"
      ],
      "dependsOn": [],
      "visualEvidenceRequired": false
    },
    {
      "id": "publish-schema-batch",
      "title": "Reconcile schemas in metadata batches",
      "scope": "Extend the existing metadata-sync/artifact-GitHub batch so every due metadata publication reconciles the complete schema catalog in the same CAS commit. Add changed additions, delete obsolete managed schema paths, count all bytes and files against existing bounds, fail before provider dispatch on missing or invalid required schema content, and suppress no-op schema commits. Cover updates, removals, fast-forward and uncertain outcomes in the existing tests.",
      "targetPaths": [
        "src/server/repositories/metadata-sync.ts",
        "src/server/repositories/metadata-sync.test.ts",
        "src/server/repositories/artifact-github.ts",
        "src/server/repositories/artifact-github.test.ts"
      ],
      "acceptanceChecks": [
        "Metadata and changed schema files are committed in one createCommitOnBranch mutation.",
        "Schema updates and managed removals appear on the next successful metadata publish.",
        "A missing or invalid required schema prevents any branch write.",
        "Unchanged schema bytes produce no schema addition or schema-only commit.",
        "Batch limits, CAS retry, fast-forward and drift behavior remain correct."
      ],
      "verification": [
        "npx vitest run src/server/repositories/metadata-sync.test.ts src/server/repositories/artifact-github.test.ts",
        "npm run check"
      ],
      "dependsOn": [
        "define-schema-artifacts"
      ],
      "visualEvidenceRequired": false
    },
    {
      "id": "consume-schema-read",
      "title": "Validate metadata with published schemas",
      "scope": "Update metadata-tree hydration and fast-forward validation to recognize managed schema files, read a metadata file's sibling schema, parse and size-cap it, and require it to match the trusted local catalog before schema-based validation. Keep the existing local TypeBox parser for old branches where the schema is absent, and reject malformed or mismatched published schemas without changing metadata consumers.",
      "targetPaths": [
        "src/server/repositories/artifact-github.ts",
        "src/server/repositories/artifact-github.test.ts",
        "src/server/repositories/metadata-sync.ts",
        "src/server/repositories/metadata-sync.test.ts",
        "src/shared/branch-metadata.ts",
        "src/shared/branch-metadata.test.ts"
      ],
      "acceptanceChecks": [
        "Valid published schemas participate in work-item and run hydration validation.",
        "Older branches without schema files hydrate with existing behavior.",
        "Malformed, mismatched or oversized remote schemas do not weaken or bypass validation.",
        "Schema files are not stored or counted as work-item or run metadata records."
      ],
      "verification": [
        "npx vitest run src/shared/branch-metadata.test.ts src/server/repositories/artifact-github.test.ts src/server/repositories/metadata-sync.test.ts",
        "npm run check"
      ],
      "dependsOn": [
        "publish-schema-batch"
      ],
      "visualEvidenceRequired": false
    },
    {
      "id": "document-schema-contract",
      "title": "Document and verify the schema contract",
      "scope": "Update the architecture artifact-branch description, branch-storage design, metadata-sync design and affected diagram to show work-items/schema.json and runs/schema.json, their sibling lookup rule, update/removal and legacy fallback behavior. Add no new glossary term unless implementation proves one is necessary, then run complete verification on the pinned Node toolchain.",
      "targetPaths": [
        "docs/architecture/README.md",
        "docs/architecture/diagrams/s2-connect-a-repository-and-sync.md",
        "docs/superpowers/specs/2026-12-09-artifact-branch-storage-design.md",
        "docs/superpowers/specs/2026-12-10-branch-metadata-sync-design.md",
        "GLOSSARY.md"
      ],
      "acceptanceChecks": [
        "The documented branch tree includes both schema files and the sibling discovery rule.",
        "Docs state atomic update/removal, no-op behavior, publish failure and old-branch fallback.",
        "The affected diagram names schema reconciliation in the existing metadata batch.",
        "Focused tests, complete tests and coverage, type checks and build pass."
      ],
      "verification": [
        "npx vitest run src/shared/branch-metadata.test.ts src/server/repositories/metadata-sync.test.ts src/server/repositories/artifact-github.test.ts",
        "npm test",
        "npm run coverage",
        "npm run check",
        "npm run build"
      ],
      "dependsOn": [
        "consume-schema-read"
      ],
      "visualEvidenceRequired": false
    }
  ]
}
```

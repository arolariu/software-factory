---
status: proposed
date: 2026-12-26
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# A repository keeps its reusable information index on a separate branch

The owner publishes an index of committed documentation and declarations to
`software-factory-information`. The owner can inspect coverage and freshness
without rebuilding the snapshot. It does not replace ordinary issue drafting.

## Context

The existing documentation reader ranks bounded excerpts on demand. A richer
index costs more to prepare. It can benefit another installation, but neither
the owner-specific artifact branch nor a draft is a suitable place for shared
repository information.

## Decision

1. Only an explicit owner command MAY create or refresh the information branch.
   It MUST have its own root commit. Publication MUST check the source and
   destination revisions, use a guarded ref write and reconcile uncertain outcomes.
   The factory MUST NOT force-push or replace an unfamiliar branch.
2. An index MUST describe one pinned default or configured target revision.
   Inputs MUST be restricted to approved files in that repository. The index
   MAY include locations, links, sanitized declarations, lexical statistics
   and vectors derived locally from the screened evidence.
   It MUST NOT contain source files, secrets, prompts or personal data beyond
   the Git audit fields. Structural indexing MUST work without inference.
   It MUST use the [release catalog](0046-verify-release-pinned-index-packs.md)
   and explicit structural links, never compiler binding or inferred calls.
3. A versioned manifest MUST record source identity, indexing time, Git author,
   processing versions, coverage and shard digests. Author names are audit
   information, not proof of authority. A different installation MUST verify
   a supported snapshot against the source and obtain explicit adoption before
   use. A legacy snapshot MAY be rebuilt only from a locally verified head.
   Version 4 MUST pin the selected formats and their processing identities.
   Version 5 MUST also pin the complete encoder recipe and map each vector
   to its evidence in record order. Adoption MUST reproduce the original
   data, including vector bytes for version 5, and MUST NOT publish an upgrade.
   Readers MUST NOT adopt versions 1–3 or overwrite unknown formats.
4. Readers MUST verify access, freshness and the trusted information head.
   Missing or stale evidence MUST NOT trigger a write or automatic fallback.
   A drafting session MUST remain tool-free.

## Considered options

A local-only index cannot be reused by another installation. Extending the
artifact branch couples an owner-specific write history to a repository-wide
index. Rebuilding during generation adds work to every request.

## Consequences

Everyone with repository access may see derived data, including terms and
declarations and vectors, even after re-indexing removes them from the latest tree. Git history
grows. Reusing unchanged inputs limits that growth. A skipped member has no
shard: compare the approved inventories at both revisions rather than recording
rejected names in the snapshot. Manual refresh can leave
an index stale. The portal must explain the remedy and the visibility of writes.
Reviewing the selection also checks its [index packs](0046-verify-release-pinned-index-packs.md)
locally. Only explicit confirmation may acquire missing files. Adoption never
writes to the repository. Version 4 verification needs no model; version 5
requires the server-selected recipe to match, not a model chosen by the branch.
A locally trusted known recipe can be replaced only by a separately approved
rebuild, without reusing any vectors from the old recipe.

See [owner intent](0011-one-owner-per-factory-and-every-capability-on.md),
[tool-free drafting](0037-two-execution-runtimes.md) and
[schema upgrades](0038-one-schema-and-upgrades-from-v56.md).

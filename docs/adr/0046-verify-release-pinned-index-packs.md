---
status: proposed
date: 2026-12-30
supersedes: []
superseded_by: []
amends: ["0023"]
amended_by: []
---

# The server acquires only release-pinned index packs with owner approval

The Factory release defines which language and model packs the server may use. The
owner reviews missing downloads before installation. A distribution host
supplies bytes, not a catalog, code to install or authority over a repository.

## Context

[Repository indexing](0043-repository-information-branch.md) reads untrusted,
approved files and publishes repository-visible evidence. Bundling every
grammar charges every installation for languages it may never use. Moving
grammars outside the package creates a new trust boundary: WebAssembly runs
inside the local parser. A public URL, including one in an information
branch, is not proof that a grammar is safe. A model graph likewise runs in
a native engine; only a reviewed graph and tokenizer may be supplied to it.

## Decision

1. The release MUST bind each format ID to its label, suffixes, adapter and
   processing version. For a grammar it MUST pin the parser ABI, source,
   revision, exact file names, license status, byte counts and SHA-256
   digests. For a model it MUST also pin the graph contract, tokenizer,
   prefixes, token and batch limits, pooling, projection, normalization and
   CPU runtime. Only a reviewed release MAY change the catalog. A repository,
   owner setting or remote manifest MUST NOT supply a URL or add a pack.
2. The server MAY acquire individual `@vscode/tree-sitter-wasm` files from
   `cdn.jsdelivr.net` at an exact npm version and Factory JSON rules from
   `raw.githubusercontent.com/arolariu/software-factory` at a full commit ID.
   Language files MUST NOT redirect. The server MAY acquire pinned model files
   at `huggingface.co/{publisher}/{model}/resolve/{commit}/{file}` with up to
   five redirects to `huggingface.co`, `cas-bridge.xethub.hf.co`, `cdn-lfs.hf.co`
   or `cdn-lfs-us-1.hf.co`. Every hop MUST use HTTPS without credentials or
   repository data. It MUST NOT run installers, download archives or load remote scripts.
3. Inspection MUST NOT download anything. Before acquisition the server MUST
   show the owner the missing files, sources, versions, licenses, transfer
   and storage costs and recheck the approved plan. Approval to download
   MUST NOT confer access, approve a folder, adopt an index or publish.
4. Installation MUST bound time, space and bytes, reject links and unexpected
   files, and publish a verified set atomically from private staging. Offline
   provisioning and later use MUST check the same pins. A failed check MUST
   stop processing, not fetch a replacement or narrow the selection.
5. The local engine MUST accept only closed, bounded mappings of grammar
   symbols, not executable extensions or free-form queries. It MUST process
   screened files offline and keep path, content, span and output checks
   outside the pack. Syntax alone MUST NOT establish a call target.
6. Distributions MUST include only the generic engines, not models or
   grammars. One CPU encoder MAY be active at a time. The worker MUST check
   the installed and loaded native libraries and process verified bytes offline.

## Considered options

- **Release catalog and explicit acquisition.** Chosen. An unavailable host
  can block a first install but cannot silently change extraction.
- **Independent signed catalog.** Faster additions at the cost of a second
  release authority, key management and rollback policy.
- **Bundle grammars and models.** Simpler offline setup, larger packages for all.

## Consequences

The hosts can observe the requester’s address and chosen files. Pins detect
substitution, not defective approved grammars. Protect the store like the
server installation; share verified bytes, never permissions. Markdown needs
no grammar, but publication needs a model. A new format can reuse the engine but requires a reviewed
catalog change.

The [catalog](../../src/server/slices/repository-information/catalog.ts) and
[verifier](../../scripts/verify-language-packs.mjs) are in place. Run
`node scripts/verify-language-packs.mjs` offline; `--remote-rules` also checks
the published rule bytes and `--remote` checks all sources including the
grammar package license. The grammar package declares MIT. Factory declares
no distribution license for its own rules; `UNLICENSED` records that absence,
not an MIT grant. The rule commit must remain reachable.

The [server store](../../src/server/slices/repository-information/packs.ts)
can now verify, install and lease files under the
[storage and transfer limits](../architecture/threat-model.md#repository-information).
The [indexer](../architecture/README.md#structural-index-capabilities) uses
only verified leases for syntax extraction. [Review and confirmation](../operations.md#index-a-repository)
apply to both connectors, including read-only adoption. The server, container,
desktop and web updater ship the generic parser and CPU runtime, not the
language collection or [model files](../../src/server/slices/repository-information/model-catalog.ts).
A stopped instance can also be [seeded offline](../operations.md#provision-language-packs-offline).

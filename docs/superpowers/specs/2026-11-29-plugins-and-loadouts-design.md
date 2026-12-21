# Plugin sources, updates and per-run selection

**Proposal.** [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md)
describes the target. Today the [plugin editor](../../../src/web/slices/plugins/PluginsPage.svelte)
supports authoring, ZIP import and version history. The factory resolves saved
role defaults and [pins them at BYOC start](../../architecture/diagrams/l5-plugin-install-to-session.md).
GitHub-managed, factory-managed and drafting sessions receive no owner loadouts.

## Additional sources

An HTTPS Git import would resolve a selected ref and optional directory to
an immutable commit. Record source and commit for review. Only use a connection
authorized to read that source. Keep hooks and submodules disabled; enforce
the same network, size, path, type, collision and secret checks as for other
untrusted input. Do not download an unreviewed update when starting a run.

Both source formats would normalize to one file tree and version hash.
Identical content should not create a version. Keep MCP definitions separate
from the generated plugin; changing a target requires reviewing its secrets
and tools again. See the [gateway proposal](2026-11-29-factory-mcp-gateway-design.md).

## Review and selection

1. Compare a candidate with the exact reviewed base. Show changed files,
   hidden characters, executable parts, server targets and tool definitions.
   A pending update would appear in **Needs you**, not change the current version.
2. Accept only against the reviewed base. Reject stale acceptance, require
   explicit approval and keep existing pins through updates and archival.
   [M5](../../architecture/diagrams/m5-customization-versions.md) illustrates the proposed states.
3. Let the owner narrow saved defaults for one run, independently for each
   role. Keep required tools locked. Validate role eligibility, secret status
   and case-insensitive delivered names again at start. Never modify the saved
   defaults as a side effect of changing one run.
4. Show pinned versions and hashes on the run. Preserve attribution after
   deletion and define when an unreferenced blob can be collected.

## Evidence needed

Verify generated plugin discovery in a read-only mount (P-1), normalization
and round-trip behavior of supported layouts (P-2), access and transport
restrictions for Git imports (P-3), and materialization on all runner hosts,
including long and case-colliding names (P-4). Cover stale updates, failed
imports, changed listings, tampered blobs and deletion while pins are in use.

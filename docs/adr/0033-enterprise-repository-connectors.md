---
status: proposed
date: 2026-12-17
supersedes: []
superseded_by: []
amends: ["0015", "0022", "0009"]
amended_by: []
---

# Bind enterprise repository operations to public profiles and identity-owned grants

Hosted repository connectors share one connection-bound domain seam, with GitHub,
GitHub Enterprise cloud and Azure DevOps adapters inside `repo-connectors`.
Identity alone owns credentials, validated principals and token refresh; connector
profiles contain only public application and host configuration. Historical work
retains its original authorization instead of inheriting a replacement account.

The owner approved the linked design and native implementation plan. This ADR is
still **proposed**: design approval is not an implicit ADR status change or evidence
that enterprise connections are available.

## Context

- Management setup registers one public device-flow GitHub App on GitHub.com.
  Existing provider and legacy identity code is not an enterprise setup workflow.
- Personal and corporate profiles can use the same hostname. A hostname cannot
  prove an App registration, authenticated principal or native repository identity.
- GitHub Enterprise cloud includes managed organizations on GitHub.com and
  configured single-label `<tenant>.ghe.com` hosts. Azure DevOps Services has
  canonical and legacy repository URL aliases.
- The owner chose unified work-item, artifact, scheduled-job and run support over
  separate platform rollouts or connect/triage-only delivery.
- [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md),
  [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) and
  [ADR 0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) are proposals
  whose older authorization, identity and token-scope assumptions need clarification.

## Decision

1. The single portal owner MUST remain unchanged. Linking a repository or Copilot
   principal MUST NOT issue that principal a portal login.
2. `repo-connectors` MUST own public profiles, repository bindings and provider
   protocols. Identity MUST remain the only credential vault and refresh owner.
   Domain slices MUST retain their stores, state transitions and effect ledgers.
3. Supported hosted targets MUST be GitHub.com, configured single-label GHE cloud
   tenants and Azure DevOps Services. GHES and Azure DevOps Server are out of scope.
   URL inspection MUST reject unsafe raw input before normalization and MUST NOT
   choose a profile or credential.
4. GitHub authorization MUST use public GitHub App device flow. Hosted Entra
   authorization MUST use device flow; genuine desktop-native authorization MAY
   use code plus S256 PKCE through a trusted native handoff. Client secrets, PATs,
   certificates, app-only grants and hosted PKCE bypasses MUST NOT be offered.
5. GitHub principal evidence MUST include issuer and immutable user ID. Entra
   evidence MUST include validated tenant/object identity and its verified Azure
   DevOps mapping. Hostnames, display names, email and Git authors MUST NOT substitute
   for that evidence.
6. Profiles MUST use generation-checked updates. Profile and connection-binding
   history MUST preserve the original App, principal and native repository.
   Refreshing the same grant MUST NOT manufacture a different binding. Replacement
   or removal MUST fence new dispatch without rewriting historical effects.
7. Legacy backfill MUST require proven registration, principal, repository and
   connection-generation evidence. Ambiguous corporate rows MUST require explicit
   authorization/recovery, not the currently selected same-host profile.
8. External writes MUST have explicit owner intent and durable reservation before
   dispatch. Uncertain outcomes MUST be reconciled under their original authority;
   bounded discovery MUST NOT turn omitted rows into proof of absence.
9. Provider protocols MUST preserve signed GitHub artifact updates and expected-head
   CAS. Azure artifact provenance, native image rendering and head-bound completion
   MUST meet the approved proof requirements before parity or merge claims.
10. Runs MUST use capability-based admission without runtime/account fallback.
    Azure DevOps MUST NOT use GitHub-managed runs. Deferred BYOC capabilities remain
    deferred; enterprise/bearer runner access MUST be explicitly negotiated.
11. Per-operation Entra token issuance MUST NOT be described as repository-, branch-
    or operation-scoped authority. Stopping/unpairing MUST block new issuance but
    MUST NOT promise immediate revocation of an issued access token.
12. Azure Boards native identity MUST be separate from a repository run target.
    Resolved work items MUST remain open under the current implemented state mapping.
    Optional Area Path and default Work Item Type MUST remain connection metadata.

## Considered options

- **Separate platform setup and independent credentials in each adapter.** Rejected:
  duplicates refresh ownership and leaves same-host principal ambiguity unresolved.
- **Connect and triage first.** Not selected: the owner requires the approved run,
  artifact and scheduled-job scope behind the same domain seam.
- **Confidential-client fallback on hosted Entra.** Rejected by the owner in favor
  of secretless-only authorization and explicit policy refusals.
- **Use the first working same-host token.** Rejected: silently changes authority.
- **Unified hosted connectors with immutable bindings.** Chosen.

## Consequences

- **Good:** one owner can explicitly connect corporate repository principals without
  changing portal ownership or introducing a second credential lifecycle.
- **Cost:** profile replacement and unresolved effects need explicit recovery;
  legacy rows cannot always be upgraded automatically.
- **Cost:** tenant policy can make secretless hosted authorization unavailable.
- **Follow-ups:** complete the approved plan, native handoff, provider adapters and
  runner negotiation. Required live proofs remain deferred at the owner's request
  and still block final acceptance/merge. Do not claim mocked tests prove parity.

## References

- [Approved enterprise connector design](../superpowers/specs/2026-12-17-repo-connectors-ghe-azure-devops-design.md)
- [Implementation plan](../superpowers/plans/2026-12-17-repo-connectors-ghe-azure-devops.md)
- [Current architecture](../architecture/README.md) and [data model](../architecture/data-model.md)
- [Threat model](../architecture/threat-model.md) and [runtime matrix](../architecture/runtime-capability-matrix.md)
- [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md),
  [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) and
  [ADR 0032](0032-vertical-slice-architecture-across-shared-server-and-web.md)

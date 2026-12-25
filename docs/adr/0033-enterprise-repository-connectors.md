---
status: proposed
date: 2026-12-17
supersedes: []
superseded_by: []
amends: ["0015", "0022"]
amended_by: []
---

# Bind enterprise repository operations to public profiles and identity-owned grants

Hosted repository connectors share one connection-bound domain seam, with GitHub,
GitHub Enterprise cloud and Azure DevOps adapters inside `repo-connectors`.
Identity alone owns credentials, validated principals and token refresh; connector
profiles contain only public application and host configuration. Historical work
retains its original authorization instead of inheriting a replacement account.

The owner approved a design and an implementation plan for this on 17 December 2026.
Their decisions now live here and in ADR 0015, and the two documents are retired
(see [References](#references)). This ADR is still **proposed**: approval of the
design is not an implicit status change, and it is not evidence that enterprise
connections are available. [Consequences](#consequences) says what is built.

## Context

- Management setup registers one public device-flow GitHub App on GitHub.com.
  Existing provider code is not an enterprise setup workflow.
- Personal and corporate profiles can use the same hostname. A hostname cannot
  prove an App registration, authenticated principal or native repository identity.
- GitHub Enterprise cloud includes managed-user (EMU) organizations on GitHub.com and
  configured single-label `<tenant>.ghe.com` hosts. Azure DevOps Services has
  canonical `dev.azure.com/<org>` URLs and legacy `<org>.visualstudio.com` aliases.
- The owner chose unified work-item, artifact, scheduled-job and run support behind
  one seam, including full Azure DevOps artifact and factory-managed job parity, over
  separate platform rollouts or connect-and-triage-only delivery. GitHub.com behavior
  must not regress.
- Platform facts the decisions rest on, from the vendors' documentation (checked
  17 December 2026):
  - EMU does not universally forbid public third-party GitHub Apps. Organization
    policy and actual installation access decide. A username suffix proves nothing.
  - A GitHub App's browser authorization-code exchange needs a `client_secret`, so
    only device flow is secretless. GitHub documents a client-secret exception for
    refreshing device-origin tokens, so renewal needs proof on each host.
  - Registering an HTTPS factory callback does not make Entra's PKCE flow a native
    public-client flow. A hosted web flow needs client authentication.
  - Neither device flow nor desktop PKCE bypasses Conditional Access.
  - An Entra access token for Azure DevOps is not scoped to one organization,
    repository or operation. An organization "binding" is an access policy record.
- [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md),
  [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) and
  the current connector implementation differ on authorization, identity and token scope.
  This record settles them for hosted connectors. ADR 0015 carries the Azure DevOps
  work-item, write and pull-request rules.

## Decision

### Core rules

1. The single portal owner MUST remain unchanged. Linking a repository or Copilot
   principal MUST NOT issue that principal a portal login.
2. `repo-connectors` MUST own public profiles, repository bindings and provider
   protocols. Identity MUST remain the only credential vault and refresh owner.
   Domain slices MUST retain their stores, state transitions and effect ledgers.
   Other slices MUST NOT import `repo-connectors`: each declares the port it needs
   and composition passes the connector in.
3. Supported hosted targets MUST be GitHub.com, configured single-label GHE cloud
   tenants and Azure DevOps Services. GHES, Azure DevOps Server and Microsoft-account-only
   Azure DevOps OAuth are out of scope, and so are cross-platform pairings such as a
   GitHub repository that uses Azure Boards as its issue source. The factory keeps
   polling ([ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md))
   and adds no webhook or service hook. URL inspection MUST reject unsafe raw input
   before normalization and MUST NOT choose a profile or credential (rule 20).
4. GitHub authorization MUST use public GitHub App device flow. Hosted Entra
   authorization MUST use device flow; genuine desktop-native authorization MAY
   use code plus S256 PKCE through a trusted native handoff. Client secrets, PATs,
   certificates, app-only grants, service principals, managed identity and hosted
   PKCE bypasses MUST NOT be offered. When tenant policy blocks a supported flow,
   the grant is unavailable with an actionable reason. The factory MUST NOT fall back
   to a confidential client or relabel another flow.
5. GitHub principal evidence MUST include issuer and immutable user ID. Entra
   evidence MUST include validated tenant/object identity and its verified Azure
   DevOps mapping. Hostnames, display names, email, Git authors and username suffixes
   MUST NOT substitute for that evidence.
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
   MUST meet the acceptance gates (rule 30) before parity or merge claims.
10. Runs MUST use capability-based admission without runtime/account fallback.
    Only GitHub.com may offer GitHub-managed runs (ADR 0037; rule 26).
11. Per-operation Entra token issuance MUST NOT be described as repository-, branch-
    or operation-scoped authority. Stopping a run or revoking a grant MUST block new issuance but
    MUST NOT promise immediate revocation of an issued access token.
12. Azure Boards native identity MUST be separate from a repository run target.
    Resolved work items MUST remain open under the current implemented state mapping.
    Optional Area Path and default Work Item Type MUST remain connection metadata.

### Authorization and principals

13. Callers MUST reach a repository through a connection-bound handle that offers
    domain operations (access, work items, artifacts, pull requests, Git), not
    provider REST methods. The handle MUST carry the immutable repository ID and the
    binding generation and MUST revalidate them at write admission and before dispatch,
    not only when it is built. Browser DTOs MUST NOT carry tokens. An authorization
    binding names the owner, profile generation, registration, immutable repository,
    linked principal and connection generation. One grant can authorize several
    connections, so a grant lookup MUST NOT pretend to return one connection. Stored
    provider values stay `github` and `azure_devops`; a `connectorKind` (`github`,
    `github_enterprise`, `azure_devops`) selects the adapter.
14. GitHub device flow MUST be host-aware, with device authorization enabled on the
    selected App registration. A compatible public App MAY be reused where policy
    permits, and an enterprise-owned App MAY be used where it is needed; neither is
    universally mandatory. Missing installation, a blocked App and insufficient
    permissions MUST be reported separately. Registrations MUST be keyed by profile
    and purpose, not by `<hostname>:<purpose>`. A repository grant MUST NOT double as a
    Copilot grant: the owner selects the Copilot account, and the factory checks its
    entitlement, host support and policy. A successful OAuth grant proves none of
    Copilot entitlement, repository write, Boards write, artifact write or merge permission.
15. The owner supplies a public-client Entra application ID with delegated Azure
    DevOps consent. No secret or certificate is accepted. Each owner registers their
    own application, multi-tenant if their organizations span tenants; one published
    registration for every instance was not chosen. Requests use resource
    `499b84ac-1321-427f-aa17-267ca6975798/.default`, `offline_access` and only the
    OIDC scopes that identity validation needs. The tenant MUST come from validated
    provider metadata or explicit configuration, never from an arbitrary
    `WWW-Authenticate` URL, and an inconclusive lookup MUST NOT pick another tenant.
    Decoding a JWT is not verification: identity MUST verify authenticated
    organization access and pin the tenant and principal.
16. Desktop PKCE MUST finish through an owner-intent-bound local handoff on an IPv4
    loopback listener owned by the native sidecar, and MUST NOT widen the existing
    desktop-channel guard to admit browser callbacks. Composition MUST enable it only
    from the authenticated desktop startup path, never from a request header or a
    browser-supplied value. A hosted factory MUST refuse it with a specific reason, and
    a remote browser MUST NOT be offered it. Microsoft sign-in stays in the system
    browser, and device flow stays available as an explicit alternative. Identity owns
    state, verifier, nonce and polling bounds. Codes, verifiers and tokens MUST NOT reach
    logs, portal storage, artifact state or the browser, and the browser MUST NOT call
    Azure DevOps APIs.
17. A validated resource claims challenge MAY be handled with Entra's claims
    mechanism: bounded parsing, the configured issuer pinned, at most one refresh and
    retry, and a write of uncertain outcome reconciled first. The factory MUST advertise
    the `CP1` client capability only when that handler is built and proved. Interaction,
    administrator consent or an unsupported device-policy requirement MUST make the
    grant unavailable with a sanitized reason. The factory MUST NOT keep refreshing or
    switch flows to evade policy.

### Binding lifecycle

18. Refreshing the same validated principal and registration keeps the binding
    generation. A changed account, tenant, host or App registration MUST NOT inherit
    the old binding: the renewal is rejected, or the owner replaces or reconnects
    explicitly, which creates a new generation. Removal or revocation MUST block new
    dispatch and token issuance, durably suspend future job dispatch and move active
    runs through the existing `needs_auth` state and engine recovery. It adds no run
    state. A request in flight can still succeed after local removal; its outcome MUST
    be recorded and reconciled under the original principal without reviving the run.
    An uncertain effect needs reauthorization as the original principal or explicit
    owner recovery, and a replacement account MUST NOT retry it blindly. Before the owner
    confirms a replacement or removal, the portal MUST show the affected runs, jobs and
    unresolved effects. Scheduled work MUST NOT move to a new principal silently. Owning
    slices invalidate in one application transaction and notify after the commit.
19. Artifact snapshots shared across devices MUST carry an `authorityFingerprint` over
    the canonical issuer, registration, immutable principal and native repository ID.
    Each device MUST recompute it from its own validated grants and provenance and MUST
    NOT trust a remote digest alone. Local connection and profile IDs, generations and
    vault references MUST NOT be exported.

### Targets and URLs

20. Inspection MUST accept canonical HTTPS GitHub and configured `<tenant>.ghe.com`
    repository URLs, `dev.azure.com/<org>/<project>/_git/<repo>` and the legacy
    `<org>.visualstudio.com/[DefaultCollection/]<project>/_git/<repo>`, which it
    normalizes to the canonical form. It MUST reject userinfo, non-HTTPS schemes, ports,
    query or fragment, raw or encoded separators and traversal, and unsupported hosts,
    all before any authenticated request. Paths are decoded and encoded once. A redirect
    MUST NOT choose the connector or the token recipient. On `github.com` a URL cannot
    tell a personal principal from an enterprise one: inspection preselects an existing
    exact binding, else the portal MUST require a visible profile choice. The factory
    MUST NOT use whichever token happens to work first. An Azure DevOps shorthand MAY be
    resolved only if the provider identifies its project and repository unambiguously.

### Artifacts, jobs and snapshots

21. The `artifacts` module keeps manifest and schema validation, effect reservation,
    expected-head writes, drift review and hydration policy. Connectors implement
    storage and supply authenticated provenance evidence; they never decide to trust a
    snapshot. The branch stays an orphan lineage with no source-tree copy, and the stable
    owner branch alias is a locator, not ownership proof. GitHub MUST keep GraphQL
    `createCommitOnBranch` with `expectedHeadOid` for updates, which yields
    GitHub-verified signed commits; a Git Data update is not equivalent. GitHub
    fast-forward and takeover MUST keep ancestry and diff completeness, verified
    signature and immutable authenticated author and committer checks. A name or email
    match never satisfies them.
22. Azure Repos pushes are a candidate for expected-old-head CAS and orphan-root
    creation; both need live proof. Provenance MUST come from a provider-authenticated
    actor mapped to the bound principal, the commit's membership in that authenticated
    push and complete ancestry. A Git author email is spoofable and is not evidence.
    Unknown provenance, incomplete comparison or foreign content MUST surface as drift
    or recovery and MUST NOT hydrate executable state, step down a locally owned run or
    authorize takeover. If Azure DevOps cannot supply enough evidence, the owner and the
    design revise together. The factory MUST NOT lower GitHub's controls or hide the gap
    behind a switch.
23. A snapshot MUST validate provider repository ID, canonical host, native work-item
    identity, portal owner, binding and provenance requirements, schema version, run
    identity and epoch. Allowing `provider: 'azure_devops'` in the old parser is not
    compatibility. Execution-bearing formats get a v2 that old readers MUST reject and
    never partly interpret. Remote active runs stay mirrored and read-only until a valid
    explicit takeover, and automatic history import MUST NOT resume execution.
24. Validated attachment bytes stay on the artifact branch. When native rendering
    needs a platform upload, the factory publishes a provider-native attachment and
    rewrites only validated references. That upload is an external write with a receipt,
    uncertain-outcome handling and an explicit repository or project destination. Azure
    Boards and pull-request renderers MUST be proved separately, and a private
    attachment MUST NOT leak into another visibility scope.
25. Factory-managed `report_only` and `draft_issues` jobs use the same validated
    branch, versioned definitions, slot claims and effect reconciliation on every
    connector. A job pins its repository and authorization binding, and a replacement
    profile MUST NOT inherit its future slots. Artifact branches have repository
    visibility, not vault privacy: tokens, raw transcripts, prompts and extra personal
    or account metadata MUST NOT go on them.

### Runs and Git credentials

26. GitHub-managed runs: GitHub.com personal and organization repositories keep
    today's operations; EMU organizations on GitHub.com need policy, App access and
    every cloud-agent operation proved, with no username heuristic; `<tenant>.ghe.com`
    and Azure Repos are unsupported ([ADR 0037](0037-two-execution-runtimes.md)).
    Factory-managed runs are the target on all of them, with repository access plus a
    separately selected, usable Copilot grant. Each unavailable operation MUST name the
    failed precondition. The matrix is a target, not a claim that it works: unproved
    work blocks merging what depends on it ([ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md)
    rule 5) and is not a flag. Run admission, stored actor and repository references,
    remotes, commit authors, plan paths, validation, pull-request records, snapshots and
    DTOs MUST stop assuming GitHub. An Azure DevOps work-item ID is not a GitHub issue
    number or the owner's GitHub ID. Existing GitHub issue-plan paths stay for
    compatibility. The run engine stays the sole run-state authority, and lifecycle
    changes commit before events.
27. Identity supplies credentials to the controlled Git executor, and the connector
    supplies the canonical remote and authentication requirement. GitHub uses Basic
    `x-access-token`. Azure Repos uses Entra bearer and MUST NOT be downgraded to Basic.
    Raw or encoded credentials MUST NOT appear on a command line, in a remote URL, in
    persisted Git configuration, in a checkout file or in the agent's environment or
    tools; a controlled ephemeral channel carries them, and the executor MUST refuse an
    unsupported scheme before it releases a token. The host MUST keep its isolated push
    repository and MUST NOT run hooks, credential helpers, filters or configuration from
    an agent-controlled checkout. This covers clone, branch clone and fetch as well as
    push. Issuance checks run ownership, repository and binding, and a push also needs
    the exact branch and head reservation. Refresh tokens stay in the vault. Redaction
    MUST cover raw tokens, bearer headers and encoded Basic values in factory error
    paths. Connectivity checks MUST use the actual repository and the selected Copilot
    service, not an unconditional probe of `api.github.com`. Tokens go only to
    `dev.azure.com`, the API hosts the Entra spike records
    ([ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md), CN2) and
    Entra's sign-in host, and redirects are never followed.

### Upgrade compatibility, portal and acceptance

28. `repo-connectors` owns non-secret profiles, application configuration and
    connection bindings, with immutable repository and native scope IDs and binding
    generations. Identity owns linked-principal and grant tables, credential references,
    OAuth intents and grant status, and connector tables reference them by ID. Other
    slices own changes to their own run, job, effect, projection and artifact tables.
    Each change edits the slice's schema, appends a timestamped migration and updates
    `fence.json` ([ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)).
    Native work-item identity and the completeness metadata that tells old full snapshots
    from bounded discovery MUST arrive without changing GitHub's run uniqueness. Proven
    GitHub.com active runs, receipts and snapshots keep their semantics, and a legacy
    `requesterGithubId` MUST NOT be reinterpreted as an Entra actor. Data without enough
    binding evidence stays read-only with a recovery path and MUST NOT execute jobs,
    resume an effect or take ownership. Replacing or removing a grant MUST NOT
    cascade-delete uncertain receipts or the keys that hold historical authority. Vault
    replacements keep their compensation, and replaced references retire only after the
    application commit.
29. Connections shows a profiles strip, one URL bar with inline profile and scope
    choices and one list of connected repositories. It MUST show the actual profile,
    account and canonical target before connecting and MUST NOT hide a personal versus
    corporate choice. Hosted Azure DevOps says "Device code"; native PKCE appears only
    in a real desktop flow. Area Path and work-item type choices load from authenticated
    metadata, and when no unambiguous default type exists the owner picks one. Partial
    or stale discovery MUST be visible. The issue composer shows native types and process
    constraints, with reasons for unsupported fields. Artifact rails give real permission
    and provenance reasons, and a read connection stays usable when artifact write is
    missing. Run options name the failed prerequisite. Merge or completion shows the
    target and reviewed head and needs explicit owner confirmation. Linked accounts never
    appear as sign-in options.
30. These are merge criteria, not runtime switches. Automated tests use synthetic,
    non-secret fixtures. Live proofs use owner-authorized disposable repositories and
    work items, and record sanitized outcomes only. Mocked tests do not prove parity. The
    gates are:
    - existing GitHub.com connect, sync, edit, artifact, job and two-runtime behavior and
      owner sessions are unchanged;
    - EMU and GHE authorization: host-correct sign-in and refresh, real installation
      access, account mismatch and denied policy, no username inference;
    - hosted Azure DevOps device flow: success, expiry, cancellation, refresh rotation,
      consent denial and a tenant-policy block with no fallback;
    - native PKCE: callback ownership, state and nonce checks, replay, cancel and policy
      denial, and no impersonation by a remote server;
    - principal lifecycle: renewal keeps work, a changed principal does not inherit it,
      and removal during in-flight writes, scheduled dispatch and active runs recovers
      without duplicate effects;
    - discovery: more than 2,000 matches, partial and recent bounds, moved or omitted
      items, direct admission and overlapping scopes;
    - work-item writes: required fields, revision conflicts, marker survival and found,
      absent or unknown outcomes ([ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md));
    - Azure Repos documentation, artifact storage (orphan root, exact-parent update,
      concurrent CAS conflict, branch protection, timeout reconciliation), provenance and
      takeover (spoofed email rejected), and image rendering;
    - pull requests: work-item links, head-bound checks, blocking policies, stale-head
      rejection, queued or failed completion and timeout reconciliation;
    - runtime integration: each GitHub-managed operation offered on a host is proved on
      it, and Copilot entitlement is proved independently;
    - Git credential custody: Basic and bearer clone, branch clone and push with no
      secret in arguments, on disk or in the agent environment; redaction; and refusal of
      an expired, revoked, old-epoch or mismatched-principal credential;
    - upgrades: preserved GitHub.com active runs and receipts, ambiguous legacy recovery,
      old and new snapshot validation, and rejection of unsupported formats.

    If a foundational proof fails, report the concrete limitation and revise the
    dependent design before merging. A failed parity requirement MUST NOT become
    success-shaped partial support.

## Considered options

- **Separate platform setup and independent credentials in each adapter.** Rejected:
  duplicates refresh ownership and leaves same-host principal ambiguity unresolved.
- **Platform-by-platform verticals** (GHE first, then Azure DevOps, extracting the
  common operations later). Not selected: GHE ships sooner, but a second structural
  pass is needed and platform logic spreads while the code moves.
- **Connect and triage first.** Not selected: the owner requires the run, artifact
  and scheduled-job scope behind the same domain seam.
- **Unified connector slice up front.** Chosen by the owner: one real adapter seam for
  connections, work items, artifacts, pull requests and run integration. It is a large
  coordinated project, so the work is sequenced into checkpoints that each compile and
  keep GitHub.com working. Unfinished capability stays unmerged, never behind a switch.
- **Confidential-client fallback on hosted Entra.** Rejected by the owner in favor
  of secretless-only authorization and explicit policy refusals.
- **A hosted browser-token workaround, or relaying a desktop callback to the hosted
  server.** Rejected: the server is not a native client and cannot safely finish it.
- **One Entra registration published for every instance.** Rejected: every instance
  would depend on one publisher's registration and consent.
- **Require a customer-owned GitHub App for EMU.** Rejected as a rule: policy and
  installation access decide, and a customer-owned App stays an option.
- **Use the first working same-host token.** Rejected: silently changes authority.
- **Replace GitHub's signed GraphQL artifact updates with a generic Git Data update.**
  Rejected: it does not yield equivalent verified commits.
- **Trust an Azure DevOps Git author email as artifact ownership.** Rejected: anyone can
  set it.
- **Three connector tabs, or setup tabs above a combined list.** Not selected: separate
  tabs hide repositories and broken artifact branches, and setup tabs add chrome. The
  owner chose the profiles strip, one URL bar and one list (rule 29).
- **Unified hosted connectors with immutable bindings.** Chosen.

## Consequences

- **Good:** one owner can explicitly connect corporate repository principals without
  changing portal ownership or introducing a second credential lifecycle, and the same
  seam serves work items, artifacts, jobs and runs on all three platforms.
- **Cost:** profile replacement and unresolved effects need explicit recovery;
  legacy rows cannot always be upgraded automatically.
- **Cost:** tenant policy can make secretless hosted authorization unavailable, and the
  owner registers and maintains their own Entra application.
- **Cost:** per-operation Entra issuance limits only when the factory releases a token.
  The token keeps the owner's broader delegated access until it expires, and a stop
  cannot revoke it early. Document this honestly (ADR 0015 rule 16).
- **Cost:** Azure DevOps parity depends on protocol proofs that may fail: artifact CAS,
  authenticated provenance, native image rendering, policy evaluation and completion.
  A failed foundational proof means revising the design, not shipping partial support.
- **Built, with no route or page calling it:** URL inspection and strict profile
  schemas (`src/shared/slices/repo-connectors`); the `connector_profiles` and
  `repo_connector_bindings` tables and a profile store with generation-checked saves
  and a GitHub.com-only backfill; and identity's linked GitHub device flow (begin, poll
  and cancel, host- and profile-aware, issuing no portal session). The registry can
  already build GHE and Entra registrations, but management setup registers GitHub.com
  only. The web slice holds only Classic Git.
- **Built and in use:** grant bindings. Identity records one on every GitHub repository
  and Copilot grant and checks it at refresh, so a refresh for a different principal or
  registration is denied and revokes the grant. Startup backfills only proven GitHub.com
  device-flow grants. Azure DevOps grants are never bound yet.
- **Not built:** Entra device and native flows and claims handling; owner routes for
  profiles, inspection and removal; the GitHub, GHE and Azure DevOps adapters behind
  the handle; scoped Azure Boards discovery and Azure Repos documentation indexing;
  native work-item writes; Azure pull-request policies and completion; Azure artifact
  storage and provenance; native attachments; v2 snapshots and `authorityFingerprint`;
  jobs and run admission on connectors; the Git credential channel; the connections UI.
  Today run admission accepts GitHub.com and Classic Git only. The artifact code is
  GitHub-only, and the Azure DevOps provider reads and edits a title and description.
- **Open:** live proofs against disposable EMU, GHE and Azure DevOps targets are deferred
  at the owner's request and still block final acceptance and the merge of anything that
  depends on them. The Windows mechanism for the Git credential channel is unproven.
  Whether Azure DevOps artifact branches get the metadata-only fast-forward for commits
  that are not verified as the owner's ([ADR 0029](0029-scheduled-jobs-on-the-artifact-branch.md#amendments))
  needs its own decision. Reason codes named here are illustrative until the API spec
  fixes them.
- **Follow-ups:** when a part ships, update the ADR register, glossary, architecture
  overview, runtime matrix, data model, threat model and diagrams, and each slice's
  `fence.json`. Revise ADR 0015 and ADR 0022 to match this record, and the slice
  catalog in ADR 0032, which describes the implemented slices while still proposed.
  Accepting this ADR is an owner decision that must precede merging the new trust model.

## Amendments

- 2026-12-25: the approved design and implementation plan were folded into this
  record and ADR 0015 and retired. Their full texts are in the References.

## References

- Full text, in git history: [enterprise connector design as of 25 December 2026](https://github.com/arolariu/software-factory/blob/f3da50ef751043164c1b377038885d484baf1171/docs/superpowers/specs/2026-12-17-repo-connectors-ghe-azure-devops-design.md)
  and [implementation plan as of 25 December 2026](https://github.com/arolariu/software-factory/blob/f3da50ef751043164c1b377038885d484baf1171/docs/superpowers/plans/2026-12-17-repo-connectors-ghe-azure-devops.md).
  The plan also holds the file map, the TypeScript interface sketches and the task
  checklists.
- [Current architecture](../architecture/README.md) and [data model](../architecture/data-model.md)
- [Threat model](../architecture/threat-model.md) and [runtime matrix](../architecture/runtime-capability-matrix.md)
- [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md),
  [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md),
  [ADR 0037](0037-two-execution-runtimes.md),
  [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) and
  [ADR 0032](0032-vertical-slice-architecture-across-shared-server-and-web.md)
- Vendor documentation:
  [GitHub managed-user restrictions](https://docs.github.com/en/enterprise-cloud@latest/admin/managing-iam/understanding-iam-for-enterprises/abilities-and-restrictions-of-managed-user-accounts),
  [GitHub App user tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) and
  [refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens),
  [Entra public and confidential clients](https://learn.microsoft.com/en-us/entra/identity-platform/msal-client-applications),
  [authorization code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow),
  [redirect URI restrictions](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url),
  [Azure DevOps with Entra OAuth](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/entra-oauth?view=azure-devops) and
  [Azure Repos Git authentication](https://learn.microsoft.com/en-us/azure/devops/repos/git/auth-overview?view=azure-devops)

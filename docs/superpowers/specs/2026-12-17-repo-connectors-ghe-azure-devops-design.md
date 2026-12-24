# Unified repository connectors: GitHub, GitHub Enterprise and Azure DevOps

**Date:** 2026-12-17

**Status:** Approved by the owner. URL inspection, profile and grant storage and linked GitHub device sign-in are on `main`. Only grant storage is in use; no route calls the others. The rest has not started. The [plan](../plans/2026-12-17-repo-connectors-ghe-azure-devops.md) tracks each task, and [ADR 0033](../../adr/0033-enterprise-repository-connectors.md) proposes the decision.

**Baseline when written:** Schema v45 (`main` is at v57) and the [current architecture](../../architecture/README.md), not the unimplemented parts of earlier proposals.

## 1. Intent and confirmed product choices

Enterprise repository connections are central to Software Factory's product vision and immediate testing needs. Connecting a repository must eventually mean more than listing it: the owner can discover and draft work, maintain attachments and artifact-backed state, supervise runs, review evidence and explicitly decide whether to merge.

The owner selected:

1. **A unified connector architecture upfront.** Introduce `src/{shared,server,web}/slices/repo-connectors/`, with server adapters named `github/`, `github-enterprise/` and `azure-devops/`. Reuse common GitHub implementation rather than copy it.
2. **Cloud platforms only.** GitHub Enterprise means EMU organizations on `github.com` and configured `<tenant>.ghe.com` tenants. Azure DevOps means Services, accepting `dev.azure.com/<org>` and normalizing supported `<org>.visualstudio.com` repository URLs. GHES and Azure DevOps Server are out of scope.
3. **One portal owner with linked repository accounts.** The GitHub identity that claimed the instance remains the only portal login. That owner can authorize separate corporate GitHub and Entra principals without creating another factory or another portal user.
4. **Full Azure DevOps artifact and factory-managed job parity.** Include artifact branches, issue attachments, supported visual evidence, cross-device run synchronization and `factory_managed` scheduled jobs.
5. **Azure Boards discovery settings.** Each ADO repository connection has an optional Area Path filter and a default Work Item Type, with bounded open/recent discovery.
6. **Connections layout A.** A compact profiles/grants band, one paste-URL connection bar, inline profile/scope choices and a unified connected-repository list.
7. **Secretless authorization only.** No new client secrets or certificate credentials. Hosted ADO authorization uses device flow. Desktop Authorization Code + PKCE must be a genuine native public-client flow. Tenant policies that block supported flows produce an actionable unavailable result, not a purported PKCE bypass.

The implementation must preserve existing GitHub.com behavior. These choices do not establish that every platform protocol needed for parity has already been proved; [section 12](#12-proof-and-acceptance-matrix) identifies the necessary evidence.

### Non-goals and anti-goals

- No PATs, app-only repository access, service-principal or managed-identity fallback.
- No extra portal users, sharing, tenants, feature flags or preview gates.
- No cross-platform boards pairing, such as a GitHub repository using Azure Boards as its native issue source.
- No GitHub-managed runs on Azure Repos; no automatic runtime or credential-profile fallback.
- No new webhook/service-hook infrastructure; retain polling and portal event delivery.
- No downgrade of GitHub artifact provenance or Git push isolation to make the connector interface easier.
- No assertion that a successful OAuth grant proves Copilot entitlement, repository writes, Boards writes, artifact writes or merge permission.

## 2. Approaches considered

| Approach | What it delivers | Trade-off | Choice |
|---|---|---|---|
| Platform-by-platform verticals | Complete GHE first, then ADO, extracting common operations later | Earlier GHE delivery, but a second structural pass and platform logic scattered during the transition | Not selected |
| Connect and triage first | Authorization, reads and drafting for both platforms; runs later | Smaller first delivery, but postpones the end-to-end product goal | Not selected |
| Unified connector slice upfront | A real adapter seam for connections, work items, artifacts, PRs and run integration | Larger coordinated project; implementation must be sequenced into verifiable steps | **Selected by owner** |

For Connections, three separate connector tabs would avoid a shared form but hide repositories and broken artifact branches. Setup tabs above a combined list would retain visibility but add chrome. The owner selected the **profiles strip + unified URL bar + combined list** instead.

This is a project, not a small provider addition.

## 3. What exists and what is missing

The source contains useful provider implementations, but the live management setup does not expose a complete enterprise connection path.

| Area | Existing implementation | Missing for this design |
|---|---|---|
| Startup and authorization | [Management composition](../../../src/server/core/composition/management-runtime.ts) registers GitHub.com. The [CLI](../../../src/server/main.ts) reads no identity configuration file. The [registry](../../../src/server/slices/identity/github-hosts.ts) knows GHE cloud and Entra registrations. | Owner-managed profiles and their routes; Entra public-client flow; renewal and removal of linked principals in the portal |
| Identity and credentials | [Identity](../../../src/server/slices/identity/module.ts) owns delegated grants, connection access, refresh coordination and vault references. [Settings authorization](../../../src/server/slices/settings/authorization.ts) assumes GitHub.com; [linked authorization](../../../src/server/slices/identity/linked-authorization.ts) uses the profile's host. | Extend this existing ownership rather than build a second credential store/refresh implementation inside connectors |
| Azure Boards | [ADO provider](../../../src/server/slices/repositories/azure-devops.ts) reads project work items, details and comments, reads repository PRs, and revision-checks title/description edits with reconciliation. | Scoped discovery with completeness metadata; create/comment/close lifecycle; process-aware fields and state transitions; connector-based run admission |
| Discovery bounds | [Constants](../../../src/server/slices/repositories/constants.ts) set 20 pages and 100 ADO rows per page. Exhaustion currently raises `ACCESS_UNVERIFIED`. | Represent bounded results explicitly. This is roughly 2,000 fetched rows before refusal, not a 20,000-row repository limit; WIQL platform limits are separate. |
| Documentation | Existing GitHub/GHE documentation indexing is bounded. | Azure Repos indexing with equivalent byte, request, depth and time bounds |
| Artifacts and jobs | [Artifact adapter](../../../src/server/slices/artifacts/github/service.ts) supports GitHub cloud hosts. Factory-managed jobs have some GHE coverage. Shared artifact formats and other paths remain GitHub-specific. | ADO storage/provenance proofs, schema compatibility and adapter integration; job coverage does not prove enterprise Copilot entitlement |
| Run admission and host operations | [Capabilities](../../../src/server/slices/runs/capabilities.ts) and [access](../../../src/server/slices/runs/access.ts) accept GitHub.com and Classic Git only. [Run records](../../../src/server/slices/runs/types.ts) contain GitHub-specific actor, issue and repository assumptions. | Provider-neutral admission, repository identity, work-item identity, authors, remotes, PR checks and completion; not just a renamed port |

### Correct platform assumptions

- **EMU does not universally prohibit public third-party GitHub Apps.** Managed users have restrictions on personal-account installation; eligible repository administrators and organization owners can install Apps within documented limits. Organization/enterprise policy and actual installation access decide availability. A customer-owned App is an option, not universally mandatory for GitHub.com EMU.
- **Account names are not proof.** A username suffix, organization spelling or selected label cannot establish EMU status, ownership or entitlement.
- **GitHub App browser PKCE is not secretless.** Its authorization-code exchange requires `client_secret`. Device flow is the supported secretless direction here; device-origin user-token refresh has a documented client-secret exception.
- **Hosted Entra PKCE is not a native flow.** Registering an HTTPS factory callback as a desktop redirect does not change the application's client type. A server web flow needs client authentication and is excluded by the owner's secretless choice.
- **Neither device flow nor desktop PKCE bypasses Conditional Access.** Desktop PKCE alone does not guarantee broker, compliant-device or other policy satisfaction.

Primary references appear in [section 14](#14-primary-platform-references).

## 4. Module ownership and adapter seam

The new slice is a **deep module**: callers use repository-domain operations while adapters hide platform protocols, pagination, process discovery, permission evidence and error translation. It must not be a public copy of every GitHub REST method.

```text
src/shared/slices/repo-connectors/
  constants.ts
  schemas.ts
  url-parser.ts

src/server/slices/repo-connectors/
  module.ts
  types.ts
  routes.ts
  profiles-store.ts
  shared-github/
  github/
  github-enterprise/
  azure-devops/

src/web/slices/repo-connectors/
  api.ts
  ConnectorProfilesStrip.svelte
  SmartRepoConnectForm.svelte
```

These are proposed locations, not a requirement to create empty files or a large class. Colocate behavior tests with their modules; share adapter contract assertions without replacing platform-specific tests.

### Responsibility split

| Module | Owns | Does not own |
|---|---|---|
| `identity` | Portal owner; linked authenticated principals; OAuth intents and transports; delegated grants; credential references; vault writes, refresh single-flight and revocation | Connector-specific WIQL, Git CAS or PR policy semantics |
| `repo-connectors` | Non-secret profile/application/host configuration; repository-to-profile bindings; platform clients and domain adapters; native identity mapping and access evidence | A second vault, independent token refresh, run state transitions or scheduled-job policy |
| Existing domain slices | Repository projections, drafts, artifact schemas/drift policy, job definitions/slots, run engine and effects | Raw provider protocols or hostname-based credential selection |
| Composition | Supplies normalized registration configuration and narrow identity/connector dependencies | New persistence ownership or platform business logic |

Identity must not import connector internals to find registrations. Pass typed registration descriptors through its public interface and composition. Connectors obtain authorized access through identity's public interface; avoid a circular pair of module implementations.

`repo-connectors/module.ts` exposes URL inspection, non-secret profile/binding operations and a connection-bound connector handle. The handle offers cohesive access, work-item, artifact, PR and Git-operation interfaces for the relevant callers. Provider-native REST/GraphQL helpers stay internal. GitHub cloud-agent operations remain a capability-specific interface consumed by the GitHub-managed runtime, not fake methods on ADO.

Each bound handle carries the immutable repository ID and principal-binding generation. Revalidate that binding at write admission and before dispatch, not only when the handle is constructed. Browser DTOs never contain tokens; ordinary domain callers do not receive reusable credentials. The factory Git executor is the controlled credential consumer.

### Result semantics are part of the interface

- **Availability:** supported/available or an actionable reason. Operation-specific permission, grant, policy and runtime prerequisites remain distinct. No unconditional `supportsOrphanBranchCas: true` or runtime boolean substitutes for these checks.
- **Discovery:** items plus canonical scope, observation time, open/recent window, query version, completeness, limit reason and continuation/checkpoint information when continuation is valid.
- **Reconciliation:** `found` with verified target/evidence; `absent` only with authoritative bounded evidence sufficient for that operation; otherwise `unknown` with a reason. `null`, an empty page or a timeout is not proof of absence.
- **Comparison/provenance:** explicit completeness and authenticated identity evidence. Unknown or invalid evidence cannot authorize a write, adoption or takeover.

**Engineering proposal:** retain the existing stored provider values `github` and `azure_devops`; add `connectorKind` (`github`, `github_enterprise`, `azure_devops`) and profile/binding references where needed. A separate enterprise adapter does not require inventing a third native provider. Exact DTO and SQL changes remain subject to compatibility tests.

## 5. Authorization, principals and connection lifecycle

### 5.1 Portal ownership and profiles

The immutable GitHub identity that claimed the instance remains the sole portal login under [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md). Linking a repository or Copilot principal requires an authenticated owner session and an owner-bound, expiring, single-use authorization intent. It never issues that linked account a portal session or rebinds `management_owner`.

A profile identifies the platform, allowed hostname, App/client registration and intended use. Identity owns its grants and validated principal mapping. Registrations must distinguish profile and purpose, not just `${hostname}:${purpose}`, because personal and enterprise profiles can share `github.com`.

GitHub principal identity includes issuer/host and immutable user ID. Entra identity includes the validated tenant/object identity and its verified Azure DevOps identity mapping. Display names, email addresses and Git author strings are labels, not authorization evidence. ADO organization bindings are access policy records, **not organization-scoped OAuth tokens**.

### 5.2 Secretless GitHub authorization

- Use host-aware GitHub App device flow, with device authorization enabled in the selected App registration. GitHub.com uses its documented endpoints; configured `<tenant>.ghe.com` uses the corresponding tenant endpoints and requires a host-appropriate registration.
- Reuse a compatible public App where organization policy permits. Allow an enterprise/customer-owned registration when required. Report missing installation, blocked App policy and insufficient permissions separately.
- Do not offer browser authorization-code PKCE as a secretless fallback. Renewal/refresh must follow the documented device-origin token rules and prove them on each supported host.
- Preserve the existing portal bootstrap profile. A linked enterprise profile need not become a portal authentication method.
- Copilot authorization is separate from repository authorization. Show an explicitly selected Copilot account; verify its entitlement, host/service support and policies. A repository grant does not itself become a usable inference grant.

### 5.3 Secretless Azure DevOps authorization

The owner configures a public-client Entra application ID and the required delegated Azure DevOps permission/consent. No client secret or certificate is accepted. Use the Azure DevOps resource `499b84ac-1321-427f-aa17-267ca6975798` and its `.default` scope, with `offline_access` and only the OIDC scopes needed for the chosen identity-validation flow.

| Deployment | Sign-in | Limitation |
|---|---|---|
| Hosted factory | Entra device authorization flow | If tenant policy blocks this flow, hosted ADO access is unavailable under the selected secretless policy |
| Genuine desktop/native factory | Authorization Code + S256 PKCE using a supported native redirect; device flow remains an explicit alternative | Native loopback/callback ownership and the same-machine handoff must be implemented and proved; browser PKCE alone does not meet every device/broker policy |

Do not present a desktop option in a remote browser as if its callback could safely finish at the hosted server. There is no hosted browser-token/SPA workaround or credential relay in this design.

Resolve the organization's Entra tenant using validated provider metadata or explicit tenant configuration, then verify the authenticated organization access and pin the tenant/principal. Do not follow an arbitrary `WWW-Authenticate` URL or silently select a different tenant if discovery is inconclusive. The selected scope covers Entra-backed corporate access; Microsoft-account-only Azure DevOps authorization through the older OAuth platform is not added.

Identity owns PKCE state/verifier/nonce, device polling bounds, grant replacement and single-flight refresh. Native authorization completes through a trusted, owner-intent-bound local handoff; codes, verifiers and tokens never enter logs, portal storage or artifact state. The browser never calls Azure DevOps APIs directly.

Handle a validated resource claims challenge with the supported Entra claims mechanism, using bounded parsing and the configured issuer. Advertise CAE client capability only when that handling is implemented and proved. At most one appropriate refresh/retry is attempted; a write of uncertain outcome is reconciled first. Interaction, admin-consent or unsupported device-policy requirements make the grant unavailable with a sanitized reason. Do not keep refreshing or automatically switch flows to evade policy.

### 5.4 Binding generations and recovery

**Engineering proposal:** bind every write receipt, run and scheduled job authorization to a non-secret authorization context: owner, profile/registration generation, immutable repository, linked principal and connection-binding generation.

- Refreshing credentials for the **same** validated principal and registration does not change the binding generation or duplicate work.
- Changing account, tenant, host or App registration cannot inherit the old binding. Reject mismatched renewal, or require an explicit replace/reconnect action that creates a new generation.
- Removal/revocation prevents new dispatch and token issuance. Use owning modules to durably suspend future job dispatch and move active runs through existing engine recovery/stop behavior. Use the existing `needs_auth` run state; do not invent another.
- Preserve non-secret historical bindings and effects. An in-flight request can still succeed remotely after local removal; record/reconcile its original outcome without reviving the run or attributing it to a new principal.
- Uncertain effects require reauthorization as the original principal, or explicit owner recovery when that is impossible. A replacement account must not blindly retry them.
- Show affected runs/jobs and the required recovery before confirming replacement/removal. Never silently transfer scheduled work.

Stopping a run or revoking a grant blocks future issuance; it cannot promise immediate revocation of an already issued Entra access token.

## 6. URL inspection and Azure Boards discovery

### URL rules

Accept canonical HTTPS GitHub repository URLs, configured single-label `<tenant>.ghe.com` repository URLs, canonical `dev.azure.com/<org>/<project>/_git/<repo>` URLs and the supported legacy `<org>.visualstudio.com/[DefaultCollection/]<project>/_git/<repo>` form. Normalize aliases before repository identity lookup. Resolve an ADO shorthand only if the provider can unambiguously identify its project/repository.

Reject userinfo, non-HTTPS schemes, ports, query/fragment material, raw or encoded path traversal/separators and unsupported hosts/forms before any authenticated request. Repository paths must be decoded/encoded exactly once. Allow redirects neither to choose the connector nor to choose a token recipient.

On `github.com`, a URL alone cannot distinguish personal and enterprise authorization. Preselect an existing exact binding; otherwise require the visible profile choice when several profiles could apply. Do not auto-authorize using whichever token happens to work first.

### Bounded WIQL and projections

Use the native organization/collection identity plus work-item ID as an ADO work-item key; repository/project names are not immutable identity. Repository connections supply the run target and optional project/Area Path discovery scope. Azure Boards work items are not inherently owned by one Git repository.

**Engineering proposal:** discover open items and recently changed closed items in separate deterministic, bounded queries, initially retaining a 90-day closed-item window. Escape WIQL literals and validate types/paths against project process metadata. Retain the current category semantics: `Completed`/`Removed` are closed; `Resolved` is not silently reclassified as closed.

- A cap, deadline, throttle or concurrent change cannot be reported as a complete snapshot. Distinguish a valid partial discovery result from an access failure. Do not promise that bounded sync can never fail.
- Continuation/checkpoints include scope/query version and a consistent observation window where supported; invalidate/restart safely if the query changes. Do not invent WIQL continuation tokens.
- Omission never means deletion, closure, loss of access or absence of an effect marker. Preserve previously known item state until authoritative detail evidence updates it; label stale or out-of-window projections.
- Read a selected item directly for detail, run admission and reconciliation. Recheck its immutable identity, project, revision and permissions even if it is absent from the current list.
- Area Path is a discovery filter, not an authorization mechanism. Changing discovery defaults does not retarget an existing run, effect or pinned job definition.

### Overlapping repository scopes

**Engineering proposal:** deduplicate the native work item, while keeping repository-specific discovery membership and run targets separate. An edit through either repository view updates the shared native item. The UI identifies which repository a run will change and shows other active runs for that item.

Preserve the current [one-active-run rule](../../architecture/data-model.md#runs) per `(repository, work item)`, rather than silently introducing an organization-wide limit. Parallel runs for the same ADO item in different repositories have distinct branches/PRs/effects; shared work-item mutations must still serialize/reconcile against native identity and revision. Closing the item in one context is observed by the others, not duplicated because there are two projections. There is no arbitrary "first connected repository owns the item" rule.

### Writes and documentation

Create, edit, comment and close through owner-intent-backed effect operations. Use revision preconditions for field/lifecycle changes; process-required fields, valid transitions, Area/Iteration paths and assignment limits come from metadata. Never guess a state named `Done`, drop unsupported fields silently or turn a conflict into success.

Persist target identity and revision plus a platform-safe reconciliation marker/evidence before dispatch. Prove marker survival and search behavior separately for work-item fields, comments and PRs. Permission-limited or capped search yields `unknown`, not `absent`.

Azure Repos documentation indexing retains the current bounded selection model: at most 250 files, 256 KiB per file, 2 MiB decoded total, depth 8, 2,000 inspected tree entries and 512 requests, with existing network/deadline/excerpt bounds. Index immutable commits under the supported documentation roots; report incomplete indexing. Retrieved documentation remains untrusted, fenced prompt input.

## 7. Artifacts, attachments, jobs and cross-device state

The `artifacts` module retains manifest/schema validation, effect reservation, expected-head writes, drift review and hydration policy. Connectors implement storage and authenticated provenance evidence; they do not decide to trust a snapshot.

- Keep the artifact branch an orphan lineage with no source-tree copy. Keep the stable portal-owner branch alias distinct from the linked principal used to write it. The alias is a locator, never ownership proof.
- **Preserve GitHub behavior:** initial orphan creation uses the existing Git Data path; subsequent updates use GraphQL `createCommitOnBranch` with `expectedHeadOid`, preserving GitHub-verified signed commits. A generic Git Data update is not an equivalent replacement.
- Preserve full ancestry/diff completeness, verified signature and immutable authenticated author/committer checks for GitHub owner fast-forward and takeover, along with existing path/schema/referential limits. Name/email matching cannot satisfy them. Today unverified commits that change only metadata also fast-forward ([ADR 0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md#amendments)).
- ADO ref/push operations are a candidate for expected-old-head CAS and orphan-root creation. Exact root-parent semantics, stale-ref failure, ambiguous success reconciliation and protection behavior require live contract proofs.
- ADO provenance must establish a provider-authenticated actor mapped to the bound principal, commit membership in the authenticated push and complete ancestry. Git commit author/email alone is spoofable. Do not claim that a push record is sufficient before proving the full chain.
- Unknown provenance, incomplete comparison or foreign content causes explicit drift/recovery. It cannot automatically hydrate executable state, step down a locally owned run or authorize takeover. If ADO cannot supply sufficient evidence, revise this design with the owner before merging parity; do not lower GitHub's controls or hide the missing proof behind a capability switch.

Schema evolution must validate provider repository ID, canonical host, native work-item identity, portal owner, binding/provenance requirements, schema version, run identity and epoch. Simply allowing `provider: 'azure_devops'` in the old JSON parser is not compatibility. Remote active runs stay mirrored/read-only until a valid explicit takeover; automatic history import must not resume execution.

Canonical validated attachment bytes remain on the artifact branch. **Engineering proposal:** when native rendering needs a separate platform upload, publish a provider-native attachment and rewrite only validated references. Prove Azure Boards and PR description/comment rendering separately; WIT attachment support does not establish PR renderer behavior. Treat upload as an external write with a receipt, uncertain-outcome handling and an explicit repository/project destination. Never silently leak a private attachment to a different visibility scope.

Factory-managed `report_only` and `draft_issues` jobs use the same validated branch, versioned definitions, slot claims and effect reconciliation on all connectors. Preserve GitHub-managed job behavior where supported. Jobs pin their repository and authorization binding; profile replacement cannot automatically inherit future slots.

Artifact branches have repository visibility, not vault privacy. Preserve existing disclosure for instructions/feedback intentionally synchronized by run snapshots. Never place tokens, raw transcripts, prompts or extra personal/account metadata on the branch.

## 8. Run and pull-request integration

| Target | `github_managed` | `factory_managed` |
|---|---|---|
| GitHub.com personal/organization | Preserve existing supported operations and precondition checks | Supported when local/repository prerequisites pass |
| GitHub.com EMU organization | Require platform policy, App access and all required cloud-agent operations; no username heuristic | Target support with a usable Copilot grant and repository access |
| Configured `<tenant>.ghe.com` | Unsupported by ADR 0037 | Target support; validate host-aware repository and Copilot integration |
| Azure Repos | Unsupported; never substitute another runtime | Target support using delegated Entra repository access and a separately selected usable Copilot grant |

The matrix is a target, not a statement that all enterprise runtime protocols already work. Unsupported platform operations or failed real prerequisites have specific reasons. Unproved implementation work blocks merging the dependent capability under ADR 0011; it is not a shipping feature flag.

Generalize GitHub assumptions across run admission, stored actor/repository references, remotes, commit authors, plan paths, validation, PR records, snapshots and public DTOs. Keep numeric provider IDs opaque at the connector seam where appropriate. Preserve existing GitHub issue-plan paths for compatibility; an ADO work-item ID is not a GitHub issue number or a portal-owner GitHub ID.

For ADO, prove:

- Draft PR creation and native work-item association using supported REST operations, with reconciled linking if association is a separate write.
- Source/target repository and branch identity, head-bound file previews, complete ancestry/diff and immutable-commit reads. Preserve existing path/byte limits and stale-preview protections.
- Evaluation of PR/commit statuses and all applicable enabled blocking branch policies, including build/reviewer policies and their current iteration/head context. Missing or stale evidence is not green.
- Readiness changes and explicit owner completion bound to the reviewed source head, preserving policy enforcement and never requesting bypass permissions. An accepted completion request is not yet a confirmed merged PR; reconcile its final state.

Keep the engine as the sole run-state authority and commit lifecycle changes before events. Preserve the current runtime contract, limits, single-PR behavior, owner merge confirmation and separation of owner libraries from execution.

**Engineering proposal:** keep GitHub's existing protected workflow paths and add ADO pipeline protection to both local guards and authoritative post-push validation. Conventional paths (`azure-pipelines.yml`, `.azure-pipelines/**`, `.azuredevops/**`) are only a baseline: Azure Pipelines can use other configured YAML paths and templates. Discover/protect applicable repository pipeline definitions and referenced protected files, or return an explicit inability to validate. Do not market a fixed filename list as complete pipeline protection.

## 9. Git credentials

Identity supplies credentials to the controlled Git executor; connectors supply canonical remote and authentication requirements. Repository credentials never enter agent tools, shell environment or agent-controlled Git configuration.

- GitHub uses the current host-appropriate Basic `x-access-token` scheme.
- Azure Repos uses documented Entra bearer authentication. Do not put raw or encoded credentials in process arguments, remote URLs, persisted Git config or checkout files; use a controlled ephemeral channel.
- Preserve the isolated host push repository. Never execute hooks, credential helpers, filters or configuration from an agent-controlled checkout on the host. Cover `clone`, `clone_branch`, push and errors, not push alone.
- Token issuance checks active run ownership, repository and binding. Push additionally requires the exact branch/head effect reservation. Refresh tokens remain in the factory vault.
- Per-operation issuance limits **when the factory releases a credential**; it does not make an Entra token branch-, repository- or operation-scoped. The token can carry broader delegated access until expiry/revocation/CAE enforcement. This residual risk must be documented honestly.
- Bound token lifetimes/expiry checks to actual issuer responses. Stop prevents future release but cannot invalidate already released tokens instantaneously.

Require tested support for the selected authentication scheme. Never downgrade an Entra bearer credential to Basic.

Connectivity checks use the actual repository and selected Copilot service requirements, not an unconditional repository probe to `api.github.com`. Preserve separate model-service connectivity checks where needed. Extend redaction to raw tokens, bearer headers and encoded Basic values in factory error paths without logging response bodies or credentials.

## 10. Persistence and upgrade compatibility

The [database guide](../../architecture/database.md) and [data model](../../architecture/data-model.md) remain authoritative. For each change, edit the slice's schema file, append a timestamped migration and update the owning slice's `fence.json`, as [Change the schema](../../architecture/database.md#change-the-schema) explains. Do not edit merged SQL.

- `repo-connectors` owns non-secret profiles, application configuration and connection bindings, including immutable repository/native scope IDs and binding generations.
- `identity` owns any new linked-principal/grant tables or extensions, credential references, OAuth intents and grant status. Connector tables reference identity records through agreed identifiers, not a parallel credential lifecycle.
- Existing slices own changes to their run, job, effect, projection and artifact tables. Their operations coordinate atomic application-database work; vault commits retain existing compensation semantics.
- Migrate native work-item identity and connection membership without changing GitHub's existing run uniqueness. Add the completeness/query metadata needed to distinguish old full snapshots from new bounded discovery.

### Compatibility rules

1. Backfill an ordinary existing GitHub.com binding only when stored host, repository ID, owner/grant and registration establish it unambiguously.
2. A GHE hostname does not identify which App or principal authorized historical work. Legacy corporate/ADO rows with missing evidence require explicit reauthorization/recovery; never bind them to the currently selected profile by guesswork.
3. Existing proven GitHub.com active runs, receipts and snapshots remain readable/resumable with unchanged semantics. Preserve legacy fields during a versioned transition; do not reinterpret `requesterGithubId` as an Entra actor.
4. Historical or remote data without sufficient binding evidence may remain read-only, with an actionable recovery path. It must not execute jobs, resume an effect or take ownership automatically.
5. Version branch formats as required. Old readers must reject unsupported execution-bearing formats rather than partially accept a changed identity model.
6. Grant replacement/removal preserves historical principal/effect references and does not cascade-delete uncertain receipts. Vault replacement commits use existing compensation and retire replaced references only after application commit.

Exact DDL, indexes, migration count and DTO field names belong in the plan; the ownership and compatibility rules above do not.

## 11. Portal experience

Keep the layout chosen in the mockup:

```text
Connections
  Portal owner: <current owner>

  Profiles and grants
  GitHub.com       <account>   Active
  Enterprise       <account>   Renew / Remove
  Azure DevOps     <org>       Active / Needs sign-in
  Add enterprise profile     Configure Azure DevOps

  Connect repository
  [ Paste HTTPS repository URL                         ] [Connect]
  Using: [personal profile] [enterprise profile]
  ADO:   Area Path [optional]   Work Item Type [default]

  Connected repositories
  <connector> <repository> <bound account> <scope>
  Artifact status / Recheck / Drift review / Reconnect
```

The mockup establishes layout, not new success/error semantics:

- Show the actual profile/account and canonical target before connection. Never conceal a personal-versus-corporate choice on `github.com`.
- Hosted ADO setup says **Device code**, not "Browser PKCE recommended." Offer native PKCE only in the genuine supported desktop flow. Explain tenant/admin-consent requirements and blocked-flow limitations without promising a hosted fallback.
- Load Area/Type choices after authenticated metadata discovery. If no unambiguous default requirement type exists, require an explicit type instead of guessing. Display and validate process-required fields.
- Display partial/stale discovery and its bounds. A missing row is not a deleted work item.
- The issue composer keeps a common drafting experience but shows native type/Area choices and process constraints. Unsupported fields have explicit reasons.
- Artifact rails remain consistent across connectors, with real permission/provenance reasons. A read connection can remain usable when artifact-write permission is missing.
- Runtime options say which actual prerequisite failed. Merge/completion always shows the target and reviewed head and requires explicit owner confirmation.
- Profile removal/replacement names affected runs/jobs and unresolved operations before confirmation. Linked accounts never appear as alternative portal logins.

## 12. Proof and acceptance matrix

These are merge criteria, not runtime preview switches. Use synthetic, non-secret fixtures for automated tests; live proofs require owner-authorized disposable repositories/work items. Record sanitized outcomes, never credentials, private source, personal data or raw provider payloads.

| Area | Required evidence |
|---|---|
| Existing GitHub.com behavior | Current connect, sync, edit, artifact, job and two-runtime tests continue to pass; portal owner/session behavior is unchanged |
| EMU and GHE authorization | Approved App/device setup; host-correct login and refresh; actual installation/repository access; account mismatch and denied policy; no username-based EMU inference |
| Hosted ADO secretless auth | Device success, expiry/cancellation, refresh rotation, consent denial and tenant-policy block; blocked device flow has no secret-bearing or mislabeled PKCE fallback |
| Native ADO PKCE | Supported public-client registration, callback ownership, S256/state/nonce checks and trusted local handoff; mismatch/replay/cancel/policy denial; no remote-server impersonation of a native client |
| Principal lifecycle | Same-principal renewal preserves work; changed account/tenant/App does not inherit it; removal during in-flight writes, scheduled dispatch and active runs remains recoverable and does not duplicate effects |
| Discovery and overlap | More than 2,000 matching items; partial/open/recent bounds; stable continuation or explicit restart; moved/omitted items; direct item admission; overlapping repository scopes with one native edit and distinct run targets |
| Work-item writes | Required fields/state categories; revision conflicts; marker preservation; create/comment/close uncertain outcome returning found/absent/unknown correctly; no retry on incomplete evidence |
| Documentation | Azure Repos at immutable commits; existing request/byte/depth/time caps; truncation and forbidden content remain explicit |
| ADO artifact storage | True orphan root with no source files; exact-parent update; concurrent CAS conflict; branch protection; post-timeout reconciliation; manifest/attachment/job referential validation |
| Artifact provenance and takeover | GitHub signed GraphQL path preserved; authenticated ADO actor-to-commit evidence and complete ancestry; spoofed Git email rejected; unknown evidence cannot hydrate execution, step down ownership or take over |
| Images and evidence | Owner-authorized upload/retry behavior; native Boards and PR renderers tested separately; visibility and reference validation |
| PRs, policies and completion | Native work-item links; head/iteration-bound checks; blocking policies; stale-head rejection; queued/failed completion; timeout reconciliation; no automatic merge or policy bypass |
| Runtime integration | Factory-managed on both enterprise GitHub targets and ADO; independent Copilot entitlement/host proofs; every offered GitHub-managed task/review/workflow operation proved on its host |
| Git credential custody | Basic and bearer clone/branch-clone/push; no credentials on argv/disk/agent environment; isolated push configuration; raw/encoded redaction; expired/revoked/old-epoch and principal-mismatch refusal |
| Upgrades and branch formats | Upgrade from the current schema, preserved dotcom active runs/receipts, ambiguous legacy recovery, old/new snapshot validation, mismatched repository/principal/epoch rejection, no silent interpretation of unsupported formats |

If a foundational proof fails, report the concrete protocol/policy limitation and revise the dependent design before implementation/merge. Do not replace a failed parity requirement with success-shaped partial support.

## 13. Review resolutions and implementation handoff

The builder check raised eight material questions. They are resolved here as engineering proposals for owner review:

| Question | Proposed resolution |
|---|---|
| Who owns credentials and refresh? | Identity only; connectors own non-secret profiles/bindings and repository protocols ([section 4](#4-module-ownership-and-adapter-seam)) |
| Can changed accounts inherit active work? | No; immutable principal/binding generations and explicit recovery ([section 5.4](#54-binding-generations-and-recovery)) |
| What establishes artifact ownership? | Stable owner alias is separate from authenticated provenance; preserve GitHub signatures and prove ADO evidence ([section 7](#7-artifacts-attachments-jobs-and-cross-device-state)) |
| Are Git tokens operation-scoped? | Issuance is operation-restricted; Entra token authority itself can be broader ([section 9](#9-git-credentials)) |
| Which historical work can resume? | Only bindings whose original principal/registration/target can be proved; otherwise explicit read-only recovery ([section 10](#10-persistence-and-upgrade-compatibility)) |
| What does bounded WIQL omission mean? | Nothing authoritative about deletion/closure/absence; preserve state and use direct reads ([section 6](#6-url-inspection-and-azure-boards-discovery)) |
| What about overlapping Boards scopes? | One native item with repository-specific membership/targets, shared mutation coordination and existing per-repository run uniqueness ([section 6](#6-url-inspection-and-azure-boards-discovery)) |

The owner separately resolved the consequential auth choice: remain secretless, accepting hosted device-flow policy limitations.

The [implementation plan](../plans/2026-12-17-repo-connectors-ghe-azure-devops.md) covers proofs first, module extraction with GitHub.com regression protection, identity/storage compatibility, enterprise/ADO adapters, domain and runtime integration and the portal. It settles file decomposition, method names, DDL and test harnesses; it does not reopen the confirmed product scope.

Follow [ADR 0000](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md). Accepted Decision sections remain unchanged. Formalize linked repository principals and protocol/storage/trust choices in proposed decisions or explicit amendments; revise the competing proposals in [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) and [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md), and the implemented-but-proposed slice catalog in [ADR 0032](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md). A proposal is not acceptance.

Implementation must update the [ADR index](../../adr/README.md), [glossary](../../../GLOSSARY.md), [overview](../../architecture/README.md), [runtime matrix](../../architecture/runtime-capability-matrix.md), [data model](../../architecture/data-model.md), [threat model](../../architecture/threat-model.md) and [affected Mermaid diagrams](../../architecture/diagrams/README.md).

Preserve sibling imports through `module.js`/`types.js`, implementation files below the repository's size guard, no `index.ts` barrels, exact dependency/protocol pins and Bash repository automation. Update architecture assertions for moved inputs, and `.containerignore` only for build inputs outside `src/`. Use focused tests, existing type/build checks and the separate server/shared and UI 95% coverage gates.

## 14. Primary platform references

- GitHub: [Managed-user abilities and restrictions](https://docs.github.com/en/enterprise-cloud@latest/admin/managing-iam/understanding-iam-for-enterprises/abilities-and-restrictions-of-managed-user-accounts).
- GitHub: [GitHub App user-token flows](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) and [device-origin refresh exception](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens).
- Microsoft: [Public and confidential clients](https://learn.microsoft.com/en-us/entra/identity-platform/msal-client-applications), [Authorization Code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow) and [redirect URI restrictions](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url).
- Microsoft: [Azure DevOps delegated Entra integration](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/entra-oauth?view=azure-devops) and [Azure Repos Git authentication](https://learn.microsoft.com/en-us/azure/devops/repos/git/auth-overview?view=azure-devops).

These references establish authentication/platform constraints. They are not substitutes for the repository-specific live contract proofs above.

## 15. Carried over from the 2026-11-29 design

This design replaced *Connectors and Azure DevOps* of 29 November 2026, which is in git history. These
parts of it still apply. Where they disagree with sections 1–12, those sections win.

### Assumptions and spikes

Run these on a disposable organization and repository. They refine the proofs in
[section 12](#12-proof-and-acceptance-matrix). A failed spike blocks merging what depends on it.

| Spike | What it must show |
|---|---|
| **CN1 · Entra token for git** | A clone and a new-branch push work with a device-flow token from the image and the Windows desktop host. Record Basic (and the username) or bearer. Nothing stores the token. |
| **CN2 · Device flow and grant** | A public client completes the flow with the scopes `499b84ac-1321-427f-aa17-267ca6975798/.default`, `offline_access`, `openid`, `profile` and `email`. Record token lifetimes, what each refresh returns, whether the old refresh token still works, the ID-token claims, whether the tenant is known before sign-in, whether one token reaches all projects, the API hosts, the permissions of an account that is not an administrator, and Conditional Access or consent refusals. Check that 20 refreshes in 10 minutes are accepted. |
| **CN3 · Markers** | An HTML comment survives creation, a web edit and an API read in a work-item description and comment, and in a pull-request description and thread. WIQL finds the item by creator, creation time and title. The visible footer works as a fallback. |
| **CN4 · Types per process** | On Basic, Agile, Scrum, CMMI and one inherited process, the connector reads the types, states and categories. IDs are unique across projects. |
| **CN5 · Pull requests** | One request creates a draft with a work-item link. State, statuses and policy evaluations are readable with an Entra token. Measure the description limit. |
| **CN6 · Throttling** | Record the codes and headers and map them to `RATE_LIMITED`. |
| **CN7 · GitHub push** | A push works with the owner's token. Record the permissions it needs, including for workflow files. |

### How each write is confirmed and found again

| Write | Confirmed by | After an unknown outcome, look for |
|---|---|---|
| Create a work item | ID and URL | The marker, among the owner's items since the reservation |
| Edit a work item | The new revision | The fields |
| Comment | Comment ID | The marker, among comments since the reservation |
| Push a branch, never forced | The remote head is the commit | The same SHA means found, no branch means absent, another SHA means unknown |
| Open a draft pull request | Number and URL | Pull requests from the source branch with the marker |
| Link a work item, if that is a separate write | The link | The link. If it already exists, confirm without writing |

The marker ends the text, after neutralization, so it is the only live HTML comment in it. Today's runs write
`<!-- software-factory run=<run-id> subject=<subject> -->`. A published draft has no run, so its marker
names the draft instead: `draft=<draft-id>`.

1. Search only what the owner's account created since the reservation minus 5 minutes. A marker in someone
   else's text never matches.
2. Read at most 3 pages of 100. Reaching that limit means `unknown`, never `absent`.
3. A pull request on the expected branch without the marker is not the factory's. The owner decides.
4. If a field strips HTML comments, end it with a visible line that also names the write, such as
   `Software Factory · run <run-id> · <subject>`. Do not use a tag per write: every new tag joins the
   project's list.

### Field mapping

| Factory | GitHub issue | Azure DevOps work item |
|---|---|---|
| Key | Repository and number | Organization and ID, so connections in one project share keys |
| Title, body | `title`, `body` (Markdown) | `System.Title`, `System.Description` (HTML; render Markdown and escape raw HTML) |
| Type, area | None | `System.WorkItemType`, `System.AreaPath` |
| Labels | Labels in the snapshot only | `System.Tags` |
| Assignee | `assignees`, many | `System.AssignedTo`, one; a write sends at most one |
| Iteration | Milestone | `System.IterationPath` |
| State | `state`, `state_reason` | `System.State` and its category |
| Revision | `updated_at` | `System.Rev`, which guards edits |

Map states by category, so custom states work:

| Category | Reads as | Default names |
|---|---|---|
| Proposed | open | To Do (Basic, and Scrum tasks), New (Agile), New and Approved (Scrum), Proposed (CMMI) |
| In Progress | open | Doing (Basic), Active (Agile and CMMI), Committed and In Progress (Scrum) |
| Resolved | open | Resolved (Agile and CMMI) |
| Completed | closed | Done (Basic and Scrum), Closed (Agile and CMMI) |
| Removed | closed, not planned | Removed (Agile and Scrum) |

The usual requirement type is Issue (Basic), User Story (Agile), Product Backlog Item (Scrum) or
Requirement (CMMI).

For pull requests, active reads as open, completed as merged and abandoned as closed. Statuses and policy
evaluations are the checks; blocking policies are required. An unrecognized state is `unknown` and never
counts as passed. Link work items through the pull request, never with `AB#n`.

The metadata source holds the default branch, description and languages. On GitHub it adds labels,
milestones and issue templates; on Azure DevOps it adds the process, types with their states, categories and
backlog level, tags, areas and iterations.

### Errors

| Error | Means | The write | Then |
|---|---|---|---|
| `RATE_LIMITED` | Throttled | Stays reserved | Busy until `Retry-After`, at least 1 second. Without that header, use the [rate budgets](2026-11-29-events-and-live-updates-design.md#pollers) |
| `GRANT_EXPIRED`, `GRANT_REVOKED` | No token | Stays reserved | The run needs `needs_auth` |
| `ACCESS_DENIED` | A permission is missing | `failed` | Needs attention, naming the permission |
| `NOT_FOUND` | Gone, or a redirect, which is never followed | `failed` | Needs attention |
| `VALIDATION` | The platform refused the input | `failed` | Needs attention, with the platform's reason |
| `CONFLICT` | The revision moved, or the branch or pull request exists | Not repeated | Look for it: ours is confirmed, anything else needs attention |
| `UNAVAILABLE` | A network failure or 5xx before sending | Stays reserved | Retry with backoff |
| `UNCERTAIN` | Maybe received: a timeout or reset after sending, or a 5xx answer to a write | `uncertain` | Look for it first; `unknown` means `needs_recovery` |

A push that the platform rejects, because of a branch policy, a missing permission or a moved branch, is
`failed` with its reason, not `uncertain`.

### Permissions and hosts

- **Azure DevOps:** read code, work items and pull requests; Contribute and Create branch on the repository;
  Contribute to pull requests; Edit work items in the area.
- **GitHub App:** Contents, Issues, Pull requests and Actions, read and write; Checks, Commit statuses and
  Metadata, read. See the [runtime matrix](../../architecture/runtime-capability-matrix.md#admission-and-defaults)
  for what each runtime checks.
- Send tokens only to `dev.azure.com`, the API hosts CN2 lists and Entra's sign-in host. Never follow a redirect.
- Each owner registers their own Entra application. It must be multi-tenant if their organizations span
  tenants. One registration published for every instance was not
  chosen: every instance would depend on one publisher's registration and consent.
- Recommend protecting the default branch, so a leaked token can't push to it directly.

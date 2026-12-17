# Enterprise Repository Connectors Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Connect GitHub Enterprise cloud and Azure DevOps Services repositories through one connector slice, including the approved work-item, artifact, scheduled-job and run scope without regressing GitHub.com.

**Architecture:** Add real GitHub, enterprise GitHub and ADO adapters behind connection-bound domain interfaces. Identity retains all credentials and OAuth lifecycle; existing domain slices retain state, effect ledgers and trust decisions. Prove uncertain platform contracts before building dependent production behavior.

**Tech Stack:** Existing pinned TypeScript/Node, Fastify, TypeBox, SQLite/vault, Svelte 5, Vitest/Playwright and Rust runner/native desktop code; no new framework or service.

**Spec:** [Approved connector design](../specs/2026-12-17-repo-connectors-ghe-azure-devops-design.md).

**Plan status:** Approved for native execution. The owner subsequently deferred live target/application setup and requested locally testable implementation without those proofs for now. Commands and expected results below are instructions, not claims that tests or live proofs have run.

## Global Constraints

- One portal owner; linked repository/Copilot accounts never become portal logins. No users, tenants, feature flags, preview gates or automatic runtime/account fallback.
- Platforms: GitHub.com EMU organizations, configured single-label `<tenant>.ghe.com`, Azure DevOps Services and supported legacy URL normalization. No GHES, Azure DevOps Server or legacy MSA-only OAuth.
- **Secretless authorization only.** GitHub App device flow; hosted Entra device flow; genuine desktop/native S256 PKCE. No PATs, client secrets, certificates, app-only grants or hosted-PKCE workaround.
- Full ADO artifact/job parity does not add deferred BYOC screenshots, BYOC scheduled jobs, multi-PR swarm or session parking.
- External writes require explicit owner intent, persistent reservation and reconciliation. `unknown` is not `absent`. Merge/completion requires explicit owner confirmation and the reviewed head.
- Keep identity as the sole vault/refresh owner. Preserve GitHub signed GraphQL artifact CAS, complete provenance validation and isolated host Git pushes.
- Provider values remain `github` and `azure_devops`; connector kinds are `github`, `github_enterprise`, `azure_devops`.
- Use Node `24.22.3`, npm `12.2.3`, TypeScript `6.0.3` and the existing exact dependency pins. No dependency installation unless a validation command reports a missing dependency or a manifest change requires it.
- Planning baseline was v45. Parallel Classic Git work registered v46; enterprise storage now appends v47-v48. Append timestamped SQL and contiguous registry versions; never edit a merged migration. Recheck the live registry before each later migration; renumber only unmerged additions if the base advances.
- Sibling imports use `module.js`/`types.js`; no `index.ts` barrels; implementation files stay below the existing size guard. Every new/moved build input needs the explicit `.containerignore` allowlist entries.
- Keep server/shared and UI coverage gates at 95% for each metric. Repository automation is Bash; Rust validation uses `--locked`.
- No secrets, raw provider payloads, private code, personal data or transcripts in receipts, fixtures, logs or proof output. Use synthetic identities and minimal sanitized observations.
- All code tasks follow red/green: add the named failing assertions, run the focused command and observe the expected behavioral failure, implement, rerun successfully, then run `npm run check` for TypeScript/Svelte changes.
- Commit only task-owned files at each checkpoint. Suggested commit titles below are imperative. Every implementation commit includes `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`. This plan does not create commits now.

## Review Focus

1. Encoded traversal, legacy URL aliases or a same-host enterprise/personal ambiguity must never select a different credential recipient; pinned by Task 2 and Task 7.
2. A profile changes while a request is in flight: no new dispatch under the old handle, but its original receipt remains reconcilable; pinned by Task 7.
3. An ADO item disappears from a capped list and appears through two repository scopes: preserve native state and do not duplicate edits; pinned by Task 10.
4. An artifact commit spoofs the owner's Git email or comparison evidence is incomplete: no automatic hydration, ownership step-down or takeover; pinned by Tasks 14 and 16.
5. An old runner ignores an added auth field: no enterprise/bearer lease or credential reaches it; pinned by Task 19.

---

## File map and shared interface decisions

This is one coordinated plan: authorization binding, projections, snapshots and runner messages cross the same adapter seam. The tasks below are reviewable checkpoints, not independent partially enabled products. An unfinished capability stays unmerged, not hidden behind a switch.

| Location | Responsibility |
|---|---|
| `src/shared/slices/repo-connectors/{constants,schemas,url-parser}.ts` | Non-secret profile/inspection DTOs, connector kinds, URL canonicalization |
| `src/server/slices/repo-connectors/{module,types,routes,profiles-store}.ts` | Public seam, profile/binding persistence and owner operations |
| `src/server/slices/repo-connectors/shared-github/` | Extracted GitHub repository, documentation, PR and artifact protocols |
| `src/server/slices/repo-connectors/{github,github-enterprise}/connector.ts` | Thin policy/host adapters reusing the shared GitHub implementation |
| `src/server/slices/repo-connectors/azure-devops/` | Bounded client, Boards, docs, PR policies, Git CAS/provenance and native attachments |
| `src/server/slices/identity/` | Profile-aware registrations, linked grants, Entra transports and native callback; all credential lifecycle |
| Existing `repositories`, `issues`, `artifacts`, `jobs`, `runs`, `runners` slices | Projections, receipts/effects, trust policy, engine transitions and leases |
| `src/web/slices/repo-connectors/` | Profiles band, smart URL form and typed connector client |
| `src/server/core/composition/` | Wiring only; do not move provider behavior into composition |

Use the following names consistently; define their TypeBox DTOs in shared schemas and server-only types in connector `types.ts`:

```ts
type ConnectorKind = 'github' | 'github_enterprise' | 'azure_devops';
type Availability = { available: true } | { available: false; reasonCode: string };
type Reconciliation<T> =
  | { state: 'found'; value: T }
  | { state: 'absent' }
  | { state: 'unknown'; reasonCode: string };
type DiscoveryCoverage = {
  state: 'complete' | 'partial'; observedAt: number; queryVersion: string;
  closedSince: number | null; nextCursor: string | null; reasonCode: string | null;
};
type DiscoveryBatch<T> = { items: readonly T[]; coverage: DiscoveryCoverage };
type NativeWorkItemRef = {
  provider: 'github' | 'azure_devops'; scopeId: string; workItemId: string;
};
```

Identity's public `types.ts` defines `GrantBinding = { grantId: string; registrationFingerprint: string; principalId: string; principalFingerprint: string }`. Connector `types.ts` composes `AuthorizationBinding = GrantBinding & { connectionId: string; connectionGeneration: number; profileId: string; repositoryId: string }`. One grant can authorize several connections; identity's grant lookup must not pretend to return a unique connection.

`DiscoveryQuery` has `areaPath: string | null`, `closedSince: number`, `cursor: string | null` and `queryVersion: string`. Server validation additionally pins the resolved project/native scope. `ProfileInput` has `kind`, `label`, `hostname`, `clientId`, `tenantId: string | null` and `expectedGeneration: number | null`; reject secrets/unsupported fields.

`createRepoConnectorsModule(options: RepoConnectorsOptions): RepoConnectorsModule` takes the application database, injected public identity operations, `fetcher`, `now` and owning-module invalidation callbacks. Identity receives registration descriptors through composition, never this module's store. The connector module produces `inspectRepository(requester: Requester, input: { url: string; profileId?: string }): Promise<RepositoryInspection>` and `forConnection(requester: Requester, connectionId: string): Promise<BoundRepoConnector>`. `RepositoryInspection` contains canonical target, candidate profile IDs and operation availability, not credentials. The final `BoundRepoConnector` exposes `binding` and cohesive `reads`, `writes`, `artifacts`, `pulls`, `source` and `git` ports, defined in their owning tasks. Dispatch rechecks the binding.

Introduce types and production ports with their owning task, not as undefined forward references or throwing placeholders: Task 7 exposes profiles/inspection/lifecycle; Task 8 first adds `forConnection` with `binding`/`reads`; Tasks 11-13 and 18 add their implemented ports and callers atomically. Every checkpoint must compile and preserve its existing callers.

Use existing `IssueRow`, `IssueDetailDto`, `IssueChanges`, documentation bounds and run file/check DTOs through public types. Do not copy their fields into a second model just to move files.

**Portable versus local binding:** local connection/profile IDs and generation counters fence local writes. Cross-device snapshots instead carry an `authorityFingerprint` over canonical issuer, App/client registration, immutable authenticated principal and native repository ID. Recompute it from validated local grants and provenance; do not trust a remote-supplied digest by itself. Never export vault references or assume two devices have the same local generation.

## Task 1: Resolve protocol proofs and record the proposed decision

**Files:** Create `docs/adr/0033-linked-repository-connectors-and-secretless-enterprise-access.md`; modify `docs/adr/{README,0015-one-connector-per-platform-and-azure-devops-writes,0022-one-github-app-one-owner-grant-and-short-lived-tokens}.md`. Add sanitized evidence references to the approved spec without changing its requirements.

**Interfaces:** Consumes spec section 12; produces a pass/unsupported/blocked result for every platform assumption before dependent code is merged. A blocked proof is not a successful capability.

- [ ] Confirm owner-authorized disposable GitHub.com EMU, GHE cloud and ADO targets, public App IDs, delegated permissions, native redirect registration and the exact allowed write/cleanup actions. Do not infer this authorization from approval of the plan.
- [ ] Prove the documented OAuth protocols on those targets: device-origin GitHub refresh, Entra device grant/refresh/denial and native public-client PKCE callback. Verify tenant/account mapping. Keep tokens in memory, not shell arguments or saved HTTP traces.
- [ ] Prove Azure Repos orphan root creation and expected-old-head CAS using `refs`/`pushes`; race two heads and reconcile a dropped response. Prove authenticated push-actor/commit/ancestry evidence. ADO Git author email must fail the ownership test.
- [ ] Prove the controlled Git credential-input mechanism on supported Windows, Linux and macOS hosts: both Basic and bearer work without raw/encoded secrets on argv, persisted files, agent environment or host execution of checkout configuration. Record the observed memory/IPC mechanism for Tasks 18-19 rather than assuming Unix file-descriptor behavior works on Windows.
- [ ] Prove WIT create/comment reconciliation markers, native attachment rendering separately in Boards and PRs, draft PR/work-item association, applicable blocking-policy evidence and source-head-bound completion. Prove all offered GitHub-managed task/review/workflow operations on each enterprise host.
- [ ] Record only sanitized protocol outcomes and official operation references. If provenance, native auth or completion cannot meet the spec, stop the dependent work and ask the owner to revise the design; do not implement a weaker substitute.
- [ ] Draft ADR 0033 as **proposed**, naming the linked-principal interpretation of accepted ADR 0011 and the storage/protocol/trust changes; cross-reference the competing proposals. Obtain explicit decision acceptance before merging the new trust model. Suggested commit: `docs: record enterprise connector contracts and proof requirements`.

This is an experimental/decision task, not a production TDD task. Live proof outcomes must be observed; mocked tests in later tasks cannot substitute for them. Do not add a permanently skipped live test or a product preview switch.

## Task 2: Add safe URL inspection and non-secret DTOs

**Files:** Create `src/shared/slices/repo-connectors/{constants,schemas,url-parser,url-parser.test,schemas.test}.ts`; update `.containerignore`.

**Interfaces:** Produces `inspectRepositoryUrl(raw: string): RepositoryUrlInspection`; `RepositoryUrlInspection` contains `canonicalUrl`, `provider`, `host`, `scope`, `project: string | null`, `name` and candidate connector kinds. Profile selection is not a parser side effect.

- [x] Add `normalizes legacy aliases without selecting a profile` and `rejects encoded separators traversal and credentials`:
  `expect(alias.canonicalUrl).toBe(canonical.canonicalUrl)`; `expect(() => inspectRepositoryUrl(unsafe)).toThrow()` for `%2f`, `%5c`, dot segments, userinfo, ports, query/fragment and unsupported hosts. Include percent-encoded project spaces and no double decoding.
- [x] Run `npm test -- src/shared/slices/repo-connectors`; expect the new behavioral tests to fail.
- [x] Implement the pure parser and strict TypeBox profile/inspection schemas. `github.com` remains ambiguous where multiple profiles apply. Validate legacy forms before normalization, and resolve unsupported ADO shorthands through authenticated inspection rather than guessing.
- [x] Rerun the focused command and `npm run check`; expect pass, including rejection of `clientSecret`/certificate fields.
- [x] Commit: `feat: add safe repository connector URL inspection`.

## Task 3: Persist profiles and immutable grant bindings

**Files:** Create connector `types.ts`, `profiles-store.ts`, `profiles-store.test.ts`; identity `grant-bindings.ts`, `grant-bindings.test.ts`; migrations `20261217100000-identity-grant-bindings.sql` (v47) and `20261217100100-repo-connectors-profiles-bindings.sql` (v48) under `src/server/core/persistence/migrations/`. Modify identity `module.ts`/`types.ts`, migration registry/tests and `.containerignore`.

**Interfaces:** Identity produces `readGrantBinding(requester: Requester, grantId: string): GrantBinding | undefined` and `assertGrantBinding(requester: Requester, expected: GrantBinding): void`; connectors produce `saveProfile(requester: Requester, input: ProfileInput, profileId?: string): ConnectorProfile` and `readBinding(requester: Requester, connectionId: string): AuthorizationBinding | undefined`. An update names its target profile ID outside the strict input body and supplies its expected generation; Task 7 passes the route target. `ConnectorProfile` is `ProfileInput` without `expectedGeneration`, plus `id` and `generation`. Identity owns grant fields; connector rows own profile/connection fields. Legacy Azure capture remains unavailable until Task 5 validates tenant/object/native-principal mapping.

- [x] Add `backfills only proven dotcom bindings`, `does not infer legacy principal from host` and `keeps original authorization after replacement`:
  `expect(proven.connectionGeneration).toBe(original.generation)`; `expect(ambiguous).toBeUndefined()`; `expect(originalReceipt.principalId).toBe(originalPrincipalId)`.
- [x] Run `npm test -- src/server/core/persistence/migrations.test.ts src/server/slices/identity/grant-bindings.test.ts src/server/slices/repo-connectors/profiles-store.test.ts`; expect new assertions to fail.
- [x] Reuse existing identities/delegated grants; add `identity_grant_bindings`, `connector_profiles` and `repo_connector_bindings` with immutable history, owner checks and generation CAS. Store ADO project ID, Area Path and default type in connection metadata. No token column or cascade deletion of historical effects. Registry backfills must prove registration/principal/repository, not just hostname.
- [x] Rerun the command and `npm run check`; expect v45 upgrades, restart and vault-compensation tests to pass. Add the new registered schema objects to readiness checks.
- [x] Commit: `feat: persist connector profiles and immutable grant bindings`.

## Task 4: Make linked GitHub device authorization host/profile aware

**Files:** Modify identity `{github-hosts,device-flow,module,oauth,types}.ts` and their existing tests; settings authorization consumers; composition `management-runtime.ts`/`portal.ts`. Add identity `linked-authorization.ts`/`linked-authorization.test.ts`, strict shared flow schemas and migration `20261217100200-identity-linked-authorization.sql` (v49), registry/readiness/upgrade coverage and `.containerignore`.

**Interfaces:** Identity adds `beginLinkedAuthorization(requester: Requester, sessionId: string, input: { profileId: string; purpose: 'repository' | 'copilot'; connectionId?: string }): Promise<LinkedFlowDto>`, `pollLinkedAuthorization(requester: Requester, flowId: string): Promise<LinkedFlowDto>` and `cancelLinkedAuthorization(requester: Requester, flowId: string): LinkedFlowDto`. `LinkedFlowDto` is a strict shared discriminated DTO: pending with validated verification URL/code/expiry, authorized with a grant ID, or failed with a sanitized reason; never tokens. Consume current public profile descriptors through composition, not connector internals. Identity owns durable intents and vault cleanup; grant persistence confirms an intent in the same application transaction. Connector routes and portal exposure belong to later tasks.

- [x] Add `links corporate subject without creating portal session`, `separates same-host App registrations` and `refreshes device-origin grants on the configured host`:
  `expect(portalOwnerAfter).toEqual(portalOwnerBefore)`; `expect(newPortalSessions).toHaveLength(0)`; `expect(tokenRequestUrl.host).toBe(expectedHost)`; `expect(refreshBody.has('client_secret')).toBe(false)`.
- [x] Run `npm test -- src/server/slices/identity src/server/slices/settings/authorization.test.ts src/server/core/composition/management-runtime.test.ts`; expect the new linked-host cases to fail.
- [x] Key registrations by profile, purpose and immutable registration fingerprint; keep bootstrap portal behavior unchanged. Keep native PKCE's discriminator and implementation together in Task 6; do not enable secretless GitHub browser exchange. Validate `/user` identity and actual App/repository permissions. Remove touched EMU username heuristics; do not require a customer-owned App universally. Reuse refresh single-flight keyed by the full grant binding.
- [x] Rerun tests and `npm run check`; verify cancellation, expiry, SSO/policy refusals, account-mismatch renewal and device-origin refresh proof cases.
- [x] Commit: `feat: authorize linked enterprise GitHub profiles`.

## Task 5: Add Entra device grants and bounded claims handling

**Files:** Create identity `{entra-device-flow,entra-grants}.ts` and colocated tests; modify identity `module.ts`, `oauth.ts`, `types.ts`, constants and their tests; shared connector schemas for Entra flow outcomes.

**Interfaces:** Reuse Task 4's linked-flow methods. `createEntraDeviceFlow(options: { fetcher: typeof fetch; now: () => number }): EntraDeviceFlow` produces `start(registration: Registration): Promise<EntraDeviceChallenge>` and `poll(registration: Registration, challenge: EntraDeviceChallenge): Promise<EntraPollResult>`. These server-only types include the expiring device code/poll interval and pending/authorized/failed outcomes; raw values never cross the portal DTO.

- [ ] Add `blocks hosted policy denial without switching flow`, `pins tenant and principal on refresh` and `bounds claims challenge retries`:
  `expect(browserCodeRequests).toBe(0)`; `expect(grantAfter.principalId).toBe(grantBefore.principalId)`; `expect(resourceAttempts).toBeLessThanOrEqual(2)`. Include a timed-out write: `expect(reconciliationRequired).toBe(true)`.
- [ ] Run `npm test -- src/server/slices/identity`; expect new Entra tests to fail.
- [ ] Implement the proved public-client device/refresh protocols using the ADO resource `.default`, delegated consent and only needed OIDC scopes. Validate tenant discovery and authenticated ADO mapping; do not treat JWT decoding alone as identity verification. Reuse vault compensation/single-flight. Bound challenge decoding, pin issuer, retry only appropriately and surface admin/device interaction reasons. Advertise `CP1` only with the proved handler.
- [ ] Rerun tests and `npm run check`; verify missing consent, wrong tenant, expired flow, cancellation, refresh rotation and no credential/provider-body output.
- [ ] Commit: `feat: add secretless Entra organization authorization`.

## Task 6: Implement genuine desktop-native PKCE without hosted fallback

**Files:** Create identity `entra-native-flow.ts`/`entra-native-flow.test.ts`; modify `src/server/main.ts`/`main.test.ts`, settings `desktop-sidecar.ts`/`desktop-sidecar.test.ts`, composition `management-runtime.ts`/tests, and identity public options. Extend `src-tauri/app/src/tests.rs` only if native external-navigation integration changes.

**Interfaces:** Composition supplies `nativeAuthorization: { loopback: true } | null` only from the existing authenticated desktop startup path, not request headers/configuration supplied by the browser. Identity adds `beginNativeEntraAuthorization(requester: Requester, sessionId: string, profileId: string): Promise<{ flowId: string; authorizationUrl: string }>`; completion is observed through Task 4's flow DTO.

- [ ] Add `refuses native flow on hosted runtime`, `rejects callback state replay and wrong intent` and `does not expose tokens to browser`:
  `expect(hostedResult.reasonCode).toBe('NATIVE_AUTH_UNAVAILABLE')`; `expect(redeemCount).toBe(1)`; `expect(browserResponse).not.toHaveProperty('accessToken')`.
- [ ] Run `npm test -- src/server/slices/identity/entra-native-flow.test.ts src/server/slices/settings/desktop-sidecar.test.ts src/server/main.test.ts src/server/core/composition/management-runtime.test.ts`; expect failure.
- [ ] Use a separate, bounded IPv4 loopback callback listener owned by the native sidecar and the proved native redirect registration; do not weaken the existing desktop-channel guard to admit browser callbacks. Keep state/verifier/nonce and code exchange in identity; bind handoff to the authenticated desktop owner intent. Close listener on completion, cancel or expiry. Keep Microsoft login in the system browser and no PKCE secrets on argv/disk.
- [ ] Rerun tests, `npm run check` and `npm run desktop:smoke`; verify the approved native flow on supported desktop targets before merge. A browser on another computer cannot complete this as hosted auth.
- [ ] Commit: `feat: support native Entra PKCE on desktop`.

## Task 7: Expose owner-only profiles, inspection and lifecycle operations

**Files:** Create connector `module.ts`, `routes.ts`, `routes.test.ts`, `lifecycle.ts`, `lifecycle.test.ts`; modify composition `{management-runtime,management-routes,portal-routes}.ts`/existing tests and owning identity/run/job/runner public invalidation ports.

**Interfaces:** Produce the module methods in the shared decisions plus `profileImpact(requester: Requester, profileId: string): ProfileImpact` and `removeProfile(requester: Requester, profileId: string, input: { confirmed: true; expectedGeneration: number }): void`. `ProfileImpact` lists affected connection/run/job IDs and unresolved effects, not provider payloads. Register `/api/connectors/profiles`, `/api/connectors/inspect` and linked-flow start/poll/cancel routes using existing auth/Origin/CSRF guards.

- [ ] Add `requires explicit profile choice when two dotcom profiles apply` and `replacement fences stale dispatch but preserves original uncertain receipt`:
  `expect(inspected.candidateProfileIds).toHaveLength(2)`; `expect(dispatchedAfterReplacement).toBe(0)`; `expect(uncertainReceipt.principalId).toBe(oldPrincipalId)`. Also assert unauthenticated/CSRF denial and no cross-owner access.
- [ ] Run `npm test -- src/server/slices/repo-connectors src/server/core/composition/management-routes.test.ts`; expect new cases to fail.
- [ ] Compose profile metadata with identity-owned flows/bindings. Revalidate generation before every mutation/token release; coordinate owning-slice invalidation in one application transaction and notify after commit. Same-principal renewal is not replacement. Preserve in-flight outcome attribution and tombstones; no new-account replay.
- [ ] Rerun tests and `npm run check`; test removal during a reserved write, a dispatched write, a scheduled slot and an active lease. No new run state or automatic principal transfer.
- [ ] Commit: `feat: expose owner-controlled connector profiles and recovery`.

## Task 8: Extract GitHub read/documentation protocols behind the real seam

**Files:** Move repository `github.ts` and GitHub documentation protocol helpers into connector `shared-github/{reads,documentation}.ts`; create `github/connector.ts`, `github-enterprise/connector.ts` and colocated tests. Modify repositories `adapters.ts`, `module.ts`, `types.ts`, identity repository verification wiring and architecture tests/allowlist.

**Interfaces:** `ConnectorReadsPort` produces `listWorkItems(query: DiscoveryQuery): Promise<DiscoveryBatch<IssueRow>>`, `listPullRequests(query: { cursor: string | null }): Promise<DiscoveryBatch<PullRequestRow>>`, `workItem(key: string, limit: number, cursor: string | null): Promise<IssueDetailDto>`, `projectMetadata(): Promise<ConnectorProjectMetadata>` and `indexDocumentation(options: { ref?: string; selection: RepositoryDocumentationSelectionOptions }): Promise<RepositoryDocumentationIndex>`. Reuse public repository `PullRequestRow`. Define `ConnectorProjectMetadata` from existing labels/assignees plus native types/states/areas/iterations, with explicit field availability. Add coverage to documentation results; preserve existing consumers through typed adapters.

- [ ] Add shared GitHub/enterprise assertions for canonical host, immutable repository identity and existing row/documentation behavior: `expect(normalizedEnterpriseRows).toEqual(expectedRows)`; `expect(outboundHosts).toEqual(expectedAllowedHosts)`.
- [ ] Run `npm test -- src/server/slices/repositories src/server/slices/repo-connectors src/server/core/architecture-rules.test.ts`; expect missing-adapter failures, not changed GitHub outcomes.
- [ ] Extract protocols without weakening bounds, throttling or errors. Select adapters only inside connector construction; callers consume capabilities, not hostnames. Keep all existing documentation caps and public import seams.
- [ ] Rerun tests and `npm run check`; all existing GitHub provider/indexer tests must pass unchanged in behavior.
- [ ] Commit: `refactor: route GitHub repository reads through connectors`.

## Task 9: Add bounded ADO reads, metadata and documentation

**Files:** Create connector `azure-devops/{client,reads,documentation}.ts` and colocated tests; move reusable repository `azure-devops.ts` reads into that adapter; update the adapter factory and allowlist.

**Interfaces:** Implements `ConnectorReadsPort`; Azure `scopeId` is the immutable organization/collection identity, `workItemId` is the native ID and the connection separately pins project/repository IDs. The client exposes guarded request/page operations internally, not to other slices.

- [ ] Add `returns partial coverage above 2000 rows`, `keeps Resolved open` and `caps documentation at immutable commit`:
  `expect(batch.coverage.state).toBe('partial')`; `expect(resolved.state).toBe('open')`; `expect(decodedBytes).toBeLessThanOrEqual(2 * 1024 * 1024)`. Also assert 250 files, 256 KiB/file, depth 8, 2,000 tree entries, 512 requests and existing network/deadline limits.
- [ ] Add `does not forward authorization on redirect or unvalidated challenge host`: `expect(credentialRequestsToForeignHost).toBe(0)`. Keep throttling/deadline outcomes distinct from empty complete results.
- [ ] Run `npm test -- src/server/slices/repo-connectors/azure-devops src/server/slices/repositories/adapters.test.ts`; expect new ADO assertions to fail.
- [ ] Implement escaped project/Area-scoped open and 90-day recent-closed WIQL with deterministic bounds/coverage. Use only proved continuation or explicit restart; never fabricate a provider cursor. Read selected items directly, validate project/native identity, discover process metadata and sanitize/fence HTML/docs.
- [ ] Rerun tests and `npm run check`; cover throttled, missing-field, moved-project, concurrent-change and deadline outcomes without declaring completeness.
- [ ] Commit: `feat: add bounded Azure Boards and Repos discovery`.

## Task 10: Preserve native work items across partial and overlapping discovery

**Files:** Create repositories `native-work-items.ts`/`native-work-items.test.ts`; modify `sync.ts`/`sync.test.ts`, `cursors.ts`, repository/issue shared schemas and constants. Append `20261217100300-repositories-native-work-item-discovery.sql` (v51), registry/tests/allowlist. v49 is linked authorization; v50 is reserved for the concurrent Classic Git run-history migration. Check the live registry before each append.

**Interfaces:** Repository sync consumes `DiscoveryBatch<IssueRow>`. Produce `upsertNativeWorkItem(ref: NativeWorkItemRef, row: IssueRow): void` and `recordDiscoveryMembership(connectionId: string, ref: NativeWorkItemRef, coverage: DiscoveryCoverage): void` through the repository module. Add coverage to source/snapshot DTOs; cursors bind query version, scope and observation window.

- [ ] Add `omission does not close or delete a known item`, `two repository scopes share one native revision` and `selected omitted item can still be admitted`:
  `expect(previousItem.state).toBe('open')`; `expect(nativeRowsForItem).toHaveLength(1)`; `expect(repositoryMemberships).toHaveLength(2)`; `expect(directReadCount).toBe(1)`.
- [ ] Run `npm test -- src/server/slices/repositories/sync.test.ts src/server/slices/repositories/native-work-items.test.ts src/server/core/persistence/migrations.test.ts`; expect failure.
- [ ] Store native item state separately from per-connection membership. Keep stale/out-of-window rows explicitly labeled; partial results cannot remove/update omitted state. Invalidated cursors restart safely. Preserve existing per-repository active-run uniqueness and do not retarget persisted work on Area/default-type edits.
- [ ] Rerun tests and `npm run check`; include legacy snapshots, aliases to the same org/repo, changed query scope and cross-repo revision propagation.
- [ ] Commit: `feat: track bounded discovery without losing native work items`.

## Task 11: Implement native work-item writes with uncertain-outcome reconciliation

**Files:** Create connector `azure-devops/writes.ts`/tests and `shared-github/writes.ts`/tests; modify issues `{mutations,types,updates-store,module,options}.ts`, existing routes tests and shared issue schemas. Append `20261217100400-issues-connector-effects.sql` (v52), registry/tests/allowlist.

**Interfaces:** `ConnectorWritesPort` produces `mutateWorkItem(command: WorkItemCommand): Promise<WorkItemMutationResult>` and `reconcileWorkItem(effect: WorkItemEffect): Promise<Reconciliation<WorkItemMutationResult>>`. Define `WorkItemCommand` as create/update/comment/close discriminated cases with request marker; update/close include native ref and expected revision. Create includes title/body/type/Area/Iteration/required field values; reuse existing change DTOs for supported edits. `WorkItemMutationResult` contains native ref, resulting revision and provider reference. `WorkItemEffect` is the immutable persisted command/actor context, without credentials.

- [ ] Add `unknown marker search never retries create`, `overlapping views reserve one native revision edit` and `rejects invalid process transition`:
  `expect(secondCreateCalls).toBe(0)`; `expect(nativePatchCalls).toBe(1)`; `expect(invalidTransitionWrites).toBe(0)`.
- [ ] Run `npm test -- src/server/slices/issues src/server/slices/repositories/sync.test.ts src/server/slices/repo-connectors`; expect new native-write cases to fail.
- [ ] Reuse the existing issue-update ledger; extend receipts for create/comment/close and native authority context rather than creating duplicate retry loops. Reserve/dispatch/confirm via owning slice. Use proved markers, revision tests and authoritative reads; retain unknown outcomes. Validate required fields/state transitions and sanitize outbound Markdown/HTML.
- [ ] Rerun tests and `npm run check`; cover duplicate request IDs, response loss/restart, process-required fields, unsupported assignees/tags and actor replacement.
- [ ] Commit: `feat: reconcile native work-item lifecycle writes`.

## Task 12: Normalize PRs, blocking policies and head-bound completion

**Files:** Create connector `azure-devops/pulls.ts`/`pulls.test.ts`, `shared-github/pulls.ts`/tests; modify runs `{pull-checks,pull-reads,pull-file}.ts`, their tests and `github/github-port.ts` as a compatibility adapter.

**Interfaces:** `ConnectorPull` contains opaque `key`, URL, native source/target repository IDs, branches, immutable heads, draft and native lifecycle state. `ConnectorPullsPort` produces `readPull(key: string)`, `createDraftPull(input: ConnectorPullDraft)`, `updatePull(key: string, body: string): Promise<ConnectorPull>`, `markReady(key: string, headSha: string): Promise<void>`, `findPull(effect: PullEffect): Promise<Reconciliation<ConnectorPull>>`, `files(key: string): Promise<{ files: readonly PullFile[]; complete: boolean }>`, `preview(key: string, fileId: string): Promise<RunPullFileDto>`, `checks(key: string, headSha: string): Promise<EvaluatedChecks>` and `complete(key: string, headSha: string, method: MergeMethod): Promise<Reconciliation<ConnectorPull>>`. Read/create return `Promise<ConnectorPull>`; define draft/effect from current run receipt inputs plus native work-item link and binding. `EvaluatedChecks` contains `headSha: string`, `complete: boolean`, `validation: CheckValidation` and the existing normalized `Checks` summary; `CheckValidation`/`Checks` are exported from run public types, not imported from the implementation file.

- [ ] Add `stale blocking policy is not green`, `rejects changed source head` and `completion accepted but pending is unknown`:
  `expect(checks.validation.state).not.toBe('passed')`; `expect(checks.complete).toBe(false)` for incomplete policy inventory; `expect(staleHeadCompletionCalls).toBe(0)`; `expect(pending.state).toBe('unknown')`. Preserve existing preview byte/identity proofs.
- [ ] Run `npm test -- src/server/slices/repo-connectors src/server/slices/runs/pull-checks.test.ts src/server/slices/runs/pull-file.test.ts`; expect ADO scenarios to fail.
- [ ] Implement proved draft/link operations, complete applicable blocking-policy evaluation tied to iteration/head, immutable previews and explicit head-bound completion without bypass. Preserve GitHub review/workflow behavior through the shared adapter; map unsupported operations to real reasons, not empty green checks.
- [ ] Rerun tests and `npm run check`; test partial diffs, changed base, queued/rejected completion, timeout reconciliation and native work-item linking.
- [ ] Commit: `feat: normalize enterprise PR policy and completion operations`.

## Task 13: Separate artifact policy from GitHub storage without weakening signatures

**Files:** Move artifact GitHub `git-data-client.ts`/`commit-writer.ts` protocol implementation into connector `shared-github/artifacts.ts` and focused helpers; create artifact `service.ts`/`service.test.ts`; modify artifact `module.ts`, current GitHub lifecycle/provenance/reconciler/types and tests. Append `20261217100500-artifacts-provenance-context.sql` (v53), registry/tests/allowlist.

**Interfaces:** `ArtifactGitPort` produces `readRef(ref: string): Promise<string | null>`, `readTree(sha: string): Promise<readonly ArtifactTreeEntry[]>`, `readBlob(sha: string, maxBytes: number): Promise<Uint8Array>`, `commit(input: ArtifactCommitInput): Promise<ArtifactCommitResult>` and `provenance(sha: string): Promise<ArtifactProvenance>`. Commit input has ref, nullable expected head, message and bounded file entries; result has commit/blob SHAs. Provenance is verified/unknown/invalid with immutable actor fingerprint, parent/commit membership evidence and completeness; artifact policy, not the DTO label alone, decides trust.

- [ ] Add `existing branch writes use signed expectedHeadOid` and `unverified external head remains drifted`:
  `expect(graphqlVariables.expectedHeadOid).toBe(lastFactoryHead)`; `expect(restUpdateExistingRefCalls).toBe(0)`; `expect(status.state).toBe('drifted')`.
- [ ] Run `npm test -- src/server/slices/artifacts src/server/slices/repo-connectors/shared-github`; expect extraction contract tests to fail while existing assertions retain their expectations.
- [ ] Move only provider protocols. Keep orphan creation distinct from signed GraphQL updates; keep schemas, drift review, effect states and owner fast-forward/takeover policy in artifacts. Attach immutable authority context to artifact effects; no bypass by user email or stable alias.
- [ ] Rerun tests and `npm run check`; retain all existing GitHub provenance/CAS/reconciliation tests, including ancestry and file-count limits.
- [ ] Commit: `refactor: separate artifact trust policy from GitHub protocols`.

## Task 14: Add proved ADO artifact CAS and authenticated provenance

**Files:** Create connector `azure-devops/artifacts.ts`, `azure-devops/provenance.ts` and colocated tests; update connector adapter and artifact `service.test.ts`.

**Interfaces:** Implements `ArtifactGitPort` using Task 1's proved push/ref/commit evidence; never implements verification as author-email equality.

- [ ] Add `creates orphan with no source parents`, `stale head cannot overwrite concurrent commit` and `spoofed email or incomplete push evidence cannot fast-forward`:
  `expect(root.parents).toEqual([])`; `expect(overwriteCalls).toBe(0)`; `expect(provenance.state).not.toBe('verified')`; `expect(branch.state).toBe('drifted')`.
- [ ] Run `npm test -- src/server/slices/repo-connectors/azure-devops src/server/slices/artifacts`; expect new storage cases to fail.
- [ ] Implement the observed orphan-parent/CAS semantics and bounded complete push-actor/commit ancestry evidence. Reconcile timeout by exact ref/commit/content context; a missing/inaccessible page is unknown. Refuse force-push/delete recovery and fail closed on unknown provenance.
- [ ] Rerun tests and `npm run check`, then repeat Task 1's storage/provenance proofs through this production adapter. If evidence is insufficient, stop; no synthetic verified response or feature flag.
- [ ] Commit: `feat: store Azure DevOps artifacts with verified CAS provenance`.

## Task 15: Publish native attachments without losing canonical artifact bytes

**Files:** Create connector `azure-devops/attachments.ts`/tests; modify artifacts `attachments/{publication,service}.ts`/tests, issues `mutations.ts`, run visual-evidence publication and shared attachment schemas where needed.

**Interfaces:** Produce `publishNativeAttachment(input: { artifactPath: string; digest: string; bytes: Uint8Array; mimeType: string; destination: 'work_item' | 'pull_request'; requestId: string }): Promise<Reconciliation<{ url: string }>>` as a controlled write operation with the bound project/repository. Canonical bytes/digest remain artifact-owned.

- [ ] Add `lost native upload response is not blindly repeated` and `rewrites only a validated same-scope reference`:
  `expect(retriedUploads).toBe(0)` for unknown outcome; `expect(foreignDestinationWrites).toBe(0)`; `expect(canonicalArtifactDigest).toBe(originalDigest)`.
- [ ] Run `npm test -- src/server/slices/artifacts/attachments src/server/slices/repo-connectors/azure-devops src/server/slices/issues`; expect failure.
- [ ] Use the separately proved Boards/PR renderer paths. Reserve upload/publication effects, preserve uncertainty and validate image bytes, MIME, size, destination visibility and reference ownership. No authorization forwarding to attachment redirects; no public-link workaround for private content.
- [ ] Rerun tests and `npm run check`; verify native rendering in owner-authorized disposable targets. Do not enable deferred BYOC capture.
- [ ] Commit: `feat: publish validated native Azure DevOps attachments`.

## Task 16: Version snapshots and preserve cross-device authority

**Files:** Modify shared artifacts `{manifest,branch-metadata,schemas}.ts`/tests; runs `{snapshot-codec,snapshot-hydrator}.ts`/tests; artifact metadata-sync service/tests. Append `20261217100600-runs-connector-bindings.sql` (v54), registry/tests/allowlist.

**Interfaces:** Add explicit v2 execution-bearing run/work-item metadata formats with `authorityFingerprint` and native target identity; retain v1 readers for proven legacy dotcom records. Keep manifest v1/v2 formats unless their own contract changes; new ADO provider values and v2 execution documents must be rejected by old readers, never partially interpreted. Run store gains immutable binding/native target fields while retaining legacy requester fields until old readers are retired.

- [ ] Add `new device maps portable authority not local profile ID`, `unknown provenance cannot step down owned run` and `legacy dotcom run still resumes`:
  `expect(mapped.localProfileId).not.toBe(remoteLocalProfileId)`; `expect(localRun.syncMode).toBe('owned')` on unknown evidence; `expect(legacyResume.available).toBe(true)` only for the proven legacy binding.
- [ ] Run `npm test -- src/shared/slices/artifacts src/server/slices/artifacts/metadata-sync src/server/slices/runs/snapshot-codec.test.ts src/server/slices/runs/snapshot-hydrator.test.ts src/server/core/persistence/migrations.test.ts`; expect new compatibility assertions to fail.
- [ ] Validate owner/repository/native item/schema/epoch plus recomputed portable authority against authenticated provenance. Keep remote active runs mirrored; explicit takeover still requires trust checks. Unknown or ambiguous legacy snapshots remain read-only with recovery reasons; no arbitrary default principal and no exporting local grant/vault references.
- [ ] Rerun tests and `npm run check`; cover swapped repositories, conflicting run IDs, higher epoch, old readers rejecting v2, bounded snapshot payloads and private legacy-guidance behavior.
- [ ] Commit: `feat: version connector-aware run snapshots and authority`.

## Task 17: Extend artifact-backed scheduled jobs to connectors

**Files:** Modify jobs `{module,types,sync,draft-publisher}.ts`/tests, `scheduler/`, `runtimes/{factory-managed,github-managed}.ts`/tests and shared job YAML schemas/tests. Append `20261217100700-jobs-authorization-bindings.sql` (v55), registry/tests/allowlist.

**Interfaces:** Jobs consume the connector reads/writes and provider-neutral artifact module. Persist pinned `AuthorizationBinding` references locally and portable authority in execution-bearing branch formats. Keep current runtime/output policy values and slot-claim interface.

- [ ] Add `two devices claim one ADO slot`, `changed profile does not inherit schedule` and `partial inputs stay labeled`:
  `expect(executedSlots).toBe(1)`; `expect(newPrincipalDispatches).toBe(0)`; `expect(output.inputCoverage.state).toBe('partial')`.
- [ ] Run `npm test -- src/server/slices/jobs src/shared/slices/jobs`; expect new connector cases to fail.
- [ ] Route factory-managed `report_only`/`draft_issues` through adapters, retain versioned contracts/claims and reconcile publication effects. Introduce v2 execution-bearing job/version/run documents when adding portable authority, retain validated legacy readers, and prove old readers reject v2 rather than execute it under an assumed account. Change shared job schemas where a GitHub-only target/ref assumption exists. Remove touched EMU heuristics in favor of real cloud-agent prerequisites. Do not add BYOC dispatch.
- [ ] Rerun tests and `npm run check`; test drift, delayed completion, grant loss, duplicate draft publication and native type/Area defaults pinned in a job version.
- [ ] Commit: `feat: run artifact-backed jobs through repository connectors`.

## Task 18: Generalize run admission and factory-managed host integration

**Files:** Modify runs `{access,capabilities,types,checks,plan}.ts`/tests, `commands/{start,merge-and-takeover}.ts`/tests, `runtimes/factory-managed/{host-port,context,git-exec,redact}.ts`/tests, `github/{github-port,agent-tasks}.ts`, GitHub-managed adapters/tests and phase callers. Create connector `git-access.ts`/tests, `shared-github/source.ts`, `azure-devops/source.ts` and ADO pipeline guard helpers/tests. Update shared run DTOs and fake ports.

**Interfaces:** `LocalRunAccessPorts.host` becomes a real domain interface, not `Pick<GitHubPort,...>`; consume `ConnectorPullsPort`, direct native item reads and normalized check evidence. Add `ConnectorSourcePort` with `branch(ref: string): Promise<{ sha: string } | null>`, `hasCommit(sha: string): Promise<boolean>`, `compare(base: string, head: string): Promise<{ ancestry: 'identical' | 'ahead' | 'behind' | 'diverged'; files: readonly PullFile[]; complete: boolean }>`, `fileForScan(path: string, sha: string): Promise<FileScan>` and `ownerComments(ref: NativeWorkItemRef): Promise<readonly string[]>`; a missing/unknown ancestry is an explicit failure, not a fabricated complete result. Reuse the public run `FileScan` type. `GitCredential` is a discriminated Basic/Bearer type with token/expiry and no token in the URL. `withGitCredential<T>(requester: Requester, binding: AuthorizationBinding, purpose: 'clone' | 'fetch' | 'push', perform: (credential: GitCredential) => Promise<T>): Promise<T>` rechecks binding immediately before controlled execution.

- [ ] Add `ADO starts selected local runtime with separate inference grant`, `merge uses reviewed head and explicit receipt` and `custom pipeline path is protected`:
  `expect(repositoryRequestGrantId).toBe(selectedRepositoryGrantId)`; `expect(inferenceRequestAccountId).toBe(selectedCopilotAccountId)` in a fixture with distinct accounts; `expect(completionHead).toBe(reviewedHead)`; `expect(forbiddenPushes).toBe(0)`.
- [ ] Run `npm test -- src/server/slices/runs src/server/slices/repo-connectors`; expect new native-admission cases to fail.
- [ ] Replace dotcom gates/remotes/authors/issue-number assumptions with the bound interfaces and native refs. Preserve engine states/limits/receipts and existing dotcom plan paths. Use host-correct cloud-agent task/review/workflow adapters only where Task 1 proved those operations; keep platform branching inside adapters. Implement Task 1's proved controlled Git credential channel without argv/persisted config/agent env, and protect conventional plus discovered configured pipeline YAML/template paths in guards and authoritative diffs. Incomplete policy inventory is an explicit precondition failure.
- [ ] Rerun tests and `npm run check`; verify existing three-runtime dotcom cases, native item reread, closed/moved item, policy denial, inference entitlement mismatch, no runtime fallback and owner-confirmed merge reconciliation.
- [ ] Commit: `feat: run factory-managed work on enterprise connectors`.

## Task 19: Negotiate enterprise Git credentials with BYOC runners

**Files:** Modify runners `{constants,types,token-broker,lease-coordinator,scheduler}.ts`/tests, `protocol/{protocol,validators}.ts`/tests; BYOC runtime `{context,github-validator,planning,pieces,watch,conflicts}.ts`/tests. Rename GitHub validator to `repository-validator.ts` with callers updated. Modify Rust runner `protocol.rs`, `link_client.rs`, `token.rs`, `git.rs`, `doctor.rs` and their sibling `tests.rs` modules; gateway forwarding/tests only if message handling changes.

**Interfaces:** Retain link protocol v1 for unchanged sessions, negotiating explicit capabilities `repo.enterprise.v1` and `git.bearer.v1` in existing hello/welcome capability lists. A new runner advertises both only when implemented. For negotiated repository-token replies, add required `authScheme: 'basic_x_access_token' | 'bearer'`; legacy dotcom clients keep their existing token reply shape. Copilot token replies remain unchanged. Admission checks current connection capabilities again before lease offer and each `token.get`.

- [ ] Add `old runner receives no unsupported lease or token`, `new runner handles both schemes` and `reconnect cannot reuse unsupported held lease`:
  `expect(enterpriseLeaseOffersToOldRunner).toBe(0)`; `expect(bearerTokensToOldRunner).toBe(0)`; `expect(legacyDotcomRun.available).toBe(true)`. Rust tests assert bearer and Basic headers, secret scrubbing and malicious checkout config not executing on the host.
- [ ] Run `npm test -- src/server/slices/runners src/server/slices/runs/runtimes/byoc` and `bash scripts/test-byoc.sh`; expect new compatibility/auth cases to fail.
- [ ] Implement negotiated auth throughout clone, branch clone, isolated `push.git` and error redaction. Scope issuance to active epoch/binding and exact reserved push branch/head, while documenting that Entra token authority itself is broader. Keep secrets in zeroizing host memory, not argv, checkout, credential helpers or container. Validate remote changes through `ConnectorPullsPort`; probe actual repository and independently required Copilot endpoints.
- [ ] Rerun both commands and `npm run check`; prove old/new runner combinations, expiry, revoke/stop, mismatched principal, stale epoch, reconnect and exact path validation. Confirm the production runner against disposable enterprise/ADO targets before merge.
- [ ] Commit: `feat: negotiate enterprise repository access with BYOC runners`.

## Task 20: Build the selected unified Connections and native work UX

**Files:** Create web connector `{api,types,constants}.ts`, `ConnectorProfilesStrip.svelte`, `SmartRepoConnectForm.svelte` and colocated tests. Modify settings `components/ConnectionsSettingsTab.svelte`, `SettingsPage.svelte`/tests/API; issues composer/edit/model/tests; jobs and run launch/detail clients/components/tests. Shared DTO changes belong to their owning tasks, not ad hoc UI-only shapes.

**Interfaces:** The connector API client exposes typed profile/inspection/flow/scope operations matching Task 7's routes. Components consume the shared DTOs and callbacks; they never receive a grant token. ADO Area/Type inputs use authenticated project metadata and preserve existing draft state.

- [ ] Add UI tests `requires personal versus enterprise choice`, `hosted device denial has no browser PKCE offer`, `partial discovery is visible` and `profile removal shows affected work`:
  `await expect.element(connectButton).toBeDisabled()` until an ambiguous profile is chosen; `await expect.element(pkceFallback).not.toBeInTheDocument()` for hosted mode, using the existing `vitest/browser` locator assertions. Assert existing unsaved drafts survive failed auth/metadata loads.
- [ ] Run `npm exec -- vitest run --config vitest.ui.config.ts src/web/slices/repo-connectors src/web/slices/settings src/web/slices/issues src/web/slices/jobs src/web/slices/runs`; expect new behavior assertions to fail.
- [ ] Implement the approved profiles strip, URL-first form, native scope/type choices and unified artifact rails using existing visual styles. Display actionable auth/policy/provenance/runner reasons and stale/partial coverage. Never conceal selected repository/account/runtime or reinterpret discovery scope as authorization. Preserve accessibility, cancellation, draft recovery and head-bound merge confirmation.
- [ ] Rerun the UI command and `npm run check`; validate responsive layout and keyboard flow in Chromium. No redesign beyond the selected Connections arrangement.
- [ ] Commit: `feat: expose unified enterprise repository connections`.

## Task 21: Verify end-to-end compatibility and update shipped architecture

**Files:** Create `src/web/slices/repo-connectors/connections.e2e.test.ts`; extend existing composition, migration, snapshot and runner end-to-end tests. Update `GLOSSARY.md`, `docs/adr/README.md`, `docs/architecture/{README,runtime-capability-matrix,data-model,threat-model}.md` and affected diagrams in `docs/architecture/diagrams/`. Check `.containerignore` and desktop/container build inputs.

**Interfaces:** No new product interface. Map every spec section 12 proof row to actual test/live evidence and every newly offered operation to a real precondition.

- [ ] Add one browser scenario per meaningful connection flow using synthetic local provider responses: URL/profile selection -> auth completion -> connect -> native issue -> selected run -> drift/recovery/merge confirmation as applicable. Assert denied/blocked paths do not create a connection or write effect. Use no real corporate source/accounts in fixtures.
- [ ] Run `npm run build`, then `npm run test:browser -- src/web/slices/repo-connectors/connections.e2e.test.ts`; expect new integrated cases to expose any missing wiring, then make only directly related fixes.
- [ ] Run `npm run check`, `npm test`, `npm exec -- vitest run --config vitest.ui.config.ts`, `npm run coverage`, `bash scripts/test-byoc.sh`, `npm run desktop:smoke` and the documented Linux `bash scripts/container-smoke.sh` in its supported environment. Expect pass and both independent 95% coverage gates; report unavailable environments honestly rather than assuming success.
- [ ] Repeat owner-authorized live contract proofs through production paths for EMU, GHE cloud and ADO. Verify cross-device sync/takeover, two-device job claims, explicit head-bound merge and grant/runner replacement recovery. Stop on any failed foundational proof; do not ship a silent fallback or flag.
- [ ] Update architecture/ADR status to describe only behavior actually verified and shipped; keep accepted Decisions intact. Add linked repository principal, connector profile, authorization binding and bounded discovery terminology. Reconcile moved-file assertions and all allowlist inputs.
- [ ] Commit: `test: verify enterprise connectors and document shipped behavior`. Obtain the chosen final review and owner acceptance before integration; do not merge automatically.

## Self-review and handoff

- Spec sections 1-3: scope/constraints and baseline preserved in Tasks 1-3 and regression Tasks 8/21.
- Sections 4-5: module ownership and auth/principal lifecycle in Tasks 3-7; no second vault or linked portal login.
- Section 6: parsing, bounded discovery, overlapping items and native writes in Tasks 2/9-11.
- Section 7: signed GitHub storage preserved, ADO evidence, attachments, snapshots and jobs in Tasks 13-17.
- Sections 8-9: PR policies/completion, local and BYOC runs, Git custody and negotiated legacy compatibility in Tasks 12/18-19.
- Sections 10-11: forward-only upgrades and the selected UX in Tasks 3/10-11/13/16-17/20.
- Sections 12-14: proof evidence and architecture/decision handoff in Tasks 1/21.
- All five Review Focus cases have named tests. Public method/type names above are the vocabulary for subsequent tasks; implementation may split internals but must update dependent signatures atomically.

**Execution order:** Task 1 first. At the owner's subsequent request, its live-target setup and remote proofs are deferred: locally testable implementation may proceed, but unverified contracts must remain explicitly unverified and all required live evidence still blocks Task 21 acceptance/merge. This does not authorize remote writes, weaker trust checks or shipping a disabled capability. Tasks 2-21 are listed in dependency-safe integration order; a worker may prepare independent tests in parallel only after the relevant interfaces are fixed. Do not dispatch workers that independently redesign the common seam.

**Execution approval:** The owner selected native execution. No product code, dependency installation, remote proof writes or git commits were performed by writing this plan.

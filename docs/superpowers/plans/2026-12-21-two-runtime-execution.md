# Two-Runtime Execution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Retire BYOC completely from the active product while retaining both supported runtimes and all four owner libraries.

**Architecture:** Cut the shared contracts, server, portal and deployment packages over in one release. Narrow SQLite through a forward migration and preserve existing Git artifact formats without granting legacy execution rights.

**Tech Stack:** Pinned Node 24.22.3, npm 12.2.3, TypeScript, TypeBox, Fastify, better-sqlite3, SvelteKit, Vitest, Playwright, Bash and Tauri.

**Spec:** [Approved two-runtime design](../specs/2026-12-21-two-runtime-execution-design.md). Read it with this plan.

## Global Constraints

- `workMode` is `github_managed` or `factory_managed`. Classic Git is factory-managed only. Team runs still uses `off`, `factory_managed`, `all`. No automatic rerouting.
- One owner. Preserve existing receipts, effects, access checks, merge confirmation, model policy, run limits, draft isolation and post-commit events.
- Keep Agents, Skills, Plugins and MCP Servers. No owner customization in either runtime. Factory-managed integration is **not this project**.
- Never edit merged SQL or frozen decisions. No special backup, conversion, Git rewrite, live installation changes, real credentials, live proofs or external writes.
- Keep each commit buildable but do not deploy intermediate commits. Use the existing toolchain and isolated synthetic fixtures. No new dependencies.
- Update `.containerignore` and `src/server/core/architecture-rules.test.ts` with each affected path. Remove only obsolete assertions; keep the dependency, path, coverage and size checks.

## Review Focus

1. A job changes between availability check and slot reservation: neither executor starts on invalid YAML.
2. A signed-in browser with no repositories wakes after a minute: no dead navigation, status polls or spurious connection failure.
3. Both execution probes fail with a valid model catalog: no phantom default and no start with stale selection fields.
4. A valid two-mode repository has the previous published schema: Sync succeeds, but a broader schema or unsupported session does not.
5. A bundled installation created a gateway key without a run, then lost power during cleanup: only retired secrets disappear on restart.

---

## File map and decision gate

`B` = `src/server/slices`, `R` = `B/runs`, `C` = `src/server/core`, `P` = `C/persistence`, `S` = `src/shared/slices`, `W` = `src/web/slices`, `H` = `src/web/shell`. Paths include colocated tests. Below, `server <filters>` means `npm test -- <filters>`; `ui <filters>` means `npm exec -- vitest run --config vitest.ui.config.ts <filters>`. Run each red selector again for green. Use each task's listed files as its staging scope.

- [ ] **Before product changes:** use `docs/adr/template.md` to propose `docs/adr/0037-two-execution-runtimes.md` (check the next free number). Supersede 0010, carry forward its overrides of 0005 points 4-5 and no-fallback contract, and amend 0011's examples without changing owner consent. State that factory-managed uses its bundled agents only for now. Add the proposal to `docs/adr/README.md`.
- [ ] **Stop for owner disposition** under ADR 0000 rules 10-17. Design approval is not ADR acceptance. Record accepted supersession, linked amendments, and disposition of 0007-0009, 0016-0017, 0019, 0027-0028 only as authorized. Keep 0006 and frozen text as history. Check links; commit `docs(adr): define the two-runtime contract`.

### Task 1: Restrict job definitions without changing existing work

**Files:** `S/jobs/{constants,schemas,yaml-schema}.ts`, `B/jobs/{crud,sync,scheduler/scheduler,scheduler/slot-claims,store/store.test}.ts`, `W/jobs/{api,model,constants,contract-guidance}.ts`, `W/jobs/{JobsPage,components/JobContractPane}.svelte`, `W/jobs/JobsPage.test.ts`.

**Interfaces:** Keep `JobContractDocument` with two runtime values and empty `skills` and `mcpServers` arrays. `validateContract(contract: JobContractDocument): JobContractDocument` replaces strict/normalize modes. `loadFactoryCatalogs` still returns `Promise<FactoryCatalogs>` with only `models: string[]`.

- [ ] In `crud.test.ts`, add `it('refuses unsupported selections on edit without a commit')` using `setup()` and `seedJob(store, { contract: baseContract })`:

  ```ts
  const { store, crud, commitArtifacts } = setup();
  seedJob(store, { contract: baseContract });
  await expect(crud.updateContract(requester, 'c1', 'nightly-ci', {
    requestId: 'edit', expectedUpdatedAt: '2026-12-10T07:00:00.000Z',
    contract: { ...baseContract, skills: ['triage'] },
  })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(commitArtifacts).not.toHaveBeenCalled();
  ```

- [ ] Red: `server jobs/crud.test.ts jobs/yaml-schema.test.ts jobs/scheduler/scheduler.test.ts`. Current update silently clears selections. In the stale-head scheduler test inject invalid raw YAML, not a call to the rejecting serializer. Assert `expect(githubManaged.launch).not.toHaveBeenCalled()` and likewise `factoryManaged.execute`.
- [ ] Narrow `JOB_RUNTIMES`, job, version and run schemas; reject nonempty resources, including on updates. Preserve invalid-document diagnostics and revalidation after a failed claim. Keep legitimate output-policy refusals. Replace old seed contracts with supported examples.
- [ ] Remove pickers, extra catalog reads, conditional clearing and definition-only copy. For new templates use `github_managed` for `draft_pr`, `factory_managed` for `draft_issues` and `report_only`. Do not edit saved definitions.
- [ ] Green: repeat server tests plus `server jobs/store.test.ts` and `ui jobs/model.test.ts JobsPage.test.ts`; check template selection, no resource fetch, unchanged saved-job confirmation. Commit `refactor(jobs): restrict definitions to the two supported runtimes`.

### Task 2: Remove the portal's machine management surface

**Files:** delete `src/web/routes/settings/runners/` and `W/runners/`. Edit `src/web/routes/route-loads.test.ts`, `H/{AppShell.svelte,constants.ts,context.ts,shell-pulse.svelte.ts}`, `H/{http/shared-get,routing/commands,routing/routes,telemetry/constants,ui/icons,ui/keys}.ts`, `W/settings/{api,types,constants}.ts`, `SettingsPage.svelte`, `components/{AgenticSettingsTab,RuntimesSettingsTab}.svelte`, `W/information/`, `C/http/{constants,navigation.test}.ts`.

**Interfaces:** `readSettings(session: SessionReads, signal: AbortSignal): Promise<SettingsSnapshot>` no longer starts or returns a runner read. `RuntimeTab` and `InformationRuntimeId` are `'github' | 'factory'`. The run pulse and build checks remain independent.

- [ ] In `AppShell.test.ts` adapt the empty-connections fake-timer test to `it('stays idle on Information without repositories')`. After `await vi.advanceTimersByTimeAsync(60_000)` assert `expect(reads(wire, '/api/runners')).toBe(0)` and `expect(reads(wire, '/api/run-pulse')).toBe(0)`. Keep the final test as an allowlist of legitimate requests. In `information-content.test.ts` assert `expect(informationMapNodes.filter(n => n.kind === 'stage')).toHaveLength(6)`.
- [ ] Red: `ui AppShell.test.ts information-content.test.ts` should show polling and nine stages.
- [ ] Remove the route, shortcuts, badges, timers, hash alias, readiness and relay controls. Update navigation, Settings and e2e fixtures. Preserve device labels, concurrency, phase/model drafts and real setup pairing.
- [ ] Reflow `RuntimeSwitchyard.svelte`, `InformationReport.svelte`, data and keyboard navigation for two paths (11 nodes, 13 records). Test valid detail links and normal unknown-link handling.
- [ ] Green: `ui shell/ routes/ settings/ information/` and `server http/navigation.test.ts`. Commit `refactor(web): simplify runtime navigation and settings`.

### Task 3: Cut over issue runs and stop the external services

**Files:** delete `R/runtimes/byoc/`, `R/byoc-bridge.ts`, `B/runners/`, `B/mcp-gateway/`, `B/identity/runner-grants{,.test}.ts` and `S/runners/`. Edit `S/runs/{constants,schemas}.ts`, `R/{types,constants,access,capabilities,module,reads,routes,hydrate-costs,snapshot-hydrator}.ts`, `R/commands/{commands,start,decisions-and-actions}.ts`, `R/engine/{engine,types,dispatch,reconcile,completion}.ts`, `R/activity/{types,normalize}.ts`, `R/store/{row-mappers,lifecycle-queries,conflicts-takeover-queries,run-store.test}.ts`, `B/identity/{module,constants}.ts`, `C/telemetry/{constants,domain,exporters.test,sanitize.test}.ts`, `C/composition/{portal,portal-routes.test,types,management-runtime,management-routes}.ts`, `src/server/main.ts`, `W/runs/`, `W/insights/{constants.ts,components/InsightsTimeline.svelte}` and the phase defaults in `W/settings/`.

**Interfaces:** `createRunCapabilities(deps: CapabilityDeps).options(requester, connectionId, query): Promise<RunOptionsDto>` offers exactly two keys. Drop `runnerId`, `byocRunners`, `byocQuestions`, `RunRoutesPort.answerQuestion`, `RunsOptions.byoc`, `ByocEngineDeps`, `byocBridge` and the corresponding client calls. Keep `RuntimeSource` inclusive of `engine`.

- [ ] In `capabilities.test.ts` strengthen the `bothDown` fixture:

  ```ts
  const offer = await bothDown.capabilities.options(requester, 'conn', {});
  expect(offer.defaults).toBeNull();
  expect(offer.start).toEqual(unassignable);
  expect(Object.keys(offer.workModes).sort()).toEqual(['factory_managed', 'github_managed']);
  ```

- [ ] Use `makePort()` and `buildTestApp(port)` in `routes.test.ts`. Send the existing valid start with `writeHeaders` and an extra `runnerId` UUID, then an unsupported mode. Assert `expect(response.statusCode).toBe(400)` and `expect(port.start).not.toHaveBeenCalled()`. Red: `server runs/capabilities.test.ts runs/routes.test.ts` should expose the extra key and accepted field.
- [ ] Narrow the HTTP contract, model offers and stored types. Prefer valid saved selection, then available GitHub, then local. Preserve the actionable local refusal for Classic Git or factory-only policy. No implicit `else` dispatch of unknown input. Until Task 4, check incoming snapshot modes against `workModes` before constructing a `RunRecord`, not against a removed member of the narrowed type.
- [ ] Remove the adapter, pin/lease callbacks, rebound-machine retry logic, SQL parameters, queries, question command and serializers. Stop constructing both gateways and all remote services; remove management registration, child lifecycle, CLI configuration and service types. Preserve ownership checks, stop, local agent escalation, post-commit notifications, activity and cost capture.
- [ ] Update `W/runs/{api,constants,labels,detail-actions,model,run-inputs.svelte}.ts`, `RunsPage.svelte` and `components/{RunLaunch,CustomRunDialog,RunHeader,RunPendingStack,RunPlanTab,RunSessionsTab}.svelte`. Test quick/configured starts and stale inputs, retain feedback and conflict drafts. Update DTO fixtures including `B/repo-connectors/local-git/{pulls,transport}.test.ts`.
- [ ] Green: `server slices/runs/ composition/ main.test.ts repo-connectors/local-git/ telemetry/ architecture-rules.test.ts`, `ui slices/runs/ insights/ settings/` and `npm run check`. Keep coverage for both handlers, Classic Git and command replay. Commit `refactor(runs): keep only GitHub and factory execution`.

### Task 4: Keep existing artifact branches readable

**Files:** `S/artifacts/{branch-metadata,manifest,constants}.ts`, `B/artifacts/{types,effect-store}.ts`, `B/artifacts/github/{types,commit-writer,effect-reconciler,provenance,artifact-github.test}.ts`, `B/artifacts/metadata-sync/{hydrator,metadata-sync.test}.ts`, `R/snapshot-hydrator.ts`.

**Interfaces:** `compileBranchMetadataSchemaArtifact(repositoryPath: string, bytes: Uint8Array): (rawText: string) => boolean` must enforce current records. `ArtifactManifestV1` and `ArtifactManifestV2` retain `workers`, but `ArtifactNamespace` no longer offers it for operations.

- [ ] Capture the actual pre-change `runs/schema.json` emitted by `getBranchMetadataSchemaArtifacts()` as immutable upgrade evidence before narrowing `workModeSchema`. In `branch-metadata.test.ts` use `sampleRunSnapshot()` and its existing `expected` identity. Assert `expect(parseRunBranchSnapshot(JSON.stringify(byocSnapshot), expected)).toBeNull()` for both top-level and session-only obsolete modes. Red: `server artifacts/branch-metadata.test.ts` currently accepts them.
- [ ] In `verifyBranchMetadataSchema`, recognize only the previous run document and the current definition. Reuse strict comparison; return the **current** validator for the old schema, never compile a broader payload contract from it. Keep current output deterministic. Remove old snapshot skips once the parser enforces both fields.
- [ ] Exercise real, unmocked schema reads in hydration and provenance: `expect(result.runsHydrated).toBe(1)` for a supported run with the previous schema. Reject an added enum option, mixed modes containing an obsolete session, reordered enum values and invalid identity. Confirm a normal subsequent batch writes only current bytes.
- [ ] Separate reserved manifest metadata from accepted write paths. Reject unsupported namespaces in `assertArtifactPath` at runtime as well as in types; drop worker-specific publication, retries and the add-only fast-forward exception. Retain checks for pre-existing immutable paths. Keep mixed metadata/jobs/attachment drift tests, not the old write fixtures.
- [ ] Green: `server artifacts/ runs/snapshot-hydrator.test.ts` and `npm run check`. Commit `refactor(artifacts): retire worker publication and preserve schema compatibility`.

### Task 5: Separate customization libraries from delivery

**Files:** delete `{B,S,W}/loadouts/` and `B/mcp-servers/builtins.ts`. Update `C/composition/{types,management-runtime,management-routes}.ts`, `C/security/customization-audit.ts`, `C/http/constants.ts`, `B/{skills,plugins,mcp-servers}/{module,store}.ts`, plugin and MCP `constants.ts`, `format.ts`, MCP `listing.ts`, `S/{skills,plugins,mcp-servers}/schemas.ts`, `S/mcp-servers/constants.ts`, `W/{agents,plugins,skills,mcp-servers,settings}/`, `H/ui/glossary-terms.ts`.

**Interfaces:** No `defaultLoadouts` references, `PluginDetail.loadoutPreview`, assignment endpoints, pin store or seeded MCP server. Preserve `listTools(requester: Requester, serverId: string): Promise<ToolListing>`. `recordListing(requester: Requester, id: string, tools: readonly ListedToolInput[], listedVersion?: number): ToolListing` uses source `listed`.

- [ ] In `plugins/store.test.ts` assert `expect(created.detail).not.toHaveProperty('loadoutPreview')` alongside `expect(created.detail.mcpServers).toHaveLength(1)`. In `AgentsPage.test.ts` confirm manual tool names survive save without a suggestion request. Red: `server plugins/store.test.ts` and `ui AgentsPage.test.ts`.
- [ ] Remove only delivery-specific references, deletion checks, seeding and code. Keep owner authorization, built-in skill/agent restrictions, plugin-owned server constraints, guarded listing, vault compensation and export. Update shared DTOs and tests together. Keep the local SDK tool definitions and its permission guard.
- [ ] Remove delivery previews, tabs, diagrams, budgets, warnings, assignment requests and draft guards. Set `PhaseTab` to `'planner' | 'implementer' | 'reviewer' | 'merger'`. In `AgentEditor.svelte`, `NameCompletion.svelte` and `api.ts` offer skill lookup only, with plain editable tools. Keep plugin inspection, MCP listing/acceptance and secret controls.
- [ ] Green: `server skills/ plugins/ mcp-servers/ agents/ customization-audit.test.ts local-sessions.test.ts`, `ui agents/ plugins/ skills/ mcp-servers/ settings/` and `npm run check`. Commit `refactor(customizations): retain libraries without session delivery`.

### Task 6: Apply the forward upgrade and clean only retired credentials

**Files:** create `P/migrations/20261221093000-core-two-runtimes.sql`. Update `P/{constants,migrations,migrations.test}.ts`, `B/identity/{credentials,credentials.test,module}.ts`, `C/composition/{management-runtime,portal}.ts` and `src/server/main.test.ts`.

**Interfaces:** Register v54 on this base. `drainRetiredCredentials(db: SQLite.Database, vault: Pick<CredentialVault, 'delete'>): void` belongs to Identity. Use `identity_retired_credentials(credential_ref TEXT PRIMARY KEY)` for restart-safe cleanup.

- [ ] Build a real v53 fixture by applying the registered prefix through `migrate(db, steps)`; make the registry available to migration tests without duplicating it. Adapt older rollback helpers to start from their intended prefix. Seed ordinary work, a saved mode, both owner and release records, and a startup-created key reference. Red: `server persistence/migrations.test.ts` should show the old column and tables.
- [ ] Test `it('retries interrupted cleanup without touching owner credentials')` in `credentials.test.ts`. Simulate an interruption after the vault delete but before acknowledgement; reopen and repeat. Assert `expect(pending()).toEqual([retiredRef])` on failure and `expect(pending()).toEqual([])` after recovery, with the unrelated entry still readable. `pending()` selects queued references in the test. Red: `server identity/credentials.test.ts` lacks the drain operation.
- [ ] Refuse unexpected retired work, job contract snapshots, pending completions or unsettled worker effects atomically. Rebuild constrained tables in the spec, preserving indexes and trigger behavior; clear only the obsolete mode in `run_defaults`. Remove dependent rows explicitly, including obsolete listings and only the release-owned MCP seed. Stage the dedicated key, grant and flow references. Drop retired tables and update required objects. Leave all earlier migrations and ordinary backup logic intact.
- [ ] Drain after a successful vault open and before workers start. Delete by exact reference, then acknowledge each row. Retry pending rows on restart, close resources and fail startup explicitly on error. No secret values in application SQL or diagnostics.
- [ ] Green: `server persistence/ identity/credentials.test.ts main.test.ts management-runtime.test.ts`; assert `expect(db.pragma('foreign_key_check')).toEqual([])` and `expect(hasCurrentSchema(db)).toBe(true)` on fresh and upgraded databases. Check rollback leaves v53 intact on unexpected work. Commit `refactor(storage): retire execution state and reconcile vault references`.

### Task 7: Remove distribution inputs and close the documentation inventory

**Files:** remove `src-byoc/`, `.cargo/config.toml`, `.github/workflows/byoc-runner-ci.yml` and `scripts/{package-byoc-runner,prove-byoc,test-byoc}.sh`. Edit `Containerfile`, `.containerignore`, `.gitignore`, `scripts/package-desktop-sidecar.sh`, `.github/ISSUE_TEMPLATE/bug.yml`, both merger instruction files under `agents/factory-merger/`, `R/runtimes/factory-managed/instructions/prompts.ts`, `.impeccable/`, root guides and `docs/`.

**Interfaces:** No external execution binary in either package. Preserve Tauri's Rust toolchain, native dependencies, `dist/agents` and desktop entry point.

- [ ] Red inventory: `git grep -IinE 'byoc|bring[- ]your[- ]own[- ]compute|factory-(runner|gateway|link)|iroh|FACTORY_GATEWAY|runner-v[<*]|three runtimes'` and `git ls-files | grep -Ei 'byoc|runner|loadout|mcp-gateway'`. Classify indirect references; never blanket-delete generic runner, worker or pairing code.
- [ ] Remove dedicated sources, CI and release paths, gateway build/copies and stale allowlist entries. Retain shared desktop build setup. Remove only obsolete merger guidance, not standalone and active-merge checks.
- [ ] Retire dedicated specs, plans, UI notes, C3b, S7-S9, M4 and L5. Rename D1 for deployment. Update mixed records, diagrams, indices, trust and data models, runtime comparison, operations, proofs, product, support, security, contributor and agent guidance. Check incoming links, including frozen record links. Preserve only approved history and upgrade evidence. Retire this completed checklist to Git history.
- [ ] Green: repeat both searches and inspect the remaining hits. Run `git diff --check`, `npm run check`, `npm run coverage` (both suites at least 95% each metric), `npm run build` then `npm run test:browser`. Check the built output, links and architecture tests, including the two Information lanes and a clean portal startup.
- [ ] On provisioned hosts run `npm run desktop:smoke -- x86_64-pc-windows-msvc` on Windows and `bash scripts/container-smoke.sh podman "$npm_config_path"` on Linux with an external registry config. Inspect staged contents and report unavailable checks, never substitute a live instance. Commit `chore(distribution): remove the retired workspace and align the guides`.

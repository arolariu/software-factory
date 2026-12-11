# Scheduled Copilot Jobs on the Artifact Branch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wire Software Factory's Jobs workbench end-to-end to each connected repository's `software-factory-artifacts-<ownerAlias>` Git branch—covering YAML job definitions, versioned instructions, execution history (neutralized inputs/outputs, credits, staged drafts), owner-verified multi-instance auto-sync, cron scheduling with Git-CAS slot claims, live execution on `factory_managed` and `github_managed` runtimes, and owner-gated draft publication.

**Architecture:** Each job is anchored to one connected GitHub repository and stored under `jobs/<job-id>/{job.yaml, versions/vN.yaml, runs/<run-key>.yaml}` on that repository's orphan artifact branch. Existing-branch writes switch to GitHub GraphQL `createCommitOnBranch` (`expectedHeadOid` CAS) so `ghu_` tokens produce GitHub-verified signed commits (`verified === true`), enabling owner-verified multi-instance fast-forward into a local SQLite read-through cache (`src/server/jobs/`). Scheduled runs claim deterministic slots via Git CAS so concurrent Factory instances never double-fire, while `factory_managed` (local Copilot SDK) and `github_managed` (tracking issue + `assignCopilot`, `draft_pr` only) execute live and `byoc` fails closed with `CAPABILITY_UNAVAILABLE` (`NO_RUNNER`).

**Tech Stack:** Node 24.22.3, TypeScript 6, Fastify 5, better-sqlite3, TypeBox 1.4.7, exact-pinned `yaml` (YAML 1.2 core schema), `@github/copilot-sdk` 1.0.34, Svelte 5, Vitest (server + browser mode), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-10-scheduled-jobs-artifact-branch-design.md`

## Global Constraints

- Run all tests and checks on pinned Node `24.22.3` (`package.json` `engines.node`); Node 22 causes spurious Copilot SDK failures.
- Exact dependency pins only (`yaml` pinned without `^`/`~`, per ADR 0024).
- Strictly one target repository per job (`FACTORY_WIDE_REPO` removed); no feature flags or runtime fallbacks (ADRs 0010, 0011).
- Zero secrets, tokens, or raw session transcripts committed to the artifact branch or logged; all external text passes `neutralizeGitHubText`, all untrusted repo context passes `fenceUntrusted` (ADRs 0022, 0023).
- Forward-only timestamped SQL migrations (`YYYYMMDDHHMMSS-<module>-<slug>.sql`); `jobs` module alone writes `job_*` tables (ADR 0021).
- Every new file and directory under `src/` must be explicitly allowlisted in `.containerignore` (`!dir/`, `dir/**`, `!dir/file`).
- All tests colocated as `<module>.test.ts`; `npm run check` (`tsc` + `svelte-check`) clean and `npm run coverage` ≥ 95% lines/statements/branches/functions for both server and Svelte UI.

## Review Focus

1. **DST transitions in IANA timezones (`America/New_York` spring-forward 02:30 / fall-back 01:30):** Cron evaluator must compute exact UTC instants via `Intl.DateTimeFormat` without skipping valid slots or double-emitting a fall-back hour — pinned in Task 1 (`src/shared/jobs-cron.test.ts`).
2. **YAML bombs, oversized blobs, and secret echoes (`&a`/`*a` aliases, >64 KiB `job.yaml`, >128 KiB `runs/*.yaml`, `ghu_`/`ghp_` tokens):** Parser must enforce byte caps before parsing and reject aliases/custom tags; output serializer must redact secret tokens before committing — pinned in Task 1 (`src/shared/jobs-schema.test.ts`) and Task 5 (`src/server/jobs/factory-managed.test.ts`).
3. **Concurrent multi-instance races (Instance B uploads an `attachments/` screenshot or claims cron slot `sched-...` milliseconds before Instance A commits):** Fast-forward must accept append-only `attachments/*` additions without tripping drift, and a losing cron claim must yield cleanly without launching a duplicate Copilot session — pinned in Task 2 (`src/server/repositories/artifact-github.test.ts`) and Task 6 (`src/server/jobs/scheduler.test.ts`).
4. **Process crash after creating a `github_managed` tracking issue or publishing a staged draft issue before the branch YAML commit completes:** Retries must reconcile by hidden issue marker (`<!-- software-factory:job-run:<jobId>:<runKey> -->`) or `job_draft_publish_effects` instead of creating duplicate GitHub issues — pinned in Task 5 (`src/server/jobs/github-managed.test.ts`, `src/server/jobs/draft-publisher.test.ts`).
5. **Second Factory instance adopting an existing artifact branch containing invalid/corrupted `jobs/*.yaml` (or calling `acknowledgeDrift` on invalid YAML):** Both initial adoption (`lastFactoryCommitSha === null`) and `acknowledgeDrift` must fail closed (`FOREIGN_BRANCH_CONTENT` / `422 JOB_INVALID_YAML`) instead of loading invalid prompts — pinned in Task 2 (`src/server/repositories/artifact-github.test.ts`) and Task 7 (`src/server/http/job-routes.test.ts`).

---

## File Structure

| Path | Responsibility |
|---|---|
| `src/shared/jobs-cron.ts` + `.test.ts` | IANA-timezone 5-field cron parser, human description, `nextScheduledRuns`, `dueSlotsInWindow`, `validateTimezone`. |
| `src/shared/jobs-schema.ts` + `.test.ts` | TypeBox schemas + strict YAML 1.2 parse/serialize (`job.yaml`, `versions/vN.yaml`, `runs/<run-key>.yaml`), path rules, byte caps, secret-pattern guard/redactor. |
| `src/shared/api/job-schemas.ts` + `.test.ts` | TypeBox wire DTOs & request/response schemas for all `/api/jobs` and `/api/connections/:id/jobs/*` + drift-diff endpoints. |
| `src/shared/api/schemas.ts` | Re-export / register job & drift-diff schemas in `ApiSchemas`. |
| `src/server/repositories/artifact-github.ts` + `.test.ts` | Switch existing-branch writes (`putArtifact` + new `commitArtifacts`) to GraphQL `createCommitOnBranch`; add `listNamespaceTree`, `readBlobBySha`, `syncBranch` (owner-verified fast-forward), fail-closed adoption/acknowledge validation, `getDriftDiff`. |
| `src/server/persistence/20261210150000-jobs-store.sql` | Forward-only v32 migration creating `job_instance_meta`, `job_branch_sync`, `job_records`, `job_versions`, `job_runs`, `job_draft_publish_effects`, `job_github_launch_effects`, `job_pending_completions`. |
| `src/server/persistence/migrations.ts` + `.test.ts` | Register migration v32 and required tables/indexes. |
| `src/server/jobs/store.ts` + `.test.ts` | SQLite owner for all `job_*` tables: cache projections, instance ID, active run lookup, draft-publish & GitHub-launch effect ledgers, `recoverInterrupted`. |
| `src/server/jobs/sync.ts` + `.test.ts` | Incremental blob-SHA-diffed projector syncing `jobs/` tree from `ArtifactGitHubService` into `JobStore`. |
| `src/server/jobs/crud.ts` + `.test.ts` | Git-backed `createJob`, `updateContract`, `saveVersion`, `setStatus`, `deleteJob` (tombstone), CAS retry on owner-verified fast-forward, `409 JOB_CHANGED`. |
| `src/server/jobs/factory-managed.ts` + `.test.ts` | Bounded GitHub REST repo snapshot + `fenceUntrusted` + in-process Copilot SDK execution + 1 JSON repair turn + neutralization & secret redaction. |
| `src/server/jobs/github-managed.ts` + `.test.ts` | `github.com` + `draft_pr` only launcher: marker-reconciled tracking issue + `assignCopilot` + `agent-tasks` & closing-PR tracker. |
| `src/server/jobs/draft-publisher.ts` + `.test.ts` | Owner-gated draft issue Publish (effect ledger + `neutralizeGitHubText` + connector `createIssue` + run YAML commit) and Discard. |
| `src/server/jobs/scheduler.ts` + `.test.ts` | 30s tick loop, 10-min catch-up window, Git-CAS `sched-*` slot claims, manual `runNow`, 45-min stale lease expiration, startup crash recovery, `byoc` fail-closed. |
| `src/server/jobs/module.ts` + `.test.ts` | Assembles `JobsPort` + lifecycle (`start`/`tick`/`close`) and wires into `src/server/identity/portal.ts`. |
| `src/server/http/problems.ts` + `.test.ts` | Add `JOB_NAME_TAKEN`, `JOB_CHANGED`, `JOB_RUN_ALREADY_ACTIVE`, `JOB_INVALID_YAML`, `JOB_DRAFT_ALREADY_RESOLVED`. |
| `src/server/http/portal-modules.ts`, `src/server/http/job-routes.ts` + `.test.ts`, `src/server/http/routes.ts` | Wire `PortalModules.jobs` and `getArtifactBranchDrift` into Fastify routes with session auth, CSRF, and strict response validation. |
| `src/web/jobs/jobs-client.ts` + `.test.ts`, `src/web/jobs/jobs-model.ts` + `.test.ts`, `src/web/jobs/JobsPage.svelte` + `.test.ts` | Replace `localStorage` & `FACTORY_WIDE_REPO` with live API client, Sync button, branch status & drift-diff review panel, enabled Run now + 5s polling, run report rendering, live Publish/Discard. |
| `.containerignore`, `GLOSSARY.md`, `docs/adr/0029-scheduled-jobs-on-the-artifact-branch.md`, `docs/adr/README.md`, `docs/architecture/*`, `docs/superpowers/specs/2026-12-09-artifact-branch-storage-design.md` | Container allowlist, ADR 0029, glossary, architecture & threat-model updates, Playwright E2E test. |

---

### Task 1: Shared IANA-Timezone Cron Evaluator, Job YAML Schemas, Wire DTOs & Problem Codes

**Files:**
- Modify: `package.json`, `package-lock.json`
- Create: `src/shared/jobs-cron.ts`, `src/shared/jobs-cron.test.ts`
- Create: `src/shared/jobs-schema.ts`, `src/shared/jobs-schema.test.ts`
- Create: `src/shared/api/job-schemas.ts`, `src/shared/api/job-schemas.test.ts`
- Modify: `src/shared/api/schemas.ts`
- Modify: `src/server/http/problems.ts`, `src/server/http/problems.test.ts`

**Interfaces:**
- Consumes: `typebox`, `typebox/value`, exact-pinned `yaml`, `src/shared/api/schemas.ts` (`strictObject`, `ApiSchemas`, `ApiDto`)
- Produces:
  - `src/shared/jobs-cron.ts`: `validateTimezone(tz: string): boolean`, `parseCron(expr: string): ParsedCron | null`, `describeCron(expr: string): { valid: boolean; text: string }`, `nextScheduledRuns(expr: string, timezone: string, fromDate?: Date, count?: number): string[]`, `dueSlotsInWindow(expr: string, timezone: string, windowStartMs: number, nowMs: number): number[]`, `formatUtcSlotKey(epochMs: number): string` (`YYYYMMDDTHHMMZ`)
  - `src/shared/jobs-schema.ts`: `JOB_YAML_MAX_BYTES = 65_536`, `JOB_RUN_YAML_MAX_BYTES = 131_072`, `JOB_INSTRUCTIONS_MAX_BYTES = 49_152`, `JOB_REPORT_MAX_BYTES = 49_152`, `JOB_DRAFT_BODY_MAX_BYTES = 16_384`, `JOB_MAX_DRAFTS_PER_RUN = 10`, `jobIdPattern`, `runKeyPattern`, `classifyJobPath(path: string): { kind: 'job' | 'version' | 'run'; jobId: string; version?: number; runKey?: string } | null`, `parseJobYaml(bytes: Buffer): JobYamlDocument`, `parseJobVersionYaml(bytes: Buffer): JobVersionYamlDocument`, `parseJobRunYaml(bytes: Buffer): JobRunYamlDocument`, `validateJobArtifactFile(path: string, bytes: Buffer): { valid: true } | { valid: false; reason: string }`, `serializeJobYaml(doc: JobYamlDocument): Buffer`, `serializeJobVersionYaml(doc: JobVersionYamlDocument): Buffer`, `serializeJobRunYaml(doc: JobRunYamlDocument): Buffer`, `containsForbiddenSecret(text: string): boolean`, `redactForbiddenSecrets(text: string): { text: string; redacted: boolean }`
  - `src/shared/api/job-schemas.ts`: `JobDto`, `JobExecutionDto`, `JobRepositoryStatusDto`, `JobsListResponse`, `JobsSyncRequest`, `JobsSyncResponse`, `CreateJobRequest`, `UpdateJobContractRequest`, `SaveJobVersionRequest`, `SetJobStatusRequest`, `DeleteJobRequest`, `TriggerJobRunRequest`, `ResolveJobDraftRequest`, `ArtifactBranchDriftResponse`
  - `src/server/http/problems.ts`: problem codes `JOB_NAME_TAKEN` (`409`), `JOB_CHANGED` (`409`), `JOB_RUN_ALREADY_ACTIVE` (`409`), `JOB_INVALID_YAML` (`422`), `JOB_DRAFT_ALREADY_RESOLVED` (`409`)

- [ ] **Step 1: Install exact-pinned `yaml` package**

Run: `npm install --save-exact yaml`
Expected: `package.json` contains `"yaml": "<exact version>"` with no `^` or `~`, and `package-lock.json` is updated.

- [ ] **Step 2: Write failing tests for IANA-timezone cron evaluation (including DST edge cases)**

Create `src/shared/jobs-cron.test.ts` testing:
- `validateTimezone('UTC') === true`, `validateTimezone('Europe/Bucharest') === true`, `validateTimezone('Mars/Olympus') === false`.
- `nextScheduledRuns('30 7 * * 1-5', 'Europe/Bucharest', new Date('2026-12-10T05:00:00Z'), 2)` computes 07:30 `Europe/Bucharest` (05:30 UTC in winter UTC+2), NOT 07:30 UTC.
- **Review Focus #1 (DST):**
  - Spring-forward `America/New_York` (`2026-03-08`, 02:00 jumps to 03:00): `dueSlotsInWindow('30 2 * * *', 'America/New_York', Date.parse('2026-03-08T06:00:00Z'), Date.parse('2026-03-08T09:00:00Z'))` returns `[]` (non-existent wall time skipped cleanly); `dueSlotsInWindow('30 3 * * *', 'America/New_York', Date.parse('2026-03-08T07:00:00Z'), Date.parse('2026-03-08T08:00:00Z'))` returns `[Date.parse('2026-03-08T07:30:00Z')]`.
  - Fall-back `America/New_York` (`2026-11-01`, 01:00–01:59 occurs twice): `dueSlotsInWindow('30 1 * * *', 'America/New_York', Date.parse('2026-11-01T05:00:00Z'), Date.parse('2026-11-01T07:00:00Z'))` returns only a single deduplicated local-date occurrence (not two runs for the same wall-clock schedule).
- `formatUtcSlotKey(Date.parse('2026-12-10T07:30:00Z')) === '20261210T0730Z'`.

- [ ] **Step 3: Run cron tests to verify failure**

Run: `npx vitest run src/shared/jobs-cron.test.ts`
Expected: FAIL (module `./jobs-cron.js` not found).

- [ ] **Step 4: Implement `src/shared/jobs-cron.ts`**

Implement `validateTimezone`, `parseCron`, `describeCron`, `nextScheduledRuns`, `dueSlotsInWindow`, and `formatUtcSlotKey` using Node 24 `Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })`. Deduplicate wall-clock `(year, month, day, hour, minute)` tuples across DST fall-back windows so a local time fires at most once per local calendar day.

- [ ] **Step 5: Run cron tests to verify pass**

Run: `npx vitest run src/shared/jobs-cron.test.ts`
Expected: PASS.

- [ ] **Step 6: Write failing tests for YAML schemas, path validation, byte caps & secret guards**

Create `src/shared/jobs-schema.test.ts` testing:
- Round-trip serialize + parse for `job.yaml`, `versions/v1.yaml`, and `runs/sched-20261210T0730Z.yaml` (including `externalRef` with `issueNumber`/`issueUrl`/`taskId`/`pullUrl`, `inputSnapshot`, `output`, `drafts`).
- `classifyJobPath`: accepts `jobs/nightly-ci/job.yaml`, `jobs/nightly-ci/versions/v1.yaml`, `jobs/nightly-ci/runs/sched-20261210T0730Z.yaml`, `jobs/nightly-ci/runs/manual-20261210T101522Z-a1b2c3.yaml`; rejects `jobs/../x.yaml`, `jobs/nightly-ci/extra.yaml`, `jobs/nightly-ci/versions/v0.yaml`, `jobs/Bad_Slug/job.yaml`.
- **Review Focus #2 (YAML bombs, size caps, secret rejection/redaction):**
  - Rejects YAML with anchors/aliases (`a: &x [1, 2]\nb: *x`) and custom tags (`!!js/function`) before schema validation.
  - Rejects `job.yaml` / `v1.yaml` over `65_536` bytes and `runs/*.yaml` over `131_072` bytes before YAML parsing.
  - Rejects non-empty `skills`/`mcpServers` when `runtime !== 'byoc'`, invalid cron expressions, invalid IANA timezones, and extra unknown properties (`additionalProperties: false`).
  - `containsForbiddenSecret` detects `ghp_`, `gho_`, `ghu_`, `ghs_`, `github_pat_`, `-----BEGIN PRIVATE KEY-----`, and JWT bearer tokens; `redactForbiddenSecrets` replaces them with `[REDACTED]` and sets `redacted: true`; `serializeJobYaml` / `serializeJobVersionYaml` throw if a secret token appears in instructions/metadata.

- [ ] **Step 7: Run YAML schema tests to verify failure**

Run: `npx vitest run src/shared/jobs-schema.test.ts`
Expected: FAIL.

- [ ] **Step 8: Implement `src/shared/jobs-schema.ts`**

Use `yaml`'s `parse(text, { schema: 'core', maxAliasCount: 0, customTags: [] })` and `stringify(doc, { lineWidth: 120 })`. Check raw `bytes.byteLength` against `JOB_YAML_MAX_BYTES` / `JOB_RUN_YAML_MAX_BYTES` and reject invalid UTF-8 (`TextDecoder('utf-8', { fatal: true })`) before calling `parse`. Reject YAML anchors/aliases (`maxAliasCount: 0` + explicit check for anchor/alias AST tokens) and validate every parsed object with TypeBox (`additionalProperties: false`).

- [ ] **Step 9: Run YAML schema tests to verify pass**

Run: `npx vitest run src/shared/jobs-schema.test.ts`
Expected: PASS.

- [ ] **Step 10: Write failing tests and implement `src/shared/api/job-schemas.ts`, wire into `src/shared/api/schemas.ts`, and register job problem codes in `src/server/http/problems.ts`**

Create `src/shared/api/job-schemas.test.ts` validating valid/invalid payloads for `CreateJobRequest`, `UpdateJobContractRequest`, `SaveJobVersionRequest`, `SetJobStatusRequest`, `DeleteJobRequest`, `TriggerJobRunRequest`, `ResolveJobDraftRequest`, `JobsListResponse`, and `ArtifactBranchDriftResponse` (all `additionalProperties: false`, required `requestId` on mutations). Implement `src/shared/api/job-schemas.ts` and export them from `src/shared/api/schemas.ts`. Add `JOB_NAME_TAKEN` (`409`), `JOB_CHANGED` (`409`), `JOB_RUN_ALREADY_ACTIVE` (`409`), `JOB_INVALID_YAML` (`422`), and `JOB_DRAFT_ALREADY_RESOLVED` (`409`) to `src/server/http/problems.ts` with status-mapping tests in `src/server/http/problems.test.ts`.

- [ ] **Step 11: Run all Task 1 tests and type check**

Run: `npx vitest run src/shared/jobs-cron.test.ts src/shared/jobs-schema.test.ts src/shared/api/job-schemas.test.ts src/shared/api/schemas.test.ts src/server/http/problems.test.ts && npm run check`
Expected: All tests PASS and `npm run check` exits 0.

- [ ] **Step 12: Commit**

```bash
git add package.json package-lock.json src/shared/jobs-cron.ts src/shared/jobs-cron.test.ts src/shared/jobs-schema.ts src/shared/jobs-schema.test.ts src/shared/api/job-schemas.ts src/shared/api/job-schemas.test.ts src/shared/api/schemas.ts src/server/http/problems.ts src/server/http/problems.test.ts
git commit -m "feat(jobs): add IANA cron evaluator, strict YAML schemas, job API DTOs, and problem codes"
```

---

### Task 2: Signed GraphQL Writes, Multi-File Commits, Tree/Blob Reads, Owner-Verified Fast-Forward & Drift Diffs in `ArtifactGitHubService`

**Files:**
- Modify: `src/server/repositories/artifact-github.ts`
- Modify: `src/server/repositories/artifact-github.test.ts`
- Modify: `src/server/repositories/artifact-attachments.test.ts` (if mock GitHub endpoints expect REST `/git/commits` on `putArtifact`)

**Interfaces:**
- Consumes: `src/shared/jobs-schema.ts` (`classifyJobPath`, `validateJobArtifactFile`, `JOB_RUN_YAML_MAX_BYTES`), `src/server/runs/github/rest.ts` (`createGitHubRest` GraphQL support), `RepositoryAccess` (must carry `subject: string` from `identity.repositoryContext`)
- Produces: Extended `ArtifactGitHubService` in `src/server/repositories/artifact-github.ts`:
  - `listNamespaceTree(requester: Requester, connectionId: string, namespace: ArtifactNamespace, commitSha?: string): Promise<{ commitSha: string; entries: ArtifactTreeEntry[] }>`
  - `readBlobBySha(requester: Requester, connectionId: string, blobSha: string, maxBytes: number): Promise<Buffer>`
  - `commitArtifacts(requester: Requester, connectionId: string, input: CommitArtifactsInput): Promise<{ effect: ArtifactEffect; branch: ArtifactBranchRecord; connection: RepositoryAccess; commitSha: string; fileShas: Record<string, string> }>`
  - `syncBranch(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>` (invokes `inspectBranch` with owner-verified fast-forward against `connection.subject`)
  - `getDriftDiff(requester: Requester, connectionId: string): Promise<ArtifactBranchDriftResponse>`
  - `acknowledgeDrift(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>` (re-validates all `jobs/` files fail-closed; throws `ApiFailure('JOB_INVALID_YAML')` if any `jobs/` file fails schema check)

- [ ] **Step 1: Add `subject` to `ArtifactGitHubOptions.resolve` return type and write failing tests in `src/server/repositories/artifact-github.test.ts`**

Add tests covering:
1. `putArtifact` and `commitArtifacts` send a single GraphQL `createCommitOnBranch` mutation with `expectedHeadOid` and base64 `fileChanges.additions` (while `ensureBranch` initial orphan commit still uses REST `POST /git/commits` with `parents: []`).
2. `commitArtifacts` atomically writes `[jobs/ci-triage/versions/v1.yaml, jobs/ci-triage/job.yaml]`, verifies both blob SHAs at the returned commit OID, confirms `artifact_effects` on `primaryPath`, and advances `lastFactoryCommitSha`.
3. **Owner-verified fast-forward (including Review Focus #3):** When remote HEAD is ahead by 1–50 linear commits, every commit has `verification.verified === true` and `String(author.id) === connection.subject`, `manifest.json` is untouched, and changed files are only `attachments/*` (`added`), `jobs/*/job.yaml` (`added`/`modified` valid YAML), `jobs/*/versions/vN.yaml` (`added` valid YAML), or `jobs/*/runs/*.yaml` (`added`/`modified` valid YAML), `inspectBranch`/`syncBranch` fast-forwards `lastFactoryCommitSha` and keeps `state = 'ready'` (tested for both `github.com` and `tenant.ghe.com` host-scoped `subject`).
4. **Drift fail-closed cases:** Fast-forward refuses and marks `drifted` when:
   - Any commit has `verified: false` or `author.id !== connection.subject`
   - Any commit has `parents.length > 1` (merge) or `ahead_by > 50` or compare `files.length >= 300`
   - Any `attachments/*` or `versions/vN.yaml` file is `modified` or `removed`, or any `jobs/*` file is `removed`, or `manifest.json` is modified
   - Any `jobs/*` file fails `validateJobArtifactFile` (`FOREIGN_BRANCH_CONTENT`)
5. **Review Focus #5 (Initial adoption & drift review):**
   - `ensureBranch` adopting an existing branch (`lastFactoryCommitSha === null`) scans `jobs/` and marks `drifted` (`FOREIGN_BRANCH_CONTENT`) if any `jobs/*` YAML is invalid.
   - `getDriftDiff` returns bounded unified/line diffs + per-file validation errors for changed `jobs/` files between `lastFactoryCommitSha` and `observedHeadSha`.
   - `acknowledgeDrift` validates all `jobs/` files at `observedHeadSha` and rejects with `JOB_INVALID_YAML` if any file is invalid.
6. `listNamespaceTree` (including fallback subtree walk when `?recursive=1` returns `truncated: true`) and `readBlobBySha` (verifying git-blob SHA-1 and byte cap).

- [ ] **Step 2: Run artifact-github tests to verify failure**

Run: `npx vitest run src/server/repositories/artifact-github.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement GraphQL `createCommitOnBranch`, `commitArtifacts`, `listNamespaceTree`, `readBlobBySha`, owner-verified fast-forward, fail-closed adoption/acknowledge, and `getDriftDiff` in `src/server/repositories/artifact-github.ts`**

Key details:
- Pass `subject: string` alongside `{ connection, token }` from `resolve()` (wired in `src/server/identity/portal.ts` using `connection.subject`).
- Keep REST Git Data API for `init_branch` (`parents: []`); route `putArtifact` and `commitArtifacts` through GraphQL `createCommitOnBranch` (`branch: { repositoryNameWithOwner, branchName }`, `expectedHeadOid: lastFactoryCommitSha`, `fileChanges: { additions }`, `message: { headline }`). Map GraphQL stale-head / non-fast-forward errors to the same CAS conflict handling as HTTP 422, and ruleset/permission errors to `RULESET_BLOCKED` / `MISSING_WRITE_PERMISSION`.
- In `inspectBranchLocked`, when `headSha !== lastFactoryCommitSha`, run the 4-point owner-verified fast-forward check against `GET /repos/{owner}/{repo}/compare/{base}...{head}` before falling through to `markDrifted`.
- In `ensureBranchLocked` (adoption path) and `acknowledgeDrift`, walk `jobs/` entries via `listNamespaceTree` and verify every blob with `validateJobArtifactFile`; fail closed if any entry is invalid.
- In `getDriftDiff`, compare `lastFactoryCommitSha...observedHeadSha`, fetch before/after blobs for `jobs/` files (capped at 50 files / 128 KiB each), compute line diffs (reusing or sharing the line-diff helper), and include validation status per file.

- [ ] **Step 4: Update existing attachment/artifact tests for GraphQL `createCommitOnBranch` and run full repositories test suite**

Run: `npx vitest run src/server/repositories/artifact-github.test.ts src/server/repositories/artifact-attachments.test.ts src/server/identity/portal.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/repositories/artifact-github.ts src/server/repositories/artifact-github.test.ts src/server/repositories/artifact-attachments.test.ts src/server/identity/portal.ts
git commit -m "feat(artifacts): add signed GraphQL commits, multi-file writes, owner-verified fast-forward, and drift diffs"
```

---

### Task 3: Jobs Persistence Migration (v32) & SQLite Read-Through Cache Store

**Files:**
- Create: `src/server/persistence/20261210150000-jobs-store.sql`
- Modify: `src/server/persistence/migrations.ts`
- Modify: `src/server/persistence/migrations.test.ts`
- Create: `src/server/jobs/store.ts`, `src/server/jobs/store.test.ts`

**Interfaces:**
- Consumes: `better-sqlite3`, `src/shared/jobs-schema.ts`
- Produces:
  - Migration v32 tables (`STRICT`): `job_instance_meta`, `job_branch_sync`, `job_records`, `job_versions`, `job_runs`, `job_draft_publish_effects`, `job_github_launch_effects`, `job_pending_completions`, plus index `job_runs_active`.
  - `createJobStore(db: SQLite.Database, now?: () => number): JobStore` exposing:
    - `instanceId(): string` (lazily seeds and returns persistent `inst-<8-hex>`)
    - `getBranchSync(connectionId: string)`, `setBranchSync(input)`
    - `replaceConnectionProjection(connectionId, userId, headSha, snapshot)` / `upsertJobRecord`, `upsertJobVersion`, `upsertJobRun`, `pruneMissingPaths(connectionId, keep)`
    - `listJobsForUser(userId: string): HydratedJobRecord[]` (excludes `status = 'deleted'`, attaches sorted versions + latest 20 runs)
    - `getJob(userId: string, connectionId: string, jobId: string): HydratedJobRecord | undefined`
    - `hasJobSlug(connectionId: string, jobId: string): boolean` (includes tombstoned `deleted` slugs so retired slugs cannot be reused)
    - `listActiveJobsForUser(userId: string)`, `listRunningRuns(userId?: string)`
    - `beginDraftPublish(input)`, `confirmDraftPublish(id, issueNumber, issueUrl)`, `failDraftPublish(id, code)`, `uncertainDraftPublish(id, code)`
    - `beginGitHubLaunch(input)`, `confirmGitHubLaunch(id, issueNumber, issueUrl)`, `failGitHubLaunch(id, code)`, `uncertainGitHubLaunch(id, code)`
    - `recoverInterrupted(): { draftPublishUncertain: number; githubLaunchUncertain: number }`

- [ ] **Step 1: Write failing migration v32 test in `src/server/persistence/migrations.test.ts`**

Add test `migration 32 creates job cache, instance meta, and effect ledger tables` verifying upgrade from `user_version = 31` → `32`, `hasCurrentSchema(db) === true`, and existence of all `job_*` tables + `job_runs_active` index. Update existing upgrade assertions from `31` to `32` (and drop the new `job_*` tables in downgrade helpers just like earlier migrations did).

- [ ] **Step 2: Run migrations test to verify failure**

Run: `npx vitest run src/server/persistence/migrations.test.ts`
Expected: FAIL.

- [ ] **Step 3: Create `src/server/persistence/20261210150000-jobs-store.sql` and register in `src/server/persistence/migrations.ts`**

Define all `STRICT` tables with foreign keys to `users(id)` and `repo_connections(id)`, `CHECK` constraints on enums/timestamps/SHAs, `UNIQUE (user_id, request_id)` and `UNIQUE (connection_id, job_id, run_key, draft_id)` on `job_draft_publish_effects`, and `UNIQUE (connection_id, job_id, run_key)` on `job_github_launch_effects`. Register v32 and update `requiredTables` / `requiredIndexes` in `migrations.ts`.

- [ ] **Step 4: Run migrations test to verify pass**

Run: `npx vitest run src/server/persistence/migrations.test.ts`
Expected: PASS.

- [ ] **Step 5: Write failing tests for `src/server/jobs/store.ts`**

Create `src/server/jobs/store.test.ts` verifying:
- `instanceId()` generates stable `inst-<8-hex>` persisted across store instances.
- Upserting job records, versions, and runs + `listJobsForUser` omits `status = 'deleted'`, sorts versions ascending, sorts runs ascending, and returns latest 20 runs; `hasJobSlug` still returns `true` for tombstoned slugs.
- `pruneMissingPaths` removes cached rows no longer present on the branch.
- `job_draft_publish_effects` enforces idempotency by `(user_id, request_id)` (`REQUEST_ID_REUSED` on mismatched fingerprint), rejects double publish of the same `(connection_id, job_id, run_key, draft_id)` with `JOB_DRAFT_ALREADY_RESOLVED`, and transitions `in_flight` → `uncertain` on `recoverInterrupted()`.
- `job_github_launch_effects` enforces one launch per `(connection_id, job_id, run_key)` and transitions `in_flight` → `uncertain` on `recoverInterrupted()`.

- [ ] **Step 6: Run store tests to verify failure**

Run: `npx vitest run src/server/jobs/store.test.ts`
Expected: FAIL.

- [ ] **Step 7: Implement `src/server/jobs/store.ts`**

Implement `createJobStore` using prepared statements and `.immediate` transactions matching `src/server/repositories/issue-updates.ts` and `artifact-branch-store.ts`.

- [ ] **Step 8: Run store tests to verify pass**

Run: `npx vitest run src/server/jobs/store.test.ts`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add src/server/persistence/20261210150000-jobs-store.sql src/server/persistence/migrations.ts src/server/persistence/migrations.test.ts src/server/jobs/store.ts src/server/jobs/store.test.ts
git commit -m "feat(jobs): add v32 jobs persistence migration and SQLite read-through store"
```

---

### Task 4: Jobs Branch Sync Projector & Git-Backed Job CRUD Service

**Files:**
- Create: `src/server/jobs/sync.ts`, `src/server/jobs/sync.test.ts`
- Create: `src/server/jobs/crud.ts`, `src/server/jobs/crud.test.ts`

**Interfaces:**
- Consumes: `ArtifactGitHubService`, `JobStore`, `src/shared/jobs-schema.ts`, `src/shared/jobs-cron.ts`
- Produces:
  - `createJobSyncService(deps): JobSyncService` exposing:
    - `syncConnection(requester: Requester, connectionId: string, options?: { force?: boolean }): Promise<{ synced: boolean; branch: ArtifactBranchStatus | null }>`
    - `syncAll(requester: Requester, options?: { force?: boolean }): Promise<{ syncedCount: number }>`
  - `createJobCrudService(deps): JobCrudService` exposing:
    - `createJob(requester: Requester, connectionId: string, input: CreateJobRequest): Promise<JobDto>`
    - `updateContract(requester: Requester, connectionId: string, jobId: string, input: UpdateJobContractRequest): Promise<JobDto>`
    - `saveVersion(requester: Requester, connectionId: string, jobId: string, input: SaveJobVersionRequest): Promise<JobDto>`
    - `setStatus(requester: Requester, connectionId: string, jobId: string, input: SetJobStatusRequest): Promise<JobDto>`
    - `deleteJob(requester: Requester, connectionId: string, jobId: string, input: DeleteJobRequest): Promise<{ deleted: true }>`

- [ ] **Step 1: Write failing tests for incremental branch sync (`src/server/jobs/sync.test.ts`)**

Test:
- Skips `listNamespaceTree` when `synced_head_sha === branch.lastFactoryCommitSha` and `!force`.
- On new `headSha`, compares tree entries against cached `blob_sha` values: fetches ONLY new/changed blobs via `readBlobBySha`, parses with `parseJobYaml`/`parseJobVersionYaml`/`parseJobRunYaml`, updates SQLite projection, and prunes removed entries.
- When `branch.state` is `drifted` / `unavailable` / `needs_recovery`, records `sync_error_code` without wiping previously cached read-only state (or keeps branch status accurate for the UI).
- Skips non-GitHub connections cleanly without throwing.

- [ ] **Step 2: Run sync tests to verify failure**

Run: `npx vitest run src/server/jobs/sync.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/server/jobs/sync.ts`**

Implement `createJobSyncService` calling `artifacts.syncBranch`, checking `branch.state === 'ready'` and `branch.lastFactoryCommitSha`, listing `jobs/` via `listNamespaceTree`, incrementally reading only changed blob SHAs, and committing the SQLite projection atomically.

- [ ] **Step 4: Run sync tests to verify pass**

Run: `npx vitest run src/server/jobs/sync.test.ts`
Expected: PASS.

- [ ] **Step 5: Write failing tests for Git-backed Job CRUD (`src/server/jobs/crud.test.ts`)**

Test:
- `createJob`: validates slug, cron, timezone, runtime/loadout rules, rejects duplicate or previously deleted slug with `409 JOB_NAME_TAKEN`, atomically commits `[jobs/<id>/versions/v1.yaml, jobs/<id>/job.yaml]` via `commitArtifacts`, updates SQLite projection, and is idempotent on repeated `requestId`.
- `updateContract`: enforces `expectedUpdatedAt` (throws `409 JOB_CHANGED` if stale), clears `skills`/`mcpServers` when `runtime !== 'byoc'`, commits updated `job.yaml` without bumping `currentVersion`.
- `saveVersion`: enforces `expectedVersion` (throws `409 JOB_CHANGED` if stale), atomically commits `[versions/v<N+1>.yaml, job.yaml]`.
- `setStatus` (`active` | `paused`) and `deleteJob` (`status: 'deleted'`, `deletedAt`) commit updated `job.yaml` with `expectedUpdatedAt` guard.
- **Benign multi-instance CAS race:** If `commitArtifacts` hits a stale-head conflict because another instance committed a *different* job or a run, `crud` runs `syncConnection`; if the branch stays `ready` and this job's `updatedAt` still matches `expectedUpdatedAt`, it retries once and succeeds. If the other instance edited the *same* `job.yaml`, it throws `409 JOB_CHANGED`. If the branch drifted (third-party commit), it throws `409 ARTIFACT_BRANCH_DRIFTED`.

- [ ] **Step 6: Run CRUD tests to verify failure**

Run: `npx vitest run src/server/jobs/crud.test.ts`
Expected: FAIL.

- [ ] **Step 7: Implement `src/server/jobs/crud.ts`**

Implement `createJobCrudService` with strict schema/secret validation before committing, single-retry CAS recovery for non-conflicting owner-verified fast-forwards, and immediate SQLite cache update on commit confirmation.

- [ ] **Step 8: Run Task 4 tests to verify pass**

Run: `npx vitest run src/server/jobs/sync.test.ts src/server/jobs/crud.test.ts`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add src/server/jobs/sync.ts src/server/jobs/sync.test.ts src/server/jobs/crud.ts src/server/jobs/crud.test.ts
git commit -m "feat(jobs): add incremental artifact-branch sync projector and Git-backed job CRUD"
```

---

### Task 5: Runtime Execution Adapters (`factory_managed`, `github_managed`, `byoc`) & Staged Draft Publisher

**Files:**
- Create: `src/server/jobs/factory-managed.ts`, `src/server/jobs/factory-managed.test.ts`
- Create: `src/server/jobs/github-managed.ts`, `src/server/jobs/github-managed.test.ts`
- Create: `src/server/jobs/draft-publisher.ts`, `src/server/jobs/draft-publisher.test.ts`

**Interfaces:**
- Consumes: `withCopilotRuntime`, `createSdk`, `readCopilotUsage`, `fenceUntrusted`, `neutralizeGitHubText`, `selectRepositoryDocumentation`, `createGitHubRest`, `createGitHubPort`, `createAgentTasks`, `JobStore`, `ArtifactGitHubService`, `src/shared/jobs-schema.ts`
- Produces:
  - `createFactoryManagedJobExecutor(deps)`:
    - `checkAvailability(requester, connectionId, job): Promise<void>` (throws `CAPABILITY_UNAVAILABLE` if `outputPolicy === 'draft_pr'` or no valid `github.com` Copilot grant)
    - `execute(input: FactoryManagedJobInput, signal?: AbortSignal): Promise<FactoryManagedJobResult>` (returns `{ outcome, summary, credits, inputSnapshot, output, drafts }`)
  - `createGitHubManagedJobExecutor(deps)`:
    - `checkAvailability(requester, connectionId, job): Promise<void>` (throws `CAPABILITY_UNAVAILABLE` if not `github.com`, `outputPolicy !== 'draft_pr'`, fork/EMU, or Copilot not assignable)
    - `launch(input: GitHubManagedLaunchInput): Promise<{ issueNumber: number; issueUrl: string }>` (ADR 0018 marker-reconciled tracking issue + `assignCopilot`)
    - `poll(input: GitHubManagedPollInput): Promise<GitHubManagedPollResult>` (checks `agent-tasks` + closing PR, returns `{ done: false, externalRef }` or `{ done: true, outcome, summary, credits, errorDetail, externalRef }`)
  - `createJobDraftPublisher(deps)`:
    - `publishDraft(requester, connectionId, jobId, runKey, draftId, requestId): Promise<JobDto>`
    - `discardDraft(requester, connectionId, jobId, runKey, draftId, requestId): Promise<JobDto>`

- [ ] **Step 1: Write failing tests for `factory_managed` executor (`src/server/jobs/factory-managed.test.ts`)**

Test:
- Rejects `outputPolicy === 'draft_pr'` with `CAPABILITY_UNAVAILABLE`.
- Works on both `github.com` and `tenant.ghe.com` repositories using the owner's `github.com` Copilot grant.
- Fetches bounded repo snapshot (open PRs ≤ 20, open issues ≤ 20, failed workflow runs ≤ 15, recent commits ≤ 15, selected docs ≤ 16 KiB), wraps snapshot in `fenceUntrusted`, runs `createSession({ availableTools: [], model, reasoningEffort, onPermissionRequest: deny })`.
- Performs 1 repair turn if the first response is not a valid JSON block; fails cleanly if repair also fails.
- Enforces `report_only` (strips/ignores any drafts, returns `outcome: 'succeeded'`) vs `draft_issues` (filters labels against repo labels, caps at 10 drafts, assigns `draft-1..N` with `status: 'pending'`, returns `outcome: 'needs_decision'` when ≥ 1 draft else `'succeeded'`).
- **Review Focus #2 (Secret redaction):** If Copilot output echoes a `ghu_...` or `github_pat_...` string, `redactForbiddenSecrets` redacts it to `[REDACTED]` and appends a redaction note to `summary`, while `neutralizeGitHubText` neutralizes `@mentions` and `<!--` comments.

- [ ] **Step 2: Run `factory-managed` tests to verify failure**

Run: `npx vitest run src/server/jobs/factory-managed.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/server/jobs/factory-managed.ts`**

Follow the exact SDK lifecycle pattern of `src/server/identity/work-item-draft.ts` (`withCopilotRuntime` + 5-minute timeout + `readCopilotUsage` if present, else `credits: null`). Cap `reportMarkdown` at `49_152` bytes (setting `output.truncated = true` if clipped) and each draft `body` at `16_384` bytes.

- [ ] **Step 4: Run `factory-managed` tests to verify pass**

Run: `npx vitest run src/server/jobs/factory-managed.test.ts`
Expected: PASS.

- [ ] **Step 5: Write failing tests for `github_managed` executor (`src/server/jobs/github-managed.test.ts`)**

Test:
- `checkAvailability` rejects `report_only`, `draft_issues`, `tenant.ghe.com`, fork, EMU, or missing Copilot actor with `CAPABILITY_UNAVAILABLE`.
- `launch` reserves `job_github_launch_effects`, creates tracking issue with hidden marker `<!-- software-factory:job-run:<jobId>:<runKey> -->` and neutralized instructions, calls `assignCopilot(issueNumber, { baseBranch, instructions, model })`, confirms ledger, and returns `{ issueNumber, issueUrl }`.
- **Review Focus #4 (Crash reconciliation):** When `job_github_launch_effects` is `uncertain` (crash after issue creation before confirmation), retry searches open/recent issues for `<!-- software-factory:job-run:<jobId>:<runKey> -->`, reuses the existing issue without creating a duplicate, ensures Copilot is assigned, and confirms.
- `poll` finds the linked agent task (`tasksSince`) + closing PR, reports `{ done: false }` while `queued`/`in_progress`, and `{ done: true, outcome: 'succeeded', credits, externalRef: { issueNumber, issueUrl, taskId, taskUrl, pullNumber, pullUrl } }` on `completed` (or `outcome: 'failed'` on `failed`/`timed_out`/`cancelled`).

- [ ] **Step 6: Run `github-managed` tests to verify failure**

Run: `npx vitest run src/server/jobs/github-managed.test.ts`
Expected: FAIL.

- [ ] **Step 7: Implement `src/server/jobs/github-managed.ts`**

Reuse `createGitHubPort` (`assignCopilot`, closing PR query) and `createAgentTasks` (`tasksSince`, `task`) alongside `neutralizeGitHubText` and `job_github_launch_effects`.

- [ ] **Step 8: Run `github-managed` tests to verify pass**

Run: `npx vitest run src/server/jobs/github-managed.test.ts`
Expected: PASS.

- [ ] **Step 9: Write failing tests and implement `src/server/jobs/draft-publisher.ts`**

Create `src/server/jobs/draft-publisher.test.ts` testing:
- `publishDraft`: reserves `job_draft_publish_effects`, verifies draft is `pending` on synced branch, neutralizes title/body, calls connector `createIssue`, confirms ledger with `{ issueNumber, issueUrl }`, commits updated `runs/<runKey>.yaml` (`status: 'published'`, `publishedUrl`, `publishedNumber`, flips `outcome` to `'succeeded'` when no pending drafts remain).
- **Review Focus #4 (Idempotency & crash recovery):** Replaying the same `requestId` after confirmation returns the already-published job without creating a second GitHub issue; a second publish with a *different* `requestId` for an already-published/discarded draft rejects with `409 JOB_DRAFT_ALREADY_RESOLVED`.
- `discardDraft`: marks draft `status: 'discarded'` in `runs/<runKey>.yaml` and flips `outcome` to `'succeeded'` when last pending draft is resolved.

Implement `src/server/jobs/draft-publisher.ts` and verify:
Run: `npx vitest run src/server/jobs/draft-publisher.test.ts`
Expected: PASS.

- [ ] **Step 10: Commit**

```bash
git add src/server/jobs/factory-managed.ts src/server/jobs/factory-managed.test.ts src/server/jobs/github-managed.ts src/server/jobs/github-managed.test.ts src/server/jobs/draft-publisher.ts src/server/jobs/draft-publisher.test.ts
git commit -m "feat(jobs): add factory-managed and github-managed job executors and draft publisher"
```

---

### Task 6: Cron Scheduler, Git-CAS Slot Claims, Manual "Run now", Crash Recovery & Portal Integration

**Files:**
- Create: `src/server/jobs/scheduler.ts`, `src/server/jobs/scheduler.test.ts`
- Create: `src/server/jobs/module.ts`, `src/server/jobs/module.test.ts`
- Modify: `src/server/identity/portal.ts`

**Interfaces:**
- Consumes: `JobStore`, `JobSyncService`, `JobCrudService`, `FactoryManagedJobExecutor`, `GitHubManagedJobExecutor`, `JobDraftPublisher`, `ArtifactGitHubService`, `src/shared/jobs-cron.ts`
- Produces:
  - `createJobScheduler(deps)` exposing:
    - `runNow(requester: Requester, connectionId: string, jobId: string, input: TriggerJobRunRequest): Promise<JobExecutionDto>`
    - `tick(requester: Requester): Promise<void>` (syncs ready branches → polls/expires active runs → claims and dispatches due cron slots)
    - `recoverInterrupted(requester: Requester): Promise<void>` (marks crashed in-process `factory_managed` runs claimed by `thisInstanceId` as `failed` on the branch)
    - `close(): Promise<void>` (aborts and drains in-flight local runs cleanly)
  - `createJobsModule(deps)` returning `{ port: NonNullable<PortalModules['jobs']>, tick, recoverInterrupted, close }` wired inside `createConfiguredPortal` (`src/server/identity/portal.ts`) on a 30-second timer and drained in `close()`.

- [ ] **Step 1: Write failing tests for `src/server/jobs/scheduler.test.ts`**

Test:
- **Cron due-slot claiming & 10-min catch-up window:** Claims the most recent due slot within `[now - 10m, now]` using `runKey = sched-<YYYYMMDDTHHMMZ>`, commits `outcome: 'running'` with `claimedByInstanceId` and `leaseExpiresAt = now + 45m`, and executes asynchronously. Slots older than 10 minutes are never backfilled.
- **Review Focus #3 (Multi-instance CAS race):** Two scheduler instances (distinct `instanceId`s) race on the same slot; the first succeeds and executes; the second gets a CAS stale-head error, fast-forwards, sees `sched-<YYYYMMDDTHHMMZ>.yaml` already exists on the branch, and skips execution cleanly (zero duplicate launches).
- **Concurrency & runtime boundaries:**
  - Skips `byoc` jobs silently on cron ticks (never commits failed runs); rejects `runNow` on `byoc` with `409 CAPABILITY_UNAVAILABLE`.
  - Rejects `runNow` with `409 JOB_RUN_ALREADY_ACTIVE` when a non-expired `running` run exists.
  - Caps local `factory_managed` runs at 2 concurrent per instance (queues/defers others to next tick).
- **Startup crash recovery & 45-minute lease expiry:**
  - `recoverInterrupted` transitions crashed `factory_managed` runs claimed by `thisInstanceId` to `outcome: 'failed'` (`Factory server restarted while job was running.`) on the branch while leaving `github_managed` runs to resume polling.
  - When another instance's `running` run exceeds `leaseExpiresAt` (45 min), `tick` reconciles `github_managed` via GitHub poll or marks abandoned runs `failed` (`Execution lease expired before completion.`).

- [ ] **Step 2: Run scheduler tests to verify failure**

Run: `npx vitest run src/server/jobs/scheduler.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/server/jobs/scheduler.ts`**

Implement `createJobScheduler` with non-overlapping tick guard, `AbortController` per active local run for graceful `close()`, deterministic `sched-*` / `manual-*` run keys, and CAS retry/yield handling.

- [ ] **Step 4: Run scheduler tests to verify pass**

Run: `npx vitest run src/server/jobs/scheduler.test.ts`
Expected: PASS.

- [ ] **Step 5: Implement `src/server/jobs/module.ts`, write `src/server/jobs/module.test.ts`, and wire into `src/server/identity/portal.ts`**

Wire `createJobsModule` inside `createConfiguredPortal` in `src/server/identity/portal.ts`:
- Expose `portal.modules.jobs` and `portal.modules.repositories.getArtifactBranchDrift`.
- Run `jobs.recoverInterrupted` on startup (async, non-blocking, tracked for shutdown) and `jobs.tick` every 30s alongside the existing background interval, draining `await jobs.close()` in `close()`.
- Write `src/server/jobs/module.test.ts` testing full `JobsPort` assembly (`list`, `sync`, `create`, `updateContract`, `saveVersion`, `setStatus`, `delete`, `runNow`, `publishDraft`, `discardDraft`).

- [ ] **Step 6: Run Task 6 tests**

Run: `npx vitest run src/server/jobs/scheduler.test.ts src/server/jobs/module.test.ts src/server/identity/portal.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/server/jobs/scheduler.ts src/server/jobs/scheduler.test.ts src/server/jobs/module.ts src/server/jobs/module.test.ts src/server/identity/portal.ts
git commit -m "feat(jobs): add cron scheduler with Git-CAS slot claims and wire jobs module into portal"
```

---

### Task 7: HTTP Job Routes & Drift Diff Route

**Files:**
- Modify: `src/server/http/portal-modules.ts`
- Create: `src/server/http/job-routes.ts`, `src/server/http/job-routes.test.ts`
- Modify: `src/server/http/routes.ts`

**Interfaces:**
- Consumes: `src/shared/api/job-schemas.ts`, `PortalModules.jobs`, `PortalModules.repositories.getArtifactBranchDrift`, `CapabilityGuard` pattern (`read`/`write` auth + CSRF)
- Produces:
  - Fastify routes:
    - `GET /api/jobs`
    - `POST /api/jobs/sync`
    - `POST /api/connections/:id/jobs`
    - `PATCH /api/connections/:id/jobs/:jobId/contract`
    - `POST /api/connections/:id/jobs/:jobId/versions`
    - `POST /api/connections/:id/jobs/:jobId/status`
    - `DELETE /api/connections/:id/jobs/:jobId`
    - `POST /api/connections/:id/jobs/:jobId/run` (`202`)
    - `POST /api/connections/:id/jobs/:jobId/runs/:runKey/drafts/:draftId/publish`
    - `POST /api/connections/:id/jobs/:jobId/runs/:runKey/drafts/:draftId/discard`
    - `GET /api/connections/:id/artifacts/branch/drift`

- [ ] **Step 1: Add failing tests for all HTTP routes in `src/server/http/job-routes.test.ts`**

Test in `job-routes.test.ts`:
- Unauthenticated `GET /api/jobs` → `401 AUTH_REQUIRED`; mutation without CSRF → `403 CSRF_INVALID`; every response carries `Cache-Control: no-store`.
- All 10 job endpoints + `GET /api/connections/:id/artifacts/branch/drift` validate params/body strictly (reject unknown properties with `400 INVALID_REQUEST`) and validate outputs against TypeBox schemas.
- **Review Focus #5:** `GET /api/connections/:id/artifacts/branch/drift` returns `files` + `valid: false` on invalid `jobs/*.yaml`; `POST .../acknowledge-drift` returns `422 JOB_INVALID_YAML`.
- Maps `JOB_NAME_TAKEN` (`409`), `JOB_CHANGED` (`409`), `JOB_RUN_ALREADY_ACTIVE` (`409`), `JOB_DRAFT_ALREADY_RESOLVED` (`409`), `CAPABILITY_UNAVAILABLE` (`409`), `ARTIFACT_BRANCH_DRIFTED` (`409`).
- When optional `portal.modules.jobs` is absent, job routes return `409 CAPABILITY_UNAVAILABLE`.

- [ ] **Step 2: Run HTTP route tests to verify failure**

Run: `npx vitest run src/server/http/job-routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `PortalModules` additions, `src/server/http/job-routes.ts`, and mount in `src/server/http/routes.ts`**

Follow `src/server/http/capability-routes.ts` conventions (256 KiB body limit, strict response schema checks via `Value.Check`, `exposeHeadRoute: false` on GETs, `Cache-Control: no-store`).

- [ ] **Step 4: Run HTTP tests**

Run: `npx vitest run src/server/http/job-routes.test.ts src/server/http/routes.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/http/portal-modules.ts src/server/http/job-routes.ts src/server/http/job-routes.test.ts src/server/http/routes.ts
git commit -m "feat(http): add scheduled jobs and artifact branch drift-diff routes"
```

---

### Task 8: Portal UI Wiring (`JobsPage.svelte`, `jobs-model.ts`, `jobs-client.ts`) & Browser Tests

**Files:**
- Create: `src/web/jobs/jobs-client.ts`, `src/web/jobs/jobs-client.test.ts`
- Modify: `src/web/jobs/jobs-model.ts`, `src/web/jobs/jobs-model.test.ts`
- Modify: `src/web/jobs/JobsPage.svelte`, `src/web/jobs/JobsPage.test.ts`

**Interfaces:**
- Consumes: `/api/jobs`, `/api/jobs/sync`, `/api/connections/:id/jobs/*`, `/api/connections/:id/artifacts/branch/*`, `src/shared/jobs-cron.ts`, existing CSRF helper (`src/web/portal-read.ts` or session CSRF pattern), `marked` + `dompurify`
- Produces: Fully API-backed `JobsPage.svelte` with zero `localStorage` usage and zero `FACTORY_WIDE_REPO` references.

- [ ] **Step 1: Write failing tests for `src/web/jobs/jobs-client.ts` and updated `src/web/jobs/jobs-model.ts`**

Test in `jobs-client.test.ts`:
- `listJobs`, `syncJobs`, `createJob`, `updateJobContract`, `saveJobVersion`, `setJobStatus`, `deleteJob`, `triggerJobRun`, `publishJobDraft`, `discardJobDraft`, `getBranchDrift`, `initializeBranch`, `recheckBranch`, `acknowledgeBranchDrift` send expected HTTP methods/paths, include CSRF token header and unique `requestId` on mutations, and surface structured problem `{ code, title }` on error.
Update `jobs-model.test.ts`:
- Confirm `FACTORY_WIDE_REPO`, `loadJobsState`, `saveJobsState`, and `JOBS_STORAGE_KEY` are removed; verify `nextScheduledRuns` re-exported from `src/shared/jobs-cron.ts` computes true IANA timezone times; verify `starterTemplates` all default to repo-scoped targets.

- [ ] **Step 2: Run client and model tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/jobs/jobs-client.test.ts src/web/jobs/jobs-model.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/web/jobs/jobs-client.ts` and update `src/web/jobs/jobs-model.ts`**

Remove all `localStorage` helpers and `FACTORY_WIDE_REPO` from `jobs-model.ts`. Carry `connectionId`, `updatedAt`, `externalRef`, `inputSnapshot`, `output`, and per-connection `artifactBranch` status on the UI types.

- [ ] **Step 4: Run client and model tests to verify pass**

Run: `npx vitest run --config vitest.ui.config.ts src/web/jobs/jobs-client.test.ts src/web/jobs/jobs-model.test.ts`
Expected: PASS.

- [ ] **Step 5: Update `src/web/jobs/JobsPage.test.ts` for API-backed flows**

Add browser-mode component tests verifying:
1. Initial load calls `GET /api/jobs` and renders persisted jobs (with no `localStorage` reads/writes).
2. Clicking **Sync** calls `POST /api/jobs/sync` and updates the list with jobs synced from another instance.
3. Creating a job requires selecting a connected GitHub repo (`connectionId`) with a `ready` artifact branch (or shows an inline **Initialize artifact branch** guidance banner if none are ready).
4. `targetRepo` is read-only in the inspector contract editor while `targetBranch`, schedule, model, runtime, loadout, and output policy save via `PATCH .../contract`, and instruction edits save via `POST .../versions`.
5. Clicking **Run now** calls `POST .../run`, displays the live `running` tile, and polls `GET /api/jobs` every 5 seconds until completion.
6. `Run Output` tab renders neutralized `output.reportMarkdown`, `inputSnapshot.contextSummary`, `externalRef` PR/issue links, and live **Publish** / **Discard** buttons calling the backend draft endpoints.
7. When a repo's artifact branch is `drifted` (`EXTERNAL_COMMITS_DETECTED`), clicking **Review drift** loads `GET .../artifacts/branch/drift`, renders changed `jobs/` diffs + validation state, and enables **Acknowledge drift** only when `valid === true`.

- [ ] **Step 6: Run `JobsPage.test.ts` to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/jobs/JobsPage.test.ts`
Expected: FAIL.

- [ ] **Step 7: Wire `src/web/jobs/JobsPage.svelte` to `jobs-client.ts`**

Preserve the Production Proof visual design contract (`.impeccable/surfaces/src-web-jobs-jobspage-svelte.md` and `DESIGN.md`) while replacing all `localStorage` state mutations with async API calls, optimistic/busy states, error notices (`JOB_CHANGED`, `CAPABILITY_UNAVAILABLE`, `ARTIFACT_BRANCH_DRIFTED`), 5-second active-run polling (cleaned up on destroy), and sanitized Markdown output rendering (`marked` + `dompurify`).

- [ ] **Step 8: Run UI tests and `svelte-check`**

Run: `npx vitest run --config vitest.ui.config.ts src/web/jobs/ && npm run check`
Expected: All UI tests PASS and `npm run check` exits 0.

- [ ] **Step 9: Commit**

```bash
git add src/web/jobs/jobs-client.ts src/web/jobs/jobs-client.test.ts src/web/jobs/jobs-model.ts src/web/jobs/jobs-model.test.ts src/web/jobs/JobsPage.svelte src/web/jobs/JobsPage.test.ts
git commit -m "feat(web): wire JobsPage to artifact-branch backend APIs, sync, drift review, and live runs"
```

---

### Task 9: Container Allowlist, ADRs, Architecture Docs, E2E Test & Full Verification

**Files:**
- Modify: `.containerignore`
- Create: `docs/adr/0029-scheduled-jobs-on-the-artifact-branch.md`
- Modify: `docs/adr/README.md`
- Modify: `GLOSSARY.md`
- Modify: `docs/superpowers/specs/2026-12-09-artifact-branch-storage-design.md`
- Modify: `docs/architecture/README.md`, `docs/architecture/data-model.md`, `docs/architecture/threat-model.md`
- Modify: `docs/architecture/diagrams/c3a-factory-server-components.md`, `docs/architecture/diagrams/t1-trust-boundaries-and-data-flows.md`
- Create/Modify: `src/web/jobs/JobsPage.e2e.test.ts` (or extend `src/web/AppShell.e2e.test.ts` matching existing Playwright config)

**Interfaces:**
- Consumes: All modules from Tasks 1–8
- Produces: Complete container allowlist, accepted/proposed ADR & architecture documentation, Playwright E2E proof, and green full-suite coverage verification.

- [ ] **Step 1: Update `.containerignore` allowlist**

Add exact allowlist entries for:
- `!src/shared/jobs-cron.ts`, `!src/shared/jobs-cron.test.ts`, `!src/shared/jobs-schema.ts`, `!src/shared/jobs-schema.test.ts`, `!src/shared/api/job-schemas.ts`, `!src/shared/api/job-schemas.test.ts`
- `!src/server/persistence/20261210150000-jobs-store.sql`
- `!src/server/http/job-routes.ts`, `!src/server/http/job-routes.test.ts`
- `!src/server/jobs/`, `src/server/jobs/**`, plus every `!src/server/jobs/*.ts` and `.test.ts` file
- `!src/web/jobs/jobs-client.ts`, `!src/web/jobs/jobs-client.test.ts` (verify `src/web/` rules in `.containerignore`)

- [ ] **Step 2: Write ADR 0029 and update Glossary, Architecture Docs & Mermaid Diagrams**

- Create `docs/adr/0029-scheduled-jobs-on-the-artifact-branch.md` (`status: proposed`, referencing ADRs 0004, 0010, 0011, 0012, 0015, 0018, 0020, 0021, 0022, 0023, 0024 and amending `2026-12-09-artifact-branch-storage-design.md`).
- Update `docs/adr/README.md`, `GLOSSARY.md` (add *scheduled job*, *job contract*, *slot claim*, *owner-verified fast-forward*), `docs/superpowers/specs/2026-12-09-artifact-branch-storage-design.md` (cross-reference note), `docs/architecture/README.md`, `docs/architecture/data-model.md` (add `job_*` tables owned by `jobs`), `docs/architecture/threat-model.md` (owner-verified fast-forward, `createCommitOnBranch` signing, secret redaction on branch outputs), and Mermaid diagrams `c3a-factory-server-components.md` + `t1-trust-boundaries-and-data-flows.md`.

- [ ] **Step 3: Add Playwright E2E test covering the end-to-end Jobs workflow**

Check `playwright.config.ts` for test match globs, then add an E2E test verifying: create job → reload page (persisted without `localStorage`) → edit contract → save v2 & view diff → Sync from simulated second instance → Run now → inspect neutralized output & publish staged draft → drifted branch review & acknowledge flow.

- [ ] **Step 4: Run full verification suite on Node 24.22.3**

Run:
1. `node -v` (confirm `v24.22.3`)
2. `npm run check`
3. `npm run coverage`
4. `npm run test:browser`

Expected:
- `npm run check` passes with 0 errors.
- `npm run coverage` passes with ≥ 95% lines/statements/branches/functions on both server and Svelte UI suites.
- `npm run test:browser` passes.

- [ ] **Step 5: Commit**

```bash
git add .containerignore GLOSSARY.md docs/adr/0029-scheduled-jobs-on-the-artifact-branch.md docs/adr/README.md docs/superpowers/specs/2026-12-09-artifact-branch-storage-design.md docs/architecture/ src/web/
git commit -m "docs(jobs): add ADR 0029, update architecture docs, container allowlist, and E2E tests"
```

# Scheduled Copilot Jobs on the Artifact Branch

**Date:** 2026-12-10  
**Status:** Approved (2026-12-10)  
**Relates to:** `docs/superpowers/specs/2026-12-09-artifact-branch-storage-design.md`, ADRs 0004, 0010, 0011, 0015, 0018, 0020, 0021, 0022, 0023, 0024, and `.impeccable/surfaces/src-web-jobs-jobspage-svelte.md`

---

## 1. Intent and the Why

Software Factory's Jobs workbench (`src/web/jobs/JobsPage.svelte` and `src/web/jobs/jobs-model.ts`) lets the owner define recurring Copilot sessions—such as code review sweeps, bug bashes, code quality audits, dependency checks, and backlog grooming—with cron schedules, model/reasoning configuration, runtime and BYOC loadouts, versioned Markdown instructions, and owner-gated output policies. Today, however, the page stores everything in browser `localStorage` (`factory.jobs.v1`) and has no backend persistence, synchronization, or execution engine ("Run now" is disabled).

This design wires the Jobs workbench end-to-end to Software Factory's published Git artifact branch (`software-factory-artifacts-<ownerAlias>`) so that:

1. **Every job's YAML definition, instruction version history, metadata, status, and execution history (run statuses, neutralized inputs/outputs, credits, and staged drafts)** live durably on the target repository's artifact branch—with no external database or third-party cloud storage (ADR 0004).
2. **Multiple Software Factory instances run by the same owner across platforms (Windows desktop, macOS, Linux containers)** automatically share and stay synchronized on the exact same jobs and execution history without fighting single-writer drift locks or double-firing scheduled runs.
3. **Jobs actually execute**—both on demand ("Run now") and on their IANA-timezone cron schedules—across the factory's runtimes behind one capability-checked contract, with every external platform write (publishing staged draft issues, or starting a `draft_pr` job) respecting ADR 0011 and ADR 0018.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Replace browser `localStorage` in `JobsPage.svelte` with a server-backed `jobs` module (`src/server/jobs/`) whose durable source of truth is the `jobs/` namespace on each connected repository's `software-factory-artifacts-<ownerAlias>` orphan branch.
- Anchor every job strictly to **one connected repository** (removing the `Factory-wide (all repositories)` target); the Jobs page aggregates jobs across all connected repositories in one unified workbench.
- Persist each job as a self-contained folder `jobs/<job-id>/` containing `job.yaml` (current contract, metadata, status), `versions/vN.yaml` (immutable instruction + contract snapshots), and `runs/<run-key>.yaml` (execution metadata, timing, credits, neutralized inputs and outputs, external links, and staged drafts).
- Support seamless **multi-instance synchronization** via owner-verified fast-forward on `software-factory-artifacts-<ownerAlias>`, backed by a local SQLite read-through cache indexed by `(connection_id, head_sha)` and polled with conditional ETags (ADR 0020).
- Prevent duplicate scheduled executions across concurrent Factory instances using **Git compare-and-swap (CAS) slot claims** on the artifact branch—no external lock server required.
- Execute jobs live on `factory_managed` (in-process Copilot SDK session with bounded, fenced GitHub repository context) and `github_managed` (GitHub Copilot cloud agent tasks), while persisting `byoc` jobs cleanly and failing closed with `CAPABILITY_UNAVAILABLE` (`NO_RUNNER`) until the BYOC server gateway lands (ADR 0010).
- Wire staged draft issue publication through an idempotent effect ledger and the GitHub text neutralizer (ADRs 0018 and 0023), recording published issue URLs back onto the artifact branch.

### Non-Goals
- **Building the BYOC server-side iroh gateway (`src/server/byoc/`).** BYOC job definitions and their `skills`/`mcpServers` loadouts persist and sync in YAML, and runtime dispatch checks capabilities without fallback; live BYOC execution lights up automatically once the BYOC gateway lands.
- **Azure DevOps artifact branch storage (Phase 2 of the artifact-branch spec).** The `jobs` module talks exclusively to the platform-neutral `ArtifactStore` port; GitHub connections (`github.com`, `*.ghe.com`) work immediately, and Azure DevOps connections surface `PLATFORM_UNSUPPORTED` / `CAPABILITY_UNAVAILABLE` cleanly until Phase 2 implements the Azure DevOps adapter.
- **Interactive mid-run chat/steering inside a scheduled job.** Jobs are autonomous batch runs whose outputs are reviewed after completion (unlike interactive work-item runs).
- **Rewriting or force-pushing artifact branch history.** Deleting a job marks a tombstone on the branch rather than rewriting history, preserving append-only commit SHAs for `attachments/` and auditability.

### Anti-Goals (Failure Conditions Even If Code Works)
- **Committing secrets, tokens, vault values, or raw session transcripts to the artifact branch.** Because `software-factory-artifacts-<ownerAlias>` is readable by every repository collaborator (and the public on public repos), only neutralized, size-capped structured inputs, final report outputs, and staged draft content may be committed.
- **Silently trusting collaborator or spoofed commits.** Raw Git `author` headers are forgeable. Any commit not cryptographically verified by GitHub as created by the owner's authenticated GitHub account—or containing foreign paths or schema-invalid YAML—must trip drift (`EXTERNAL_COMMITS_DETECTED` / `FOREIGN_BRANCH_CONTENT`) and halt writes and execution until owner review (ADR 0023).
- **Double-firing a cron slot across two online instances.** Two Factory instances running at the same minute must never launch duplicate Copilot sessions for the same scheduled slot.
- **Storming missed runs after an offline period.** Waking a laptop after a week offline must never fire dozens of backlogged cron slots.
- **External tracking issue + `assignCopilot` for `github_managed`:** `github_managed` jobs (`github.com`, `draft_pr` only) create a neutralized tracking issue marked with a hidden run id and assign Copilot via `github-port.ts` (matching ADR 0012), then track the resulting draft PR and credits via `agent-tasks.ts`.
- **No automatic fallback between runtimes.** A `byoc` job must never silently run on `factory_managed` or `github_managed` (ADR 0010).

---

## 3. Constraints & ADR Alignment

| Constraint / ADR | How this design satisfies or amends it |
|---|---|
| **ADR 0004 (SQLite + Vault, no external service)** | GitHub's artifact branch is the shared durable store; `factory.sqlite` holds only a disposable read-through cache, local instance ID, and draft-publish effect ledger. No Redis, Postgres, or external lock service is added. |
| **ADR 0010 (Three runtimes, branch on capabilities, no fallback)** | `JobRuntime` supports `byoc`, `factory_managed`, and `github_managed`. Dispatch checks runtime capabilities explicitly (`factory_managed`: local SDK + GitHub read context; `github_managed`: GitHub cloud agent; `byoc`: requires live runner gateway → `NO_RUNNER`). Never falls back. |
| **ADR 0011 (One owner, no feature flags, owner-initiated external writes)** | Jobs are visible and writable only by the authenticated owner; no feature flags or opt-in switches are added. Creating/activating a job, clicking "Run now", and clicking "Publish" on staged drafts are all explicit owner actions. |
| **ADR 0015 (One connector per platform)** | Job branch persistence goes through the extended `ArtifactStore` port in `src/server/repositories/`; issue publication and repo context reads go through the repository connector. |
| **ADR 0018 (Effect ledger & idempotent owner operations)** | Every mutating HTTP route accepts a `requestId` and is idempotent. Artifact-branch commits flow through `artifact_effects`; publishing a staged draft issue flows through `job_draft_publish_effects` (reserve → perform → confirm; uncertain outcomes reconcile before retry). |
| **ADR 0020 (Conditional polling & event stream)** | Multi-instance branch polling uses conditional `If-None-Match` ETags on `GET /git/ref/heads/<branch>` (0 primary quota when unchanged). |
| **ADR 0021 (Module-owned tables, timestamped forward-only migrations)** | New module `src/server/jobs/` owns all `job_*` tables via one forward-only migration (`YYYYMMDDHHMMSS-jobs-store.sql`); `repositories` continues to own `artifact_branches` and `artifact_effects`. |
| **ADR 0022 (Short-lived tokens, never logged)** | Tokens come exclusively from the identity token service for named purposes (`repository`, `copilot`) and never enter YAML, commit messages, logs, or events. |
| **ADR 0023 (Untrusted text fenced & neutralized; drift fail-closed)** | All repository context passed to Copilot sessions is wrapped with `fenceUntrusted(...)`. All text written to GitHub issues or persisted in job run outputs passes `neutralizeGitHubText(...)` + secret-pattern rejection. Unverified or third-party commits on the artifact branch fail closed as drift. |
| **ADR 0024 (Exact dependency pins)** | Adds one exact-pinned YAML 1.2 library (`yaml`) in `package.json` with strict parsing (no custom tags, no alias expansion, explicit byte caps). |
| **Amendment to `2026-12-09-artifact-branch-storage-design.md` (and new proposed ADR 0027)** | Extends the Phase 1 artifact-branch design in two explicit ways: (1) permits **owner-verified multi-instance fast-forward** when commits pass GitHub signature verification + owner GitHub user ID match + safe tree + schema validation, and (2) refines the `jobs/` layout from a single flat `jobs/<job-id>.yaml` to `jobs/<job-id>/{job.yaml, versions/vN.yaml, runs/<run-key>.yaml}` containing neutralized run records. |

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **1. Per-Job Folder Layout + Git-CAS Cron Claims + Local Read-Through Cache** | Store each job under `jobs/<job-id>/{job.yaml, versions/vN.yaml, runs/<run-key>.yaml}` on its target repo's artifact branch. Owner-verified fast-forward syncs across instances into a SQLite cache; Git CAS claim commits prevent multi-instance cron double-firing. | **For:** Full job, version, and run history natively portable across instances; contract edits never collide with finishing runs; Git CAS solves multi-instance cron deduplication with zero external infrastructure; instant UI reads from SQLite cache.<br>**Against:** More small YAML files in the branch tree over time (mitigated by lazy blob fetching by SHA and per-run size caps) and 2–3 commits per run. | **Selected** |
| **2. Single Flat YAML (`jobs/<job-id>.yaml`) + Git History Reconstruction** | Keep only `jobs/<job-id>.yaml` on the branch; reconstruct instruction versions via `GET /commits?path=...` and append executions into the same YAML file. | **For:** Minimal file count in the branch tree.<br>**Against:** N+1 GitHub API calls to reconstruct version diffs; single file hits size limits quickly with run outputs; concurrent contract edits and run completions conflict on the same file. | Rejected |
| **3. Split-State (Job YAML on Git, Runs & Scheduler Local in SQLite)** | Persist only `jobs/<job-id>.yaml` on the artifact branch; keep past runs, inputs/outputs, and scheduler state local in `factory.sqlite`. | **For:** Zero Git commit churn during execution.<br>**Against:** Breaks the core requirement that multiple Factory instances share run history, inputs/outputs, and statuses; leaves multi-instance cron deduplication unsolved without an external coordinator. | Rejected |

---

## 5. Architecture & Diagrams

### 5.1 System Component & Trust-Boundary Overview

```mermaid
flowchart TB
  subgraph Portal["Owner Browser (Zone 1)"]
    UI["JobsPage.svelte + jobs-client.ts"]
  end

  subgraph Factory["Factory Server Process (Zone 2)"]
    Routes["HTTP Job Routes<br/>(src/server/http/job-routes.ts)"]
    JobsSvc["Jobs Module<br/>(src/server/jobs/)<br/>CRUD · Sync · Cron Scheduler · Executor · Draft Publisher"]
    JobCache[("factory.sqlite (jobs tables)<br/>job_branch_sync · job_records<br/>job_versions · job_runs<br/>job_draft_publish_effects")]
    ArtifactSvc["ArtifactStore Service<br/>(src/server/repositories/artifact-github.ts)<br/>CAS Commits · Owner-Verified Fast-Forward · Tree/Blob Reads"]
    CopilotSDK["Factory-Managed Runtime<br/>(in-process Copilot SDK)"]
    GitHubAgent["GitHub-Managed Runtime<br/>(agent-tasks.ts / GitHub REST)"]
    Vault[("credentials.sqlite (Zone 3)")]
  end

  subgraph OtherFactory["Second Software Factory Instance (Other Platform)"]
    InstanceB["Same owner · Same artifact branch<br/>ETag poll → Owner-verified fast-forward"]
  end

  subgraph GitHub["Connected GitHub Repository (Zone 9)"]
    Branch["software-factory-artifacts-&lt;ownerAlias&gt;<br/>├── manifest.json<br/>├── attachments/...<br/>└── jobs/&lt;job-id&gt;/<br/>    ├── job.yaml<br/>    ├── versions/vN.yaml<br/>    └── runs/&lt;run-key&gt;.yaml"]
    RepoData["Repo Issues, PRs, Workflows, Docs<br/>+ Published Issues / Draft PRs"]
  end

  UI -->|"HTTPS + CSRF + requestId"| Routes
  Routes --> JobsSvc
  JobsSvc --> JobCache
  JobsSvc --> ArtifactSvc
  JobsSvc --> CopilotSDK
  JobsSvc --> GitHubAgent
  ArtifactSvc -->|"short-lived token"| Vault
  ArtifactSvc <-->|"Git Data API + Commit Verification"| Branch
  InstanceB <-->|"Git Data API + CAS Slot Claims"| Branch
  CopilotSDK -.->|"fenced read-only context"| RepoData
  GitHubAgent <-->|"cloud agent task + draft PR"| RepoData
  JobsSvc -->|"owner Publish (neutralized)"| RepoData
```

### 5.2 Multi-Instance Cron Claim, Execution, and Draft Publication

```mermaid
sequenceDiagram
  participant A as Factory Instance A
  participant B as Factory Instance B
  participant GH as GitHub Artifact Branch
  participant RT as Copilot Runtime (Factory or GitHub)
  actor Owner

  Note over A,B: Cron slot 2026-12-10T07:30Z becomes due on both instances
  par Competing CAS slot claim
    A->>GH: commitArtifacts(jobs/ci-triage/runs/sched-20261210T0730Z.yaml, status=running, base=H0)
    B->>GH: commitArtifacts(jobs/ci-triage/runs/sched-20261210T0730Z.yaml, status=running, base=H0)
  end
  GH-->>A: 200 OK (HEAD advances H0 → H1)
  GH-->>B: 422 Not a fast-forward
  B->>GH: inspectBranch() → verify commit H1 (GitHub verified + owner ID + valid YAML)
  B->>B: Fast-forward cache to H1; see slot already claimed → skip execution

  A->>RT: Execute job (fenced context + vN instructions + model)
  RT-->>A: Neutralized report + staged drafts + usage/credits
  A->>GH: commitArtifacts(runs/sched-20261210T0730Z.yaml, status=needs_decision, drafts=[pending], base=H1)
  GH-->>A: 200 OK (HEAD H1 → H2)

  Note over Owner,B: Owner opens JobsPage on Instance B (different machine)
  B->>GH: Conditional GET /git/ref (ETag) → HEAD H2 (owner-verified fast-forward)
  Owner->>B: Click "Publish" on staged draft #1 (requestId)
  B->>B: Reserve job_draft_publish_effects (ADR 0018)
  B->>GH: Create GitHub issue (neutralized title/body/labels)
  GH-->>B: Issue #142 URL
  B->>GH: commitArtifacts(runs/sched-20261210T0730Z.yaml, draft=published + issueUrl, base=H2)
  GH-->>B: 200 OK (HEAD H2 → H3)
```

---

## 6. Detailed Design

### 6.1 Artifact Branch Layout & YAML Schemas (`jobs/`)

All job state for a connected GitHub repository lives under `jobs/<job-id>/` on its `software-factory-artifacts-<ownerAlias>` branch:

```text
software-factory-artifacts-<ownerAlias>
├── manifest.json
├── attachments/
│   └── <uuid>.<ext>
└── jobs/
    └── <job-id>/                       # stable slug/ID matching ^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$
        ├── job.yaml                    # current definition, contract, metadata, status (<= 64 KiB)
        ├── versions/
        │   ├── v1.yaml                 # immutable version snapshot (<= 64 KiB)
        │   └── v2.yaml
        └── runs/
            ├── sched-20261210T0730Z.yaml        # deterministic scheduled slot run (<= 128 KiB)
            └── manual-20261210T101522Z-a1b2c3.yaml  # manual "Run now" execution (<= 128 KiB)
```

#### Schema 1: `jobs/<job-id>/job.yaml` (`schemaVersion: 1`)
```yaml
schemaVersion: 1
kind: software-factory-job
id: nightly-ci-triage
name: nightly-ci-triage
description: Cluster failed default-branch workflows from the past 24 hours and stage deduplicated draft issues.
status: active                  # active | paused | deleted
currentVersion: 2
createdAt: "2026-12-10T08:00:00.000Z"
updatedAt: "2026-12-10T09:15:00.000Z"
deletedAt: null                 # ISO UTC timestamp when status === 'deleted', else null
contract:
  cron: "30 7 * * 1-5"
  timezone: UTC                 # validated IANA timezone
  targetBranch: main
  model: claude-sonnet-4.5      # may be empty string "" when not yet bound to a model
  reasoningEffort: medium       # low | medium | high
  runtime: factory_managed      # byoc | factory_managed | github_managed
  skills: []                    # non-empty only when runtime === 'byoc'
  mcpServers: []                # non-empty only when runtime === 'byoc'
  outputPolicy: draft_issues    # report_only | draft_issues | draft_pr
```

- **Target repository identity** is implicit from the repository whose artifact branch hosts the file (`connectionId` / `repositoryId`), preventing cross-repo pointer confusion.
- **Stable `<job-id>`**: derived from the sanitized job slug (`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`), unique per connected repository.
- **Non-destructive deletion**: Deleting a job sets `status: deleted` and `deletedAt: <iso>` in `job.yaml` rather than rewriting history. Deleted jobs are omitted from active lists and skipped by the scheduler; creating a new job later with a previously deleted slug is rejected (`JOB_NAME_TAKEN`) or uses a distinct slug so historical run records under `jobs/<job-id>/runs/` are never overwritten or orphaned. *(Proposed call: keep deleted slugs tombstoned rather than reused so historical runs stay unambiguously tied to their original job.)*

#### Schema 2: `jobs/<job-id>/versions/v<N>.yaml` (`schemaVersion: 1`, immutable)
```yaml
schemaVersion: 1
kind: software-factory-job-version
jobId: nightly-ci-triage
version: 2
savedAt: "2026-12-10T09:15:00.000Z"
note: Tighten flake deduplication guardrail
contractSnapshot:
  cron: "30 7 * * 1-5"
  timezone: UTC
  targetBranch: main
  model: claude-sonnet-4.5
  reasoningEffort: medium
  runtime: factory_managed
  skills: []
  mcpServers: []
  outputPolicy: draft_issues
instructions: |
  # Nightly CI Failure Triage
  ...
```

- `versions/v<N>.yaml` is **write-once immutable**: once committed, a version file is never mutated; editing instructions always writes `v<N+1>.yaml` and updates `job.yaml` (`currentVersion: N+1`, `updatedAt`) in **one atomic Git commit**.
- Updating only the contract (`PATCH .../contract`) updates `job.yaml` alone without bumping the instruction version number (preserving the existing `JobsPage.svelte` UX where contract edits and instruction versions are separate save actions).

#### Schema 3: `jobs/<job-id>/runs/<run-key>.yaml` (`schemaVersion: 1`)
```yaml
schemaVersion: 1
kind: software-factory-job-run
jobId: nightly-ci-triage
runKey: sched-20261210T0730Z
runNumber: 4
trigger: schedule               # schedule | manual
scheduledSlot: "2026-12-10T07:30:00.000Z"   # ISO minute for schedule; null for manual
version: 2
claimedByInstanceId: inst-7f4c9a12
leaseExpiresAt: "2026-12-10T08:15:00.000Z"
startedAt: "2026-12-10T07:30:04.000Z"
finishedAt: "2026-12-10T07:31:22.000Z"
durationSec: 78
runtime: factory_managed
model: claude-sonnet-4.5
reasoningEffort: medium
outputPolicy: draft_issues
credits: 1.4                    # measured AI credits, or null if unmeasured
outcome: needs_decision         # running | succeeded | needs_decision | failed
summary: Found 2 distinct test failure clusters on main; staged 2 draft issues.
errorDetail: null
externalRef:                    # populated for github_managed runs (issue + assignCopilot -> draft PR)
  issueNumber: null
  issueUrl: null
  taskId: null
  taskUrl: null
  pullNumber: null
  pullUrl: null
inputSnapshot:                  # bounded, neutralized record of what the run was given (no secrets/raw logs)
  targetBranch: main
  instructionsDigest: "e3b0c442..."
  contextSummary: "12 open PRs, 18 open issues, 4 failed workflow runs in last 24h, 3 repo docs"
  contextDigest: "9b1a7c..."
output:                         # bounded, neutralized structured output (no raw transcripts)
  reportMarkdown: |
    ## Findings
    ...
  truncated: false
drafts:
  - id: draft-1
    kind: issue                 # issue | pr
    title: Fix flaky timeout in auth token refresh test
    summary: Fails intermittently on main since commit abc1234.
    body: |
      ## Summary
      ...
    labels: ["bug", "ci"]
    status: pending             # pending | published | discarded
    publishedAt: null
    publishedUrl: null
    publishedNumber: null
```

#### Strict YAML Parsing, Neutralization & Secret Guardrails
- Add exact-pinned `yaml` package to `package.json` (ADR 0024). Parse with `{ schema: 'core', maxAliasCount: 0, customTags: [] }` and enforce raw byte caps **before** parsing:
  - `job.yaml` and `versions/vN.yaml`: **64 KiB max** (`instructions` capped at 48 KiB).
  - `runs/<run-key>.yaml`: **128 KiB max** (`reportMarkdown` capped at 48 KiB; each draft `body` capped at 16 KiB; max 10 drafts per run).
- Validate every parsed YAML object against TypeBox schemas in `src/shared/jobs-schema.ts` with `additionalProperties: false`.
- **No secrets on branch:** Before serializing any YAML to commit, run a secret-pattern guard (rejecting GitHub tokens `ghp_`/`gho_`/`ghu_`/`ghs_`/`github_pat_`, PEM private key headers, Azure/JWT bearer tokens, and any literal value matching active vault token prefixes) and neutralize Markdown/text fields via `neutralizeGitHubText` (ADR 0023). If a Copilot session output accidentally echoes a forbidden secret pattern, redact that span before persisting and mark a warning in `summary`.

---

### 6.2 Multi-Instance Synchronization, Commit Signing & Owner-Verified Fast-Forward

To allow multiple Software Factory instances operated by the same owner across platforms (and direct owner edits in the GitHub Web UI) to share the same `software-factory-artifacts-<ownerAlias>` branch without breaking ADR 0023's drift protection:

1. **Host-scoped identity anchor:** Verify commit authorship against the connection's host-scoped numeric GitHub user ID (`connection.subject` from `identity.repositoryContext`, e.g., `"123456"` on `github.com` or the owner's tenant user ID on `*.ghe.com`)—NOT the `portal:github.com` subject—so `*.ghe.com` repositories verify cleanly against their own host identity.
2. **Signed CAS writes via GraphQL `createCommitOnBranch`:** Because Factory stores user-to-server (`ghu_`) tokens in `delegated_grants`, GitHub's REST `POST /git/commits` leaves commits **unsigned** (`verified: false`). Therefore:
   - **Initial orphan branch creation (`init_branch`, `parents: []`)** continues using REST Git Data API (`POST /git/blobs` → `/git/trees` → `/git/commits` → `/git/refs`) because `createCommitOnBranch` operates on an existing branch.
   - **All updates to an existing artifact branch (`putArtifact` and `commitArtifacts`)** switch to GitHub GraphQL `createCommitOnBranch` (reusing `src/server/runs/github/rest.ts`'s `graphql()` helper) with `expectedHeadOid: lastFactoryCommitSha` and `fileChanges: { additions: [{ path, contents: base64 }] }`. This both **automatically signs commits (`commit.verification.verified === true`) for `ghu_` tokens** and enforces single-call atomic compare-and-swap!
   - Direct edits made by the owner in the GitHub Web UI produce the exact same `verified === true` + `author.id === connection.subject`, so schema-valid owner Web UI edits auto-sync seamlessly alongside Factory instance commits.
3. **Owner-verified fast-forward algorithm** (inside `inspectBranch` in `src/server/repositories/artifact-github.ts`):
   When `remoteHeadSha !== record.lastFactoryCommitSha`:
   - Fetch `GET /repos/{owner}/{repo}/compare/{lastFactoryCommitSha}...{remoteHeadSha}`.
   - Verify `status === 'ahead'` (strictly fast-forward; if `diverged` or `behind`, mark `drifted` / `EXTERNAL_COMMITS_DETECTED`).
   - Enforce bounded inspection: `ahead_by <= 50` AND `files.length < 300` (if exceeded/truncated, mark `drifted` / `EXTERNAL_COMMITS_DETECTED` so the owner explicitly reviews).
   - For **every** commit in the ahead list:
     1. Linear history: `parents.length === 1` (no merge commits).
     2. Verified owner authorship: `commit.verification?.verified === true` AND `String(author?.id) === connection.subject`.
   - At `remoteHeadSha` and across every entry in `compare.files`:
     3. Verify `manifest.json` is unmodified and valid for `{ ownerAlias, provider: 'github', repositoryId }` and `verifySafeTreeAt` passes (only `manifest.json`, `attachments/`, `jobs/`, `workers/` at root).
     4. Enforce namespace immutability & coexistence rules on every changed path in `compare.files`:
        - `attachments/*`: **add-only** (`status === 'added'`) so screenshot uploads from Instance B coexist with scheduled jobs on Instance A without tripping drift; any modification, rename, or deletion trips drift.
        - `jobs/<job-id>/job.yaml` and `jobs/<job-id>/runs/<run-key>.yaml`: `added` or `modified` only (no deletions/renames); fetch blob at `remoteHeadSha` and verify strict byte cap + TypeBox YAML schema.
        - `jobs/<job-id>/versions/v<N>.yaml`: **add-only** (`status === 'added'`) enforcing write-once immutability; fetch blob and verify strict byte cap + TypeBox YAML schema.
        - `manifest.json`, `workers/*`, any file deletion/rename, or any unrecognized path: **trip drift**.
   - **If all 4 checks pass:** advance `artifact_branches.last_factory_commit_sha = remoteHeadSha` and `observed_head_sha = remoteHeadSha`, keeping `state = 'ready'`, and trigger the `jobs` cache projector to ingest the new blobs.
   - **If ANY check fails:** do **not** advance `last_factory_commit_sha`. Mark `artifact_branches` as `state = 'drifted'` (`EXTERNAL_COMMITS_DETECTED` if `manifest.json` and root tree are valid, or `FOREIGN_BRANCH_CONTENT` if manifest/tree/YAML schema is invalid), pausing all writes and scheduled job executions on that repository until the owner explicitly reviews the diff and resolves it.
4. **Initial branch adoption & `acknowledgeDrift` validation (fail-closed):**
   - When a second Factory instance first connects a repository whose artifact branch already exists (`lastFactoryCommitSha === null` in `ensureBranch`), validate `manifest.json`, safe tree, orphan ancestry, AND every existing file under `jobs/` against the strict byte-cap + YAML schema validator. If any `jobs/` file is invalid or malformed, mark `drifted` (`FOREIGN_BRANCH_CONTENT`) and refuse adoption until fixed.
   - When a branch is `drifted` (`EXTERNAL_COMMITS_DETECTED`), expose a read-only `GET /api/connections/:id/artifacts/branch/drift` endpoint returning bounded diffs of changed `jobs/` files plus any YAML validation errors between `lastFactoryCommitSha` and `observedHeadSha`. `POST .../acknowledge-drift` re-validates all `jobs/` files at `observedHeadSha` and fails closed (`422 JOB_INVALID_YAML`) if any `jobs/` YAML is invalid, ensuring corrupted or unreviewed prompts never enter the scheduler.
5. **CAS retry on benign instance races:** When Instance A calls `commitArtifacts` and GraphQL `createCommitOnBranch` rejects `expectedHeadOid` (stale head) because Instance B just pushed an owner-verified commit seconds earlier:
   - Run `inspectBranch` (owner-verified fast-forward).
   - If the branch stayed `ready` (proving the competing commit was an owner-verified commit, NOT collaborator drift):
     - For **slot claims** (`sched-<slot>`): re-read the tree; if the slot file now exists, return `{ claimed: false, existingRun }` immediately (cleanly yielding to the winner!).
     - For **non-conflicting updates** (e.g., finishing a run on Job 1 while Instance B edited Job 2, or updating different files): retry the CAS commit once against the new `last_factory_commit_sha`.
     - For **conflicting edits to the same `job.yaml`** (stale `expectedUpdatedAt` from the browser): return `409 JOB_CHANGED` so the UI refreshes and never silently clobbers the other instance's edit.

---

### 6.3 ArtifactStore Port Extensions (`src/server/repositories/artifact-github.ts`)

Extend `ArtifactGitHubService` (behind the repository module's `ArtifactStore` boundary) with four generalized primitives alongside the existing `putArtifact` / `readArtifactBlob`:

```ts
export interface ArtifactTreeEntry {
  path: string;
  sha: string;
  size: number;
}

export interface CommitArtifactFile {
  repositoryPath: string;
  displayName: string;
  mimeType: string;
  bytes: Buffer;
}

export interface CommitArtifactsInput {
  scopeId: string;
  namespace: ArtifactNamespace;
  requestId: string;
  primaryPath: string;             // recorded in artifact_effects (e.g., jobs/<id>/job.yaml or runs/<key>.yaml)
  files: readonly CommitArtifactFile[];
  commitMessage: string;
  expectedBaseSha?: string | null; // optional optimistic concurrency guard for caller-level conflict checks
}
```

New methods on `ArtifactGitHubService`:
1. `listNamespaceTree(requester, connectionId, namespace, commitSha?)`: calls `GET /git/trees/{commitSha}?recursive=1` (bounded, rejects `truncated: true` by falling back to subtree walk of `jobs/`), returning `{ commitSha, entries: ArtifactTreeEntry[] }` strictly filtered to `namespace/`.
2. `readBlobBySha(requester, connectionId, blobSha, maxBytes)`: fetches and verifies `GET /git/blobs/{blobSha}` using `decodeVerifiedBlob` (verifying git-blob SHA-1 integrity and byte cap).
3. `commitArtifacts(requester, connectionId, input)`: serialized per `(host, repositoryId)` lock. Reserves an `artifact_effects` row (`operation = 'put_artifact'`, `namespace = input.namespace`, `repositoryPath = input.primaryPath`, `contentDigest = sha256(primaryFile.bytes)`), executes a single atomic GraphQL `createCommitOnBranch` mutation with `expectedHeadOid: lastFactoryCommitSha` and all `files` as base64 `additions` (which signs the commit for `ghu_` tokens and enforces CAS in one request), verifies **every** written file's blob SHA at the new `commitSha`, confirms `artifact_effects`, and advances `artifact_branches.last_factory_commit_sha`. (Existing `putArtifact` uses the same GraphQL `createCommitOnBranch` write path so attachment uploads from Instance B are also GitHub-signed and auto-sync cleanly across instances.)
4. `syncBranch(requester, connectionId, options?: { validateJobFile?: (path: string, bytes: Buffer) => boolean })`: invokes `inspectBranch` with owner-verified fast-forward enabled using `connection.subject` and the coexistence/immutability rules in §6.2.
5. `getDriftDiff(requester, connectionId, options?: { validateJobFile?: (path: string, bytes: Buffer) => string | null })`: read-only inspection returning the bounded list of changed `jobs/` files, line diffs, and any YAML validation errors between `lastFactoryCommitSha` and `observedHeadSha` for the portal drift-review panel.

*(Note: `artifact_effects` requires NO schema change—`primaryPath` is always a `jobs/*` path whose `blob_sha` and `commit_sha` satisfy every existing SQLite `CHECK` constraint.)*

---

### 6.4 SQLite Read-Through Cache & Local Tables (`src/server/jobs/`)

One new forward-only timestamped migration `src/server/persistence/YYYYMMDDHHMMSS-jobs-store.sql` (updating `migrations.ts`, schema version tests, and `.containerignore`), owned exclusively by `src/server/jobs/` (ADR 0021):

- **`job_instance_meta`** (1 row):
  - `id INTEGER PRIMARY KEY CHECK (id = 1)`
  - `instance_id TEXT NOT NULL` (generated once per `factory.sqlite` data directory, e.g., `inst-<8-hex>`, used as `claimedByInstanceId` in run claims)
  - `created_at INTEGER NOT NULL`
- **`job_branch_sync`** (1 row per `connection_id`):
  - `connection_id TEXT PRIMARY KEY REFERENCES repo_connections(id)`
  - `user_id TEXT NOT NULL REFERENCES users(id)`
  - `synced_head_sha TEXT` (40–64 hex)
  - `last_synced_at INTEGER`
  - `sync_error_code TEXT`
- **`job_records`** (cached projection of `jobs/<job-id>/job.yaml`):
  - `connection_id TEXT NOT NULL REFERENCES repo_connections(id)`
  - `user_id TEXT NOT NULL REFERENCES users(id)`
  - `job_id TEXT NOT NULL`
  - `blob_sha TEXT NOT NULL` (allows skipping unchanged blobs on sync!)
  - `name TEXT NOT NULL`, `description TEXT NOT NULL`
  - `status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'deleted'))`
  - `current_version INTEGER NOT NULL CHECK (current_version >= 1)`
  - `cron TEXT NOT NULL`, `timezone TEXT NOT NULL`, `target_branch TEXT NOT NULL`
  - `model TEXT NOT NULL`, `reasoning_effort TEXT NOT NULL`, `runtime TEXT NOT NULL`
  - `skills_json TEXT NOT NULL`, `mcp_servers_json TEXT NOT NULL`, `output_policy TEXT NOT NULL`
  - `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`, `deleted_at TEXT`
  - `PRIMARY KEY (connection_id, job_id)`
- **`job_versions`** (cached projection of `jobs/<job-id>/versions/v<N>.yaml`):
  - `connection_id TEXT NOT NULL`, `job_id TEXT NOT NULL`, `version INTEGER NOT NULL`
  - `blob_sha TEXT NOT NULL`, `saved_at TEXT NOT NULL`, `note TEXT NOT NULL`
  - `contract_json TEXT NOT NULL`, `instructions TEXT NOT NULL`
  - `PRIMARY KEY (connection_id, job_id, version)`
- **`job_runs`** (cached projection of `jobs/<job-id>/runs/<run-key>.yaml` + local runtime tracking):
  - `connection_id TEXT NOT NULL`, `job_id TEXT NOT NULL`, `run_key TEXT NOT NULL`
  - `blob_sha TEXT NOT NULL`, `run_number INTEGER NOT NULL`
  - `trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual'))`
  - `scheduled_slot TEXT`
  - `version INTEGER NOT NULL`
  - `claimed_by_instance_id TEXT NOT NULL`
  - `lease_expires_at TEXT NOT NULL`
  - `started_at TEXT NOT NULL`, `finished_at TEXT`, `duration_sec INTEGER NOT NULL DEFAULT 0`
  - `runtime TEXT NOT NULL`, `model TEXT NOT NULL`, `reasoning_effort TEXT NOT NULL`, `output_policy TEXT NOT NULL`
  - `credits REAL`, `outcome TEXT NOT NULL CHECK (outcome IN ('running', 'succeeded', 'needs_decision', 'failed'))`
  - `summary TEXT NOT NULL`, `error_detail TEXT`
  - `external_ref_json TEXT`, `input_snapshot_json TEXT`, `output_json TEXT`, `drafts_json TEXT NOT NULL`
  - `PRIMARY KEY (connection_id, job_id, run_key)`
  - Index `job_runs_active ON job_runs(outcome) WHERE outcome = 'running'`
- **`job_draft_publish_effects`** (ADR 0018 effect ledger for owner-triggered draft issue publishing):
  - `id TEXT PRIMARY KEY`
  - `user_id TEXT NOT NULL REFERENCES users(id)`
  - `connection_id TEXT NOT NULL REFERENCES repo_connections(id)`
  - `job_id TEXT NOT NULL`, `run_key TEXT NOT NULL`, `draft_id TEXT NOT NULL`
  - `request_id TEXT NOT NULL`
  - `request_hash TEXT NOT NULL`
  - `state TEXT NOT NULL CHECK (state IN ('in_flight', 'confirmed', 'uncertain', 'failed'))`
  - `issue_number INTEGER`, `issue_url TEXT`, `problem_code TEXT`
  - `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
  - `UNIQUE (user_id, request_id)`
  - `UNIQUE (connection_id, job_id, run_key, draft_id)` (prevents double-publishing the same staged draft even with a different `requestId`!)

**Incremental blob sync:** On sync, compare `listNamespaceTree('jobs')` entries against cached `blob_sha` values in `job_records`, `job_versions`, and `job_runs`. Only fetch blobs whose `sha` changed or is new, and prune cached rows whose paths disappeared from the tree. Syncing an unchanged repository costs 1 conditional ETag request (`304 Not Modified`); syncing a repository after 1 new run costs only 1 tree read + 1 blob read!

---

### 6.5 Cron Scheduling & Multi-Instance Git-CAS Slot Claims

1. **Shared IANA-timezone cron module (`src/shared/jobs-cron.ts`):**
   - Replaces the UTC-only `nextScheduledRuns` in `src/web/jobs/jobs-model.ts` so server and UI compute identical next-fire times and due slots.
   - Uses Node 24's built-in `Intl.DateTimeFormat('en-US', { timeZone, year, month, day, hour, minute, weekday, hourCycle: 'h23' })` to map UTC instants to local wall-clock `(minute, hour, dom, month, dow)` in the job's configured IANA timezone, handling DST transitions accurately.
   - Exposes `validateTimezone(tz)`, `parseCron(expr)`, `describeCron(expr)`, `nextScheduledRuns(expr, tz, from, count)`, and `dueSlotsInWindow(expr, tz, windowStartMs, nowMs)`.
2. **Scheduler tick loop (wired into `createConfiguredPortal` in `src/server/identity/portal.ts` alongside the existing background timer):**
   - Runs every **30 seconds** (non-overlapping async tick, cancelled and drained cleanly in `close()`).
   - Step 1: For each active GitHub connection owned by the instance owner whose artifact branch is `ready` (or `pending`), run `syncConnectionJobs` (ETag-guarded).
   - Step 2: Poll any in-flight `github_managed` job runs claimed by **this** instance (or any `running` run whose `leaseExpiresAt` has passed, so another instance can reconcile or mark an abandoned crashed run `failed`!).
   - Step 3: For each `active` job whose branch is `ready`:
     - Skip if `runtime === 'byoc'` (no BYOC server gateway yet — do not commit spurious failed runs every schedule tick).
     - Skip if `job_runs` already has a non-expired `outcome === 'running'` run for this job (max 1 concurrent execution per job).
     - Compute `dueSlotsInWindow(job.cron, job.timezone, now - 10 * 60_000, now)` (bounded **10-minute catch-up window** so waking a sleeping laptop never fires days of backlogged runs; pick only the most recent unclaimed slot in the window).
     - Build deterministic `runKey = 'sched-' + formatUtcSlot(slot)` (e.g. `sched-20261210T0730Z`). If `job_runs` already has `runKey`, skip.
     - Compute `runNumber = maxExistingRunNumber + 1`.
     - **Claim via Git CAS:** Commit `jobs/<job-id>/runs/<runKey>.yaml` with `outcome: running`, `claimedByInstanceId`, `leaseExpiresAt: now + 45 min`.
       - If GitHub accepts the CAS commit: this instance owns the run → launch execution asynchronously (bounded concurrency: max 2 concurrent local `factory_managed` job runs per instance, separate from interactive drafting sessions).
       - If GitHub returns `422` and owner-verified fast-forward reveals `<runKey>.yaml` already exists: another instance won the slot → skip cleanly!
3. **Manual execution ("Run now"):**
   - Rejects with `409 JOB_RUN_ALREADY_ACTIVE` if a non-expired `running` run exists for this job.
   - Rejects with `409 CAPABILITY_UNAVAILABLE` if the job's runtime or output policy precondition is unmet (`byoc` without runner, `factory_managed` with `draft_pr`, missing Copilot grant, or artifact branch not `ready`).
   - Uses `runKey = 'manual-' + formatUtcSec(now) + '-' + randomHex(6)`, claims via Git CAS with `trigger: 'manual'`, `scheduledSlot: null`, and returns `202 Accepted` with the newly created `JobExecution` immediately so the UI shows the live running tile while execution proceeds in the background.
4. **Startup crash recovery & stale lease expiration:**
   - On server startup (`recoverInterrupted`), any `job_runs` row with `outcome === 'running'` and `claimed_by_instance_id === thisInstanceId` whose runtime is `factory_managed` (in-process SDK session died with the process) is immediately transitioned on the branch to `outcome: 'failed'` (`errorDetail: 'Factory server restarted while job was running.'`). `github_managed` runs whose `externalRef.issueNumber` exists (or whose marker issue is found on GitHub) resume tracking on GitHub!
   - If another instance crashed and never came back, once `now > Date.parse(leaseExpiresAt)` (45 minutes), any online instance reconciles the run: if `github_managed` with an `issueNumber`/`taskId`, poll GitHub to record its true terminal state; otherwise transition it via CAS commit to `outcome: 'failed'` (`errorDetail: 'Execution lease expired before completion.'`).

---

### 6.6 Live Execution Across the Three Runtimes

A single `JobRuntimeExecutor` interface dispatches by runtime capabilities (never falling back between runtimes, per ADR 0010):

#### 1. `factory_managed` (In-process Copilot SDK)
- **Preconditions:** Valid owner `github.com` Copilot grant (`copilot` purpose) + valid GitHub repository read token (works on both `github.com` and `*.ghe.com` repositories, matching `draftIssue` in `src/server/identity/portal.ts`) + `outputPolicy !== 'draft_pr'` (if `outputPolicy === 'draft_pr'`, fail closed with `CAPABILITY_UNAVAILABLE` because local SDK sessions currently run tool-less without a writable git workspace; owner should switch to `github_managed` or wait for `byoc`).
- **Context assembly (read-only GitHub REST, bounded & fenced):**
  Fetch a deterministic bounded snapshot of `targetBranch` via GitHub REST:
  - Repository metadata & default/target branch HEAD commit SHA
  - Up to 20 most recent open pull requests (number, title, author, draft, updatedAt, labels)
  - Up to 20 most recent open issues (number, title, updatedAt, labels)
  - Up to 15 most recent failed workflow runs on `targetBranch` in the last 7 days (name, conclusion, headSha, createdAt, htmlUrl)
  - Up to 15 recent commits on `targetBranch` (short SHA, first line of message, date)
  - Key repository docs selected via existing `src/server/repositories/documentation-selection.ts` (capped at 16 KiB total)
  - Wrap all repository context in `fenceUntrusted('repository-snapshot', ...)` and the job's versioned instructions in an explicit system/user instruction frame.
- **Session execution:**
  - Use `withCopilotRuntime` + `createSession({ availableTools: [], model: job.model || undefined, reasoningEffort: job.reasoningEffort, onPermissionRequest: deny })` with a 5-minute execution timeout.
  - Instruct Copilot to reply with a single JSON code block matching a strict TypeBox response schema:
    ```ts
    {
      summary: string;           // <= 500 chars
      reportMarkdown: string;    // <= 48 KiB
      drafts: Array<{            // must be empty for report_only; max 10 for draft_issues
        title: string;           // <= 200 chars
        summary: string;         // <= 400 chars
        body: string;            // <= 16 KiB
        labels: string[];        // max 5, filtered to valid repo labels
      }>;
    }
    ```
  - Attempt 1 repair turn if JSON formatting fails (mirroring `work-item-draft.ts`).
  - Read SDK usage/credits if reported (`readCopilotUsage`), else `credits: null`.
  - Neutralize `summary`, `reportMarkdown`, and each draft's `title`/`summary`/`body` via `neutralizeGitHubText` and run the secret-redaction guard.
  - If `outputPolicy === 'report_only'`, ignore/empty `drafts` and set `outcome = 'succeeded'`.
  - If `outputPolicy === 'draft_issues'`, assign IDs `draft-1..N` with `status: 'pending'` and set `outcome = drafts.length > 0 ? 'needs_decision' : 'succeeded'`.
  - Commit the finalized `jobs/<job-id>/runs/<runKey>.yaml` via `commitArtifacts`.

#### 2. `github_managed` (Tracking Issue + `assignCopilot`, `draft_pr` only)
- **Preconditions:** Connected `github.com` repository (not `*.ghe.com`, not a fork, not managed-user repo), `outputPolicy === 'draft_pr'` (rejects `report_only` and `draft_issues` with `CAPABILITY_UNAVAILABLE`, since GitHub's cloud agent opens a draft PR rather than returning structured report JSON or staged draft issues), valid owner Copilot + repo grants, and Copilot present in `suggestedActors` (reusing `src/server/runs/capabilities.ts` / `github-port.ts` checks).
- **Launch & crash reconciliation (ADR 0012 & ADR 0018):**
  1. Reserve a local idempotent launch effect (keyed by `(connectionId, jobId, runKey)`) before touching GitHub.
  2. Create a tracking issue on the target repository via the connector with title `[Scheduled Job] <job.name> (<runKey>)`, neutralized job description + instructions summary, and a hidden reconciliation marker `<!-- software-factory:job-run:<jobId>:<runKey> -->` (on crash/retry, search open/recent issues for the marker before creating a second issue).
  3. Assign Copilot to that tracking issue via the existing `github-port.ts` `assignCopilot(issueNumber, { baseBranch: job.targetBranch, instructions: neutralizedJobInstructions, model: job.model || undefined })` mutation (zero preview APIs; reuses the exact proven ADR 0012 launch path).
  4. Record `externalRef: { issueNumber, issueUrl, taskId: null, taskUrl: null, pullNumber: null, pullUrl: null }` in `runs/<runKey>.yaml` immediately via `commitArtifacts` so any Factory instance can track it.
- **Track & complete:** On subsequent 30-second scheduler ticks, locate the linked agent task via `createAgentTasks(...).tasksSince(ownerSubject, startedAt)` and the linked draft PR closing `issueNumber` (via `github-port.ts` closing-PR query). Once the agent task reaches a terminal state (`completed`, `failed`, `timed_out`, `cancelled`), extract `usage.aiCredits` and the draft PR URL/number, and commit the final `runs/<runKey>.yaml` with `outcome` (`succeeded` or `failed`), `credits`, `summary`, and `externalRef: { issueNumber, issueUrl, taskId, taskUrl, pullNumber, pullUrl }`.

#### 3. `byoc` (BYOC Runner)
- **Preconditions:** Requires a live BYOC runner gateway (not yet implemented in `src/server/`).
- **Behavior:** Full job CRUD, YAML persistence, versioning, and `skills[]` / `mcpServers[]` loadout storage work normally on the artifact branch. Manual "Run now" returns `409 CAPABILITY_UNAVAILABLE` with clear guidance that no BYOC runner is connected; cron ticks skip `byoc` jobs without writing failed runs.

---

### 6.7 Staged Draft Issue Publication (Owner-Gated)

When a `factory_managed` job with `outputPolicy: 'draft_issues'` stages pending drafts in `runs/<runKey>.yaml`:
1. On **any** Software Factory instance, the owner clicks **Publish** (`POST /api/connections/:id/jobs/:jobId/runs/:runKey/drafts/:draftId/publish` with `{ requestId }`).
2. The `jobs` module reserves a row in `job_draft_publish_effects` (`UNIQUE (user_id, request_id)` and `UNIQUE (connection_id, job_id, run_key, draft_id)`).
3. Verifies the draft is still `pending` on the synced branch, runs `neutralizeGitHubText` on title & body, and calls the repository connector's existing issue creation port (`createIssue`).
4. Confirms `job_draft_publish_effects` with `{ issueNumber, issueUrl }`.
5. Commits the updated `jobs/<job-id>/runs/<runKey>.yaml` setting that draft's `status: 'published'`, `publishedAt`, `publishedUrl`, `publishedNumber`, and flipping `outcome` from `needs_decision` to `succeeded` if no `pending` drafts remain.
6. Clicking **Discard** (`POST .../drafts/:draftId/discard` with `{ requestId }`) commits `status: 'discarded'` to `runs/<runKey>.yaml` and flips `outcome` to `succeeded` if no `pending` drafts remain.

---

### 6.8 HTTP API Contract & TypeBox Schemas

All routes require an authenticated owner session, CSRF verification on mutations, and `Cache-Control: no-store`. Wire schemas live in `src/shared/api/schemas.ts`; routes live in a dedicated `src/server/http/job-routes.ts` mounted by `build-app.ts` (mirroring `capability-routes.ts`).

| Method & Path | Purpose | Key Input / Output |
|---|---|---|
| `GET /api/jobs` | List all non-deleted jobs across all connected repos (with versions, recent executions, and per-connection artifact branch status). | Returns `{ items: JobDto[], repositories: JobRepositoryStatus[] }` |
| `POST /api/jobs/sync` | Force-sync `jobs/` from GitHub across all (or one `connectionId`) connected repositories using owner-verified fast-forward. | Body `{ connectionId?: string }` → returns `{ items, repositories, syncedCount }` |
| `POST /api/connections/:id/jobs` | Create a new job (writes `job.yaml` + `versions/v1.yaml` in one atomic commit). | Body `{ requestId, name, description, contract, instructions, versionNote? }` → `201` `JobDto` |
| `PATCH /api/connections/:id/jobs/:jobId/contract` | Update job execution contract (writes `job.yaml` with optimistic concurrency `expectedUpdatedAt`). | Body `{ requestId, expectedUpdatedAt, contract }` → `200` `JobDto` |
| `POST /api/connections/:id/jobs/:jobId/versions` | Save a new instruction version (writes `versions/vN.yaml` + updates `job.yaml` atomically). | Body `{ requestId, expectedVersion, note, instructions }` → `201` `JobDto` |
| `POST /api/connections/:id/jobs/:jobId/status` | Pause or resume a job (updates `status` in `job.yaml`). | Body `{ requestId, expectedUpdatedAt, status: 'active' \| 'paused' }` → `200` `JobDto` |
| `DELETE /api/connections/:id/jobs/:jobId` | Tombstone-delete a job (sets `status: 'deleted'`, `deletedAt` in `job.yaml`). | Body `{ requestId, expectedUpdatedAt }` → `200` `{ deleted: true }` |
| `POST /api/connections/:id/jobs/:jobId/run` | Trigger an immediate manual execution ("Run now"). | Body `{ requestId }` → `202` `JobExecutionDto` |
| `POST /api/connections/:id/jobs/:jobId/runs/:runKey/drafts/:draftId/publish` | Publish a staged draft issue to GitHub and update the run YAML. | Body `{ requestId }` → `200` `JobDto` |
| `POST /api/connections/:id/jobs/:jobId/runs/:runKey/drafts/:draftId/discard` | Discard a staged draft and update the run YAML. | Body `{ requestId }` → `200` `JobDto` |
| `GET /api/connections/:id/artifacts/branch/drift` | Read bounded diffs & YAML validation results for changed `jobs/` files on a drifted branch before acknowledging drift. | Returns `{ baseSha, headSha, files: DriftDiffFile[], valid: boolean }` |

**New problem codes in `src/server/http/problems.ts`:**
- `JOB_NAME_TAKEN` (`409`), `JOB_CHANGED` (`409`), `JOB_RUN_ALREADY_ACTIVE` (`409`), `JOB_INVALID_YAML` (`422`), `JOB_DRAFT_ALREADY_RESOLVED` (`409`).
- Reuses existing `ARTIFACT_BRANCH_DRIFTED` (`409`), `ARTIFACT_BRANCH_NEEDS_RECOVERY` (`409`), `CAPABILITY_UNAVAILABLE` (`409`), `REQUEST_ID_REUSED` (`409`), `NOT_FOUND` (`404`).

---

### 6.9 Portal UI Wiring (`src/web/jobs/`)

Preserve the approved Production Proof visual design (`.impeccable/surfaces/src-web-jobs-jobspage-svelte.md` and `DESIGN.md`) while replacing `localStorage` with live backend persistence:

- **Remove `localStorage` persistence:** Delete `loadJobsState`, `saveJobsState`, and `JOBS_STORAGE_KEY` from `src/web/jobs/jobs-model.ts`. Introduce `src/web/jobs/jobs-client.ts` calling the `/api/jobs` and `/api/connections/:id/jobs/...` endpoints with CSRF headers and UUID `requestId`s.
- **Strictly one target repository per job:**
  - Remove `FACTORY_WIDE_REPO`. Every job stores `{ connectionId, targetRepo }` (where `targetRepo` is the display name like `owner/repo`).
  - Update the `Daily PR & Review Digest` starter template (and blank job form) to target the selected connected repository.
  - Because `targetRepo` is anchored to a repository's artifact branch, changing a job's target repository after creation is read-only in the contract editor (the job belongs to its repository's branch; the owner can inspect the repository name and branch status badge inline).
- **Artifact branch awareness & multi-instance sync controls:**
  - Add a compact **Sync** button in `JobsPage`'s `PageHeader` actions next to `+ New job` to pull remote changes from other Factory instances immediately.
  - If a connected repository's artifact branch is `drifted`, `unavailable`, or `needs_recovery`, show a clear inline status banner with **Initialize** / **Recheck** actions, and for `drifted` (`EXTERNAL_COMMITS_DETECTED`) open an inline drift-diff review panel (`GET /api/connections/:id/artifacts/branch/drift`) showing changed `jobs/` files and YAML validation status before enabling **Acknowledge drift**.
  - If no connected GitHub repository has a `ready` artifact branch yet, guide the owner to connect a repository or initialize its artifact branch before creating a job.
- **Enable live execution & run inspection:**
  - Enable the **"Run now"** button in the inspector header (disabled only while a run is actively `running` or the job's branch isn't `ready`, with inline feedback if `CAPABILITY_UNAVAILABLE` is returned for `byoc` or `factory_managed` + `draft_pr`).
  - Poll `GET /api/jobs` every 5 seconds while any displayed job has a `running` execution so run progress, completion, credits, and staged drafts appear automatically.
  - In the `Run Output` tab, render the run's neutralized `output.reportMarkdown`, `inputSnapshot.contextSummary`, external PR/task links (for `github_managed`), and live **Publish** / **Discard** buttons (showing the published GitHub issue link once published).

---

### 6.10 Documentation, Packaging & Verification Requirements

- **Glossary (`GLOSSARY.md`):** Add *scheduled job*, *job contract*, *slot claim*, and *owner-verified fast-forward*.
- **ADR & Architecture Docs:**
  - Add proposed ADR `docs/adr/0027-scheduled-jobs-on-the-artifact-branch.md` and update `docs/adr/README.md`.
  - Add a cross-reference amendment note in `docs/superpowers/specs/2026-12-09-artifact-branch-storage-design.md` for owner-verified multi-instance fast-forward and `jobs/<job-id>/...`.
  - Update `docs/architecture/README.md`, `docs/architecture/data-model.md`, `docs/architecture/threat-model.md`, and Mermaid diagrams (`c3a-factory-server-components.md`, `t1-trust-boundaries-and-data-flows.md`).
- **Container allowlist:** Add every new file and directory (`src/shared/jobs-*.ts`, `src/server/jobs/`, `src/server/http/job-routes.ts`, new migration SQL, `src/web/jobs/jobs-client.ts`) to `.containerignore`.
- **Verification gates (on pinned Node 24.22.3):**
  - `npm run check` (`tsc` + `svelte-check` clean)
  - `npm run coverage` (95% lines/statements/branches/functions for both server and Svelte UI)
  - Playwright E2E tests covering create → edit contract → save v2 + diff → sync across simulated second instance → Run now → publish staged draft → drift fail-closed behavior.

---

## 7. Decisions Made vs. Left to the Builder

### Settled by the Owner
- **End-to-end scope:** Git artifact-branch persistence + multi-instance sync + live execution ("Run now" and cron scheduling) in one cohesive design.
- **Full branch persistence:** Store job YAML definitions, versioned instructions, job metadata/status, and execution history (run statuses, inputs/outputs, credits, staged drafts) on `software-factory-artifacts-<ownerAlias>`.
- **Multi-instance sync & drift policy:** Auto-sync commits verified as authored by the owner's authenticated GitHub account (including both Factory commits and schema-valid owner edits in the GitHub Web UI) that pass safe-tree, immutability, and YAML schema checks; block third-party/collaborator, unsigned, or malformed commits as drift until owner review.
- **Strictly one target repository per job:** Remove `Factory-wide (all repositories)` jobs; every job lives on its single target repository's artifact branch, aggregated on the Jobs page.
- **Architecture:** Approach 1 — Per-Job Folder Layout (`jobs/<job-id>/{job.yaml, versions/vN.yaml, runs/<run-key>.yaml}`) + Git-CAS cron slot claims + local SQLite read-through cache.
- **`github_managed` job launch path:** Create a tracking issue with a hidden reconciliation marker and call existing `assignCopilot` (`draft_pr` output policy only, `github.com` only), reusing the proven ADR 0012 flow with zero preview APIs.

### Proposed Calls in This Design (Please Check While Reading)
1. **GraphQL `createCommitOnBranch` for existing-branch writes:** Switches existing-branch updates (`putArtifact` and `commitArtifacts`) from 4-call REST Git Data API to GraphQL `createCommitOnBranch` with `expectedHeadOid` CAS so `ghu_` user-to-server tokens produce GitHub-verified signed commits (`verified === true`) while REST remains only for initial orphan branch creation (`parents: []`).
2. **Drift-diff review & fail-closed adoption:** Adds `GET /api/connections/:id/artifacts/branch/drift` + an inline diff-review panel before `acknowledgeDrift`, and validates all `jobs/` YAML files fail-closed on both `acknowledgeDrift` and initial adoption of an existing artifact branch.
3. **Coexistence with `attachments/` & immutability rules:** Owner-verified fast-forward accepts append-only `attachments/*` additions (so multi-instance screenshot uploads never break job sync) and add-only `versions/vN.yaml`, while tripping drift on any mutation/deletion of `manifest.json`, `attachments/*`, or `versions/vN.yaml`, any deletion under `jobs/*`, or truncated compares (`> 50` commits / `>= 300` files).
4. **Host-scoped identity & `*.ghe.com` execution boundary:** Fast-forward checks `author.id === connection.subject` (working across `github.com` and `*.ghe.com`); `factory_managed` runs on both `github.com` and `*.ghe.com` (matching `draftIssue`), while `github_managed` is `github.com`-only (`CAPABILITY_UNAVAILABLE` on `*.ghe.com`).
5. **No raw transcripts or secrets on the branch:** Keep secrets, tokens, and raw SDK transcripts off Git; persist neutralized, size-capped structured `inputSnapshot`, `output.reportMarkdown`, and `drafts[]` (with a secret-pattern redaction guard).
6. **Tombstone deletion without history rewrite:** Deleting a job writes `status: deleted` + `deletedAt` in `job.yaml` and keeps the slug retired rather than rewriting Git history or clobbering past runs.
7. **10-minute cron catch-up window & 45-minute execution lease:** Prevents missed-run storms when a machine wakes after being offline, and lets any online instance recover a crashed instance's stuck `running` run after 45 minutes.
8. **Runtime × Output Policy matrix:** `factory_managed` supports `report_only` and `draft_issues` (rejects `draft_pr`); `github_managed` supports `draft_pr` only (rejects `report_only` and `draft_issues`); `byoc` persists all definitions/loadouts and returns `NO_RUNNER` until the BYOC server gateway lands.
9. **Immutable `targetRepo` after creation:** Because each job's folder lives on its target repository's artifact branch, the target repository is chosen at creation and read-only afterward (while `targetBranch` remains editable).
10. **Exact-pinned `yaml` package:** Add `yaml` with strict YAML 1.2 core schema, zero alias expansion, and upfront byte limits.

### Left to the Builder
- Exact file decomposition inside `src/server/jobs/` (e.g., `store.ts`, `sync.ts`, `scheduler.ts`, `executor.ts`, `factory-managed.ts`, `github-managed.ts`, `yaml.ts`, `module.ts`).
- Exact commit message phrasing for `job.yaml`, `versions/vN.yaml`, and `runs/<run-key>.yaml` commits (must contain zero secrets/tokens).
- Exact UI polish for loading spinners, empty/no-ready-branch states, and run output Markdown rendering (using the existing `marked` + `dompurify` pipeline already in `package.json`).
- Exact pagination/retention window of `job_runs` returned in `GET /api/jobs` (e.g., returning the latest 20 executions per job for the 10-run health bar and run inspector).

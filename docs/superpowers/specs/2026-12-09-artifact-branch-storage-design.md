# Repository-Backed Artifact Branch Storage Architecture

**Date:** 2026-12-09  
**Status:** Approved (2026-12-09); amended 2026-12-10 by [ADR 0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md) and [`2026-12-10-scheduled-jobs-artifact-branch-design.md`](2026-12-10-scheduled-jobs-artifact-branch-design.md)  
**Relates to:** PR #92 (issue #91), ADRs 0004, 0008, 0009, 0011, 0015, 0016, 0018, 0020, 0021, 0022, 0023, 0029, and `docs/plans/issue-77/adr.md`

> **Amendment (2026-12-10 · ADR 0029):** Two Phase 1 assumptions below are refined by [`2026-12-10-scheduled-jobs-artifact-branch-design.md`](2026-12-10-scheduled-jobs-artifact-branch-design.md) and [ADR 0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md) (proposed):
> 1. **Owner-verified multi-instance fast-forward & signed commits:** Existing-branch commits use GitHub GraphQL `createCommitOnBranch` (`expectedHeadOid` CAS) so user-to-server tokens produce GitHub-verified signed commits (`verified === true`). Multiple instances of the same owner may fast-forward automatically when every commit in the range is GitHub-verified, matches the connection's owner `subject`, preserves immutability (`manifest.json`, `attachments/*`, `jobs/*/versions/v*.yaml`), and passes strict YAML schema validation; unverified, collaborator, or malformed commits still fail closed as `drifted`.
> 2. **Per-job `jobs/` folder layout:** The `jobs/` namespace is refined from flat `jobs/<job-id>.yaml` files to `jobs/<job-id>/{job.yaml, versions/vN.yaml, runs/<run-key>.yaml}`, storing job contracts, immutable instruction versions, Git-CAS slot claims, and neutralized execution records/staged drafts.

---

## 1. Intent and the Why

Software Factory needs a durable, repository-scoped storage layer for non-secret artifacts and metadata that belong to a connected repository—without introducing an external object store or third-party cloud storage dependency (ADR 0004).

PR #92 (fixing #91) introduced the first concrete consumer: work-item screenshot uploads stored on a GitHub branch (`software-factory/issue-attachments`) so private-repository images can be referenced by commit-pinned, token-free URLs inside GitHub issues. However, PR #92 hardcodes a narrow attachment-only branch, forks it off `default_branch` (copying the repository's source tree and `.github/workflows/`), and locks its SQLite table to four image MIME types under one flat path.

This design generalizes PR #92 into a reusable, **owner-scoped orphan branch** named `software-factory-artifacts-<owner-alias>` (for example, `software-factory-artifacts-arolariu`) created, published, and maintained on each connected Git repository. It provides one durable storage layer for:

1. **Work-item screenshots and attachments** (`attachments/`) — immutable files referenced by commit-pinned URLs in work items and pull requests (Phase 1, expanding PR #92).
2. **Scheduled job definitions** (`jobs/`) — pure YAML configurations for scheduled/trigger-driven Copilot sessions (Phase 3).
3. **BYOC worker durable metadata** (`workers/`) — durable non-secret per-worker state such as enabled skills snapshots (`workers/worker-N/skills/...`) and published run deliverables, complementing—not replacing—the live iroh runner link (Phase 4).

Scoping the branch name to `<owner-alias>` lets multiple owners each run their own Software Factory instance against the same repository without branch collisions, matching ADR 0011's one-owner-per-instance model.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Provide a single, platform-abstracted `ArtifactStore` port behind the repository/connector boundary (ADR 0015) backed by an **orphan Git branch** (`parents: []`, zero source code from `default_branch`).
- Name the branch `software-factory-artifacts-<owner-alias>` and bind that resolved name per connection in `factory.sqlite` so a future handle rename never strands artifacts.
- Eagerly create and publish the branch (with a root `manifest.json`) when a repository is connected, while degrading cleanly on read-only or 0-commit empty repositories.
- Continuously maintain branch health: verify branch and manifest integrity, detect external commits (drift) without destructive overwrites, and expose explicit owner recovery actions.
- Preserve every security, idempotency, and effect-ledger guarantee from PR #92 and ADRs 0018, 0022, and 0023—refactoring PR #92's screenshot flow cleanly onto the generalized `ArtifactStore` in Phase 1.
- Reserve and document the `jobs/` and `workers/` namespace contracts so later PRs build directly on the same branch, ledger, and connector port without schema or branch migrations.

### Non-Goals
- **Replacing the BYOC iroh link (ADR 0008).** Live runner control, heartbeats, streaming logs, on-demand token brokering (ADR 0009), and MCP tool calls (ADR 0017) stay on iroh.
- **Shipping the job scheduler or BYOC worker skill sync in PR #92.** Per ADR 0011, unfinished features stay unmerged; PR #92 (Phase 1) delivers the artifact-branch foundation plus work-item screenshots, while `jobs/` and `workers/` consumers land in follow-on PRs.
- **Automatic garbage collection or history rewriting.** Orphaned draft uploads and historical artifacts remain append-only; the factory never force-pushes or rewrites branch history.
- **Serving arbitrary unauthenticated public URLs or acting as a general URL proxy.**

### Anti-Goals (Failure Conditions Even If Code Works)
- **Secrets, tokens, prompts, or raw session transcripts on the branch.** Because other repository contributors (and the public on public repositories) can read `software-factory-artifacts-<owner-alias>`, committing any credential, vault material, or private transcript is a critical security failure.
- **Triggering repository CI workflows on artifact commits.** Forking off `default_branch` copies `.github/workflows/` and can fire `on: push` CI runs on every upload; an orphan branch eliminates this by construction.
- **Breaking commit-pinned attachment URLs.** Rewriting, squashing, or force-pushing the artifact branch invalidates commit SHAs embedded in published work items.
- **Silently trusting external commits as factory instructions.** Under ADR 0023, any externally pushed change to `jobs/*.yaml` or `workers/*/skills/` is untrusted repository data and must never execute without explicit owner review.
- **Blocking repository connection on read-only or empty repos.** Eager initialization must never prevent the owner from connecting a repo they want to browse or triage.

---

## 3. Feasibility Analysis and Constraints

### Git & Hosting Platform Mechanics
- **Orphan branch via GitHub REST API:** Supported cleanly via the Git Data API in 4 calls (`POST /git/blobs` for `manifest.json` → `POST /git/trees` with no `base_tree` → `POST /git/commits` with `parents: []` → `POST /git/refs` for `refs/heads/software-factory-artifacts-<alias>`). Because the resulting tree has no `.github/workflows/` directory, GitHub Actions `on: push` workflows are never triggered.
- **0-commit empty repositories:** GitHub's Git Data API returns `409 Conflict` ("Git Repository is empty") when a repository has zero commits. The factory must not initialize `main` as a side effect; instead, the artifact branch enters `unavailable` (`EMPTY_REPOSITORY`) until the repo has an initial commit, after which Initialize/Retry succeeds.
- **Azure DevOps compatibility (Phase 2):** Azure DevOps Git REST API 7.1 (`POST /_apis/git/repositories/{repoId}/pushes`) supports creating an orphan branch in a single atomic push (`oldObjectId: "0000...0000"`, `parents: []`). Both platforms fit cleanly behind one `ArtifactStore` port.
- **Write rate limits & serialization:** GitHub enforces 5,000 primary requests/hour and secondary content-mutation limits (~80 writes/min). Keeping the factory as the **sole writer** serialized per `(host, repositoryId)` avoids non-fast-forward push collisions and respects the shared rate budget (ADR 0020).
- **Clone size & Git object growth:** Git fetches all `refs/heads/*` on a default `git clone`. Bounding individual attachment size (10 MiB default) and batch count (10 per work item), and keeping high-churn streaming logs off Git (on iroh/local storage instead), keeps repository growth modest and predictable.
- **Branch rulesets & commit signing:** Repository-level GitHub rulesets (e.g., wildcard branch rules requiring signed commits or disallowing branch creation) can reject API pushes. The store must map `403`/`422` ruleset refusals to a clear, non-retried `unavailable` / `ACCESS_DENIED` state rather than spinning in retry loops.
- **Private-repository image rendering:** As noted in PR #92's ADR, GitHub's private-repo rendering of `https://<host>/<owner>/<repo>/raw/<commitSha>/attachments/<uuid>.<ext>` inside issues requires a live authenticated private-repository smoke proof before Phase 1 merges.

### ADR Alignment & Required Amendments
- **ADR 0004 (Storage):** Preserved. SQLite holds only branch state, effect receipts, and metadata; binary bytes live in the connected repository, never in SQLite or the vault.
- **ADR 0008 & ADR 0009 (BYOC link & credentials):** Preserved. iroh remains the live control/token/MCP channel; the artifact branch is strictly complementary for durable, non-secret metadata.
- **ADR 0011 (One owner, owner-initiated external writes):** Preserved. Connecting a repository, uploading an attachment, saving a job, or publishing worker skills are all explicit owner actions. No feature flags or gated preview routes are added.
- **ADR 0015 (One connector per platform):** Extended with an `ArtifactStore` capability behind the connector boundary; GitHub implements it in Phase 1, Azure DevOps in Phase 2, and callers branch only on capabilities.
- **ADR 0016 (Pinned loadouts):** Preserved. When Phase 4 publishes `workers/<worker-id>/skills/...`, every skill file remains hash-pinned and read-only in the session container; the branch holds durable non-secret snapshots and never overrides the factory's pinned hashes without owner review.
- **ADR 0018 (Effect ledger):** Amended (generalizing PR #92's `docs/plans/issue-91/adr.md` amendment) so the pre-run/repository artifact effect ledger covers both `init_branch` and `put_artifact` operations across artifact namespaces with deterministic reconciliation.
- **ADR 0021 (Module-owned tables & timestamped migrations):** Preserved. `repositories` owns `artifact_branches` and `artifact_effects`; `identity` owns the `identities.login` column; migrations are forward-only timestamped SQL files.
- **ADR 0023 (Untrusted inputs & trust boundaries):** Preserved. Every read from the artifact branch is size-capped and schema-validated; external commits are surfaced as drift and never auto-trusted.

---

## 4. Approaches Considered

*(Forking `default_branch`, as PR #92 currently does, was dropped before comparison because it copies repository source code and `.github/workflows/` onto the artifact branch, triggering CI workflows on uploads.)*

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **1. Factory-Owned Orphan Branch (Single Writer)** | One orphan branch `software-factory-artifacts-<owner-alias>` per connected repo; factory server is the sole serialized writer via `artifact_effects`; external commits flagged as drift for owner review; complements iroh. | **For:** Zero push races; append-only history protects pinned URLs; clean ADR 0011/0018/0023 alignment; minimal evolution of PR #92.<br>**Against:** Direct `git push` edits to `jobs/*.yaml` require an explicit owner review/import click; BYOC workers hand durable artifacts to the factory via iroh instead of pushing directly. | **Selected** |
| **2. Bi-Directional Git-Ops Branch (Multi-Writer)** | Factory, owner via GitHub/git, and BYOC workers all push directly to `software-factory-artifacts-<owner-alias>` with rebase-retry; factory polls and reconciles changes automatically. | **For:** Direct git-ops editing of `jobs/*.yaml`; workers can write without iroh.<br>**Against:** Multi-writer ref contention; harder ADR 0018 reconciliation; severe ADR 0023 trust-boundary risk (any collaborator or compromised agent with repo token could modify `jobs/` or `workers/`). | Rejected |
| **3. Split-Plane Storage (Artifact Branch + Per-Worker Refs)** | Append-only `software-factory-artifacts-<owner-alias>` for `attachments/` and `jobs/`; separate per-worker branches or `refs/software-factory/...` custom refs for worker state that can be pruned/squashed. | **For:** Isolates worker churn and enables GC without breaking pinned attachment SHAs.<br>**Against:** Two storage mechanisms to build and maintain; custom `refs/software-factory/*` refs are invisible in GitHub's branch UI and restricted on some hosts. | Rejected |

---

## 5. Architecture & Diagrams

### 5.1 System Component & Trust-Boundary Overview

```mermaid
flowchart TB
  subgraph Portal["Owner Browser (Zone 1)"]
    UI["Portal UI<br/>Connect Repo · Issues Composer · Repo Settings<br/>(Future: Jobs Editor · Workers View)"]
  end

  subgraph Factory["Factory Server Process (Zone 2)"]
    Identity["Identity Module<br/>completeAuthorization · identities.login"]
    Sync["Repositories Sync<br/>poll / explicit Sync"]
    ArtifactSvc["ArtifactStore Service<br/>(repositories module)"]
    Ledger[("factory.sqlite<br/>artifact_branches<br/>artifact_effects")]
    Vault[("credentials.sqlite<br/>Owner Grants (Zone 3)")]
    Iroh["BYOC Gateway / iroh Link<br/>(live control, tokens, MCP,<br/>future artifact handoff)"]
  end

  subgraph Runner["BYOC Runner Host (Zone 7, future Phase 4)"]
    Worker["Rust Runner + Session Containers"]
  end

  subgraph Platform["Connected Git Platform (Zone 9)"]
    Branch["Orphan Branch<br/>software-factory-artifacts-&lt;owner-alias&gt;<br/>├── manifest.json<br/>├── attachments/&lt;uuid&gt;.&lt;ext&gt;<br/>├── jobs/&lt;job-id&gt;.yaml<br/>└── workers/worker-N/skills/..."]
    Issues["Issues / Work Items<br/>(commit-pinned raw URLs)"]
  end

  UI -->|"HTTPS + CSRF"| Identity
  UI -->|"Upload / Preview / Recheck"| ArtifactSvc
  Identity -->|"post-connect eager init"| ArtifactSvc
  Sync -->|"inspectBranch (drift check)"| ArtifactSvc
  Worker <-->|"iroh QUIC (live RPC)"| Iroh
  Iroh -.->|"Phase 4: durable metadata handoff"| ArtifactSvc
  ArtifactSvc -->|"serialized per repo"| Ledger
  ArtifactSvc -->|"short-lived token"| Vault
  ArtifactSvc -->|"Git Data / Contents API"| Branch
  UI -->|"Publish work item"| Issues
  Issues -.->|"commit-pinned URL"| Branch
```

### 5.2 Branch Directory Layout & `manifest.json` Contract

```text
software-factory-artifacts-<owner-alias>   (orphan branch, parents: [])
├── manifest.json                          # root metadata & contract version
├── attachments/                           # Phase 1 (active): immutable work-item assets
│   └── <effect-uuid>.<ext>                # e.g., 8f3a...9c12.png
├── work-items/
│   ├── schema.json                        # sibling schema for work-item metadata
│   └── <work-item-key>.json
├── runs/
│   ├── schema.json                        # sibling schema for run metadata
│   └── <run-id>.json
├── jobs/                                  # Phase 3 (reserved): scheduled Copilot session specs
│   └── <job-id>.yaml
└── workers/                               # Phase 4 (reserved): durable non-secret worker state
    └── <worker-id>/
        ├── manifest.json                  # pinned worker loadout & skill hashes
        └── skills/
            └── <skill-name>/...
```

The [metadata sync design](2026-12-10-branch-metadata-sync-design.md) extends
this original v1 layout: each metadata record discovers `schema.json` in its
own directory. The schema documents derive from the local TypeBox contracts
and are reconciled in the existing bounded metadata CAS batch. Changed schemas
and managed removals belong in that same commit; unchanged bytes cause no
schema-only commit. Both current paths are required, so removing one from the
catalog currently fails publication rather than deleting it. An invalid or
missing required local schema also prevents the write. Readers check untrusted
published schemas against the local catalog and retain local validation; older
branches without schemas use the local validator alone
([issue #124 decision](../../plans/issue-124/adr.md), proposed).

**Root `manifest.json` (schema v1):**
```json
{
  "schemaVersion": 1,
  "kind": "software-factory-artifacts",
  "ownerAlias": "arolariu",
  "provider": "github",
  "repositoryId": "123456789",
  "namespaces": {
    "attachments": { "path": "attachments", "immutability": "append-only" },
    "jobs": { "path": "jobs", "immutability": "versioned-reviewed" },
    "workers": { "path": "workers", "immutability": "versioned-hash-pinned" }
  },
  "createdAt": "2026-12-09T00:00:00.000Z"
}
```

- `manifest.json` contains **zero secrets, zero tokens, zero internal factory URLs, and zero PII beyond the already-public owner alias**.
- `repositoryId` + `ownerAlias` + `schemaVersion` let `inspectBranch` detect whether an existing branch with the same name belongs to this repository/owner or has been tampered with or unexpectedly repurposed.

### 5.3 Eager Branch Initialization on Repository Connect

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Identity as Identity Module
  participant Store as ArtifactStore
  participant DB as factory.sqlite
  participant GitHub as GitHub API

  Owner->>Portal: Connect repository (OAuth callback or Management device flow)
  Portal->>Identity: completeAuthorization(purpose="repository")
  Identity->>DB: Persist repo_connections + identities.login + seed artifact_branches (state='pending')
  Identity-->>Portal: { connectionId, redirectTo } (returns immediately)
  Identity-)Store: ensureBranch(requester, connectionId) [async post-connect task]
  Store->>DB: Resolve owner_alias via identity port; transition state='provisioning' + reserve init_branch effect
  Store->>GitHub: Verify repo id & permissions.push + GET /git/ref/heads/software-factory-artifacts-<alias>
  alt Missing push permission (read-only / no contents:write)
    Store->>DB: Mark state='unavailable' (reason='MISSING_WRITE_PERMISSION')
  else Branch already exists
    Store->>GitHub: Read & validate manifest.json at head SHA
    alt Valid manifest for this repo & owner
      Store->>DB: Confirm effect, state='ready', record last_factory_commit_sha & observed_head_sha
    else Unexpected contents / foreign branch
      Store->>DB: Mark state='drifted' (reason='FOREIGN_BRANCH_CONTENT'; never overwrite or reset)
    end
  else Branch missing (404)
    Store->>GitHub: POST /git/blobs (manifest.json)
    alt 409 Git Repository is empty
      Store->>DB: Mark state='unavailable' (reason='EMPTY_REPOSITORY')
    else Blob created
      Store->>GitHub: POST /git/trees (no base_tree)
      Store->>GitHub: POST /git/commits (parents: [])
      Store->>GitHub: POST /git/refs (refs/heads/software-factory-artifacts-<alias>)
      Store->>GitHub: Re-read ref + verify manifest.json blob & digest
      Store->>DB: Confirm effect, state='ready', root_commit_sha & last_factory_commit_sha
    end
  end
```

### 5.4 Attachment Upload, Preview, and Work-Item Publication (Phase 1)

```mermaid
sequenceDiagram
  actor Owner
  participant Composer as IssuesPage.svelte
  participant Store as ArtifactStore
  participant DB as factory.sqlite
  participant GitHub as GitHub API

  Owner->>Composer: Paste / drop / select screenshot
  Composer->>Composer: Insert unique placeholder at cursor
  Composer->>Store: POST /api/connections/:id/attachments { requestId, batchId, displayName, mimeType, contentBase64 }
  Store->>Store: Decode & verify magic/structure/dimensions + batch limits (10 MiB / 10 images)
  Store->>DB: Reserve put_artifact effect (namespace='attachments', path='attachments/<uuid>.<ext>')
  Store->>Store: Acquire per-repo lock; ensureBranch() if no row yet; fail closed if unavailable/drifted/needs_recovery
  Store->>GitHub: Git Data API CAS write: POST /git/blobs -> POST /git/trees (base_tree=lastFactoryCommitSha) -> POST /git/commits (parents=[lastFactoryCommitSha]) -> PATCH /git/refs (force=false)
  Note over Store,GitHub: If remote HEAD moved externally, PATCH /git/refs returns 422 -> mark state='drifted', never overwrite
  Store->>DB: Record candidate (blobSha, commitSha)
  Store->>GitHub: Re-read blob at commitSha; verify git-blob SHA & SHA-256 digest
  Store->>DB: Confirm effect + advance artifact_branches.last_factory_commit_sha & observed_head_sha
  Store-->>Composer: { id, url: https://<host>/<owner>/<repo>/raw/<commitSha>/attachments/<uuid>.<ext>, previewUrl }
  Composer->>Composer: Replace only that placeholder with Markdown image
  Composer->>Store: GET /api/connections/:id/attachments/:id/preview (authenticated same-origin)
  Store->>GitHub: Fetch exact recorded blobSha at commitSha; re-validate image bytes
  Store-->>Composer: Image bytes (Cache-Control: no-store, X-Content-Type-Options: nosniff)
  Owner->>Composer: Publish work item
  Composer->>Store: POST /api/connections/:id/issues { body, attachmentBatchId, attachmentReceiptIds }
  Store->>Store: Validate ownership, batch, canonical Markdown URLs, text neutralization
  Store->>GitHub: Create issue with commit-pinned URLs
```

---

## 6. Detailed Design

### 6.1 Owner Alias Derivation and Branch Name Binding
- **Authoritative identity for `owner_alias`:** The instance owner's **portal sign-in identity** (`identities` where `issuer LIKE 'portal:%'`), not the per-connection repository identity. This ensures every repository connected to `arolariu`'s Software Factory—whether on `github.com`, `*.ghe.com`, or Azure DevOps in Phase 2—uses the exact same predictable branch name (`software-factory-artifacts-arolariu`).
- **Capturing and backfilling `identities.login`:** Today `identities.display_name` stores `person.name || person.login` (which may contain a full name with spaces). Add a nullable `login TEXT` column to `identities` (owned by `identity` per ADR 0021), populated from GitHub's `/user` `login` field on portal sign-in. Expose an `identity`-owned port `resolveOwnerAlias(requester)`:
  - If the owner's portal identity already has `login`, sanitize and return it.
  - For pre-migration instances where `login` is `NULL`, actively backfill `identities.login` via `GET /user` using the owner's portal grant. On a **transient** `/user` failure, fail closed (leaving `artifact_branches` in `needs_recovery`) rather than falling back to `display_name` and permanently minting the wrong branch name. Fall back to sanitized `display_name` or `owner-<first-8-hex-of-sha256(subject)>` only if the provider response deterministically omits `login`.
- **Sanitization (ADR 0023 rule 8):**
  - Lowercase, replace any run of characters outside `[a-z0-9-]` with `-`, trim leading/trailing `-`, collapse repeated `-`, and cap the alias segment at 39 characters (matching GitHub's max username length).
  - Branch name format: `software-factory-artifacts-<sanitized-alias>` (e.g., `software-factory-artifacts-arolariu`).
- **Connection binding:** On first provisioning for a `connection_id`, persist `(branch_name, owner_alias)` in `artifact_branches`. All subsequent reads, writes, drift checks, and URL validations for that connection use the persisted `branch_name`, so a later GitHub username change never orphans the branch or invalidates existing receipts.
- **Collision handling:** If the derived branch already exists on the remote repository during initialization:
  - Read `manifest.json` at the branch head.
  - If valid and matching `(kind: 'software-factory-artifacts', repositoryId, ownerAlias)` (e.g., reconnecting a previously connected repository), **adopt** it as `ready` and record its `observed_head_sha` and `last_factory_commit_sha`.
  - If `manifest.json` is missing, malformed, or belongs to a different `repositoryId`/`ownerAlias`, mark the branch `drifted` with reason `FOREIGN_BRANCH_CONTENT` and **never overwrite, reset, or force-push it**.

### 6.2 Eager-on-Connect Lifecycle, Permissions, and Graceful Degradation
- **Trigger points (both connect flows):** Wire eager initialization into **both** repository-connect entry points:
  - `routes.ts` OAuth callback (`completeAuthorization` when `purpose === 'repository'`), and
  - `management-routes.ts` device-flow completion (`authorization.complete` when `purpose === 'repository'`, alongside its existing async `syncConnection` trigger).
- **Async execution & shutdown safety:** In the connect transaction that commits `repo_connections`, seed `artifact_branches` as `state = 'pending'` (if owner alias is already known) or create it inside the immediately scheduled async post-connect task `ensureBranch(requester, connectionId)` so the HTTP connect response returns immediately without blocking on 4–6 GitHub API calls. Track in-flight post-connect tasks for graceful shutdown (`close()` drains or startup `recoverInterrupted()` transitions stale `provisioning` rows and `in_flight` `init_branch` effects to `needs_recovery` / `uncertain`).
- **GitHub App `contents: write` remains optional:** `src/server/identity/oauth.ts` (`verifyRepository`) MUST NOT start requiring `contents: write` to connect a repository—existing installations without `contents: write` and read-only collaborators remain connected. Before writing, `ArtifactStore` checks `repo.permissions?.push` (from `GET /repos/{owner}/{repo}`) and classifies write-only `403` responses carefully:
  - If `verifyRepository()` (read check) still succeeds, a write-path `403` (missing `contents: write` App permission, read-only role, or branch ruleset refusal) transitions **only `artifact_branches`** to `state = 'unavailable'` (`MISSING_WRITE_PERMISSION` or `RULESET_BLOCKED`) and **MUST NOT** call `markConnectionDenied` (which would falsely knock the whole repository connection into `needs_auth`).
  - Only when the read check itself fails with `401`/`403`/`404` does connection access transition to `denied` (`needs_auth`).
- **Branch states:**
  - `pending`: queued immediately after connect, before provider calls begin.
  - `provisioning`: `init_branch` effect currently `in_flight`.
  - `ready`: orphan branch exists, `manifest.json` verified, remote head matches `last_factory_commit_sha`.
  - `unavailable`: deterministic precondition failure (`MISSING_WRITE_PERMISSION`, `EMPTY_REPOSITORY`, `RULESET_BLOCKED`, `PLATFORM_UNSUPPORTED`). Surfaced on the connection status and mapped to `CAPABILITY_UNAVAILABLE` when a feature requiring artifacts is invoked.
  - `needs_recovery`: uncertain network/provider outcome during `init_branch` (or transient `/user` login backfill failure); reconciled via read-only inspection before any retry.
  - `drifted`: remote branch head diverged from `last_factory_commit_sha` (`EXTERNAL_COMMITS_DETECTED`), branch disappeared (`BRANCH_DELETED`), or pre-existing branch had invalid/foreign contents (`FOREIGN_BRANCH_CONTENT`).
- **Owner-action boundary (ADR 0011) & pre-existing connections:**
  - **Automatic background Sync (`recoverAutomatically`)** is strictly **read-only**: it runs `inspectBranch()` for connections that already have an `artifact_branches` row and **never** creates a remote branch on its own.
  - **Explicit owner actions**—explicit Sync (`POST /api/connections/:id/sync`), explicit Initialize, or a first `uploadAttachment` on a pre-existing connection with no `artifact_branches` row yet—may invoke `ensureBranch()` to upgrade pre-migration connections seamlessly.
  - **Fail-closed on `unavailable` and `needs_recovery`:** If `artifact_branches` is `needs_recovery`, `uploadAttachment` runs read-only reconciliation first (confirming `ready` if the branch actually materialized on GitHub); if still unsettled or `unavailable`, `uploadAttachment` fails closed with `ARTIFACT_BRANCH_NEEDS_RECOVERY` or `CAPABILITY_UNAVAILABLE` so the owner resolves it explicitly via Recheck / Initialize (ADR 0018).
- **Re-connection / disconnect:** Disconnecting a repository (`disconnectRepository`) retires `repo_connections` in SQLite and **never deletes the remote Git branch**, preserving commit-pinned URLs in existing issues. Reconnecting adopts the existing branch via `manifest.json` verification.

### 6.3 Compare-and-Swap Writes, Drift Detection, and Recovery Paths
- **Compare-and-swap (CAS) writes via Git Data API (not `PUT /contents`):**
  - Instead of `PUT /contents/...` (which commits on top of whatever remote `HEAD` currently is and would silently absorb unreviewed external commits), `putArtifact` uses the Git Data API against the expected parent `last_factory_commit_sha`:
    1. `POST /git/blobs` (file bytes, base64)
    2. `POST /git/trees` with `{ base_tree: lastFactoryCommitSha, tree: [{ path, mode: '100644', type: 'blob', sha: blobSha }] }`
    3. `POST /git/commits` with `{ message, tree: treeSha, parents: [lastFactoryCommitSha] }`
    4. `PATCH /git/refs/heads/<branch_name>` with `{ sha: commitSha, force: false }`
  - If an external commit landed on the branch since `last_factory_commit_sha`, step 4 atomically fails with `422` (not a fast-forward), transitioning `artifact_branches` to `state = 'drifted'` (`EXTERNAL_COMMITS_DETECTED`) and failing the write cleanly without absorbing external commits or rewriting history.
  - Bonus: this exact same Git Data API primitive naturally supports atomic multi-file commits when Phase 4 publishes a worker's `skills/` tree + `manifest.json`.
- **Health inspection (`inspectBranch`):** Runs on manual Sync, background Sync (using conditional `If-None-Match` ETag on `GET /git/ref/heads/<branch_name>` so unchanged branches cost zero primary GitHub quota per ADR 0020), and explicit owner Recheck:
  1. Fetch `GET /git/ref/heads/<branch_name>`.
  2. If `404` when previously `ready`: transition to `drifted` (`BRANCH_DELETED`).
  3. If `headSha === last_factory_commit_sha`: confirm `ready`, update `last_verified_at`.
  4. If `headSha !== last_factory_commit_sha`: fetch and validate `manifest.json` at `headSha`, update `observed_head_sha = headSha`, and mark `state = 'drifted'` with `EXTERNAL_COMMITS_DETECTED` (if `manifest.json` is still valid) or `FOREIGN_BRANCH_CONTENT` (if `manifest.json` is missing/corrupted/mismatched).
- **Behavior while `drifted` and explicit recovery per drift cause:**
  - All factory writes (including `attachments/`, `jobs/`, and `workers/`) **pause while `state = 'drifted'`** until the owner explicitly resolves the drift. This guarantees external commits are never silently absorbed into `last_factory_commit_sha` (preserving ADR 0023).
  - Recovery paths by `reason_code`:
    - **`EXTERNAL_COMMITS_DETECTED`** (valid `manifest.json` at `observed_head_sha`): Owner invokes **Acknowledge drift** (`acknowledgeDrift`), which re-verifies `manifest.json` at `observed_head_sha`, advances `last_factory_commit_sha = observed_head_sha`, and returns `state = 'ready'` so subsequent CAS writes fast-forward cleanly. (In Phases 3–4, `acknowledgeDrift` shows the diff of changed `jobs/` or `workers/` files before the owner accepts.)
    - **`FOREIGN_BRANCH_CONTENT`** (missing/invalid/mismatched `manifest.json`): `acknowledgeDrift` is **refused**; because overwriting or resetting is forbidden, the portal instructs the owner to inspect/rename/remove the conflicting branch on GitHub and click **Recheck / Initialize**.
    - **`BRANCH_DELETED`**: Owner invokes **Re-initialize** (`ensureBranch` with explicit owner re-init intent), which creates a fresh orphan branch with `manifest.json` and transitions back to `ready`. Previously confirmed `artifact_effects` remain `confirmed` as immutable audit history (they are never retroactively deleted or mutated; previewing a deleted blob simply fails closed if GitHub no longer serves that commit).
  - **Never rewrite history:** `force: true` ref updates, branch resets, and branch deletions are forbidden by design.

### 6.4 Generalized `ArtifactStore` Port & Namespace Policies
The `repositories` module (moving under `src/server/connectors/` as ADR 0015 consolidates connectors) exposes one platform-neutral `ArtifactStore` port:

```ts
export type ArtifactNamespace = 'attachments' | 'jobs' | 'workers';

export interface ArtifactBranchStatus {
  connectionId: string;
  branchName: string;
  ownerAlias: string;
  state: 'pending' | 'provisioning' | 'ready' | 'drifted' | 'unavailable' | 'needs_recovery';
  reasonCode: string | null;
  rootCommitSha: string | null;
  lastFactoryCommitSha: string | null;
  observedHeadSha: string | null;
  lastVerifiedAt: string | null;
}

export interface ArtifactStore {
  getBranchStatus(requester: Requester, connectionId: string): ArtifactBranchStatus | null;
  ensureBranch(requester: Requester, connectionId: string, requestId?: string): Promise<ArtifactBranchStatus>;
  inspectBranch(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>;
  acknowledgeDrift(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>;
  // Phase 1 active consumer (attachments namespace):
  uploadAttachment(requester: Requester, connectionId: string, input: AttachmentUploadRequest): Promise<AttachmentUploadResponse>;
  recheckAttachment(requester: Requester, connectionId: string, effectId: string): Promise<AttachmentUploadResponse>;
  cancelAttachment(requester: Requester, connectionId: string, effectId: string): Promise<void>;
  previewAttachment(requester: Requester, connectionId: string, effectId: string): Promise<{ bytes: Buffer; mimeType: AttachmentMimeType }>;
  // Low-level generalized write/read primitive used internally by attachments now,
  // and by jobs (Phase 3) and workers (Phase 4) later:
  putArtifact(requester: Requester, connectionId: string, input: PutArtifactInput): Promise<ArtifactReceipt>;
  readArtifact(requester: Requester, connectionId: string, ref: ArtifactReadRef): Promise<VerifiedArtifactBytes>;
}
```

**Namespace policies:**

| Namespace | Path Pattern | Content Validation | Mutability & Addressing | Phase |
|---|---|---|---|---|
| `attachments` | `attachments/<uuid>.<ext>` | Decoded image signature + structure check (PNG/JPEG/GIF/WebP), 10 MiB max, 10 per upload batch | Immutable, append-only; referenced by commit-pinned URL `https://<host>/<owner>/<repo>/raw/<commitSha>/attachments/<uuid>.<ext>` | **Phase 1 (PR #92)** |
| `jobs` | `jobs/<job-id>.yaml` | Strict UTF-8 YAML, schema-checked against job spec, bounded size (e.g., 64 KiB), secret-pattern/neutralization guard | Versioned by commit SHA; factory-published; external drift requires owner review | Phase 3 |
| `workers` | `workers/<worker-id>/manifest.json` & `workers/<worker-id>/skills/<skill-name>/...` | Normalized path traversal guard, hash-pinned manifest, non-secret check, bounded file/tree size | Versioned & content-hash pinned (ADR 0016); published by factory or submitted over iroh | Phase 4 |

Path safety invariant (enforced in both shared TypeBox/path validators and SQLite `CHECK` constraints):
- Relative POSIX paths only, no leading `/`, no `\`, no `..` or `.` segments, no NUL/control characters, and strictly prefixed by one registered namespace (`attachments/`, `jobs/`, `workers/`).

### 6.5 Persistence Schema (`factory.sqlite`, Owned by `repositories` + `identity`)

Forward-only timestamped migrations (ADR 0021):

1. **`<timestamp>-identity-login.sql`** (owned by `identity`):
   - `ALTER TABLE identities ADD COLUMN login TEXT;` (nullable; populated on sign-in/re-auth).

2. **`<timestamp>-repositories-artifact-branch-store.sql`** (owned by `repositories`, replacing PR #92's `20261206205700-attachment-effects.sql` since PR #92 is unmerged):
   - **`artifact_branches`** (1 row per `connection_id`):
     - `connection_id TEXT PRIMARY KEY REFERENCES repo_connections(id)`
     - `user_id TEXT NOT NULL REFERENCES users(id)`
     - `host TEXT NOT NULL`
     - `owner_alias TEXT NOT NULL CHECK (length(owner_alias) BETWEEN 1 AND 39 AND owner_alias NOT GLOB '*[^a-z0-9-]*')`
     - `branch_name TEXT NOT NULL CHECK (branch_name = 'software-factory-artifacts-' || owner_alias)`
     - `manifest_version INTEGER NOT NULL DEFAULT 1`
     - `state TEXT NOT NULL CHECK (state IN ('pending', 'provisioning', 'ready', 'drifted', 'unavailable', 'needs_recovery'))`
     - `reason_code TEXT`
     - `root_commit_sha TEXT` (40–64 hex)
     - `last_factory_commit_sha TEXT` (40–64 hex)
     - `observed_head_sha TEXT` (40–64 hex)
     - `etag TEXT` (conditional polling cursor per ADR 0020)
     - `last_verified_at INTEGER`, `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
   - **`artifact_effects`** (generalized from PR #92's `attachment_effects`):
     - `id TEXT PRIMARY KEY` (UUID)
     - `user_id TEXT NOT NULL REFERENCES users(id)`
     - `connection_id TEXT NOT NULL REFERENCES repo_connections(id)`
     - `scope_id TEXT NOT NULL` (upload `batch_id` for attachments; `connection_id` for `init_branch`; `job_id` or `worker_id` in later phases)
     - `namespace TEXT NOT NULL CHECK (namespace IN ('manifest', 'attachments', 'jobs', 'workers'))`
     - `operation TEXT NOT NULL CHECK (operation IN ('init_branch', 'put_artifact'))`
     - `request_id TEXT NOT NULL`
     - `branch_name TEXT NOT NULL` (matches `artifact_branches.branch_name`)
     - `repository_path TEXT NOT NULL` (checked against `manifest.json` or `attachments/%` / `jobs/%` / `workers/%`, no `..`, no `\`)
     - `display_name TEXT NOT NULL` (sanitized, bounded)
     - `mime_type TEXT NOT NULL` (bounded MIME string; attachment service enforces the 4 image types for `namespace = 'attachments'`)
     - `size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760)`
     - `content_digest TEXT NOT NULL` (64 lowercase hex SHA-256)
     - `host TEXT NOT NULL`
     - `reference_url TEXT` (optional linked issue/PR URL once published)
     - `blob_sha TEXT`, `commit_sha TEXT` (both non-null iff `state = 'confirmed'`)
     - `attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3)`
     - `state TEXT NOT NULL CHECK (state IN ('reserved', 'in_flight', 'confirmed', 'uncertain', 'failed', 'abandoned'))`
     - Bounded evidence columns (`evidence_kind`, `evidence_provider_ref`, `evidence_path`, `evidence_blob_sha`, `evidence_commit_sha`, `evidence_observed_at`) + `reserved_at`, `updated_at`
     - `UNIQUE (user_id, connection_id, scope_id, operation, request_id)`
     - Partial index `artifact_effects_unsettled ON artifact_effects(connection_id, state) WHERE state IN ('in_flight', 'uncertain')`.

### 6.6 Security & Threat Model Updates (ADR 0022 & ADR 0023)
- **No secrets on branch:** Enforced by design—`ArtifactStore` accepts only explicit, validated non-secret payloads (`manifest.json`, validated image bytes, and later schema-checked job YAML / non-secret worker skill files). Tokens never enter commit messages, paths, manifests, URLs, logs, or events.
- **Untrusted repository reads:** Every read from `software-factory-artifacts-<owner-alias>` (including `manifest.json`, preview blobs, and future YAML/skill files) enforces strict response-byte caps, verifies git-blob SHA and SHA-256 content digest where known, and parses strictly as data (never HTML/script execution or eval).
- **Preview proxy boundary:** Unchanged from PR #92—authenticated same-origin endpoint accepting only an owned confirmed `artifact_effects.id` with `namespace = 'attachments'`, verifying repository ID, path, commit SHA, blob SHA, SHA-256 digest, and re-validating image bytes before responding with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
- **Canonical publication binding:** Unchanged from PR #92 (updated for `attachments/` path prefix)—work-item creation verifies that every referenced URL pointing at `attachments/` matches an owned, confirmed receipt in the active batch, with exact commit-pinned canonical Markdown syntax, after text neutralization.
- **Docs to update in Phase 1:** `docs/architecture/data-model.md`, `docs/architecture/threat-model.md`, `docs/architecture/README.md`, `docs/adr/README.md`, `docs/plans/issue-91/adr.md` (updated or superseded by this decision), and Mermaid diagrams (`c3a-factory-server-components.md`, `s2-connect-a-repository-and-sync.md`, `s4-draft-and-publish-a-work-item.md`, `t1-trust-boundaries-and-data-flows.md`).

### 6.7 Translation to PR #92 and Phased Delivery

Because PR #92 (`copilot/allow-screenshot-attachments`) is still open and unmerged, we reshape it cleanly into **Phase 1** rather than merging and migrating away from `software-factory/issue-attachments`:

- **Phase 1 (PR #92 expansion — Foundation + Work-Item Screenshots):**
  1. Add `identities.login` capture on GitHub OAuth/device sign-in.
  2. Replace `20261206205700-attachment-effects.sql` with `artifact_branches` + generalized `artifact_effects`.
  3. Build the generalized `ArtifactStore` (`artifact-branch-store.ts`, `artifact-effects.ts`, `artifact-github.ts`) with orphan-branch creation (`manifest.json`, `parents: []`), eager post-connect initialization, sync-time `inspectBranch` drift check, and explicit Initialize/Recheck/Acknowledge-Drift API endpoints (`GET/POST /api/connections/:id/artifacts/branch/...`).
  4. Refactor PR #92's screenshot upload, preview proxy, publication validation, and `IssuesPage.svelte` composer onto `ArtifactStore` (`attachments/<uuid>.<ext>` on `software-factory-artifacts-<owner-alias>`).
  5. Surface concise artifact-branch status (Ready / Unavailable + reason / Drifted + Recheck) on the connected repository view in the portal.
  6. Update `.containerignore`, `GLOSSARY.md` (add *artifact branch*, *artifact store*, *branch drift*), ADRs, architecture docs, and Mermaid diagrams.
  7. Run full verification: Vitest (server + UI browser mode, 95% coverage thresholds), `tsc`, `svelte-check`, Playwright E2E, and live private-repository smoke proof (confirming both private image rendering and zero CI workflow triggers on orphan-branch push).

- **Phase 2 (Follow-on PR):** Azure DevOps `ArtifactStore` adapter using Azure Git REST API 7.1 atomic orphan push (`POST /pushes`) behind the same port, plus Entra alias derivation.
- **Phase 3 (Follow-on PR):** Scheduled Jobs (`jobs/<job-id>.yaml`) — job YAML schema, portal authoring/publish via `ArtifactStore.putArtifact`, drift-review flow, and trigger scheduler.
- **Phase 4 (Follow-on PR):** BYOC Worker durable metadata (`workers/<worker-id>/skills/...`, `manifest.json`) — factory publishes pinned non-secret skill snapshots and accepts worker-submitted durable artifacts over iroh (`artifact.put`), preserving ADR 0008 and ADR 0016.

---

## 7. Decisions Made vs. Left to the Builder

### Settled by the Owner
- Single-writer **Factory-Owned Orphan Branch** (Approach 1), complementing—not replacing—the BYOC iroh link (ADR 0008).
- Owner-scoped branch name: `software-factory-artifacts-<owner-alias>` (e.g., `software-factory-artifacts-arolariu`).
- Contributors having read access to the branch is acceptable because it stores only durable non-secret metadata and artifacts.
- **Eager creation on repository connect** (create and publish the orphan branch when a repository is connected).
- Top-level namespaces covering work-item attachments (`attachments/`), scheduled jobs YAML (`jobs/`), and BYOC worker durable metadata (`workers/<worker-id>/...`, e.g., `skills/`).

### Proposed Calls in This Design (Check While Reviewing)
1. **Graceful degradation & optional `contents: write` on connect:** Eager branch creation runs asynchronously post-connect (wired into both `routes.ts` and `management-routes.ts`) so read-only repos, installations without `contents: write`, 0-commit empty repos, or transient GitHub outages still connect cleanly with `artifact_branches.state = 'unavailable' | 'needs_recovery'` instead of failing connect or marking the connection `needs_auth`.
2. **Portal sign-in identity for `owner_alias` & fail-closed backfill:** `owner_alias` comes from the instance owner's portal identity (`identities.login`), keeping one consistent branch name across GitHub, GHE, and Azure DevOps. Pre-migration connections backfill `login` via an `identity`-owned `/user` port and fail closed to `needs_recovery` on transient errors rather than permanently locking in a full display name.
3. **Git Data API compare-and-swap writes & pause-on-drift:** `putArtifact` uses the Git Data API with `parents: [last_factory_commit_sha]` and `PATCH /git/refs` (`force: false`) instead of `PUT /contents`. Writes pause while `state = 'drifted'` until the owner explicitly acknowledges drift (for `EXTERNAL_COMMITS_DETECTED`), cleans up on GitHub (for `FOREIGN_BRANCH_CONTENT`), or re-initializes (for `BRANCH_DELETED`, keeping prior confirmed receipts intact).
4. **Owner-action boundary for background sync & pre-existing connections:** Automatic background Sync (`recoverAutomatically`) runs read-only `inspectBranch` only (never creating branches unprompted, per ADR 0011); pre-existing connections initialize on explicit Sync, Initialize, or first upload.
5. **Branch adoption on reconnect:** Reconnecting a repo whose `software-factory-artifacts-<owner-alias>` already has a valid matching `manifest.json` adopts it cleanly; a branch with foreign or missing `manifest.json` is marked `drifted` (`FOREIGN_BRANCH_CONTENT`) and never overwritten.
6. **Phase 1 portal surface:** Keep Phase 1 UI additions minimal—expose branch status and Initialize/Recheck/Acknowledge-Drift actions alongside existing connection controls, without building Jobs or Workers UI before Phases 3–4.

### Left to the Builder
- Exact file/module layout inside `src/server/repositories/` (and clean seams for moving under `src/server/connectors/` per ADR 0015).
- Exact HTTP route paths and TypeBox schema field names for branch status/maintenance endpoints (matching existing `/api/connections/:id/...` conventions).
- Exact conditional-request ETag caching mechanics inside `sync.ts` and `artifact-github.ts`.
- Exact error/problem codes and copy in `src/server/http/problems.ts` and portal status badges.
- Test fixtures, mocks, and Playwright E2E scenarios achieving the repository's 95% coverage thresholds.

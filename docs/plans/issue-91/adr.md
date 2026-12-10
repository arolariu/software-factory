---
status: proposed
date: 2026-12-09
supersedes: []
superseded_by: []
amends: ["0018"]
amended_by: []
---

# Store repository artifacts and work-item screenshots on an owner-scoped orphan branch

Each connected GitHub repository gets one owner-scoped orphan artifact branch,
`software-factory-artifacts-<owner-alias>`, rooted at `manifest.json` with
zero source code or workflow files from the default branch. The generalized
`ArtifactStore` (owned by `repositories`) initializes and maintains this branch
through compare-and-swap Git Data API writes and an idempotent effect ledger
(`artifact_branches` and `artifact_effects`). In Phase 1, the create work-item
composer stores validated screenshots under `attachments/<uuid>.<ext>`, returns
a token-free commit-pinned GitHub URL, publishes that URL in the issue after
neutralization, and previews only a confirmed receipt through an authenticated
same-origin proxy. The `jobs/` and `workers/` namespaces are reserved in
`manifest.json` and the schema for follow-on phases.

## Context

- Issue #91 requires paste, drag/drop and file-picker uploads, server content
  validation, a 10 MiB/10-image default, cursor-aware insertion, preview, and a
  working image in the created issue, including for private repositories.
- `IssuesPage.svelte` sends JSON containing title, optional Markdown body,
  labels, upload batch id and receipt ids to `/api/connections/:id/issues`.
  `portal.ts` uses the owner's grant and posts the body through GitHub's issue
  API.
- GitHub's public issue API does not expose a durable issue-attachment upload
  operation. Data URIs are stripped or rendered unreliably and do not provide a
  durable private image URL.
- Forking a dedicated branch off `default_branch` copies the repository's source
  tree and `.github/workflows/`, which can trigger `on: push` CI runs on every
  upload, and locks the storage mechanism to screenshots alone instead of
  serving future durable repository artifacts (`jobs/` and `workers/`).
- ADR 0002 keeps the portal on the factory origin. ADR 0004 keeps durable state
  in `factory.sqlite` without adding an external object store. ADR 0011 defines
  one owner per instance and requires every external write to start from an
  owner action. ADR 0015 places platform writes behind one connector port.
  ADR 0021 assigns each table to one owner module with timestamped forward-only
  migrations. ADR 0022 keeps provider tokens in the vault and out of DTOs, URLs
  and files. ADR 0023 treats platform images, manifests and external commits as
  untrusted data.
- The target repository already supplies the access boundary. A repository
  image URL pinned to a commit survives later branch advances without exposing
  a factory session cookie or GitHub token.

## Decision

1. Each connected repository uses one owner-scoped **orphan** Git branch
   (`parents: []`, no `base_tree` on creation) named
   `software-factory-artifacts-<owner-alias>`, where `<owner-alias>` is derived
   from the instance owner's portal sign-in identity (`identities.login`),
   sanitized to `[a-z0-9-]` (max 39 characters, no leading, trailing or
   repeated hyphens), and permanently bound per `connection_id` in
   `artifact_branches`. Scoping to `<owner-alias>` avoids collisions when
   multiple owners connect separate Software Factory instances to the same
   repository. Because the branch is an orphan with no `.github/workflows/`,
   artifact commits never trigger repository CI workflows.
2. The root of the artifact branch holds `manifest.json` (schema v1,
   `kind: "software-factory-artifacts"`, `ownerAlias`, `provider`,
   `repositoryId`, `createdAt`, and registered `namespaces`):
   - `attachments/` (`append-only`, active in Phase 1): work-item screenshots
     at `attachments/<uuid>.<ext>`.
   - `jobs/` (`versioned-reviewed`, reserved for Phase 3): scheduled Copilot
     session YAML definitions.
   - `workers/` (`versioned-hash-pinned`, reserved for Phase 4): durable
     non-secret BYOC worker metadata and skill snapshots, complementing—not
     replacing—the live iroh runner link (ADR 0008).
   No secrets, tokens, prompts, internal factory URLs or raw transcripts may
   ever be written to the artifact branch or `manifest.json`.
3. Connecting a GitHub repository (via OAuth callback or Management device
   flow) eagerly schedules post-connect orphan-branch initialization
   (`ensureBranch`) asynchronously so repository connection returns immediately
   and never blocks on read-only or 0-commit empty repositories. GitHub App
   `contents: write` remains optional on connect: if read access succeeds, a
   missing write permission, 0-commit empty repository (`409`), or branch
   ruleset refusal transitions only `artifact_branches` to `unavailable`
   (`MISSING_WRITE_PERMISSION`, `EMPTY_REPOSITORY`, `RULESET_BLOCKED`, or
   `PLATFORM_UNSUPPORTED`) and MUST NOT mark the connection `needs_auth`.
   Reconnecting a repository whose artifact branch already holds a valid
   matching `manifest.json` adopts it cleanly; disconnecting never deletes the
   remote branch.
4. All writes to the artifact branch MUST be serialized per repository inside
   the factory process and MUST use Git Data API commits (`POST /git/blobs` ->
   `POST /git/trees` with `base_tree: last_factory_commit_sha` ->
   `POST /git/commits` with `parents: [last_factory_commit_sha]`) paired with
   GitHub GraphQL `updateRefs` (`beforeOid: last_factory_commit_sha`,
   `afterOid: commitSha`, `force: false`) for atomic expected-head
   compare-and-swap. Force-pushing, resetting or deleting remote history is
   forbidden. If remote `HEAD` moved forward, diverged or rewound to an
   ancestor, the expected-head check fails atomically and transitions
   `artifact_branches` to `drifted` (`EXTERNAL_COMMITS_DETECTED`) without
   absorbing or silently restoring commits.
5. Branch health inspection (`inspectBranch`) runs on manual Sync, background
   Sync (strictly read-only using conditional `If-None-Match` ETags on
   `GET /git/ref/heads/<branch_name>` per ADR 0020, never creating remote
   branches unprompted per ADR 0011), and explicit owner Recheck. While
   `state = 'drifted'`, all factory writes pause until the owner explicitly
   recovers:
   - `EXTERNAL_COMMITS_DETECTED` (valid `manifest.json`): owner invokes
     **Acknowledge drift** (`POST /api/connections/:id/artifacts/branch/acknowledge-drift`),
     which re-verifies `manifest.json` at `observed_head_sha` and advances
     `last_factory_commit_sha`.
   - `FOREIGN_BRANCH_CONTENT` (missing, malformed or mismatched
     `manifest.json`): acknowledge-drift is refused; the owner must inspect or
     remove the conflicting branch on GitHub and click **Recheck / Initialize**.
   - `BRANCH_DELETED`: owner invokes **Re-initialize**
     (`POST /api/connections/:id/artifacts/branch/initialize`), creating a
     fresh orphan branch while keeping previously confirmed `artifact_effects`
     rows intact as immutable history.
6. A screenshot uploaded from the create work-item composer MUST be stored via
   `ArtifactStore.putArtifact` under `attachments/<uuid>.<ext>` on the
   connection's bound artifact branch. The issue body MUST reference the image
   with a token-free GitHub repository URL pinned to the upload commit SHA:
   `https://<host>/<owner>/<repo>/raw/<commitSha>/attachments/<uuid>.<ext>`.
   It MUST NOT reference a moving branch URL, `data:` URI, arbitrary
   third-party URL supplied as a receipt, or `raw.githubusercontent.com` as a
   substitute for private repository authorization. Using the connected GitHub
   host covers both github.com and supported GitHub Enterprise hosts.
7. The server MUST validate decoded bytes, not only extension or declared MIME.
   Only signatures and valid image structure for PNG, JPEG, GIF and WebP are
   accepted. The detected type MUST agree with the declared MIME and determine
   the stored extension. One deterministic UUID path per idempotency key owns
   the stored file; the original filename MAY be retained only as bounded,
   sanitized display metadata and MUST NOT select a directory or extension.
8. Every upload request carries a client `requestId` and composer `batchId`.
   The server reserves an `artifact_effects` row before any GitHub write,
   recording `reserved` -> `in_flight` -> `confirmed` and treating lost
   outcomes as `uncertain`. This amends ADR 0018's effect uniqueness domain for
   repository artifact operations: the key is
   `(user_id, connection_id, scope_id, operation, request_id)` covering both
   `init_branch` (`namespace = 'manifest'`) and `put_artifact`
   (`namespace IN ('attachments', 'jobs', 'workers')`). Repeated owner requests
   reconcile candidate commit/blob/SHA-256 evidence rather than issuing blind
   duplicate commits, and MAY reperform only after provider evidence proves
   absence, with at most three attempts.
9. `factory.sqlite` holds only branch state and effect/receipt metadata in two
   tables owned by `repositories` (`artifact_branches` and `artifact_effects`),
   plus nullable `identities.login` owned by `identity` (ADR 0021). Image bytes
   and artifact payloads remain in the repository, never in SQLite, the data
   directory or the credential vault.
10. Each successful image MUST count against configurable defaults of 10 MiB
    per image and 10 images per work-item upload batch. The server is
    authoritative. The client MAY reject earlier to avoid an upload and MUST
    show the same clear error.
11. The portal MUST create an inline upload placeholder before the request and
    replace only that unique placeholder on success. It MUST remove only that
    placeholder on failure. It MUST NOT restore an old full-body snapshot or
    lose edits made after the request started.
12. Preview MUST use an authenticated same-origin proxy
    (`GET /api/connections/:id/attachments/:key/preview`) that accepts only an
    owned confirmed `artifact_effects.id` (`namespace = 'attachments'`) for the
    current connection, fetches the recorded blob at the pinned commit with the
    owner grant, verifies git-blob SHA and SHA-256 content digest, re-validates
    the image bytes, and returns a fixed image MIME type with
    `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. The
    preview mapping stays a temporary client concern; the description keeps the
    commit-pinned GitHub URL.
13. Create work item MUST receive the ids of uploads whose stable URLs are
    still referenced in the current body. The server MUST verify ownership,
    connection, active batch, count and an exact canonical image destination
    under `attachments/` after neutralization. Duplicate ids/URLs, a different
    commit/path or a foreign receipt MUST fail. A stored receipt whose Markdown
    was removed MUST NOT make submission fail.
14. Uploads, branch operations and issue publication MUST pass through the
    GitHub connector with the existing text neutralizer and no token in logs,
    events, DTOs, URLs, Markdown, manifests or tests. The preview proxy MUST
    NOT become a general URL fetcher.
15. The artifact branch MAY accumulate orphaned files under `attachments/` from
    abandoned drafts. The factory MUST NOT add automatic external cleanup in
    Phase 1 because an uncertain cleanup is another provider write; orphan
    retention MUST be documented and MUST NOT block issue creation.

## Alternatives considered

### Fork an attachment-only branch off `default_branch`

Forking a branch from `default_branch` and placing files in a hidden
subdirectory copies repository source code and `.github/workflows/` onto the
branch (which can trigger `on: push` CI workflows on uploads) and locks
storage to screenshots alone instead of a reusable multi-namespace artifact
store. Rejected.

### Bi-directional Git-ops branch (multi-writer)

Allowing the factory, direct `git push` edits and BYOC workers to push directly
to the artifact branch with rebase-retry. Rejected because multi-writer ref
contention complicates ADR 0018 reconciliation and weakens the ADR 0023 trust
boundary by treating collaborator or agent pushes as trusted factory
instructions.

### Commit to a dedicated path on the default branch

Simpler file creation and image URLs. Rejected because every artifact write
would create an ordinary default-branch commit and trigger repository
automation before the owner creates the issue.

### Store images in the factory data directory and serve stable URLs

Avoids repository commits, but GitHub-rendered images require GitHub to fetch
the URL without the factory portal cookie. Public or expiring URLs either break
private repository authorization or break old issues. Rejected.

### Use a third-party image host, `data:` URIs, or `blob:` URLs

Rejected. Third-party hosts move private repository context off the platform;
`data:` URIs are stripped or unreliable on GitHub; `blob:` URLs live only in
one browser session.

## Consequences

- **Good:** Orphan branches carry zero source code or `.github/workflows/`,
  eliminating CI workflow triggers on artifact uploads while preserving private
  repository access control and durable commit-pinned URLs.
- **Good:** Owner-scoped branch names (`software-factory-artifacts-<owner-alias>`)
  prevent collisions across separate factory instances on the same repository,
  and `manifest.json` + reserved `jobs/`/`workers/` namespaces let future
  phases build on the same branch, ledger and port without schema or branch
  migrations.
- **Good:** CAS Git Data API writes and pause-on-drift prevent silently
  absorbing unreviewed external commits and enforce single-writer integrity.
- **Cost:** A separate orphan branch accumulates append-only blobs/commits and
  retains abandoned draft uploads. The implementation maintains branch health
  state (`artifact_branches`), generalized effect receipts (`artifact_effects`),
  and explicit maintenance routes alongside the narrow preview proxy.
- **Risk:** GitHub's private repository raw/image route can differ from a
  public repository route. Before Phase 1 merges, a live authenticated
  private-repository smoke proof MUST verify both nonzero rendered pixels for
  an authorized viewer on the connected GitHub host and zero CI workflow
  triggers on orphan-branch push.
- **Security:** Preview is a constrained receipt lookup with blob-SHA, SHA-256
  and image re-validation, not an SSRF surface; `manifest.json` reads are
  size-capped (64 KiB) and schema-validated; external commits pause writes as
  `drifted` rather than being auto-trusted.
- **Follow-ups:** Phase 2 adds the Azure DevOps `ArtifactStore` adapter behind
  the same port; Phase 3 consumes `jobs/<job-id>.yaml`; Phase 4 consumes
  `workers/<worker-id>/...` over the iroh runner link.

## Diagrams

See the component, connect/sync, draft/publish and trust-boundary diagrams in
[C3a](../../architecture/diagrams/c3a-factory-server-components.md),
[S2](../../architecture/diagrams/s2-connect-a-repository-and-sync.md),
[S4](../../architecture/diagrams/s4-draft-and-publish-a-work-item.md),
[T1](../../architecture/diagrams/t1-trust-boundaries-and-data-flows.md), and the
[artifact branch storage design spec](../../superpowers/specs/2026-12-09-artifact-branch-storage-design.md).

## References

- [Artifact branch storage design spec](../../superpowers/specs/2026-12-09-artifact-branch-storage-design.md)
- [ADR 0002: A Svelte static app on the factory origin](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md)
- [ADR 0004: Embedded SQLite with a separate vault](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md)
- [ADR 0008: Runners reach the factory over one iroh link](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md)
- [ADR 0011: One owner per factory and every capability on](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)
- [ADR 0014: Draft and publish work items](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
- [ADR 0015: One connector per platform](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)
- [ADR 0018: One state machine and effect ledger](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
- [ADR 0020: Background polling and event streams](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)
- [ADR 0021: Module-owned tables and timestamped migrations](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)
- [ADR 0022: Short-lived owner grant tokens](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)
- [ADR 0023: Untrusted text and trust boundaries](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [Architecture data model](../../architecture/data-model.md)
- [Threat model](../../architecture/threat-model.md)

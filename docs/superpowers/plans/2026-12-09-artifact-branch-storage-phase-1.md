# Repository-Backed Artifact Branch Storage (Phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expand PR #92 (`copilot/allow-screenshot-attachments`) from a hardcoded attachment-only branch into a reusable, owner-scoped orphan branch (`software-factory-artifacts-<owner-alias>`) with eager post-connect provisioning, compare-and-swap Git Data API writes, drift detection/recovery, and refactored work-item screenshot uploads.

**Architecture:** The `repositories` module exposes a single-writer, per-repo serialized `ArtifactStore` backed by two SQLite tables (`artifact_branches` and generalized `artifact_effects`) and GitHub's Git Data API (`parents: []` for orphan initialization; `parents: [last_factory_commit_sha]` + `PATCH /git/refs` with `force: false` for CAS writes). The `identity` module captures and backfills the portal owner's `identities.login` via a dedicated port so every connected repository binds a stable `software-factory-artifacts-<sanitized-login>` branch name. PR #92's screenshot upload, preview proxy, canonical Markdown publication binding, and `IssuesPage.svelte` composer sit cleanly on top of the `attachments/` namespace, while `jobs/` and `workers/` are reserved in `manifest.json` and SQLite constraints for follow-on PRs (Phases 2–4).

**Tech Stack:** Node 24.22.3, TypeScript 6.0.3, Fastify 5.12.8, better-sqlite3 13.2.0, TypeBox 1.4.7, Svelte 5.58.0, Vitest 5.1.1 (server + browser mode), Playwright 1.65.1.

**Spec:** `docs/superpowers/specs/2026-12-09-artifact-branch-storage-design.md`

**Branch Prerequisite:** Check out PR #92 (`copilot/allow-screenshot-attachments`) in an isolated worktree (`superpowers:using-git-worktrees`) and merge/rebase `main` so schema version 27 (`20261209083000-runs-insights-scope.sql`) is in place before adding migrations 28 and 29.

## Global Constraints

- **Node version:** Run all tests and checks on pinned Node `24.22.3` (`package.json` `engines.node`).
- **Quality gates:** `npm run check` (`tsc --noEmit && tsc -p tsconfig.test.json && svelte-check --tsconfig ./tsconfig.web.json`), `npm run coverage` (95% lines/statements/branches/functions separately for server and UI), `npm run build`, and `npm run test:browser` must all pass.
- **Branch naming:** `software-factory-artifacts-<owner-alias>` where `<owner-alias>` is lowercased, sanitized to `[a-z0-9-]`, collapsed/trimmed of `-`, capped at 39 chars, derived from the portal owner's `identities.login`, and permanently bound per `connection_id` in `artifact_branches`.
- **Orphan branch invariant:** Root commit MUST have `parents: []` and contain only `manifest.json` (schema v1). Never fork `default_branch`, never `force: true` on ref updates, never reset or delete the remote branch.
- **No secrets/transcripts:** Never write tokens, secrets, prompts, or transcripts to `manifest.json`, commit messages, artifacts, logs, events, or DTOs.
- **Optional write permission:** `contents: write` remains optional in `oauth.ts` (`verifyRepository`); read-only repos, missing `contents: write`, 0-commit empty repos, and ruleset blocks must degrade only `artifact_branches` to `unavailable`, never fail connect or mark `repo_connections` as `needs_auth`.
- **Owner-action boundary (ADR 0011):** Automatic background Sync (`recoverAutomatically`) runs read-only `inspectBranch` only; never creates remote branches unprompted.
- **Migrations & `.containerignore`:** Forward-only timestamped SQL files registered in `src/server/persistence/migrations.ts`, covered in `migrations.test.ts`, and allowlisted in `.containerignore` (every added/removed file under `src/` must update `.containerignore`).
- **Attachments defaults:** 10 MiB max per image, 10 images per upload batch, PNG/JPEG/GIF/WebP decoded byte validation, commit-pinned `https://<host>/<owner>/<repo>/raw/<commitSha>/attachments/<uuid>.<ext>` URLs, authenticated receipt-bound preview proxy with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

## Review Focus

1. **Concurrent external commit racing an attachment upload (TOCTOU drift):** Remote `HEAD` moves between pre-check and `PATCH /git/refs` (`force: false` returns `422`) → upload fails with `ARTIFACT_BRANCH_DRIFTED`, `artifact_branches.state` becomes `drifted` (`EXTERNAL_COMMITS_DETECTED`), and `last_factory_commit_sha` does NOT advance over the unreviewed commit. *(Pinned in Task 4.)*
2. **Write-only `403` on read-only repo or missing `contents: write` permission:** `GET /repos/{owner}/{repo}` succeeds while `POST /git/blobs` or `POST /git/refs` returns `403` → `artifact_branches.state` becomes `unavailable` (`MISSING_WRITE_PERMISSION` or `RULESET_BLOCKED`) while `repo_connections` stays `connected` (never flipped to `needs_auth`). *(Pinned in Tasks 4 & 6.)*
3. **Pre-migration owner with `identities.login = NULL` + transient `/user` outage:** `resolveOwnerAlias` hits a 503/timeout on `GET /user` → `ensureBranch` fails closed to `needs_recovery` instead of falling back to `display_name` and permanently minting the wrong branch name. *(Pinned in Tasks 2 & 4.)*
4. **0-commit empty repository on connect and upload:** GitHub returns `409` ("Git Repository is empty") on `POST /git/blobs` → connect completes normally, `artifact_branches` records `state = 'unavailable'`, `reason_code = 'EMPTY_REPOSITORY'`, `uploadAttachment` returns `CAPABILITY_UNAVAILABLE`, and `main` is untouched. *(Pinned in Tasks 4 & 6.)*
5. **Mid-flight crash during `init_branch` (`provisioning` on restart) and `FOREIGN_BRANCH_CONTENT` refusal:** Process restarts with `artifact_branches.state = 'provisioning'` and `init_branch` effect `in_flight` → `recoverInterrupted()` transitions to `needs_recovery` / `uncertain`; subsequent Recheck validates `manifest.json`, and `acknowledgeDrift` refuses `FOREIGN_BRANCH_CONTENT`. *(Pinned in Tasks 3 & 4.)*

---

## File Structure

| Action | File | Responsibility |
|---|---|---|
| Create | `src/shared/artifacts.ts` & `src/shared/artifacts.test.ts` | Owner alias sanitizer, branch name builder, `manifest.json` schema/parser, namespace path validator, branch state/reason constants. |
| Modify | `src/shared/attachments.ts` & `src/shared/attachments.test.ts` | Switch `ATTACHMENT_DIRECTORY` to `attachments`, remove hardcoded `ATTACHMENT_BRANCH`, reuse `src/shared/artifacts.ts` path checks, keep image preflight/limits. |
| Modify | `src/shared/api/schemas.ts` & `src/shared/api/schemas.test.ts` | Add `ArtifactBranchStatus` schema, optional `artifactBranch` on connection items, and branch maintenance response schemas. |
| Create | `src/server/persistence/20261209170000-identity-login.sql` | Migration 28: add nullable `login TEXT` column to `identities`. |
| Create | `src/server/persistence/20261209170100-repositories-artifact-branch-store.sql` | Migration 29: create `artifact_branches`, `artifact_effects`, and `artifact_effects_unsettled` index (replaces PR #92's `20261206205700-attachment-effects.sql`). |
| Delete | `src/server/persistence/20261206205700-attachment-effects.sql` | Replaced by Migration 29 before PR #92 merges. |
| Modify | `src/server/persistence/migrations.ts` & `migrations.test.ts` | Register migrations 28 & 29 and required tables/indexes (`artifact_branches`, `artifact_effects`, `artifact_effects_unsettled`). |
| Modify | `src/server/identity/oauth.ts`, `records.ts`, `store.ts`, `module.ts` (+ tests) | Capture `person.login` on GitHub sign-in, persist `identities.login`, expose `resolveOwnerAlias(requester)` with fail-closed `/user` backfill. |
| Modify | `src/server/runs/github/rest.ts` & `rest.test.ts` | Support optional `ifNoneMatch` header + `etag` response header + `304` handling (and PR #92's `accept` header) in `createGitHubRest`. |
| Create | `src/server/repositories/artifact-branch-store.ts` & `.test.ts` | SQLite store owning `artifact_branches` CRUD, state transitions, and startup `recoverInterrupted()`. |
| Create | `src/server/repositories/artifact-effects.ts` & `.test.ts` | Generalized SQLite store owning `artifact_effects` (`init_branch` + `put_artifact` across namespaces). |
| Create | `src/server/repositories/artifact-github.ts` & `.test.ts` | GitHub `ArtifactStore` core: per-repo lock, orphan `ensureBranch`, conditional ETag `inspectBranch`, `acknowledgeDrift`, Git Data API CAS `putArtifact`, `readArtifact`. |
| Create | `src/server/repositories/artifact-attachments.ts` & `.test.ts` | Work-item screenshot facade over `ArtifactStore` (`uploadAttachment`, `recheckAttachment`, `cancelAttachment`, `previewAttachment`) using PR #92's `attachment-image-validation.ts`. |
| Delete | `src/server/repositories/attachment-github.ts`, `attachment-github.test.ts`, `attachment-effects.ts`, `attachment-effects.test.ts` | Superseded by `artifact-branch-store.ts`, `artifact-effects.ts`, `artifact-github.ts`, and `artifact-attachments.ts`. |
| Modify | `src/server/repositories/attachment-publication.ts` & `.test.ts` | Validate `attachments/<uuid>.<ext>` canonical URLs against `artifact_effects` (`namespace = 'attachments'`) and bound `artifact_branches`. |
| Modify | `src/server/repositories/sync.ts` & `sync.test.ts` | Call read-only `inspectBranch` in automatic background Sync and `ensureBranch`/`inspectBranch` in explicit owner Sync. |
| Modify | `src/server/identity/portal.ts`, `portal.test.ts`, `src/server/http/portal-modules.ts`, `problems.ts`, `routes.ts`, `management-routes.ts`, `src/server/main.ts` (+ tests) | Wire `ArtifactStore`, async post-connect `ensureBranch` in both OAuth and Management device-flow routes, graceful shutdown draining, startup recovery, and artifact-branch HTTP endpoints. |
| Modify | `src/web/settings/Management.svelte`, `Management.test.ts`, `src/web/work/IssuesPage.svelte`, `WorkPages.test.ts`, `src/web/AppShell.e2e.test.ts` | Display per-connection artifact branch status + Initialize/Recheck/Acknowledge-drift actions; handle branch-unavailable/drifted problems in composer. |
| Modify | `.containerignore`, `GLOSSARY.md`, `docs/adr/README.md`, `docs/plans/issue-91/adr.md`, `docs/architecture/{README,data-model,threat-model}.md`, 4 Mermaid diagrams | Keep container build allowlist, glossary, ADRs, and architecture diagrams synchronized. |

---

### Task 1: Shared Artifact Branch & Namespace Contracts

**Files:**
- Create: `src/shared/artifacts.ts`
- Test: `src/shared/artifacts.test.ts`
- Modify: `src/shared/attachments.ts`
- Test: `src/shared/attachments.test.ts`
- Modify: `src/shared/api/schemas.ts`
- Test: `src/shared/api/schemas.test.ts`

**Interfaces:**
- Consumes: `src/shared/api/schemas.ts` (`id`, `strictObject`), `src/shared/attachment-limits.ts` (`ATTACHMENT_MAX_BYTES`, `ATTACHMENT_MAX_COUNT`).
- Produces (`src/shared/artifacts.ts`):
  - `ARTIFACT_BRANCH_PREFIX = 'software-factory-artifacts-'`
  - `ARTIFACT_MANIFEST_PATH = 'manifest.json'`
  - `ARTIFACT_MANIFEST_SCHEMA_VERSION = 1`
  - `artifactNamespaces = ['attachments', 'jobs', 'workers'] as const`; `type ArtifactNamespace`
  - `artifactBranchStates = ['pending', 'provisioning', 'ready', 'drifted', 'unavailable', 'needs_recovery'] as const`; `type ArtifactBranchState`
  - `artifactBranchReasons = ['MISSING_WRITE_PERMISSION', 'EMPTY_REPOSITORY', 'RULESET_BLOCKED', 'PLATFORM_UNSUPPORTED', 'EXTERNAL_COMMITS_DETECTED', 'FOREIGN_BRANCH_CONTENT', 'BRANCH_DELETED', 'OWNER_ALIAS_UNAVAILABLE', 'PROVISIONING_UNCERTAIN'] as const`; `type ArtifactBranchReasonCode`
  - `sanitizeOwnerAlias(raw: string): string | null`
  - `fallbackOwnerAliasFromHash(hexDigest: string): string` (pure browser-safe helper returning `'owner-' + hexDigest.slice(0, 8)`; no `node:*` imports in `src/shared/`, server computes `sha256Hex(subject)`)
  - `artifactBranchName(ownerAlias: string): string`
  - `assertArtifactPath(namespace: ArtifactNamespace, path: string): string`
  - `ArtifactManifest` (TypeBox schema + type), `buildArtifactManifest(input: { ownerAlias: string; provider: 'github' | 'azure_devops'; repositoryId: string; createdAt: string }): ArtifactManifest`
  - `parseArtifactManifest(rawText: string, expected: { ownerAlias: string; provider: 'github' | 'azure_devops'; repositoryId: string }): ArtifactManifest | null`
- Produces (`src/shared/attachments.ts`):
  - `ATTACHMENT_DIRECTORY = 'attachments'` (replaces `.software-factory/attachments`; remove `ATTACHMENT_BRANCH`)
  - `createAttachmentPath(effectId: string, mimeType: AttachmentMimeType): string` returning `attachments/<uuid>.<ext>`
- Produces (`src/shared/api/schemas.ts`):
  - `ApiSchemas.artifactBranchStatus` (TypeBox schema for `ArtifactBranchStatus`: `connectionId`, `branchName`, `ownerAlias`, `state`, `reasonCode`, `rootCommitSha`, `lastFactoryCommitSha`, `observedHeadSha`, `lastVerifiedAt`)
  - Optional `artifactBranch` property on each item of `ApiSchemas.connections`.

- [ ] **Step 1: Write failing tests in `src/shared/artifacts.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import {
  artifactBranchName, assertArtifactPath, buildArtifactManifest,
  fallbackOwnerAliasFromHash, parseArtifactManifest, sanitizeOwnerAlias,
} from './artifacts.js';

describe('shared artifact contracts', () => {
  it('sanitizes owner aliases to [a-z0-9-] capped at 39 chars', () => {
    expect(sanitizeOwnerAlias('Arolariu')).toBe('arolariu');
    expect(sanitizeOwnerAlias('  Alex__Olariu!  ')).toBe('alex-olariu');
    expect(sanitizeOwnerAlias('a'.repeat(50))).toHaveLength(39);
    expect(sanitizeOwnerAlias('---!!!---')).toBeNull();
    expect(fallbackOwnerAliasFromHash('abcdef0123456789')).toBe('owner-abcdef01');
  });

  it('builds owner-scoped branch names and rejects invalid aliases', () => {
    expect(artifactBranchName('arolariu')).toBe('software-factory-artifacts-arolariu');
    expect(() => artifactBranchName('Bad/Alias')).toThrow();
  });

  it('validates namespace-prefixed POSIX paths and rejects traversal', () => {
    expect(assertArtifactPath('attachments', 'attachments/a.png')).toBe('attachments/a.png');
    expect(assertArtifactPath('jobs', 'jobs/nightly.yaml')).toBe('jobs/nightly.yaml');
    expect(assertArtifactPath('workers', 'workers/worker-1/skills/lint/SKILL.md')).toBe('workers/worker-1/skills/lint/SKILL.md');
    for (const bad of ['jobs/x.yaml', 'attachments/../jobs/x.yaml', '/attachments/a.png', 'attachments\\a.png', 'attachments/./a.png', 'attachments/a\0.png']) {
      expect(() => assertArtifactPath('attachments', bad)).toThrow();
    }
  });

  it('builds and validates manifest.json against owner, provider, and repositoryId', () => {
    const manifest = buildArtifactManifest({
      ownerAlias: 'arolariu', provider: 'github', repositoryId: '42', createdAt: '2026-12-09T00:00:00.000Z',
    });
    const text = JSON.stringify(manifest);
    expect(parseArtifactManifest(text, { ownerAlias: 'arolariu', provider: 'github', repositoryId: '42' })).toEqual(manifest);
    expect(parseArtifactManifest(text, { ownerAlias: 'other', provider: 'github', repositoryId: '42' })).toBeNull();
    expect(parseArtifactManifest(text, { ownerAlias: 'arolariu', provider: 'github', repositoryId: '99' })).toBeNull();
    expect(parseArtifactManifest('{bad', { ownerAlias: 'arolariu', provider: 'github', repositoryId: '42' })).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/shared/artifacts.test.ts`
Expected: FAIL with module `./artifacts.js` not found.

- [ ] **Step 3: Implement `src/shared/artifacts.ts`, update `src/shared/attachments.ts` and `src/shared/api/schemas.ts`**

- Implement `src/shared/artifacts.ts` with pure browser-safe TypeScript (no `node:*` imports) matching the `Produces` block above. `parseArtifactManifest` parses JSON, checks `Value.Check(ArtifactManifest, parsed)`, and verifies `kind === 'software-factory-artifacts'`, `schemaVersion === 1`, and exact equality on `ownerAlias`, `provider`, and `repositoryId`.
- Update `src/shared/attachments.ts`: set `ATTACHMENT_DIRECTORY = 'attachments'`, remove `ATTACHMENT_BRANCH`, validate generated path via `assertArtifactPath('attachments', ...)`, and update `src/shared/attachments.test.ts` for `attachments/<uuid>.<ext>`.
- Update `src/shared/api/schemas.ts`: add `artifactBranchStatus` (strictObject matching `ArtifactBranchStatus`) and optional `artifactBranch: Type.Optional(Type.Union([artifactBranchStatus, Type.Null()]))` on `connections.items`, plus unit tests in `src/shared/api/schemas.test.ts`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/shared/artifacts.test.ts src/shared/attachments.test.ts src/shared/api/schemas.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/shared/artifacts.ts src/shared/artifacts.test.ts src/shared/attachments.ts src/shared/attachments.test.ts src/shared/api/schemas.ts src/shared/api/schemas.test.ts
git commit -m "feat(shared): add artifact branch contracts and generalize attachment paths"
```

---

### Task 2: Identity `login` Column, Migration 28, and `resolveOwnerAlias` Port

**Files:**
- Create: `src/server/persistence/20261209170000-identity-login.sql`
- Modify: `src/server/persistence/migrations.ts`
- Modify: `src/server/persistence/migrations.test.ts`
- Modify: `src/server/identity/oauth.ts` & `oauth.test.ts`
- Modify: `src/server/identity/records.ts`
- Modify: `src/server/identity/store.ts`
- Modify: `src/server/identity/module.ts` & `module.test.ts`

**Interfaces:**
- Consumes: `sanitizeOwnerAlias`, `fallbackOwnerAliasFromHash` (`src/shared/artifacts.ts`); `sha256Hex` (`src/server/digest.ts`).
- Produces:
  - Migration 28 (`20261209170000-identity-login.sql`): `ALTER TABLE identities ADD COLUMN login TEXT;`
  - `VerifiedAuthorization.login?: string | null` in `src/server/identity/oauth.ts` (populated from GitHub `person['login']` when string)
  - `identity.resolveOwnerAlias(requester: Requester): Promise<{ ownerAlias: string; source: 'stored' | 'backfilled' | 'fallback' }>` on `createIdentityModule` in `src/server/identity/module.ts`.

- [ ] **Step 1: Write failing tests in `src/server/identity/oauth.test.ts` and `src/server/identity/module.test.ts`**

Add tests asserting:
1. `oauth.test.ts`: `verifyIdentity` on GitHub returns `login: 'arolariu'` separately from `label: 'Alex Olariu'` when GitHub `/user` has `{ id: 1, name: 'Alex Olariu', login: 'arolariu' }`.
2. `module.test.ts`:
   - `resolveOwnerAlias(requester)` returns `{ ownerAlias: 'arolariu', source: 'stored' }` when the portal identity has `login = 'arolariu'`, even if `display_name = 'Alex Olariu'`.
   - **Review Focus #3:** When a pre-migration portal identity has `login = NULL` and `GET /user` returns HTTP `503` (transient error), `resolveOwnerAlias` throws `ApiFailure('PROVIDER_ERROR')` and leaves `identities.login` as `NULL` (does NOT fall back to `display_name`).
   - When `login = NULL` and `GET /user` succeeds with `{ id: ..., login: 'Arolariu' }`, `resolveOwnerAlias` updates `identities.login = 'Arolariu'` and returns `{ ownerAlias: 'arolariu', source: 'backfilled' }`.
   - When `GET /user` returns HTTP 200 with no `login` field, `resolveOwnerAlias` falls back deterministically to sanitized `display_name` (or `fallbackOwnerAliasFromHash(sha256Hex(subject))`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/identity/oauth.test.ts src/server/identity/module.test.ts`
Expected: FAIL (`resolveOwnerAlias` not defined, `login` column missing).

- [ ] **Step 3: Implement migration 28 and `identity.resolveOwnerAlias`**

- Create `src/server/persistence/20261209170000-identity-login.sql` (`ALTER TABLE identities ADD COLUMN login TEXT;`) and register as version 28 in `migrations.ts` (update `migrations.test.ts` version assertions).
- In `oauth.ts`: return `login: typeof person['login'] === 'string' && person['login'].trim() ? person['login'].trim() : null` on `VerifiedAuthorization` (GitHub), and expose `fetchProfileLogin(registration, accessToken): Promise<{ login: string | null }>` on `createOAuthTransport` (throws `ApiFailure('PROVIDER_ERROR' | 'RATE_LIMITED' | 'ACCESS_DENIED')` on non-2xx/network errors).
- In `records.ts` and `store.ts`: read and upsert `identities.login` (preserving existing non-null `login` if a subsequent upsert passes `null` via `COALESCE(excluded.login, identities.login)`).
- In `module.ts`: implement `resolveOwnerAlias(requester)` querying the portal identity (`issuer LIKE 'portal:%'`), using `login` if present, otherwise calling `readTokens` on the active portal grant + `transport.fetchProfileLogin`, persisting `identities.login` on success, failing closed on transient errors, and sanitizing with `sanitizeOwnerAlias` / `fallbackOwnerAliasFromHash(sha256Hex(person.subject))`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/identity/oauth.test.ts src/server/identity/module.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/persistence/20261209170000-identity-login.sql src/server/persistence/migrations.ts src/server/persistence/migrations.test.ts src/server/identity/oauth.ts src/server/identity/oauth.test.ts src/server/identity/records.ts src/server/identity/store.ts src/server/identity/module.ts src/server/identity/module.test.ts
git commit -m "feat(identity): capture owner login and expose resolveOwnerAlias backfill port"
```

---

### Task 3: Migration 29 & SQLite Stores (`artifact_branches` and `artifact_effects`)

**Files:**
- Create: `src/server/persistence/20261209170100-repositories-artifact-branch-store.sql`
- Delete: `src/server/persistence/20261206205700-attachment-effects.sql` (from PR #92)
- Modify: `src/server/persistence/migrations.ts` & `migrations.test.ts`
- Create: `src/server/repositories/artifact-branch-store.ts` & `artifact-branch-store.test.ts`
- Create: `src/server/repositories/artifact-effects.ts` & `artifact-effects.test.ts`

**Interfaces:**
- Consumes: `ARTIFACT_BRANCH_PREFIX`, `ARTIFACT_MANIFEST_PATH`, `ARTIFACT_MANIFEST_SCHEMA_VERSION`, `artifactBranchName`, `assertArtifactPath`, `type ArtifactBranchReasonCode`, `type ArtifactBranchState`, `type ArtifactNamespace` (`src/shared/artifacts.ts`); `validateAttachmentCount`, `sanitizeAttachmentDisplayName` (`src/shared/attachments.ts`).
- Produces (`src/server/repositories/artifact-branch-store.ts`):
  - `export type ArtifactBranchRecord = { connectionId: string; userId: string; host: string; ownerAlias: string; branchName: string; manifestVersion: number; state: ArtifactBranchState; reasonCode: ArtifactBranchReasonCode | null; rootCommitSha: string | null; lastFactoryCommitSha: string | null; observedHeadSha: string | null; etag: string | null; lastVerifiedAt: number | null; createdAt: number; updatedAt: number }`
  - `createArtifactBranchStore(db: SQLite.Database, now?: () => number): ArtifactBranchStore` with methods: `get(connectionId)`, `getForUser(connectionId, userId)`, `listForUser(userId)`, `ensureRecord(input: { connectionId: string; userId: string; host: string; ownerAlias: string })`, `markProvisioning(connectionId)`, `markReady(connectionId, patch: { rootCommitSha?: string | null; lastFactoryCommitSha: string; observedHeadSha: string; etag?: string | null })`, `markUnavailable(connectionId, reasonCode: ArtifactBranchReasonCode)`, `markNeedsRecovery(connectionId, reasonCode: ArtifactBranchReasonCode)`, `markDrifted(connectionId, patch: { reasonCode: ArtifactBranchReasonCode; observedHeadSha: string | null; etag?: string | null })`, `advanceFactoryHead(connectionId, patch: { commitSha: string; etag?: string | null })`, `recordVerification(connectionId, patch: { observedHeadSha: string; etag?: string | null })`, `recoverInterrupted(): number`.
- Produces (`src/server/repositories/artifact-effects.ts`):
  - `export type ArtifactEffectOperation = 'init_branch' | 'put_artifact'`
  - `export type ArtifactEffectNamespace = 'manifest' | ArtifactNamespace`
  - `export type ArtifactEffectState = 'reserved' | 'in_flight' | 'confirmed' | 'uncertain' | 'failed' | 'abandoned'`
  - `export class ArtifactRequestIdReuseError extends Error`
  - `createArtifactEffectStore(db: SQLite.Database, now?: () => number): ArtifactEffectStore` with methods: `reserve(input)`, `get(id)`, `findByKey(userId, connectionId, scopeId, operation, requestId)`, `begin(id)`, `recordCandidate(id, blobSha, commitSha)`, `confirm(id, evidence)`, `uncertain(id, evidence)`, `fail(id, evidence)`, `releaseForRetry(id, evidence)`, `abandon(id)`, `confirmedCount(userId, connectionId, scopeId, namespace)`, `recoverInterrupted(): number`.

- [ ] **Step 1: Write failing tests in `artifact-branch-store.test.ts` and `artifact-effects.test.ts`**

Include tests verifying:
1. `artifact-branch-store.test.ts`:
   - `ensureRecord` inserts `state = 'pending'` with `branch_name = 'software-factory-artifacts-' || ownerAlias` and is idempotent (keeps originally bound `branch_name` even if called again with a different `ownerAlias`).
   - State transitions (`pending` → `provisioning` → `ready`, `ready` → `drifted`, `drifted` → `ready` via `markReady`, `unavailable` with `EMPTY_REPOSITORY` / `MISSING_WRITE_PERMISSION`).
   - **Review Focus #5:** `recoverInterrupted()` transitions all `provisioning` rows to `needs_recovery` (`reason_code = 'PROVISIONING_UNCERTAIN'`) and returns the updated row count while leaving `ready`, `drifted`, and `unavailable` rows untouched.
2. `artifact-effects.test.ts`:
   - `reserve` enforces uniqueness on `(user_id, connection_id, scope_id, operation, request_id)`, returns the existing effect on equivalent retry, throws `ArtifactRequestIdReuseError` on mismatched content/path, and enforces `ATTACHMENT_MAX_COUNT` (10) across `('reserved', 'in_flight', 'uncertain', 'confirmed')` for `namespace = 'attachments'`.
   - SQLite `CHECK` constraints enforce `state = 'confirmed'` iff `blob_sha`, `commit_sha`, `evidence_kind = 'path_confirmed'`, and `evidence_commit_sha = commit_sha` are all present, and reject `attempts > 3` or traversal paths.
   - `recoverInterrupted()` transitions all `in_flight` rows to `uncertain` (`evidence_kind = 'provider_unavailable'`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/repositories/artifact-branch-store.test.ts src/server/repositories/artifact-effects.test.ts`
Expected: FAIL (modules and tables missing).

- [ ] **Step 3: Create Migration 29 and implement both SQLite stores**

- Delete PR #92's `20261206205700-attachment-effects.sql`; create `20261209170100-repositories-artifact-branch-store.sql` with `STRICT` tables `artifact_branches` and `artifact_effects` plus `artifact_effects_unsettled` partial index matching spec §6.5.
- Register Migration 29 in `migrations.ts`, update `requiredTables` (`artifact_branches`, `artifact_effects`) and `requiredIndexes` (`artifact_effects_unsettled`), and update `migrations.test.ts`.
- Implement `artifact-branch-store.ts` and `artifact-effects.ts` using prepared statements and `db.transaction(...).immediate()` for guarded writes.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/repositories/artifact-branch-store.test.ts src/server/repositories/artifact-effects.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add -A src/server/persistence/ src/server/repositories/artifact-branch-store.ts src/server/repositories/artifact-branch-store.test.ts src/server/repositories/artifact-effects.ts src/server/repositories/artifact-effects.test.ts
git commit -m "feat(persistence): add artifact_branches and generalized artifact_effects stores"
```

---

### Task 4: GitHub Orphan-Branch `ArtifactStore` Core (`ensureBranch`, `inspectBranch`, `acknowledgeDrift`, CAS `putArtifact`)

**Files:**
- Modify: `src/server/runs/github/rest.ts` & `rest.test.ts`
- Create: `src/server/repositories/artifact-github.ts`
- Test: `src/server/repositories/artifact-github.test.ts`

**Interfaces:**
- Consumes: `ArtifactBranchStore` (Task 3), `ArtifactEffectStore` (Task 3), `resolveOwnerAlias` (Task 2), `createGitHubRest` (`src/server/runs/github/rest.ts`), `buildArtifactManifest`, `parseArtifactManifest`, `ARTIFACT_MANIFEST_PATH` (Task 1), `RepositoryAccess` (`src/server/repositories/provider.ts`).
- Produces (`src/server/runs/github/rest.ts`):
  - Extend `GitHubRest.request` options with `accept?: string` and `ifNoneMatch?: string`, and response with `etag: string | null` (returning `{ status: 304, data: undefined as T, link: null, etag }` when `304` is in `acceptedStatuses`).
- Produces (`src/server/repositories/artifact-github.ts`):
  - `createArtifactGitHubService(options: { branches: ArtifactBranchStore; effects: ArtifactEffectStore; resolve(requester, connectionId): Promise<{ connection: RepositoryAccess; token: string }>; resolveOwnerAlias(requester): Promise<{ ownerAlias: string }>; fetcher?: typeof fetch; now?: () => number })` returning:
    - `getBranchStatus(requester, connectionId): ArtifactBranchStatus | null`
    - `ensureBranch(requester, connectionId, options?: { requestId?: string; allowReinitAfterDelete?: boolean }): Promise<ArtifactBranchStatus>`
    - `inspectBranch(requester, connectionId): Promise<ArtifactBranchStatus>`
    - `acknowledgeDrift(requester, connectionId): Promise<ArtifactBranchStatus>`
    - `putArtifact(requester, connectionId, input: { scopeId: string; namespace: ArtifactNamespace; requestId: string; repositoryPath: string; displayName: string; mimeType: string; bytes: Buffer; commitMessage: string; enforceAttachmentBatchLimit?: boolean }): Promise<{ effect: ArtifactEffect; branch: ArtifactBranchRecord; connection: RepositoryAccess }>`
    - `readArtifactBlob(requester, connectionId, effect: ArtifactEffect): Promise<Buffer>`
    - `recheckEffect(requester, connectionId, effectId: string): Promise<{ effect: ArtifactEffect; connection: RepositoryAccess }>`
    - `abandonEffect(requester, connectionId, effectId: string): Promise<void>`

- [ ] **Step 1: Write failing tests in `src/server/runs/github/rest.test.ts` and `src/server/repositories/artifact-github.test.ts`**

Include tests covering:
1. `rest.test.ts`: sends `If-None-Match` when provided, accepts `304` without JSON parse error, and surfaces `etag` response header.
2. `artifact-github.test.ts`:
   - `ensureBranch` creates a true orphan branch via `POST /git/blobs` → `POST /git/trees` (assert NO `base_tree` key) → `POST /git/commits` (assert `parents: []`) → `POST /git/refs` (`refs/heads/software-factory-artifacts-arolariu`), re-reads & verifies `manifest.json`, and returns `state: 'ready'`.
   - `ensureBranch` adopts an existing branch whose `manifest.json` matches `(ownerAlias, provider, repositoryId)`; refuses and marks `drifted` (`FOREIGN_BRANCH_CONTENT`) when `manifest.json` is missing or mismatched without issuing any write.
   - **Review Focus #4:** `ensureBranch` on a 0-commit repo (`POST /git/blobs` returns `409`) marks `unavailable` (`EMPTY_REPOSITORY`) and never writes `main`.
   - **Review Focus #2:** `ensureBranch` when `repo.permissions.push === false` or when `POST /git/refs` returns `403` (while `GET /repos/...` succeeded) marks `artifact_branches` as `unavailable` (`MISSING_WRITE_PERMISSION` or `RULESET_BLOCKED`) and does NOT throw `ACCESS_DENIED` connection denial.
   - **Review Focus #3:** `ensureBranch` when `resolveOwnerAlias` throws transient `PROVIDER_ERROR` marks `needs_recovery` (`OWNER_ALIAS_UNAVAILABLE`) without calling GitHub write endpoints.
   - `inspectBranch` sends `If-None-Match` and keeps `ready` on `304`; marks `drifted` (`BRANCH_DELETED`) on `404`; marks `drifted` (`EXTERNAL_COMMITS_DETECTED`) when `headSha !== lastFactoryCommitSha` with valid manifest, and `FOREIGN_BRANCH_CONTENT` when manifest is corrupted.
   - **Review Focus #5:** `acknowledgeDrift` accepts `EXTERNAL_COMMITS_DETECTED` (advancing `lastFactoryCommitSha = observedHeadSha` → `ready`) and refuses `FOREIGN_BRANCH_CONTENT` with `ApiFailure('ARTIFACT_BRANCH_DRIFTED')`. `ensureBranch({ allowReinitAfterDelete: true })` recovers `BRANCH_DELETED` with a fresh orphan commit without mutating prior confirmed `artifact_effects`.
   - **Review Focus #1:** `putArtifact` uses Git Data API (`base_tree: lastFactoryCommitSha`, `parents: [lastFactoryCommitSha]`, `PATCH /git/refs` with `force: false`). When `PATCH /git/refs` returns `422` (concurrent external commit), `putArtifact` fails with `ARTIFACT_BRANCH_DRIFTED`, marks branch `drifted` (`EXTERNAL_COMMITS_DETECTED`), and leaves `lastFactoryCommitSha` unchanged.
   - `putArtifact` refuses writes while branch is `drifted` (`ARTIFACT_BRANCH_DRIFTED`), `unavailable` (`CAPABILITY_UNAVAILABLE`), or `needs_recovery` (`ARTIFACT_BRANCH_NEEDS_RECOVERY`, after read-only reconciliation confirms still unsettled).
   - `putArtifact` verifies git-blob SHA-1 and SHA-256 digest on read-back before confirming effect and advancing `lastFactoryCommitSha`; enforces per-repo serialization lock across concurrent calls; strips/forbids non-GitHub or Azure DevOps connections cleanly (`PLATFORM_UNSUPPORTED`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/github/rest.test.ts src/server/repositories/artifact-github.test.ts`
Expected: FAIL

- [ ] **Step 3: Update `src/server/runs/github/rest.ts` and implement `src/server/repositories/artifact-github.ts`**

- Add `accept`, `ifNoneMatch`, `etag`, and `304` handling to `createGitHubRest` in `rest.ts`.
- Implement `createArtifactGitHubService` in `artifact-github.ts` carrying over PR #92's bounded response-stream reader (`responseLimit`), repository-ID/host/connection immutability guard (`sameConnection` before every non-GET), git-blob SHA-1 + SHA-256 verification, and per-repo serialization lock (`locked(`${host}\0${repositoryId}`, ...)`).
- Use `createGitHubRest` with `POST /git/blobs`, `POST /git/trees`, `POST /git/commits`, `POST /git/refs`, and `PATCH /git/refs` (`force: false`). Never call `PUT /contents` and never pass `force: true`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/github/rest.test.ts src/server/repositories/artifact-github.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/github/rest.ts src/server/runs/github/rest.test.ts src/server/repositories/artifact-github.ts src/server/repositories/artifact-github.test.ts
git commit -m "feat(repositories): implement GitHub orphan-branch ArtifactStore with CAS writes and drift detection"
```

---

### Task 5: Refactor Screenshot Attachments & Publication Binding onto `ArtifactStore`

**Files:**
- Create: `src/server/repositories/artifact-attachments.ts`
- Test: `src/server/repositories/artifact-attachments.test.ts`
- Modify: `src/server/repositories/attachment-publication.ts`
- Test: `src/server/repositories/attachment-publication.test.ts`
- Delete: `src/server/repositories/attachment-github.ts`, `attachment-github.test.ts`, `attachment-effects.ts`, `attachment-effects.test.ts`

**Interfaces:**
- Consumes: `createArtifactGitHubService` (Task 4), `ArtifactEffectStore` (Task 3), `validateAttachmentImage` (`src/server/repositories/attachment-image-validation.ts`, retained from PR #92), `createAttachmentPath`, `ATTACHMENT_DIRECTORY` (Task 1).
- Produces (`src/server/repositories/artifact-attachments.ts`):
  - `createArtifactAttachmentService({ artifacts, effects }): { upload, recheck, cancel, preview }` matching the exact `AttachmentUploadResponse` and `{ bytes, mimeType }` signatures consumed by `portal.ts` and `routes.ts`, formatting commit-pinned URLs as `https://${host}/${owner}/${repo}/raw/${commitSha}/attachments/${effectId}.${ext}`.
- Produces (`src/server/repositories/attachment-publication.ts`):
  - `validateIssueAttachments(input: { store: Pick<ArtifactEffectStore, 'get'>; requester: Requester; connectionId: string; target: { host: string; scope: string; name: string }; body: string | undefined; batchId: string | undefined; receiptIds: string[] | undefined }): void` validating `namespace === 'attachments'`, `scopeId === batchId`, `state === 'confirmed'`, and exact canonical Markdown URLs under `attachments/`.

- [ ] **Step 1: Write failing tests in `artifact-attachments.test.ts` and update `attachment-publication.test.ts`**

Assert:
1. `artifact-attachments.test.ts`:
   - Valid PNG upload decodes bytes via `validateAttachmentImage`, calls `artifacts.putArtifact` with `namespace: 'attachments'`, `repositoryPath: 'attachments/<uuid>.png'`, and returns `{ id, url: 'https://github.com/octo/repo/raw/<commitSha>/attachments/<uuid>.png', previewUrl: '/api/connections/<cid>/attachments/<id>/preview', mimeType: 'image/png', sizeBytes, displayName }`.
   - Invalid image / MIME mismatch / >10 MiB / >10 images per batch fail with `AttachmentValidationError` mapped to `ApiFailure`.
   - `preview` rejects non-`attachments` namespace effects, unconfirmed effects, foreign users/connections, tampered blob/digest, and re-validates decoded image bytes before returning `{ bytes, mimeType }`.
   - `recheck` and `cancel` delegate through `ArtifactStore` and preserve `ATTACHMENT_RETRYABLE` / `ATTACHMENT_UNCERTAIN` / `ATTACHMENT_ABANDONED`.
2. `attachment-publication.test.ts`:
   - Accepts canonical `![alt](https://github.com/octo/repo/raw/<commitSha>/attachments/<uuid>.png)` matching confirmed `namespace = 'attachments'` receipt.
   - Rejects unowned receipts, non-`attachments` namespace receipts (e.g., `jobs/` or `manifest`), altered commit SHA, HTML `<img>` referencing `attachments/`, or spoofed `/raw/<sha>/attachments/...` URLs without a matching receipt.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/repositories/artifact-attachments.test.ts src/server/repositories/attachment-publication.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `artifact-attachments.ts`, update `attachment-publication.ts`, remove superseded files**

- Implement `artifact-attachments.ts` as a thin domain adapter over `ArtifactStore` + `validateAttachmentImage`.
- Update `attachment-publication.ts` to check `receipt.namespace === 'attachments'`, `receipt.scopeId === batchId`, and `ATTACHMENT_DIRECTORY` (`attachments`).
- Delete superseded `attachment-github.ts`, `attachment-github.test.ts`, `attachment-effects.ts`, `attachment-effects.test.ts`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/repositories/artifact-attachments.test.ts src/server/repositories/attachment-publication.test.ts src/server/repositories/attachment-image-validation.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add -A src/server/repositories/
git commit -m "refactor(repositories): build screenshot attachments and publication validation on ArtifactStore"
```

---

### Task 6: Eager Post-Connect Wiring, Sync Integration, Shutdown Draining, and HTTP Routes

**Files:**
- Modify: `src/server/http/problems.ts` & `problems.test.ts`
- Modify: `src/server/http/portal-modules.ts`
- Modify: `src/server/repositories/sync.ts` & `sync.test.ts`
- Modify: `src/server/identity/portal.ts` & `portal.test.ts`
- Modify: `src/server/http/routes.ts` & `routes.test.ts`
- Modify: `src/server/http/management-routes.ts` & `management-routes.test.ts`
- Modify: `src/server/main.ts` & `main.test.ts`

**Interfaces:**
- Consumes: `createArtifactBranchStore` (Task 3), `createArtifactEffectStore` (Task 3), `createArtifactGitHubService` (Task 4), `createArtifactAttachmentService` (Task 5), `identity.resolveOwnerAlias` (Task 2).
- Produces:
  - Problem codes in `src/server/http/problems.ts`: `ARTIFACT_BRANCH_DRIFTED` (409), `ARTIFACT_BRANCH_NEEDS_RECOVERY` (409), alongside PR #92's attachment codes (`ATTACHMENT_TOO_LARGE`, `ATTACHMENT_UNSUPPORTED_TYPE`, `ATTACHMENT_TYPE_MISMATCH`, `ATTACHMENT_INVALID_IMAGE`, `ATTACHMENT_COUNT_EXCEEDED`, `ATTACHMENT_UNCERTAIN`, `ATTACHMENT_RETRYABLE`, `ATTACHMENT_CONFLICT`, `ATTACHMENT_ABANDONED`).
  - HTTP endpoints in `src/server/http/routes.ts` (all CSRF + Origin + session protected for POST, session + `Cache-Control: no-store` for GET):
    - `GET /api/connections/:id/artifacts/branch` → `ArtifactBranchStatus | null`
    - `POST /api/connections/:id/artifacts/branch/initialize` → `ArtifactBranchStatus` (calls `ensureBranch(..., { allowReinitAfterDelete: true })`)
    - `POST /api/connections/:id/artifacts/branch/recheck` → `ArtifactBranchStatus` (calls `inspectBranch` / `ensureBranch` reconciliation)
    - `POST /api/connections/:id/artifacts/branch/acknowledge-drift` → `ArtifactBranchStatus` (calls `acknowledgeDrift`)
    - Keep PR #92's `/api/connections/:id/attachments`, `/:attachmentId/recheck`, `/:attachmentId`, `/:attachmentId/preview` wired to `createArtifactAttachmentService`.
  - `GET /api/connections` items include `artifactBranch` from `ArtifactBranchStore.listForUser`.
  - Post-connect hook `initializeArtifactBranch(requester, connectionId)` invoked asynchronously (tracked in an in-flight `Set<Promise<void>>` drained by `portal.close()`) from **both** `routes.ts` OAuth callback (`completeAuthorization`) and `management-routes.ts` (`authorization.complete`).

- [ ] **Step 1: Write failing tests in `sync.test.ts`, `portal.test.ts`, `routes.test.ts`, and `management-routes.test.ts`**

Assert:
1. `management-routes.test.ts` & `routes.test.ts`: completing a repository connection triggers async `initializeArtifactBranch(requester, connectionId)` immediately after returning `204` / redirect, and `GET /api/connections/:id/artifacts/branch` + `POST .../initialize|recheck|acknowledge-drift` enforce session + CSRF and return `ArtifactBranchStatus`.
2. **Review Focus #2 & #4 (`portal.test.ts`):**
   - Eager post-connect `ensureBranch` hitting `403` (read-only repo) or `409` (empty repo) leaves connection `state: 'connected'` (NOT `needs_auth`) and sets `connections.items[0].artifactBranch.state === 'unavailable'` with `MISSING_WRITE_PERMISSION` / `EMPTY_REPOSITORY`.
   - `POST /api/connections/:id/attachments` on an `EMPTY_REPOSITORY` connection returns HTTP `409` with problem code `CAPABILITY_UNAVAILABLE`.
3. `sync.test.ts`:
   - Automatic background sync (`recoverAutomatically`) invokes **only** read-only `inspectBranch` (never `ensureBranch`) and skips connections with no `artifact_branches` row.
   - Explicit owner Sync (`sync(requester, connectionId)`) invokes `ensureBranch` for pre-existing connections without a row and `inspectBranch` for existing rows.
4. `portal.test.ts` / `main.test.ts`: startup calls `artifactBranches.recoverInterrupted()` and `artifactEffects.recoverInterrupted()`; `close()` awaits pending post-connect initialization promises.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/http/problems.test.ts src/server/repositories/sync.test.ts src/server/http/routes.test.ts src/server/http/management-routes.test.ts src/server/identity/portal.test.ts src/server/main.test.ts`
Expected: FAIL

- [ ] **Step 3: Wire `ArtifactStore` across `problems.ts`, `portal-modules.ts`, `sync.ts`, `portal.ts`, `routes.ts`, `management-routes.ts`, and `main.ts`**

- Register problem codes in `problems.ts` and module methods in `portal-modules.ts`.
- Inject optional `artifactBranchHooks?: { inspect(requester, connectionId): Promise<void>; ensure(requester, connectionId): Promise<void> }` into `sync.ts` (non-fatal to issue/PR snapshots if branch inspection fails).
- In `portal.ts`: instantiate `artifactBranches`, `artifactEffects`, `artifactGitHub`, and `artifactAttachments`; call both `recoverInterrupted()` on startup; attach `artifactBranch` snapshot to `connections()`; track async post-connect `initializeArtifactBranch` tasks in a `Set<Promise<void>>` drained in `close()`.
- In `routes.ts` and `management-routes.ts`: invoke `initializeArtifactBranch` when `purpose === 'repository'` produces a `connectionId`; register the 4 artifact-branch endpoints and keep the 4 attachment endpoints.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/http/problems.test.ts src/server/repositories/sync.test.ts src/server/http/routes.test.ts src/server/http/management-routes.test.ts src/server/identity/portal.test.ts src/server/main.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/http/ src/server/repositories/sync.ts src/server/repositories/sync.test.ts src/server/identity/portal.ts src/server/identity/portal.test.ts src/server/main.ts src/server/main.test.ts
git commit -m "feat(server): wire eager artifact branch provisioning, sync drift checks, and HTTP routes"
```

---

### Task 7: Portal UI — Artifact Branch Status Controls & Refactored Issues Composer

**Files:**
- Modify: `src/web/settings/Management.svelte` & `Management.test.ts`
- Modify: `src/web/work/IssuesPage.svelte` & `WorkPages.test.ts`
- Modify: `src/web/AppShell.e2e.test.ts`

**Interfaces:**
- Consumes: `GET /api/connections` (`artifactBranch`), `POST /api/connections/:id/artifacts/branch/{initialize,recheck,acknowledge-drift}`, `POST /api/connections/:id/attachments` (Task 6).
- Produces:
  - Per-connection artifact-branch status readout in `Management.svelte` (`software-factory-artifacts-<alias>` + state badge + concise reason text + contextual **Initialize**, **Recheck**, or **Acknowledge drift** button for GitHub connections; **Acknowledge drift** shown only when `reasonCode === 'EXTERNAL_COMMITS_DETECTED'`).
  - Clear actionable messages in `IssuesPage.svelte` when screenshot upload fails with `ARTIFACT_BRANCH_DRIFTED`, `ARTIFACT_BRANCH_NEEDS_RECOVERY`, or `CAPABILITY_UNAVAILABLE`, preserving existing text/draft and cursor-only placeholder removal from PR #92.

- [ ] **Step 1: Write failing UI tests in `Management.test.ts` and `WorkPages.test.ts`**

Assert:
1. `Management.test.ts`:
   - Renders `software-factory-artifacts-arolariu` and `Ready` badge for a ready connection.
   - Renders `Unavailable` reason and **Initialize** button for `EMPTY_REPOSITORY` / `MISSING_WRITE_PERMISSION`; clicking **Initialize** calls `POST /api/connections/:id/artifacts/branch/initialize` and refreshes connections.
   - Renders **Acknowledge drift** and **Recheck** for `EXTERNAL_COMMITS_DETECTED`, and renders **Recheck** only (NO **Acknowledge drift**) for `FOREIGN_BRANCH_CONTENT`.
2. `WorkPages.test.ts`:
   - Uploading a screenshot inserts the cursor placeholder, replaces it on success with `attachments/<uuid>.png` URL, renders authenticated same-origin preview, and submits `attachmentBatchId` + `attachmentReceiptIds`.
   - When upload returns `ARTIFACT_BRANCH_DRIFTED` or `CAPABILITY_UNAVAILABLE`, removes only that placeholder, keeps all user text intact, and displays an actionable error pointing to Settings → Repository connections.

- [ ] **Step 2: Run UI tests to verify they fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/settings/Management.test.ts src/web/work/WorkPages.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement UI updates in `Management.svelte`, `IssuesPage.svelte`, and E2E test in `AppShell.e2e.test.ts`**

- Keep Phase 1 UI strictly minimal (no Jobs or Workers UI).
- Update `Management.svelte` connection rows to display `connection.artifactBranch` status and buttons using existing `mutate()` helper + CSRF headers.
- Update `IssuesPage.svelte` error-message mapping for the new branch problem codes while keeping PR #92's placeholder/preview/paste/drop/picker logic intact.
- Update `AppShell.e2e.test.ts` screenshot E2E scenario for `software-factory-artifacts-<alias>` and `attachments/<uuid>.<ext>` URLs.

- [ ] **Step 4: Run UI tests to verify they pass**

Run: `npx vitest run --config vitest.ui.config.ts src/web/settings/Management.test.ts src/web/work/WorkPages.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/web/settings/Management.svelte src/web/settings/Management.test.ts src/web/work/IssuesPage.svelte src/web/work/WorkPages.test.ts src/web/AppShell.e2e.test.ts
git commit -m "feat(web): surface artifact branch status/recovery controls and update composer errors"
```

---

### Task 8: Container Allowlist, Glossary, ADRs, Architecture Docs & Mermaid Diagrams

**Files:**
- Modify: `.containerignore`
- Modify: `GLOSSARY.md`
- Modify: `docs/adr/README.md`
- Modify: `docs/plans/issue-91/adr.md`
- Modify: `docs/architecture/README.md`
- Modify: `docs/architecture/data-model.md`
- Modify: `docs/architecture/threat-model.md`
- Modify: `docs/architecture/diagrams/c3a-factory-server-components.md`
- Modify: `docs/architecture/diagrams/s2-connect-a-repository-and-sync.md`
- Modify: `docs/architecture/diagrams/s4-draft-and-publish-a-work-item.md`
- Modify: `docs/architecture/diagrams/t1-trust-boundaries-and-data-flows.md`

**Interfaces:**
- Consumes: Exact file paths, table names, and Mermaid diagrams finalized in Tasks 1–7 and `docs/superpowers/specs/2026-12-09-artifact-branch-storage-design.md`.
- Produces: Synchronized container build allowlist, updated glossary/ADR/architecture docs, and updated Mermaid diagrams per ADR 0000 and `AGENTS.md`.

- [ ] **Step 1: Update `.containerignore`**

Add allowlist lines for every new file created in Tasks 1–6 (`!src/shared/artifacts.ts`, `!src/shared/artifacts.test.ts`, `!src/server/persistence/20261209170000-identity-login.sql`, `!src/server/persistence/20261209170100-repositories-artifact-branch-store.sql`, `!src/server/repositories/artifact-branch-store.ts`, `!src/server/repositories/artifact-branch-store.test.ts`, `!src/server/repositories/artifact-effects.ts`, `!src/server/repositories/artifact-effects.test.ts`, `!src/server/repositories/artifact-github.ts`, `!src/server/repositories/artifact-github.test.ts`, `!src/server/repositories/artifact-attachments.ts`, `!src/server/repositories/artifact-attachments.test.ts`, plus PR #92's retained `attachment-image-validation*`, `attachment-publication*`, `shared/attachment*`) and remove deleted PR #92 entries (`20261206205700-attachment-effects.sql`, `attachment-github*`, `attachment-effects*`).

- [ ] **Step 2: Update `GLOSSARY.md`, `docs/plans/issue-91/adr.md`, `docs/adr/README.md`, and architecture docs/diagrams**

- Add *artifact branch*, *artifact store*, and *branch drift* to `GLOSSARY.md`.
- Update `docs/plans/issue-91/adr.md` (and its index note in `docs/adr/README.md`) to reflect `software-factory-artifacts-<owner-alias>` orphan branch, `manifest.json`, `attachments/` + reserved `jobs/`/`workers/` namespaces, CAS Git Data API writes, and `artifact_branches`/`artifact_effects`.
- Update `data-model.md` (`identities.login`, `artifact_branches`, `artifact_effects`), `threat-model.md` (orphan branch, CAS drift boundary, no secrets on branch, optional `contents: write`), `docs/architecture/README.md`, and the 4 Mermaid diagrams (`c3a`, `s2`, `s4`, `t1`).

- [ ] **Step 3: Verify build and schema/doc consistency**

Run: `npm run build`
Expected: Clean Vite + TypeScript build with all migration SQL files copied by `scripts/build-artifacts.sh`.

- [ ] **Step 4: Commit**

```bash
git add .containerignore GLOSSARY.md docs/
git commit -m "docs: update container allowlist, glossary, ADRs, and architecture diagrams for artifact branch"
```

---

### Task 9: Full Verification Gate & Private-Repository Live Smoke Proof

**Files:**
- Verify only (fix any uncovered branch/line or type/check issue surfaced by the full suite).

- [ ] **Step 1: Verify pinned Node version**

Run: `node -v`
Expected: `v24.22.3`

- [ ] **Step 2: Run type checks and Svelte checks**

Run: `npm run check`
Expected: 0 errors across `tsc --noEmit`, `tsc -p tsconfig.test.json`, and `svelte-check`.

- [ ] **Step 3: Run full coverage suite (server + Svelte browser UI)**

Run: `npm run coverage`
Expected: All server and UI tests pass; lines/statements/branches/functions >= 95% for both server and UI.

- [ ] **Step 4: Run Playwright E2E suite**

Run: `npm run test:browser`
Expected: All Playwright E2E tests pass (including `AppShell.e2e.test.ts` screenshot flow).

- [ ] **Step 5: Execute and record private-repository live smoke proof (before marking PR #92 ready)**

Using a real private GitHub test repository connected to a local Software Factory instance (`npm start`):
1. Connect the private repository → verify `software-factory-artifacts-<owner-alias>` is created as an orphan branch (`git log --oneline software-factory-artifacts-<owner-alias>` shows root commit with `manifest.json` only) and GitHub Actions shows **0 workflow runs** triggered.
2. Upload a PNG screenshot in the Issues composer → verify same-origin preview renders non-zero pixels and `attachments/<uuid>.png` is committed via CAS fast-forward.
3. Publish the issue → verify the issue body contains the commit-pinned token-free URL `https://github.com/<owner>/<repo>/raw/<commitSha>/attachments/<uuid>.png` and renders non-zero image pixels for an authenticated repository member on GitHub.
4. Record the verification evidence in PR #92's description (with zero tokens, secrets, or sensitive data).

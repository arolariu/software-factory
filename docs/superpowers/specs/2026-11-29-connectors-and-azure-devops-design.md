# Connectors and Azure DevOps

**Status:** Proposed for review, 29 November 2026. Details [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) (proposed). Builds on [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md), the [runtime contract](2026-11-29-runtime-contract-design.md), the [factory-managed runtime and drafting](2026-11-29-factory-managed-runtime-and-drafting-design.md) and [BYOC runner](2026-11-29-byoc-runner-design.md) designs.

Factory-side names (modules, tables, routes, codes, fields) are proposed. Run states, Needs you kinds and effect kinds are proposed in [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md); event kinds and change notices are proposed in [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md); grants, their states and the `GRANT_*` reasons are [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)'s (proposed); other reason codes are illustrative until the API spec fixes them.

## Intent

On `main` the factory reads GitHub and Azure DevOps through two read-only providers, and Azure DevOps works only in the legacy identity mode. In Wave 2, drafting and all three runtimes write: drafts publish work items (ADR 0014), factory-managed runs push and open a pull request (ADR 0013), BYOC runs file pieces and open a pull request per piece, and GitHub-managed runs comment and request reviews (ADR 0012). This design puts every platform call behind one connector port, with one connector per platform, and fixes the operations, reconciliation, mapping, Azure DevOps sign-in and credentials.

**Done when**, on one GitHub and one Azure DevOps repository: the Azure DevOps one connects with Microsoft sign-in and syncs types, states, tags, areas and iterations; a draft publishes on each; a factory-managed run on each opens a draft pull request linked to its work item; a BYOC run on Azure DevOps files child work items, its runner pushes with per-push tokens, and the factory opens a linked draft pull request per piece; killing the factory during any write, then restarting it, neither repeats nor loses the write; both connectors pass one contract suite.

## Goals and non-goals

**Goals:** one port, two connectors, one contract suite; Azure DevOps sign-in in management mode, sync, and every write the runtimes need; every write reserved, marked, confirmed and found again after a restart; one credential per runtime and purpose, with no long-lived Azure DevOps secret outside the vault.

**Non-goals:** GitHub-managed on Azure DevOps (ADR 0010); Azure DevOps Server, or organizations outside `dev.azure.com`, as on `main`; GitHub repositories whose work items live in Azure Boards (the factory never writes `AB#n`); inbound webhooks or service hooks (ADR 0020); changing work-item states, merging, completing or abandoning pull requests, approving pipeline runs; process customization; personal access tokens, service principals and managed identities.

## Platform facts this design relies on

Checked 29 November 2026, unless another source is named:

- Azure DevOps Services REST API 7.1 on `dev.azure.com`, scoped to organization, project and repository, as `main` (d690a20) uses it.
- Azure DevOps work items have types, states with categories (Proposed, In Progress, Resolved, Completed, Removed), tags, Assigned To, Area Path, Iteration Path and parent/child links. Pull requests have reviewers, statuses and branch policies.
- `AB#123` links a GitHub commit or pull request to Azure Boards only through the Azure Boards GitHub app; inside Azure Repos, a pull request carries work-item links.
- Microsoft Entra ID supports the OAuth 2.0 device authorization grant. Azure DevOps accepts Entra access tokens for the resource `499b84ac-1321-427f-aa17-267ca6975798`; they last about an hour and can't be revoked before they expire.
- Refreshing an Entra token doesn't revoke the old one ([BYOC runner design](2026-11-29-byoc-runner-design.md)).
- Git has shallow clones, `core.hooksPath`, credential helpers and HTTPS remotes.
- GitHub has REST endpoints for sub-issues and `blocked_by` dependencies ([GitHub team runs design](2026-11-28-github-team-runs-design.md), checked 28 November 2026); its rate limits arrive as `retry-after`, `x-ratelimit-reset` and secondary limits (PR #22, ruling R28).
- `main` lists GitHub issues and pull requests with `state=all`, 100 per page, bounded; its checks are check runs and commit statuses on the verified head.

**Assumptions**, each confirmed by its [spike](#proofs-and-spikes-before-building):

| ID | Assumption | Spike |
|---|---|---|
| A1 | Azure Repos takes an Entra access token for git over HTTPS, as a Basic password or a bearer header | CN1 |
| A2 | The device flow with scopes `499b84ac-1321-427f-aa17-267ca6975798/.default`, `offline_access`, `openid`, `profile`, `email` returns an access token with the owner's full Azure DevOps access, a refresh token, and an ID token with tenant and object IDs | CN2 |
| A3 | One Entra tenant backs an organization; the factory can learn it before sign-in, and its token reaches every project the owner can reach there | CN2 |
| A4 | Each refresh returns a new refresh token; refresh tokens end after inactivity or when Conditional Access asks for a new sign-in | CN2 |
| A5 | Some tenants block the device flow with Conditional Access, or need an administrator's consent | CN2 |
| A6 | An HTML comment survives, and the API returns it, in work-item descriptions and comments, pull-request descriptions and thread comments | CN3 |
| A7 | WIQL selects work items by creator, creation time and title | CN3 |
| A8 | The Azure DevOps names used here (fields such as `System.Title`, link types, pull-request statuses, default process states, permissions) are the platform's, and a new tag is created on first use | CN3–CN5 |
| A9 | A project exposes its task-level work-item type, and each type's states with their categories | CN4 |
| A10 | A child can be created with its parent link in one request; work-item IDs are unique in an organization | CN4 |
| A11 | A draft pull request can be created with work-item links in one request; its statuses and policy evaluations are readable with an Entra token; descriptions have a length cap | CN5 |
| A12 | Throttling arrives as HTTP 429, or as delayed responses, with `Retry-After` and rate-limit headers | CN6 |
| A13 | A GitHub user-to-server token with Contents: write pushes a branch; a change to a workflow file needs a permission the factory doesn't request | CN7 |

## Design

### Where connectors sit

`src/server/connectors/` holds `port.ts` (the port, the shared model, `ConnectorError`), `registry.ts` (`connectorFor(connection)`, the only code that picks by platform), `markers.ts`, `git.ts` (the factory's own clones and pushes), `contract/` (one suite, run against each connector's recorded fixtures), `github/` (reads from `src/server/repositories/github`; the client and generic writes from PR #22's `src/server/runs/github`) and `azure-devops/` (reads from `src/server/repositories/azure-devops`, and new writes; Entra sign-in and refresh belong to `identity`'s token service, as the [identity and tokens design](2026-11-29-identity-and-tokens-design.md) says).

| Caller | Needs |
|---|---|
| Sync worker | `sync`, `capabilities` |
| Drafts (ADR 0014) | Metadata, `createWorkItem`, `findEffect` |
| Factory-managed adapter (ADR 0013) | `checkAccess`, `getWorkItem`, `gitCredentials` for its clone and push (with the owner's commit identity), `pushBranch`, `getBranchHead`, `openPullRequest`, `getPullRequest` |
| BYOC filing and token broker (`src/server/byoc/`) | `checkAccess`, `createChildWorkItem`, `linkWorkItems`, `comment`, `gitCredentials` for runner clones and pushes, `getBranchHead`, `openPullRequest`, `getPullRequest` |
| GitHub-managed adapter (ADR 0012) | `comment`, `getPullRequest`, and the GitHub connector's client for agent tasks and for the effects it performs itself (`assign_copilot`, `unassign_copilot`, `request_copilot_review`, `approve_workflow_run`, `close_pull_request`), so tokens, R16 and R28 stay in one place |
| Plugin imports ([plugins and loadouts](2026-11-29-plugins-and-loadouts-design.md)) | `gitCredentials` with `plugin_fetch` |
| Recovery | `findEffect` |

Connectors emit no events: the caller that writes or observes appends them (`pr.opened`, `pr.head_changed`, `pr.checks_changed`, `pr.state_changed`). A published draft is no run event: the drafts module writes the `draft.published` change notice, with ids only (ADR 0020).

### The port

Illustrative:

```ts
interface ConnectorPort {
  readonly platform: "github" | "azure-devops";
  capabilities(): ConnectorCapabilities;   // types, areas, iterations, assignees, checks, kinds
  checkAccess(c: ConnectionRef, needs: AccessNeed[]): Promise<AccessReport>;   // reads only
  sync(c: ConnectionRef, source: "work_items" | "pull_requests" | "metadata"): Promise<SyncSourceResult>;
  getWorkItem(key: WorkItemKey): Promise<WorkItemDetail>;
  getPullRequest(key: PullRequestKey): Promise<PullRequestStatus>;   // state, head, checks or policies
  getBranchHead(c: ConnectionRef, branch: string): Promise<CommitSha | null>;
  findEffect(e: EffectRecord): Promise<{ found: PlatformRef } | { absent: true } | { unknown: string }>;
  // Each write takes the ticket of an effect reserved before the call
  createWorkItem(t: Ticket<"create_work_item">, w: NewWorkItem): Promise<PlatformRef>;
  updateWorkItem(t: Ticket<"update_work_item">, key: WorkItemKey, p: WorkItemPatch): Promise<PlatformRef>;
  createChildWorkItem(t: Ticket<"create_issue" | "create_child_work_item">, parent: WorkItemKey, w: NewWorkItem): Promise<PlatformRef>;
  linkWorkItems(t: Ticket<"link_sub_issue" | "add_dependency" | "link_work_item">, l: WorkItemLink): Promise<PlatformRef>;
  comment(t: Ticket<"post_comment">, on: WorkItemKey | PullRequestKey, body: SafeMarkdown): Promise<PlatformRef>;
  pushBranch(t: Ticket<"push_branch">, p: BranchPush): Promise<PlatformRef>;
  openPullRequest(t: Ticket<"open_pull_request">, pr: NewPullRequest): Promise<PlatformRef>;
  gitCredentials(c: ConnectionRef, purpose: GitPurpose): Promise<GitCredential>;
}
interface Ticket<K extends EffectKind> {
  effectId: EffectId; kind: K; connectionId: ConnectionId;
  subject: { runId: RunId } | { draftId: DraftId }; reservedAt: string;   // bounds every search
}
type GitPurpose =
  | { use: "factory_clone" | "factory_push"; runId: RunId; branch?: string }
  | { use: "runner_clone" | "runner_push"; lease: LeaseRef; branch?: string; headSha?: string }
  | { use: "plugin_fetch"; pluginId: PluginId };                              // read only
interface GitCredential {
  remoteUrl: string; username: string; secret: string; expiresAt: string;   // secret: memory only
  author?: { name: string; email: string };                                // the owner, for commits
}
```

- `NewWorkItem` holds a title and body (`SafeText` and `SafeMarkdown`, branded strings only PR #22's neutralizer makes), labels or tags, and on Azure DevOps a type, an area and an iteration (a milestone on GitHub).
- `WorkItemLink` is `parent`, `depends_on` or `pull_request`. `linkWorkItems` is an ensure: it confirms without writing when the link already exists, so replays are safe.
- `NewPullRequest` holds head, base, title and body, is always a draft, and names the work items it resolves.
- `capabilities().kinds` names the effect kind callers reserve for a child (`create_issue` or `create_child_work_item`), its parent link (`link_sub_issue`, or none when creation sets it), a dependency (`add_dependency` or `link_work_item`) and a pull request's work-item link (`link_work_item`, or none when the pull request carries it), so callers never name a platform.
- `updateWorkItem` is in the accepted scope (ADR 0015 rule 3), but no v1 flow calls it; it ships with its first caller.

### Writes, effects and reconciliation

| Operation | GitHub: kind and write | Azure DevOps: kind and write (A8) | Confirmed by | `findEffect` looks for |
|---|---|---|---|---|
| `createWorkItem` | `create_work_item`: an issue | `create_work_item`: a work item of the type | ID, URL | The marker among the owner's work items since `reservedAt` |
| `createChildWorkItem` | `create_issue`, then `link_sub_issue` | `create_child_work_item`, parent link included (A10) | ID, URL | Same |
| `linkWorkItems` | `link_sub_issue`, `add_dependency` | `link_work_item`: hierarchy, dependency or PR link | The relation | The relation |
| `updateWorkItem` | `update_work_item` (new) | Same, JSON Patch tested against the revision | New revision | The fields |
| `comment` | `post_comment`: issue or PR comment | `post_comment`: work-item comment or PR thread | Comment ID | The marker among comments since `reservedAt` |
| `pushBranch`, runner pushes | `push_branch`: one branch, never forced | Same | Remote head is the commit | Same SHA: found; no branch: absent; another SHA: unknown |
| `openPullRequest` | `open_pull_request`: draft, `Fixes #n` | Same, with work-item links (A11) | Number, URL | PRs from the source branch with the marker |

### Markers

`<!-- software-factory run=<run-id> effect=<effect-id> -->`, with `draft=<draft-id>` instead of `run=` when a draft is published, ends an issue or pull-request body, a work item's description, or a comment. The connector appends it after neutralization, so it is the only live HTML comment in the text. Pushes are recognized by branch and commit, links by the relation, and pull requests by their source branch as well.

1. A search covers only what the owner's platform identity created since `reservedAt` minus 5 minutes (tunable); a marker in someone else's text never matches.
2. It reads at most 3 pages of 100 (tunable), like PR #22's listings. Reaching the bound answers `unknown`, never `absent`.
3. A pull request on the expected branch without the marker isn't the factory's: `unknown`, and the owner decides.
4. On Azure DevOps, WIQL by creator, creation time and title finds candidates (A7), whose descriptions the connector then reads.
5. If spike CN3 finds a field that strips HTML comments, that field ends with a visible line instead: `Software Factory · run <run-id> · effect <effect-id>`. No tag per effect: every new tag joins the project's tag list.

### Field mapping

| Factory | GitHub issue | Azure DevOps work item (A8) | Rule |
|---|---|---|---|
| Key | Repository, number | Organization, ID | Organization-scoped (A10): connections in one project share keys |
| Title, body | `title`, `body` (Markdown) | `System.Title`, `System.Description` (HTML) | Markdown rendered to HTML, raw HTML escaped; read as text, as on `main` |
| Type, area | — | `System.WorkItemType`, `System.AreaPath` | |
| Labels | Labels | `System.Tags` | GitHub: only labels in the snapshot |
| Assignee | `assignees`, many | `System.AssignedTo`, one | A write sends at most one |
| Iteration | Milestone | `System.IterationPath` | Each shown under its platform's name |
| State | `state`, `state_reason` | `System.State`, its category | Next table |
| Hierarchy, dependencies | Sub-issues, `blocked_by` | Hierarchy and dependency links | |
| Revision | `updated_at` | `System.Rev` | Guards updates |

The connector reads each type's states and categories from the project (A9) and maps by category, so custom states work. Default states (A8) for the requirement type, then Task; the requirement types are Issue (Basic, whose Task shares its states), User Story (Agile), Product Backlog Item (Scrum) and Requirement (CMMI):

| Category | Reads as | Basic | Agile | Scrum | CMMI | GitHub |
|---|---|---|---|---|---|---|
| Proposed | open | To Do | New; New | New, Approved; To Do | Proposed; Proposed | open |
| In Progress | open | Doing | Active; Active | Committed; In Progress | Active; Active | — |
| Resolved | closed | — | Resolved; — | — | Resolved; Resolved | — |
| Completed | closed | Done | Closed; Closed | Done; Done | Closed; Closed | closed, completed |
| Removed | closed, not planned | — | Removed; Removed | Removed; Removed | — | closed, not planned |

`main` counts Resolved as open; this design counts it as closed.

| Pull request | GitHub | Azure DevOps (A8, A11) |
|---|---|---|
| State | open, merged, closed | active → open, completed → merged, abandoned → closed |
| Draft, head, base | `draft`, head branch and SHA, base | `isDraft`, source branch and last commit, target |
| Checks | Check runs and commit statuses on the head, as on `main` | Statuses and policy evaluations; blocking policies are required |
| Linked work items | `Fixes #n` | Work-item links, never `AB#n` |

Checks sum up as `none`, `pending`, `passing` (every required item passed), `failing`, `awaiting_approval` (GitHub workflow runs held for approval, ADR 0012) or `unknown`. An unrecognized state is `unknown` and never counts as passed: PR #22's review found unknown conclusions read as passed. Reviewers and votes are read for display only.

Links: a piece is a sub-issue or a child work item of the run's work item; a dependency is `blocked_by` or a dependency link; a piece's pull request carries `Fixes #<sub-issue>` or a link to its child; commits carry `Software-Factory-Run: <run-id>` (ADR 0013).

### Sync

| | `main` today | With connectors |
|---|---|---|
| Code | `src/server/repositories/` | `src/server/connectors/*/`; the durable job, its receipts and the 15-minute `ACCESS_UNVERIFIED` rule stay |
| Sources | Work items and PRs, each all or nothing, up to 20 pages | Same, plus `metadata`: default branch, description, languages; GitHub labels, milestones, issue templates; Azure DevOps process, types with states, categories and backlog level, tags, areas, iterations |
| Work items | GitHub issues `state=all`; Azure DevOps WIQL over the whole project | Same, plus hierarchy and normalized fields; Azure DevOps optionally one area path |
| Azure DevOps closed | Completed, Removed | Resolved, Completed, Removed |
| Azure DevOps checks | Unavailable | Statuses and policy evaluations |
| Trigger | The owner's Sync | Sync, or polling, in the background every 5 minutes ([ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), proposed) |

### Azure DevOps identity

1. The owner gives a repository or organization URL on `dev.azure.com`. If the organization has an active grant, skip to step 4.
2. The factory learns the organization's tenant (A3) and starts the device authorization grant there, with the owner's Entra client ID and the scopes in A2. The portal shows the user code, Entra's verification link and the expiry; the owner signs in with the account that reaches the organization.
3. The factory polls at Entra's interval. On success it records the Entra identity (tenant and object IDs, name, email) and the Azure DevOps identity, stores the refresh token in the vault as the organization's grant, and keeps the access token in memory.
4. The owner picks a project and repository the grant can read; the connection references the grant; the first sync starts.

- **One grant per organization**, with a fixed identity: another account is refused with `CONNECTION_ACCOUNT_CONFLICT`; switching means disconnecting first.
- **Refreshes** are serialized per grant and keep the newest refresh token (A4). API calls and factory git refresh when fewer than 10 minutes remain (tunable); runner credentials are always fresh.
- **A refused refresh** sets the grant to `needs_renewal` with `GRANT_EXPIRED` ([grant states](2026-11-29-identity-and-tokens-design.md#grant-states)): its connections stop syncing, their active runs go to `needs_auth`, and one `grant_renewal` Needs you item asks for the same account again.
- **Hosts:** tokens go only to `dev.azure.com` and the API hosts spike CN2 lists, Entra requests only to Entra's sign-in host; no redirect is followed.
- **The Entra application** is the owner's: a public client allowing the device flow, with the Azure DevOps delegated permission, multi-tenant when the organizations span tenants (A3, A5). Its client ID is an instance setting in Settings › Factory (`entraClientId`): not a secret, and not a switch, since without it connecting Azure DevOps is unavailable with `ENTRA_CLIENT_MISSING` and a fix. A registration that Software Factory publishes for every instance was not chosen: every instance would depend on one publisher's registration and consent.

### Credentials per runtime and purpose

| Purpose | GitHub | Azure DevOps | Held |
|---|---|---|---|
| API calls, by connectors | The owner grant's user-to-server token (8 hours, ADR 0022) | The organization grant's Entra access token (about an hour) | Refresh token in the vault, access token in memory |
| Factory clone, push | The same token | The same, with 10 minutes or more left | Memory, one git command |
| Runner clone, push (BYOC) | A per-lease token from the runner's BYOC grant (ADR 0022, amending ADR 0009) | A fresh Entra token per clone and per push, through `token.get` | Runner memory, on the host |
| Plugin fetch | The owner grant's token, read only | — | Memory, one git command |
| Model calls | The owner grant on the factory host, or the runner's BYOC grant | The same: Azure DevOps runs use the owner's Copilot | As today |

Factory git (with ADR 0013): HTTPS only, with no credential in the URL. The credential reaches git through a helper that serves one command from memory, for example a `GIT_ASKPASS` program reading an inherited pipe; never through arguments, a file or an environment another process can read, and `credential.helper` is cleared. Hooks are off (`core.hooksPath` to an empty directory), with no submodules and a shallow clone. A push names one refspec, `refs/heads/<branch>:refs/heads/<branch>`, never with `+` or `--force`, and only for a branch the factory made for the run.

### BYOC on Azure DevOps

1. **Filing**, after plan approval: per piece, a `create_child_work_item` that inherits the run's work item's Area Path and Iteration Path; a `link_work_item` per dependency; then one `post_comment` with the plan on the run's work item.
2. **Piece type:** the connection's `pieceWorkItemType`, else the default type of the task backlog level (A9), else `Task`; with none, BYOC is unavailable there with `PIECE_TYPE_MISSING`.
3. **Clone and push:** the runner asks `token.get` for a clone, or for a push with the session branch and head SHA. The token broker checks the lease, its epoch and the run; for a push it reserves `push_branch` (runtime contract). It then calls `gitCredentials`; the connector takes a fresh Entra token from the token service, which records the issuance.
4. **Pull request:** on `git.pushed`, `getBranchHead` must show the reserved SHA, which confirms the push. The factory then reserves `open_pull_request` and opens a draft from the session branch, linked to the piece's child.
5. **Stop:** `token.get` is refused for the run at once; issued tokens live until they expire (ADR 0015 rule 16); the runner pushes nothing after a stop.

### Rate limits

GitHub keeps PR #22's mapping (R28): after a GraphQL `RATE_LIMITED` error, or `x-ratelimit-remaining: 0` with an error, the connector waits for `retry-after`, else until `x-ratelimit-reset`, else 60 seconds; after a secondary-limit 403, 60 seconds. On Azure DevOps (A12), a 429 or any `Retry-After` header makes it wait that long, at least 1 second, and headers that report a delay slow its next calls. Throttling is a busy precondition: `probe` answers `busy` with `RATE_LIMITED` and a resume time, effects stay reserved, and nothing fails. Calls share one rate budget per host and account ([ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), proposed); an Azure DevOps organization has its own.

## Records and invariants

Migrations named as [ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) says, one per owning module; the [data model](../../architecture/data-model.md) names each table's owner:

- `azure_devops_grants` (`identity`): `id`, `organization`, `tenant_id`, `entra_object_id`, `azure_devops_user_id`, `display_name`, `email`, `credential_ref` (the vault entry), `state` (`active`, `needs_renewal`, `revoked`: the identity design's grant states), `created_at`, `refreshed_at`, `last_error`.
- `repo_connections` (`connectors`) gains nullable `azure_devops_grant_id`, `sync_area_path` and `piece_work_item_type`.
- Snapshots (`connectors`) gain the `metadata` source, the normalized work-item fields and a stable `item_key` per row, so a poll updates one row (ADR 0020).
- `credential_issuances` (`identity`, which records GitHub's issuances there too): `id`, `at`, `connection_id`, `purpose`, `run_id`, `lease_id`, `epoch`, `branch`, `expires_at`, `outcome` (`issued` or `refused`), `refusal`. Never a token.
- Ledger rows for connector writes keep the connection, the marker or deterministic name, `reserved_at`, the expected values and the confirmed platform reference.

1. No connector write without a reserved effect of its kind.
2. One active grant per Azure DevOps organization, with a fixed identity; every Azure DevOps connection references one.
3. Refresh tokens only in the vault and access tokens only in memory: never in `factory.sqlite`, logs, events, DTOs, URLs, process arguments or files.
4. Azure DevOps work-item keys are organization-scoped; one active run per work item (ADR 0018 default) uses them.
5. A search that reached its bound never proves absence.
6. No force-push, no push to a branch the factory didn't make for the run, no push once the run is `stopping`.
7. Runner credentials only for a live lease at its current epoch, a run neither `stopping` nor terminal, and, for a push, the lease's session branch; every issuance and refusal is recorded.
8. Text the factory writes is neutralized, and its marker is the only live HTML comment.

## HTTP and protocol additions

The [internal API](2026-11-26-internal-api-design.md)'s shared HTTP rules apply.

| Method and path | Contract |
|---|---|
| `POST /api/authorization/flows` (exists) | `connect {repositoryUrl}` accepts `https://dev.azure.com/<organization>/<project>/_git/<repository>`: without a grant, an Entra device flow returning `userCode`, `verificationUri` and `expiresAt`; with one, it connects at once. Other hosts: `422 REPOSITORY_URL_UNSUPPORTED`. |
| `POST /api/authorization/flows/{id}/complete` (exists) | Records the grant the first time, creates the connection, starts the first sync (`202`). Another Entra identity: `409 CONNECTION_ACCOUNT_CONFLICT`. |
| `GET /api/azure-devops/organizations/{organization}/repositories` | `200 {items: [{project, repository, webUrl, defaultBranch}]}`; `409 CAPABILITY_UNAVAILABLE` with `GRANT_MISSING`, `GRANT_EXPIRED` or `GRANT_REVOKED`. |
| `GET /api/connections/{id}/metadata` | The metadata snapshot, with `fetchedAt`. |
| `PATCH /api/connections/{id}` | `{requestId, syncAreaPath?, pieceWorkItemType?}`; `422 VALUE_INVALID` when the snapshot has no such value. |
| `GET /api/grants`, `DELETE /api/grants/{id}` ([identity design](2026-11-29-identity-and-tokens-design.md#http-and-protocol-additions)) | Lists every grant, organization grants (`kind` `organization`) included, with the fields the identity design names; deleting an organization grant removes its refresh token and is never refused: its connections stop syncing, and its runs wait in `needs_auth` with `GRANT_REVOKED`. |

New problem codes: `REPOSITORY_URL_UNSUPPORTED` (422), `VALUE_INVALID` (422), `PLATFORM_REFUSED` (422: the platform refused a write the owner started directly, such as Create; its reason, neutralized) and `RATE_LIMITED` (503 with `Retry-After`, for a read the owner waits on); `CONNECTION_ACCOUNT_CONFLICT` (409) exists on `main`. New reasons: `ENTRA_CLIENT_MISSING`, `ACCESS_LOST`, `PIECE_TYPE_MISSING` (unavailable) and `RATE_LIMITED` (busy), worded in the [portal](#portal) with the identity design's `GRANT_EXPIRED` and `GRANT_REVOKED`.

**Runner link** (the BYOC design owns it): `token.get` for a repository token names `clone` or `push`, and a push names `branch` and `headSha` (runtime contract); the answer carries `remoteUrl`, `username`, `token` and `expiresAt`. Refusals: `LEASE_NOT_CURRENT` (detail `LAPSED`, `REVOKED`, `MOVED` or `EPOCH_STALE`: the runner no longer holds the lease at the current epoch), `RUN_STOPPING`, `BRANCH_NOT_ALLOWED`, `GRANT_EXPIRED`, `GRANT_REVOKED`. For Azure DevOps, `token.rotated` is never sent: nothing can be rotated.

## Failure handling and recovery

| `ConnectorError` | Means | Effect | Then |
|---|---|---|---|
| `RATE_LIMITED` | Throttled, with `retryAfter` | Reserved, not sent | `busy`, then retry |
| `GRANT_EXPIRED`, `GRANT_REVOKED` | The grant yields no token | Reserved, not sent | Run `needs_auth`, one `grant_renewal` |
| `ACCESS_DENIED` | A permission is missing | `failed` | `needs_attention`, `PERMISSION_MISSING` naming it |
| `NOT_FOUND` | Gone, or a redirect, never followed (R16) | `failed` | `needs_attention`, `ACCESS_LOST` |
| `VALIDATION` | Input refused: type, required field, closed iteration, label | `failed` | `needs_attention` with the platform's reason |
| `CONFLICT` | Revision moved; branch or PR exists | Not retried | `findEffect`: ours is confirmed, else `needs_attention` |
| `UNAVAILABLE` | Network failure or 5xx before sending | Reserved | Retry with backoff |
| `UNCERTAIN` | Maybe received: timeout or reset after sending, 5xx on a write | `uncertain` | `findEffect` first; `unknown` means `needs_recovery` and Recheck |

A rejected push (branch policy, permission, not a fast-forward) fails `push_branch` with its reason. After a restart, every `in_flight` effect goes through `findEffect` first (runtime contract). PR #22's `PROVIDER_ERROR` stays the ledger's code for an effect proven absent three times (R78).

## Trust and permissions

- **Azure DevOps** (A8; CN2 checks an account that isn't an administrator): read code, work items and pull requests; Contribute and Create branch on the repository; Contribute to pull requests; Edit work items in the area. A missing one is `PERMISSION_MISSING`, at probe time when the platform can evaluate it, else at the first write.
- **GitHub App**, for the GitHub connector: Issues and Pull requests, read and write; Contents, read and write, because the factory and runners push branches (PR #22 asked it only for GitHub-managed); Checks, Commit statuses and Metadata, read. The App asks for the union of all runtimes' needs.
- **Tokens** follow invariant 3. Disconnecting deletes the refresh token; issued access tokens live up to 90 minutes unless the owner revokes the application's sessions in Microsoft Entra.
- **Text:** PR #22's neutralizer applies (every `@` broken with a zero-width space, `<!--` escaped, `&` references neutralized); only the marker and GitHub-managed's leading `@copilot ` stay live. Platform text reaching a session is fenced as untrusted data (ADRs 0013, 0014).
- The portal recommends protecting the default branch, so a leaked token can't push to it directly.

## Portal

PR #20's control-room terms (https://github.com/arolariu/software-factory/pull/20):

- **Connect a repository** (scope picker, or Settings › Connections): GitHub or Azure DevOps; a repository URL, or an organization URL and then a project and repository. Without a grant, **Sign in to Microsoft** shows the code, Entra's link, the expiry and "Software Factory will act as you in contoso: read and change work items, code and pull requests. It never uses personal access tokens." Then **Connect** and the first sync.
- **Settings › Connections:** each organization's grant with identity, state and last refresh; **Sign in again**; **Disconnect**, which warns that issued tokens last up to 90 minutes; per connection, the area path and the piece work-item type. **Settings › Factory:** the Entra client ID, with **Test sign-in**.
- **Workbench** rows show type, state and category, tags, area and iteration. **Configure run** on Azure DevOps shows GitHub-managed unavailable with its reason, and pre-selects BYOC when available, else factory-managed with "BYOC is the recommended runtime for Azure DevOps" (ADR 0010 rule 7). The **Run page** shows statuses and policies, and links pieces to their child work items. **Needs you** shows `grant_renewal`, "Sign in to Microsoft again for contoso", with the code inline and the runs that wait.

| Reason | The owner sees | Fix |
|---|---|---|
| `ENTRA_CLIENT_MISSING` | Azure DevOps sign-in needs a Microsoft Entra application. | Register one; enter its client ID in Settings › Factory. |
| `GRANT_MISSING` | Software Factory isn't signed in to contoso. | Sign in with Microsoft. |
| `GRANT_EXPIRED` | The Microsoft sign-in for contoso expired, or Microsoft revoked it. | Sign in again with the same account. |
| `PERMISSION_MISSING` | Your account can't create branches in web-portal. | Ask a project administrator for Create branch. |
| `ACCESS_LOST` | web-portal is gone, or out of your account's reach. | Reconnect, or remove the connection. |
| `PIECE_TYPE_MISSING` | This process has no work-item type for BYOC pieces. | Choose one in Settings › Connections. |
| `PLATFORM_UNSUPPORTED` | GitHub's Copilot cloud agent works only on GitHub repositories. | Use BYOC (recommended) or factory-managed. |
| `RATE_LIMITED` (busy) | Azure DevOps is slowing requests; work resumes at 14:05. | None. |

## Proofs and spikes before building

On a disposable organization and repository. A failed spike blocks merging what depends on it (ADR 0011 rule 5).

- **CN1 · Entra token for git:** a shallow clone and a new-branch push with a device-flow token, from the factory image, the Windows desktop host and a runner host (host git push, gitoxide clone); record Basic (and the username) or bearer; nothing persists the token.
- **CN2 · Device flow and grant:** an owner-registered public client completes the flow; a refresh token returns; access tokens last about an hour; what each refresh returns, and the old refresh token's fate; ID-token claims; the tenant learned before sign-in; one token across projects; Conditional Access and consent refusals; the API hosts; a non-administrator's permissions; 20 refreshes in 10 minutes accepted.
- **CN3 · Markers:** the HTML comment survives creation, a web edit and an API read in a description, a work-item comment, a pull-request description and a thread comment; WIQL finds the work item; the footer fallback works.
- **CN4 · Pieces per process:** on Basic, Agile, Scrum, CMMI and one inherited process, the task-level type, states and categories are read; a child is created with its parent link in one request; dependency links work; IDs are unique across projects.
- **CN5 · Pull requests:** a draft with a work-item link in one request; status, statuses and policy evaluations read with an Entra token; the description cap measured.
- **CN6 · Throttling:** codes and headers recorded and mapped to `RATE_LIMITED`.
- **CN7 · GitHub push:** a branch pushed with the owner grant's token; the permissions it needs recorded, including for workflow files.

## Acceptance

1. Both connectors pass one contract suite: every operation, every error code, replays, and `findEffect` answering `found`, `absent` and `unknown` for every write kind.
2. A static check fails the build when code outside `src/server/connectors/` imports a platform client or calls a platform's repository, work-item, pull-request or git endpoints.
3. A write without a reserved effect of its kind fails before any request.
4. For every write kind, a fault test stops the process after sending and before confirming; after the restart, `findEffect` settles the effect and the platform holds exactly one result.
5. A search that reaches its bound answers `unknown`, and the effect goes to `needs_recovery`, never to a retry.
6. Fixtures map Proposed and In Progress to open, Resolved and Completed to closed, and Removed to closed as not planned, for the four default processes and one custom state.
7. An unknown check or policy state is `unknown` and never counts as passed.
8. GitHub-managed's `probe` on an Azure DevOps repository answers `unavailable` with `PLATFORM_UNSUPPORTED`.
9. A device flow stores one refresh token per organization in the vault; a second repository there connects without a new sign-in.
10. Another Entra identity for a connected organization is refused with `CONNECTION_ACCOUNT_CONFLICT`.
11. A refused refresh marks the organization grant `needs_renewal`, stops its connections' syncs and moves their active runs to `needs_auth` with one `grant_renewal`; signing in again resumes them.
12. `token.get` for a push is refused for a lease the runner no longer holds (`LEASE_NOT_CURRENT`: lapsed, revoked, moved or a stale epoch), a `stopping` or terminal run, or another branch; issuances and refusals are recorded without tokens.
13. After a full Azure DevOps run against fixtures, no token appears in `factory.sqlite`, logs, events, DTOs, URLs, process arguments or files outside the vault.
14. A BYOC piece on Azure DevOps is a child of the run's work item, of the resolved type, and its pull request links it.
15. `Retry-After` makes the caller `busy` with `RATE_LIMITED` and retries after it; no effect fails.
16. A factory-managed pull request is a draft linked to the run's work item: by a work-item link on Azure DevOps, by `Fixes #n` on GitHub.
17. Publishing a draft on Azure DevOps creates a work item with the draft's type, tags, area, iteration and marker.

## Left to the builder

HTTP clients, backoff, pagination and batching within these rules; the Markdown-to-HTML renderer (raw HTML escaped, a small tag set); the git credential helper; table and column names within the invariants; the WIQL text and the clock-skew allowance (default 5 minutes); `updateWorkItem`, with its first caller.

## References

- ADRs: [0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [0005](../../adr/0005-how-the-parts-connect.md) · [0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) · [0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
- Specs: [runtime contract](2026-11-29-runtime-contract-design.md) · [identity and tokens](2026-11-29-identity-and-tokens-design.md) · [factory-managed runtime and drafting](2026-11-29-factory-managed-runtime-and-drafting-design.md) · [GitHub-managed runtime](2026-11-29-github-managed-runtime-design.md) · [plugins and loadouts](2026-11-29-plugins-and-loadouts-design.md) · [BYOC runner](2026-11-29-byoc-runner-design.md#tokens-and-rotation) · [GitHub team runs](2026-11-28-github-team-runs-design.md) · [internal API](2026-11-26-internal-api-design.md)
- [Runtime capability matrix](../../architecture/runtime-capability-matrix.md) · [Glossary](../../../GLOSSARY.md)
- `main` (d690a20): `src/server/repositories/`, `src/server/identity/`, and the research note `docs/superpowers/research/2026-11-27-interactive-management-plane.md` on Entra flows. PR #22's rulings R16, R28, R35, R78: https://github.com/arolariu/software-factory/pull/22
- Checked 29 November 2026: Azure DevOps Services REST API 7.1; Microsoft Entra ID's OAuth 2.0 device authorization grant; the Azure DevOps resource ID.

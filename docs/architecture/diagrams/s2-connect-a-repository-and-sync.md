# S2 · Connect a repository and sync

**Question it answers:** how does a repository on GitHub or Azure DevOps become a connection, get its first sync, and then stay fresh through background polls and change notices?

```mermaid
sequenceDiagram
  autonumber
  actor O as Owner
  participant P as Portal
  participant F as Factory server
  participant V as Vault
  participant G as GitHub
  participant E as Microsoft Entra
  participant A as Azure DevOps
  participant R as Repository platform

  O->>P: Connect a repository, from the scope picker or Settings › Connections
  alt GitHub repository
    P->>F: Connect, with the repository URL
    opt The owner grant needs renewal (ADR 0022)
      F-->>P: Unavailable, GRANT_EXPIRED, with the fix: Settings › Account › GitHub access › Sign in again
      O->>P: Sign in again
      P->>F: Start a sign-in flow
      F-->>P: Device flow: user code, link and expiry
      O->>G: Approve the GitHub App with the code
      F->>G: Poll for the token, at the interval GitHub returns
      G-->>F: User access token and refresh token
      F->>V: Store the renewed owner grant's tokens
    end
    F->>G: Is the repository in the App's installation, with issues and pull requests readable?
    alt Not covered
      F-->>P: Unavailable, with the fix: install the App on the repository
      O->>G: Install the App on the repository, then Check again
    end
    F->>F: Record the connection, access verified now, and seed artifact_branches (pending)
    F-->>P: 202, first sync queued (returns immediately)
    F->>G: Async post-connect ensureBranch for orphan branch software-factory-artifacts-<owner-alias>
    alt Push access present and branch missing
      F->>G: Git Data API orphan commit (parents [], manifest.json v2), create ref and verify
      F->>F: Confirm init_branch effect and set artifact_branches to ready
    else Existing branch with valid matching manifest.json (v1 or v2)
      F->>F: Adopt branch, set artifact_branches to ready, and delta-hydrate work-items/ & runs/ blobs
    else Read-only, missing contents write, ruleset refusal, or 0-commit empty repo
      F->>F: Set artifact_branches to unavailable (connection stays active)
    else Foreign or invalid manifest.json on existing branch
      F->>F: Set artifact_branches to drifted (FOREIGN_BRANCH_CONTENT, never overwrite)
    end
    F->>G: First sync: issues, pull requests and metadata, in bounded pages
  else Azure DevOps repository
    P->>F: Connect, with the organization or repository URL
    opt No organization grant yet (ADR 0015)
      F->>E: Start the device flow in the organization's tenant
      E-->>F: User code, verification link and expiry
      F-->>P: Show the code, the link and the expiry
      O->>E: Sign in with the account that reaches the organization
      F->>E: Poll for the tokens, at Entra's interval
      E-->>F: Access token and refresh token
      F->>V: Store the refresh token as the organization grant
    end
    F->>A: List the projects and repositories the grant can read
    O->>P: Pick a project and a repository
    P->>F: Complete the connection
    F->>F: Record the connection, access verified now
    F-->>P: 202, first sync queued
    F->>A: First sync: work items by WIQL, pull requests and metadata
  end
  F->>F: Normalize work item close reasons and classify each as open, closed or archived
  F->>F: One transaction: snapshots, poll cursors and change notices
  F--)P: connection.changed, connection.synced, work_items.changed, pull_requests.changed
  P->>F: Read the lists again, from the snapshots
  alt A source is unavailable
    F-->>P: unavailable, returned immediately
    F->>F: Check auto-recovery enabled and per-connection cooldown
    alt Eligible and no queued/running Sync
      F->>F: Queue the existing durable Sync operation
      P->>F: Read the snapshot again
      F-->>P: syncing while the operation is queued or running
      F->>R: Existing single-flight Sync worker reads GitHub or Azure DevOps
      alt Sync succeeds
        R-->>F: Validated source data
        F->>F: Normalize close reasons and reclassify each work item
        F->>F: Store snapshot and clear source failure
        P->>F: Read the snapshot again
        F-->>P: current
      else Sync fails
        R-->>F: Stable failure code
        F->>F: Log identifiers and reason, keeping the original report unchanged
      end
    else Disabled, cooling down, or already in flight
      F->>F: Do not queue another Sync
    end
  end
  opt Due metadata outbox batch
    F->>F: Reconcile work-items/schema.json and runs/schema.json with metadata
    F->>G: One bounded CAS commit for metadata and changed managed schemas
  end
  loop Every 5 minutes, one poll in flight per connection
    F->>G: Conditional read, newest updates first, with the stored ETag
    alt 304 Not Modified
      G-->>F: 304, no primary quota spent
      F->>F: One transaction: cursor checked, access verified, connection.synced
    else Changed
      G-->>F: The changed items and a new ETag
      F->>F: One transaction: merge the items, new cursor, connection.synced and work_items.changed
    end
    opt Artifact branch row exists (read-only inspectBranch, never creates remote branch)
      F->>G: Conditional GET /git/ref/heads/software-factory-artifacts-<owner-alias> with stored ETag
      alt 304 or head matches last_factory_commit_sha
        F->>F: Update last_verified_at and keep branch ready
      else Linear safe-namespace commits (work-items/, runs/, add-only attachments/, v1->v2 manifest)
        F->>G: Fetch recursive tree diff and only changed blobs not in synced_artifact_blobs
        F->>F: Verify sibling schemas against local catalog, then hydrate metadata (or use local validation if absent)
        F->>F: Fast-forward last_factory_commit_sha and step down superseded owned runs
      else Restricted paths (jobs/, workers/, unknown, invalid schema), diverged history or branch deleted
        F->>F: Mark artifact_branches drifted (pause writes until explicit owner recovery)
      end
    end
    F--)P: The notices, over the tab's stream
    P->>F: Read again what they name
  end
  Note over F,A: On Azure DevOps the same loop asks for changes since the stored watermark. The owner's Sync runs the full read at any time.
```

## Legend

| Look | Meaning |
|---|---|
| Solid arrow | A call, a write or an owner action |
| Dashed arrow | A reply |
| Dashed arrow with an open head | A server-sent event on the tab's stream, sent after the commit |
| `alt`, `opt`, `loop` boxes | Branches, optional steps and repetition |

## Notes

- On `main` (d690a20) a GitHub repository connects through a grant of its own (purpose `repository`) and the App's installation, and its lists change only when the owner selects **Sync**; Azure DevOps connects only in the legacy identity mode. Everything else drawn is planned. The unavailable-report recovery path is built by [the issue #39 ADR](../../plans/issue-39/adr.md): it reuses the durable `repository_sync` queue, not a second provider reader.
- Eager post-connect artifact-branch initialization (`software-factory-artifacts-<owner-alias>`) runs asynchronously after both OAuth and Management device-flow repository connections and never blocks connecting read-only or 0-commit empty repositories (`contents: write` remains optional). New branches start at `manifest.json` schema v2; existing v1 branches adopt seamlessly and upgrade atomically on the first metadata write. Adopting or syncing a ready branch diffs the remote Git tree against `synced_artifact_blobs` to hydrate changed `work-items/*.json` (`work_item_metadata`) and `runs/*.json` (mirrored `runs`) across devices. Background polling (30s active / 120s idle) and Sync run strictly read-only `inspectBranch` with conditional ETags (ADR 0020, zero primary quota on `304`) and never create branches unprompted (ADR 0011): linear commits touching only valid safe-namespace paths fast-forward and hydrate deltas (stepping down any superseded locally owned run), while any touch to `jobs/`, `workers/`, attachment edits/deletes or invalid files pauses writes as `drifted`. Explicit owner Sync, Initialize (`POST /api/connections/:id/artifacts/branch/initialize`) or first attachment upload can provision pre-existing connections ([issue #91 decision](../../plans/issue-91/adr.md); [artifact branch design](../../superpowers/specs/2026-12-09-artifact-branch-storage-design.md); [branch metadata sync design](../../superpowers/specs/2026-12-10-branch-metadata-sync-design.md)).
- For work items, a successful Sync indexes each row in exactly one view: open, closed, or archived. The binary lifecycle state is unchanged; closed `not_planned` items are archived, while missing reasons remain closed. A later Sync recomputes the view ([issue #85 ADR](../../plans/issue-85/adr.md), proposed).
- Grants: [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) (proposed) makes the owner grant from sign-in serve connections, so connecting on GitHub needs no device flow; one runs here only when that grant needs renewal, and the owner renews it in Settings › Account › GitHub access with **Sign in again**. With `main`'s separate grants it runs on the first connection. Azure DevOps uses one organization grant per organization ([ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md), proposed).
- The routes are the [connectors design](../../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md)'s: `POST /api/authorization/flows` with `connect`, its `complete`, and `GET /api/azure-devops/organizations/{organization}/repositories`. The first sync is `main`'s durable Sync job.
- Polls run every 5 minutes with jitter, one in flight per connection, within one rate budget per host and account (an Azure DevOps organization has its own), and at once after the factory writes to the connection. Every successful read records access as verified; after 15 minutes without one, lists read as `ACCESS_UNVERIFIED` (`main`'s rule).
- Automatic recovery is enabled by default. `FACTORY_REPOSITORY_AUTO_SYNC=0` or `false` disables only the unavailable-report trigger, and `FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS` defaults to 60 seconds. The first report remains unavailable and non-blocking; a queued/running operation is single-flight; queue and provider failures are logged and do not crash the process. Manual **Sync** still uses the same operation and worker.
- Notice kinds, cadences and budgets are proposed in the [events and live updates design](../../superpowers/specs/2026-11-29-events-and-live-updates-design.md). Conditional reads (A1) and Azure DevOps change reads (A2) are assumptions until spikes EV1 and EV2. [S3](s3-poll-event-log-live-update.md) shows the path from the commit to the tab.

## Sources

[ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) · [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [Events and live updates design](../../superpowers/specs/2026-11-29-events-and-live-updates-design.md) · [Connectors and Azure DevOps design](../../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md) · [S1 · Sign in, claim and grants](s1-sign-in-claim-and-grants.md) · [S3 · Poll, event log, live update](s3-poll-event-log-live-update.md)

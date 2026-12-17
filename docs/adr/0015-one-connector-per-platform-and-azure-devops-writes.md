---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: ["0005 point 5", "0007", "0009"]
amended_by: []
---

# Each platform has one connector behind one port, and Azure DevOps work is written with the owner's Entra grant

> **Proposal.** [Managed setup](../../src/server/core/composition/management-runtime.ts)
> registers GitHub.com only. The [Azure DevOps provider](../../src/server/slices/repositories/azure-devops.ts)
> does not enable managed connections, publication or runs on that platform.

The factory reaches GitHub and Azure DevOps only through connectors: one per platform, each behind the same connector port. Every write goes through the effect ledger and carries a marker, so a restart finds the write instead of repeating it. Azure DevOps work runs on factory-managed or BYOC, never on GitHub-managed. The owner connects each Azure DevOps organization once with Microsoft Entra sign-in through the device flow; BYOC runners get a fresh, short-lived Entra token for each push, and the factory opens the pull requests.

## Context

- `main` (d690a20) reads both platforms through read-only providers in `src/server/repositories/`. Its Azure DevOps reads use REST API 7.1 on `dev.azure.com` and WIQL over the whole project, count only Completed and Removed as closed, have no CI data, and work only in the legacy identity mode (Entra, repository purpose). Nothing writes; no route creates a work item.
- PR #22 writes to GitHub through its own GitHub port, with the effect ledger, hidden markers, rate-limit handling and text neutralization.
- ADR 0010 (accepted) runs Azure DevOps work on factory-managed and BYOC. ADR 0005 point 5 kept Azure DevOps out. ADRs 0007–0009 cover GitHub only, and the BYOC spec notes that refreshing an Entra token doesn't revoke the old one.
- Drafts (ADR 0014), factory-managed runs (ADR 0013), BYOC pieces and GitHub-managed runs (ADR 0012) all need writes.
- Checked 29 November 2026: Microsoft Entra ID supports the OAuth 2.0 device authorization grant. Azure DevOps accepts Entra access tokens for its resource `499b84ac-1321-427f-aa17-267ca6975798`; they last about an hour and can't be revoked early. Work items have types, states in categories (Proposed, In Progress, Resolved, Completed, Removed), tags, Assigned To, Area Path, Iteration Path and parent/child links; pull requests have reviewers, statuses and branch policies. `AB#123` reaches Azure Boards only through the Azure Boards GitHub app.
- `main`'s backend design rules out personal access tokens, ambient CLI sign-in, bot credentials and another account's grant.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

### Runtimes on Azure DevOps

1. Azure DevOps work MUST run on factory-managed (basic tasks) or BYOC (recommended). _[settled]_
2. GitHub-managed MUST answer `unavailable` with `PLATFORM_UNSUPPORTED` on an Azure DevOps repository (reason codes are illustrative until the API spec fixes them). _[settled]_

### One connector per platform

3. Each platform MUST have one connector behind one connector port: read and sync, create and update work items, comment, push branches and open pull requests, pull-request status, git credentials. _[default]_
4. Runtime adapters, the run engine, the drafts module, the sync worker and the BYOC token broker MUST reach a platform's APIs and git remotes only through its connector (`src/server/connectors/`). The GitHub-managed adapter performs its GitHub-only effects with the GitHub connector's client, so tokens, rate limits and redirects are handled in one place. Sign-in stays in the identity module. _[proposed]_
5. The port's operations are `sync`, `getWorkItem`, `createWorkItem`, `updateWorkItem`, `createChildWorkItem`, `linkWorkItems`, `comment`, `openPullRequest`, `getPullRequest` (state, head, checks or policies) and `gitCredentials(purpose)`, plus `pushBranch`, `getBranchHead`, `findEffect`, `checkAccess` and `capabilities`. Today's read-only providers become the read half, and PR #22's GitHub client and generic writes become the GitHub write half. _[proposed]_
6. Every write MUST go through the effect ledger: the caller reserves the effect; the connector performs exactly that write and confirms it by the platform's reference. A connector MUST NOT write on its own, MUST NOT repeat an uncertain write before `findEffect` settles it, and MUST NOT take a search that hit its page bound as proof of absence. _[proposed]_
7. Callers MUST NOT branch on a platform's name; they MAY branch on a connector's declared capabilities. _[proposed]_
8. Both connectors map to one model: issue ↔ work item; labels ↔ tags; assignees ↔ Assigned To (one person); milestone ↔ iteration; Proposed and In Progress ↔ open, Resolved and Completed ↔ closed, Removed ↔ closed as not planned; sub-issues ↔ child work items; checks and statuses ↔ pull-request statuses and branch policies; `Fixes #n` ↔ a work-item link on the pull request. The factory MUST NOT write `AB#n`. _[proposed]_
9. Each write with a text field MUST carry a reconciliation marker naming its effect and its run or draft: a hidden HTML comment on GitHub, and on Azure DevOps too if spike CN3 shows that it survives there, else a visible footer line. Pull requests are also found by their source branch. _[proposed]_
10. Connectors MUST honour `Retry-After` and rate-limit headers on both platforms. Throttling, including Azure DevOps throttling by throughput units (TSTUs), makes the caller `busy`; it MUST NOT fail a run or an effect. _[proposed]_

### Azure DevOps identity and writes

11. On BYOC with Azure DevOps, the factory MUST issue short-lived per-lease credentials and open the pull requests; the runner only pushes. _[default]_
12. BYOC pieces on Azure DevOps MUST be child work items of the run's work item (type Task, or the process's equivalent), and each piece's pull request MUST link its child work item. _[proposed]_
13. The owner connects Azure DevOps with Microsoft Entra delegated sign-in through the device authorization grant: one organization grant per organization, its refresh token in the vault, access tokens for the Azure DevOps resource. The factory MUST NOT use personal access tokens or service principals. [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) (proposed) settles identity as a whole. _[proposed]_
14. The owner provides the Entra application the device flow uses (a public client) by entering its client ID in Settings; without it, connecting Azure DevOps is unavailable with `ENTRA_CLIENT_MISSING`. _[proposed]_
15. Before each clone and each push, a BYOC runner MUST ask `token.get` for its lease; a push names the session branch and its head commit. The factory MUST check the lease, its epoch, the run and the branch, reserve the push as an effect, then answer with a fresh Entra access token (about one hour). The runner MUST keep it in memory, use it on the host for that operation only, and never pass it into a container. _[proposed]_
16. **Accepted risk (proposed):** that token carries the owner's full Azure DevOps access until it expires and can't be revoked early. Mitigations: one token per push, the push guard (session branch only, never a force-push), its short life, and an audit record of every issuance. _[proposed]_

## Considered options

- **One generic "git host" abstraction.** Rejected: the platforms differ in work items, links and checks.
- **Azure DevOps on GitHub-managed.** Impossible: the Copilot cloud agent works only on GitHub (ADR 0010).
- **Personal access tokens.** Rejected: long-lived secrets the owner manages by hand.
- **A service principal or managed identity.** Rejected: writes must be the owner's (ADR 0011).
- **ADR 0009's GitHub token rule** (refresh under 70 minutes left, rotate when the work ends). Rejected for Azure DevOps: Entra tokens last about an hour and a refresh doesn't end the old one, so rotation can't cut access.
- **The runner opens the pull requests.** Rejected: the factory reserves and confirms every pull request in its effect ledger, and the runner stays a git client.
- **Pieces as flat work items linked as related.** Not chosen: parent and child mirror GitHub's sub-issues.
- **Authorization code with PKCE.** Kept as the fallback: `main`'s 27 November research preferred it on desktop and rated Entra's device flow on hosted instances "Fallback only; expect refusals". Spike CN2 measures it; ADR 0022 (proposed) decides.

## Consequences

- **Good:** Azure DevOps gets writes and runs with the same effect ledger, events and portal as GitHub; drafts publish on both platforms; one contract test suite covers both connectors.
- **Good:** runners never hold a refresh token, and no Azure DevOps secret leaves the vault except short-lived access tokens.
- **Cost:** a lossy mapping (one assignee, milestones versus iterations, Resolved now closed where `main` counts it open, states per process). The portal shows platform fields through capabilities.
- **Cost:** the owner registers an Entra application; tenants that restrict user consent need an administrator (assumption, spike CN2).
- **Risk:** rule 16's accepted risk. Conditional Access may block the device flow (spike CN2). Entra tokens for git on Azure Repos and marker survival are assumptions until spikes CN1 and CN3 pass; a failed spike blocks merging what depends on it (ADR 0011 rule 5).
- **Amends** ADR 0005 point 5 (Azure DevOps is in, through its connector), ADR 0007 (runners clone and push Azure DevOps repositories; the factory opens the pull requests) and ADR 0009 (Azure DevOps credentials are per-push Entra tokens).
- **Follow-ups:** the [spec](../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md), glossary and matrix rows, and amendment entries on ADRs 0007 and 0009 (Wave 2); ADR 0022, diagram S2 and the ADR 0005 amendment (Wave 3); `src/server/connectors/` with contract tests and spikes CN1–CN7 (after Wave 2).

## Diagrams

A BYOC piece on Azure DevOps. The child work item, each push and the pull request are effects in the ledger; steps 2 to 4 repeat for every push.

```mermaid
flowchart TB
  subgraph lane_factory["Factory"]
    direction LR
    s1["(1) Files the piece as a child<br/>of the run's work item"]
    s3["(3) Checks lease, epoch, run and branch<br/>reserves the push, mints an Entra token"]
    s5["(5) Confirms the branch head<br/>and opens the draft PR"]
  end
  subgraph lane_runner["Runner, on its host"]
    direction LR
    s2["(2) Asks token.get"]
    s4["(4) Pushes the session branch<br/>then reports git.pushed"]
  end
  subgraph lane_platform["Azure DevOps"]
    s6["(6) The PR links the<br/>piece's child work item"]
  end
  s1 --> s2 --> s3 --> s4 --> s5 --> s6
```

## References

- [Connectors and Azure DevOps spec](../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md) · [Runtime contract spec](../superpowers/specs/2026-11-29-runtime-contract-design.md) · [BYOC runner spec](../superpowers/specs/2026-11-29-byoc-runner-design.md#tokens-and-rotation)
- [ADR 0005](0005-how-the-parts-connect.md) · [ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [ADR 0013](0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [ADR 0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
- [Runtime capability matrix](../architecture/runtime-capability-matrix.md) · [Glossary](../../GLOSSARY.md)
- Platform facts (checked 29 November 2026) and the assumptions behind this record, each with its spike, are in the spec.
